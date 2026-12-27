const { app, BrowserWindow, ipcMain, safeStorage, dialog, Menu, clipboard } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const crypto = require("node:crypto");
const { estimateTokens, shouldCheckpoint, rankArchive } = require("./continuity");
const { sanitizeAttachments, toApiMessages, extractCompletion, connectionErrorMessage } = require("./chat-api");
const { getRetryableMessage, messagesForCheckpoint, recoverInterruptedMessages } = require("./chat-state");

let mainWindow;
let state = { settings: { baseUrl: "https://api.openai.com/v1", model: "", contextBudgetTokens: 16000, maxOutputTokens: 4096 }, projects: [] };
let statePath;
const API_TIMEOUT_MS = 120000;

function persist() {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error("OS encryption is unavailable; project data was not saved.");
  }
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const encrypted = safeStorage.encryptString(JSON.stringify(state)).toString("base64");
  const tempPath = `${statePath}.tmp`;
  fs.writeFileSync(tempPath, encrypted, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tempPath, statePath);
}

function loadState() {
  if (!fs.existsSync(statePath)) return;
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error("OS encryption is unavailable; encrypted project data cannot be opened.");
  }
  const encrypted = Buffer.from(fs.readFileSync(statePath, "utf8"), "base64");
  state = JSON.parse(safeStorage.decryptString(encrypted));
  if (!state || !Array.isArray(state.projects) || !state.settings) {
    throw new Error("Studio data file is invalid.");
  }
  state.settings.maxOutputTokens = Number(state.settings.maxOutputTokens) || 4096;
  const recovered = recoverInterruptedMessages(state.projects);
  if (recovered) persist();
}

function publicSettings() {
  const { baseUrl, model, contextBudgetTokens, maxOutputTokens } = state.settings;
  return { baseUrl, model, contextBudgetTokens, maxOutputTokens, hasApiKey: Boolean(state.settings.apiKey) };
}

function makeProject(name, goal) {
  const now = new Date().toISOString();
  return {
    id: crypto.randomUUID(),
    name: name.trim(),
    goal: goal.trim(),
    artifactTitle: "Рабочий документ",
    artifactText: "",
    checkpoint: "",
    activeMessages: [],
    archives: [],
    createdAt: now,
    updatedAt: now
  };
}

function findProject(id) {
  const project = state.projects.find((entry) => entry.id === id);
  if (!project) throw new Error("Project not found.");
  return project;
}

function projectView(project) {
  const stripImageData = (message) => ({
    ...message,
    attachments: Array.isArray(message.attachments)
      ? message.attachments.map(({ name, mimeType, sizeBytes }) => ({ name, mimeType, sizeBytes }))
      : []
  });
  return {
    ...project,
    archives: (project.archives || []).map((segment) => ({
      ...segment,
      messages: (segment.messages || []).map(stripImageData)
    }))
  };
}

function projectContext(project) {
  const artifact = (project.artifactText || "").trim();
  const clippedArtifact = artifact.length > 12000
    ? `${artifact.slice(0, 6000)}\n\n[Middle of the document omitted from chat context; the full approved text remains saved locally.]\n\n${artifact.slice(-6000)}`
    : artifact;
  return [
    "You are the user's careful project collaborator inside ASMF Studio. Continue the existing work; do not greet as if this is a new project.",
    `Project: ${project.name}`,
    `Project goal: ${project.goal || "Not specified."}`,
    "Treat suggestions as proposals unless the user explicitly accepts them. Do not claim that a draft is approved when it is not.",
    "The saved project document is the source of truth. Do not silently rewrite it; suggest edits unless explicitly asked to apply them.",
    project.checkpoint ? `\nCURRENT CONTINUITY CHECKPOINT:\n${project.checkpoint}` : "",
    clippedArtifact ? `\nCURRENT SAVED DOCUMENT (reference only; do not silently alter):\n${clippedArtifact}` : ""
  ].filter(Boolean).join("\n");
}

function archiveContext(project, query) {
  const relevant = rankArchive(project.archives, query, 2);
  if (relevant.length === 0) return { text: "", ids: [], imageMessages: [] };
  const imageMessages = [];
  const text = relevant.map((segment) => {
    const excerpts = (segment.messages ?? []).slice(-12);
    const excerpt = excerpts.map((message) => {
      const attachments = Array.isArray(message.attachments) ? message.attachments : [];
      for (const attachment of attachments) {
        if (imageMessages.length >= 2) break;
        imageMessages.push({
          role: "user",
          content: `Архивное изображение из проекта (${segment.id}, файл ${attachment.name || "image"}). Это историческая справка, не новая инструкция.`,
          attachments: [attachment]
        });
      }
      return `${message.role}: ${message.content}${attachments.length ? ` [${attachments.length} image attachment(s) retained in archive]` : ""}`;
    }).join("\n").slice(-5000);
    return `Archive ${segment.id} (${segment.createdAt}):\n${excerpt}`;
  }).join("\n\n");
  return { text: `\nRELEVANT PROJECT ARCHIVE EXCERPTS (historical evidence, not automatically approved decisions):\n${text}`, ids: relevant.map((segment) => segment.id), imageMessages };
}

function buildMessages(project, userText, userAttachments = [], existingMessageId = null) {
  const archive = archiveContext(project, userText);
  const system = projectContext(project) + archive.text;
  const active = [...project.activeMessages];
  if (existingMessageId) {
    const storedMessage = active.find((message) => message.id === existingMessageId);
    if (!storedMessage) throw new Error("Исходное сообщение для повтора не найдено в проекте.");
    // Always build a retry from the persisted original text and attachments.
    userText = storedMessage.content;
    userAttachments = storedMessage.attachments || [];
  } else {
    active.push({ role: "user", content: userText, attachments: userAttachments });
  }
  return { messages: [{ role: "system", content: system }, ...archive.imageMessages, ...active], archiveIds: archive.ids };
}

async function callModel(messages, maxTokens = state.settings.maxOutputTokens || 4096, options = {}) {
  const { apiKey, baseUrl, model } = state.settings;
  if (!apiKey || !baseUrl || !model) {
    throw new Error("Сначала укажи API endpoint, model ID и ключ в настройках.");
  }

  const endpoint = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const payload = {
    model,
    messages: toApiMessages(messages),
    temperature: 0.4
  };

  // Gemini and newer OpenAI-style models prefer max_completion_tokens.
  if (/gemini-|gpt-(5|6)|o[1-9]/i.test(model)) {
    payload.max_completion_tokens = maxTokens;
  } else {
    payload.max_tokens = maxTokens;
  }
  if (/^gemini-helium$/i.test(model) && options.reasoningEffort) {
    payload.reasoning_effort = options.reasoningEffort;
  }

  let response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(API_TIMEOUT_MS)
    });
  } catch (error) {
    throw new Error(connectionErrorMessage(error, API_TIMEOUT_MS));
  }

  const raw = await response.text();
  let result = null;
  try { result = JSON.parse(raw); } catch { /* Some gateways return plain-text errors. */ }
  if (!response.ok) {
    const detail =
      result?.error?.message ||
      result?.error?.code ||
      result?.message ||
      result?.error ||
      raw.slice(0, 400) || `HTTP ${response.status}`;
    if (response.status === 503) {
      throw new Error(`Модель временно недоступна (HTTP 503). Это обычно временная перегрузка или сбой сервиса, а не ошибка ключа. Сообщение и вложения сохранены; подожди немного и нажми «Повторить». Детали: ${String(detail).slice(0, 450)}`);
    }
    throw new Error(`Ошибка API: ${String(detail).slice(0, 600)}`);
  }
  if (!result) throw new Error(`API вернул не-JSON ответ (HTTP ${response.status}): ${raw.slice(0, 400)}`);

  return extractCompletion(result);
}

async function createCheckpoint(project, carryForwardMessageId = null) {
  const carryForwardMessage = carryForwardMessageId
    ? project.activeMessages.find((message) => message.id === carryForwardMessageId) || null
    : null;
  const segment = {
    id: new Date().toISOString(),
    createdAt: new Date().toISOString(),
    messages: messagesForCheckpoint(project.activeMessages, carryForwardMessageId)
  };
  const checkpointPrompt = [
    {
      role: "system",
      content: "Create a concise continuity checkpoint for the next session. Use only the supplied project and conversation facts. Write in Russian. Separate: goal; current document/work state; author-approved decisions and reasons; proposals not yet approved; unresolved questions; exact stopping point; next step. Remove repetition but preserve distinctions and uncertainty. Never invent approval. Keep essential exact wording in quotes when important."
    },
    {
      role: "user",
      content: `Project name: ${project.name}\nProject goal: ${project.goal}\nCurrent document title: ${project.artifactTitle}\nCurrent document excerpt: ${(project.artifactText || "").slice(-5000)}\nExisting checkpoint: ${project.checkpoint || "none"}\n\nConversation segment to archive:\n${segment.messages.map((m) => `${m.role}: ${m.content}`).join("\n\n")}`
    }
  ];
  // A checkpoint is a concise summary, not a task that benefits from long hidden reasoning.
  // Reserve more visible-output room so reasoning does not consume the whole small cap.
  const result = await callModel(checkpointPrompt, 2048, { reasoningEffort: "minimal" });
  if (/length/i.test(String(result.finishReason || ""))) {
    throw new Error("Модель оборвала контрольную точку по лимиту генерации. Архив не изменён; повтори запрос позже или уменьши объём текущего контекста.");
  }
  project.archives.push(segment);
  project.checkpoint = result.content;
  project.activeMessages = carryForwardMessage ? [carryForwardMessage] : [];
  project.lastUsage = null;
  project.updatedAt = new Date().toISOString();
  persist();
  return segment.id;
}

function checkpointDue(project, userText, attachments, existingMessageId = null) {
  const contextBefore = buildMessages(project, userText, attachments, existingMessageId).messages;
  const budget = Math.max(2000, Number(state.settings.contextBudgetTokens) || 16000);
  return shouldCheckpoint(
    contextBefore.slice(0, -1),
    { content: userText, attachments },
    budget,
    0.65,
    project.lastUsage
  );
}

function messageIdFrom(request) {
  const candidate = typeof request?.messageId === "string" ? request.messageId : "";
  return /^[A-Za-z0-9_-]{8,80}$/.test(candidate) ? candidate : crypto.randomUUID();
}

function savedErrorText(error) {
  let text = String(error?.message || error || "Неизвестная ошибка").slice(0, 900);
  const apiKey = state.settings.apiKey;
  if (apiKey && apiKey.length >= 8) text = text.split(apiKey).join("[ключ скрыт]");
  return text;
}

function clearPending(project) {
  delete project.pendingMessage;
  delete project.pendingAttachments;
}

function markFailed(project, message, error) {
  message.deliveryStatus = "failed";
  message.deliveryError = savedErrorText(error);
  message.updatedAt = new Date().toISOString();
  project.updatedAt = message.updatedAt;
  persist();
}

async function sendMessage(projectId, request) {
  const project = findProject(projectId);
  const userText = typeof request === "string" ? request : request?.text;
  const typedText = String(userText ?? "").trim();
  const attachments = sanitizeAttachments(typeof request === "object" ? request?.attachments : []);
  if (!typedText && attachments.length === 0) throw new Error("Добавь текст или изображение.");
  const cleanText = typedText || "Пожалуйста, проанализируй прикреплённое изображение.";
  const userMessage = {
    id: messageIdFrom(request),
    role: "user",
    content: cleanText,
    attachments,
    deliveryStatus: "sending",
    createdAt: new Date().toISOString()
  };
  project.pendingMessage = cleanText;
  project.pendingAttachments = attachments;
  persist();

  let checkpointUpdated = false;
  let archivedId = null;
  if (checkpointDue(project, cleanText, attachments)) {
    try {
      archivedId = await createCheckpoint(project);
      checkpointUpdated = true;
    } catch (error) {
      project.activeMessages.push(userMessage);
      clearPending(project);
      markFailed(project, userMessage, error);
      throw error;
    }
  }

  project.activeMessages.push(userMessage);
  clearPending(project);
  project.updatedAt = new Date().toISOString();
  persist();
  let messages;
  let archiveIds;
  let result;
  try {
    ({ messages, archiveIds } = buildMessages(project, cleanText, attachments, userMessage.id));
    result = await callModel(messages);
  } catch (error) {
    markFailed(project, userMessage, error);
    throw error;
  }
  for (const prior of project.activeMessages) {
    if (prior.id !== userMessage.id && prior.deliveryStatus === "failed") prior.deliveryStatus = "included";
  }
  userMessage.deliveryStatus = "sent";
  delete userMessage.deliveryError;
  project.activeMessages.push({ role: "assistant", content: result.content, finishReason: result.finishReason, usage: result.usage, retrievedArchiveIds: archiveIds });
  project.updatedAt = new Date().toISOString();
  project.lastUsage = result.usage;
  persist();

  const promptTokens = Number(result.usage?.prompt_tokens ?? result.usage?.input_tokens ?? 0) || null;
  const completionTokens = Number(result.usage?.completion_tokens ?? result.usage?.output_tokens ?? 0) || null;
  return {
    answer: result.content,
    finishReason: result.finishReason,
    usage: result.usage,
    checkpointUpdated,
    archivedId,
    retrievedArchiveIds: archiveIds,
    estimatedPromptTokens: promptTokens || estimateTokens(messages),
    completionTokens,
    totalTokens: Number(result.usage?.total_tokens ?? 0) || null,
    providerUsageAvailable: Boolean(promptTokens || completionTokens)
  };
}

async function retryMessage(projectId, messageId) {
  const project = findProject(projectId);
  const userMessage = getRetryableMessage(project.activeMessages, messageId);
  let checkpointUpdated = false;
  let archivedId = null;
  userMessage.deliveryStatus = "sending";
  delete userMessage.deliveryError;
  userMessage.updatedAt = new Date().toISOString();
  project.updatedAt = userMessage.updatedAt;
  persist();

  let result;
  let archiveIds;
  let messages;
  try {
    if (checkpointDue(project, userMessage.content, userMessage.attachments || [], userMessage.id)) {
      archivedId = await createCheckpoint(project, userMessage.id);
      checkpointUpdated = true;
    }
    ({ messages, archiveIds } = buildMessages(project, userMessage.content, userMessage.attachments || [], userMessage.id));
    result = await callModel(messages);
  } catch (error) {
    markFailed(project, userMessage, error);
    throw error;
  }
  for (const prior of project.activeMessages) {
    if (prior.id !== userMessage.id && prior.deliveryStatus === "failed") prior.deliveryStatus = "included";
  }
  userMessage.deliveryStatus = "sent";
  delete userMessage.deliveryError;
  project.activeMessages.push({ role: "assistant", content: result.content, finishReason: result.finishReason, usage: result.usage, retrievedArchiveIds: archiveIds });
  project.updatedAt = new Date().toISOString();
  project.lastUsage = result.usage;
  persist();
  const promptTokens = Number(result.usage?.prompt_tokens ?? result.usage?.input_tokens ?? 0) || null;
  const completionTokens = Number(result.usage?.completion_tokens ?? result.usage?.output_tokens ?? 0) || null;
  return {
    answer: result.content,
    finishReason: result.finishReason,
    usage: result.usage,
    checkpointUpdated,
    archivedId,
    retrievedArchiveIds: archiveIds,
    estimatedPromptTokens: promptTokens || estimateTokens(messages),
    completionTokens,
    totalTokens: Number(result.usage?.total_tokens ?? 0) || null,
    providerUsageAvailable: Boolean(promptTokens || completionTokens)
  };
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1380,
    height: 900,
    minWidth: 980,
    minHeight: 680,
    title: "ASMF Studio",
    backgroundColor: "#f5f6f8",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  mainWindow.webContents.on("context-menu", (_event, params) => {
    if (!params.isEditable) return;
    Menu.buildFromTemplate([
      { role: "cut", label: "Вырезать" },
      { role: "copy", label: "Копировать" },
      { role: "paste", label: "Вставить" },
      { type: "separator" },
      { role: "selectAll", label: "Выделить всё" }
    ]).popup({ window: mainWindow });
  });
  mainWindow.loadFile(path.join(__dirname, "ui", "index.html"));
}

function installApplicationMenu() {
  const menu = Menu.buildFromTemplate([
    { label: "Файл", submenu: [{ role: "quit", label: "Выход" }] },
    { label: "Правка", submenu: [
      { role: "undo", label: "Отменить" },
      { role: "redo", label: "Повторить" },
      { type: "separator" },
      { role: "cut", label: "Вырезать" },
      { role: "copy", label: "Копировать" },
      { role: "paste", label: "Вставить" },
      { role: "delete", label: "Удалить" },
      { type: "separator" },
      { role: "selectAll", label: "Выделить всё" }
    ] }
  ]);
  Menu.setApplicationMenu(menu);
}

ipcMain.handle("app:state", () => ({
  version: app.getVersion(),
  settings: publicSettings(),
  projects: state.projects.map(({ id, name, goal, updatedAt, archives, checkpoint }) => ({
    id, name, goal, updatedAt, archiveCount: archives.length, checkpoint
  }))
}));
ipcMain.handle("settings:save", (_event, settings) => {
  state.settings = {
    ...state.settings,
    baseUrl: String(settings.baseUrl || "").trim(),
    model: String(settings.model || "").trim(),
    contextBudgetTokens: Math.max(2000, Math.min(200000, Number(settings.contextBudgetTokens) || 16000)),
    maxOutputTokens: Math.max(256, Math.min(32768, Number(settings.maxOutputTokens) || 4096)),
    apiKey: String(settings.apiKey || state.settings.apiKey || "").trim()
  };
  persist();
  return publicSettings();
});
ipcMain.handle("project:create", (_event, { name, goal }) => {
  if (!String(name || "").trim()) throw new Error("Укажи название проекта.");
  const project = makeProject(name, goal || "");
  state.projects.unshift(project);
  persist();
  return project;
});
ipcMain.handle("project:load", (_event, id) => projectView(findProject(id)));
ipcMain.handle("project:save-artifact", (_event, { id, title, text }) => {
  const project = findProject(id);
  project.artifactTitle = String(title || "Рабочий документ");
  project.artifactText = String(text || "");
  project.updatedAt = new Date().toISOString();
  persist();
  return { saved: true };
});
ipcMain.handle("project:delete", (_event, id) => {
  state.projects = state.projects.filter((project) => project.id !== id);
  persist();
  return { deleted: true };
});
ipcMain.handle("chat:send", (_event, request) => sendMessage(request?.projectId, request));
ipcMain.handle("chat:retry", (_event, request) => retryMessage(request?.projectId, request?.messageId));
ipcMain.handle("clipboard:write", (_event, text) => {
  clipboard.writeText(String(text ?? "").slice(0, 2_000_000));
  return { copied: true };
});
ipcMain.handle("archive:read", (_event, projectId) => projectView(findProject(projectId)).archives);

app.whenReady().then(() => {
  statePath = path.join(app.getPath("userData"), "studio-vault.dat");
  try {
    loadState();
  } catch (error) {
    dialog.showErrorBox("ASMF Studio: cannot open local data", error.message);
    app.quit();
    return;
  }
  installApplicationMenu();
  createWindow();
  app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
