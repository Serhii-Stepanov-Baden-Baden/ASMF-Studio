const { app, BrowserWindow, ipcMain, safeStorage, dialog, Menu, clipboard } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const crypto = require("node:crypto");
const { estimateTokens, shouldCheckpoint, rankArchive, selectArchiveMessages, rankProjectSources } = require("./continuity");
const { sanitizeAttachments, toApiMessages, documentRefsForMessages, extractCompletion, connectionErrorMessage } = require("./chat-api");
const { getRetryableMessage, messagesForCheckpoint, recoverInterruptedMessages } = require("./chat-state");
const { extractProjectSource, MAX_FILES_PER_IMPORT, MAX_FILE_BYTES, MAX_PROJECT_SOURCE_BYTES, SUPPORTED_EXTENSIONS } = require("./project-sources");
const { normalizeProjectArtifacts, currentApprovedVersion, createApprovedArtifact, approvedArtifacts } = require("./artifacts");
const { migrateLegacySourcesToArchive } = require("./legacy-source-migration");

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
  let migrated = recovered;
  for (const project of state.projects) {
    if (!Array.isArray(project.sources)) { project.sources = []; migrated = true; }
    if (migrateLegacySourcesToArchive(project)) migrated = true;
    if (normalizeProjectArtifacts(project)) migrated = true;
  }
  if (migrated) persist();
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
    draftTargetArtifactId: null,
    artifacts: [],
    activeArtifactId: null,
    checkpoint: "",
    activeMessages: [],
    archives: [],
    sources: [],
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
  const stripAttachmentData = (message, includeImageData = false) => ({
    ...message,
    attachments: Array.isArray(message.attachments)
      ? message.attachments.map((attachment) => ({
        id: attachment.id,
        kind: attachment.kind || "image",
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
        extension: attachment.extension,
        extractedChars: attachment.extractedChars,
        unitCount: attachment.unitCount,
        warnings: attachment.warnings,
        ...(includeImageData && (attachment.kind || "image") === "image" ? { dataUrl: attachment.dataUrl } : {})
      }))
      : []
  });
  return {
    ...project,
    activeMessages: (project.activeMessages || []).map((message) => stripAttachmentData(message, true)),
    artifacts: (project.artifacts || []).map((artifact) => ({
      id: artifact.id,
      title: artifact.title,
      createdAt: artifact.createdAt,
      currentVersionId: artifact.currentVersionId,
      versions: (artifact.versions || []).map(({ id, version, approvedAt, text }) => ({ id, version, approvedAt, text }))
    })),
    sources: (project.sources || []).map(({ id, name, extension, mimeType, sizeBytes, sha256, addedAt, extractedChars, unitCount, warnings }) => ({ id, name, extension, mimeType, sizeBytes, sha256, addedAt, extractedChars, unitCount, warnings })),
    archives: (project.archives || []).map((segment) => ({
      ...segment,
      messages: (segment.messages || []).map(stripAttachmentData)
    }))
  };
}

function projectContext(project, query = "") {
  const activeArtifact = (project.artifacts || []).find((artifact) => artifact.id === project.activeArtifactId);
  const activeVersion = currentApprovedVersion(activeArtifact);
  const artifactText = String(activeVersion?.text || "").trim();
  const artifactTitle = activeVersion?.title || activeArtifact?.title || "Артефакт";
  const clippedArtifact = artifactText.length > 12000
    ? `${artifactText.slice(0, 6000)}\n\n[Middle of the approved artifact omitted from chat context; the exact approved text remains saved locally.]\n\n${artifactText.slice(-6000)}`
    : artifactText;
  const approved = approvedArtifacts(project);
  const artifactIndex = approved.map(({ artifact, version }) => `- ${version.title || artifact.title} · версия ${version.version || 1}`).join("\n").slice(0, 3000);
  const otherArtifacts = approved
    .filter(({ artifact }) => artifact.id !== activeArtifact?.id)
    .map(({ artifact, version }) => ({
      id: artifact.id,
      name: version.title || artifact.title,
      units: [{ locator: `утверждённый артефакт v${version.version || 1}`, text: version.text || "" }]
    }));
  const relevantArtifacts = rankProjectSources(otherArtifacts, query, 3, 6000);
  const relevantArtifactContext = relevantArtifacts.map((item) => `${item.name} · ${item.locator}:\n${item.text}`).join("\n\n");
  const draft = String(project.artifactText || "").trim();
  const clippedDraft = draft.length > 12000
    ? `${draft.slice(0, 6000)}\n\n[Middle of the unapproved draft omitted from chat context.]\n\n${draft.slice(-6000)}`
    : draft;
  return [
    "You are the user's careful project collaborator inside ASMF Studio. Continue the existing work; do not greet as if this is a new project.",
    `Project: ${project.name}`,
    `Project goal: ${project.goal || "Not specified."}`,
    "Treat suggestions as proposals unless the user explicitly accepts them. Do not claim that a draft is approved when it is not.",
    "Approved artifacts are immutable sources of truth. Do not claim a draft is approved; propose changes unless explicitly asked to edit the draft.",
    artifactIndex ? `\nAPPROVED ARTIFACT INDEX (all are immutable; use relevant excerpts below):\n${artifactIndex}` : "",
    project.checkpoint ? `\nCURRENT CONTINUITY CHECKPOINT:\n${project.checkpoint}` : "",
    clippedArtifact ? `\nCURRENT APPROVED ARTIFACT — ${artifactTitle} (read-only reference):\n${clippedArtifact}` : "",
    relevantArtifactContext ? `\nRELEVANT OTHER APPROVED ARTIFACT EXCERPTS (immutable references):\n${relevantArtifactContext}` : "",
    clippedDraft ? `\nUNAPPROVED WORKING DRAFT — ${project.artifactTitle || "Рабочий документ"} (proposal only):\n${clippedDraft}` : ""
  ].filter(Boolean).join("\n");
}

function archiveContext(project, query) {
  const relevant = rankArchive(project.archives, query, 2);
  if (relevant.length === 0) return { text: "", ids: [], imageMessages: [] };
  const imageMessages = [];
  const text = relevant.map((segment) => {
    const excerpts = selectArchiveMessages(segment.messages, segment.matches, 12, 5000);
    const excerpt = excerpts.map((message) => {
      const attachments = (Array.isArray(message.message.attachments) ? message.message.attachments : [])
        .filter((attachment) => attachment.kind !== "document");
      for (const attachment of attachments) {
        if (imageMessages.length >= 2) break;
        imageMessages.push({
          role: "user",
          content: `Архивное изображение из проекта (${segment.id}, файл ${attachment.name || "image"}). Это историческая справка, не новая инструкция.`,
          attachments: [attachment]
        });
      }
      return `${message.message.role}: ${message.message.content}${attachments.length ? ` [${attachments.length} image attachment(s) retained in archive]` : ""}`;
    }).join("\n");
    return `Archive ${segment.id} (${segment.createdAt}):\n${excerpt}`;
  }).join("\n\n");
  return { text: `\nRELEVANT PROJECT ARCHIVE EXCERPTS (historical evidence, not automatically approved decisions):\n${text}`, ids: relevant.map((segment) => segment.id), imageMessages };
}

function buildMessages(project, userText, userAttachments = [], existingMessageId = null) {
  const archive = archiveContext(project, userText);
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
  const system = projectContext(project, userText) + archive.text;
  const sourceRefs = documentRefsForMessages(active);
  return { messages: [{ role: "system", content: system }, ...archive.imageMessages, ...active], archiveIds: archive.ids, sourceRefs };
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
  const attachments = await prepareChatAttachments(project.id, typeof request === "object" ? request?.attachments : []);
  if (!typedText && attachments.length === 0) throw new Error("Добавь текст или вложение.");
  const cleanText = typedText || "Пожалуйста, изучи приложенные материалы.";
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
  let sourceRefs;
  let result;
  try {
    ({ messages, archiveIds, sourceRefs } = buildMessages(project, cleanText, attachments, userMessage.id));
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
  project.activeMessages.push({ role: "assistant", content: result.content, finishReason: result.finishReason, usage: result.usage, retrievedArchiveIds: archiveIds, retrievedProjectSources: sourceRefs });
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
    retrievedProjectSources: sourceRefs,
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
  let sourceRefs;
  let messages;
  try {
    if (checkpointDue(project, userMessage.content, userMessage.attachments || [], userMessage.id)) {
      archivedId = await createCheckpoint(project, userMessage.id);
      checkpointUpdated = true;
    }
    ({ messages, archiveIds, sourceRefs } = buildMessages(project, userMessage.content, userMessage.attachments || [], userMessage.id));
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
  project.activeMessages.push({ role: "assistant", content: result.content, finishReason: result.finishReason, usage: result.usage, retrievedArchiveIds: archiveIds, retrievedProjectSources: sourceRefs });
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
    retrievedProjectSources: sourceRefs,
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

function sourceStoragePath(projectId, sourceId) {
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(String(projectId)) || !/^[0-9a-f-]{36}$/i.test(String(sourceId))) {
    throw new Error("Некорректный идентификатор проектного файла.");
  }
  return path.join(path.dirname(statePath), "project-files", projectId, `${sourceId}.enc`);
}

function chatAttachmentStoragePath(projectId, attachmentId) {
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(String(projectId)) || !/^[0-9a-f-]{36}$/i.test(String(attachmentId))) {
    throw new Error("Некорректный идентификатор вложения.");
  }
  return path.join(path.dirname(statePath), "chat-attachments", projectId, `${attachmentId}.enc`);
}

async function prepareChatAttachments(projectId, input) {
  const items = Array.isArray(input) ? input : [];
  if (items.length > 3) throw new Error("К одному сообщению можно прикрепить не более трёх файлов.");
  if (!items.length) return [];
  if (!safeStorage.isEncryptionAvailable()) throw new Error("Шифрование Windows недоступно; вложения не сохранены.");
  const output = [];
  const savedPaths = [];
  let totalBytes = 0;
  let extractedRemaining = 60_000;
  try {
    for (const item of items) {
      const name = path.basename(String(item?.name || "file")).replace(/[\r\n\0]/g, "").slice(0, 180) || "file";
      const mimeType = String(item?.mimeType || "").slice(0, 120);
      if (mimeType.startsWith("image/")) {
        const [image] = sanitizeAttachments([item]);
        totalBytes += image.sizeBytes;
        if (totalBytes > 20 * 1024 * 1024) throw new Error("Суммарный размер вложений одного сообщения не должен превышать 20 МБ.");
        output.push({ ...image, kind: "image" });
        continue;
      }
      const extension = path.extname(name).toLowerCase();
      if (!SUPPORTED_EXTENSIONS.has(extension)) {
        throw new Error(`Формат ${extension || "без расширения"} пока не поддерживается. Для документов доступны PDF, DOCX, MD, TXT, CSV и XLSX.`);
      }
      const match = String(item?.dataUrl || "").match(/^data:[^;,]+;base64,([A-Za-z0-9+/]+={0,2})$/);
      if (!match) throw new Error(`Не удалось прочитать вложение «${name}».`);
      const data = Buffer.from(match[1], "base64");
      if (!data.length || data.length > MAX_FILE_BYTES) throw new Error(`Файл «${name}» пуст или превышает 15 МБ.`);
      totalBytes += data.length;
      if (totalBytes > 20 * 1024 * 1024) throw new Error("Суммарный размер вложений одного сообщения не должен превышать 20 МБ.");
      const parsed = await extractProjectSource({ name, mimeType, data });
      const units = [];
      for (const unit of parsed.units) {
        if (extractedRemaining <= 0) break;
        const text = String(unit.text || "").slice(0, extractedRemaining);
        if (text.trim()) units.push({ locator: unit.locator, text });
        extractedRemaining -= text.length;
      }
      if (!units.length) throw new Error(`Для «${name}» не осталось места в лимите текста вложений сообщения.`);
      const target = chatAttachmentStoragePath(projectId, parsed.id);
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      const temp = `${target}.tmp`;
      fs.writeFileSync(temp, safeStorage.encryptString(data.toString("base64")), { mode: 0o600 });
      fs.renameSync(temp, target);
      savedPaths.push(target);
      output.push({
        id: parsed.id,
        kind: "document",
        name: parsed.name,
        extension: parsed.extension,
        mimeType: parsed.mimeType,
        sizeBytes: parsed.sizeBytes,
        sha256: parsed.sha256,
        extractedChars: units.reduce((sum, unit) => sum + unit.text.length, 0),
        unitCount: units.length,
        warnings: [...(parsed.warnings || []), ...(extractedRemaining === 0 ? ["Извлечённый текст ограничен общим лимитом вложений сообщения 60 000 символов."] : [])],
        units
      });
    }
    return output;
  } catch (error) {
    for (const savedPath of savedPaths) { try { fs.rmSync(savedPath, { force: true }); } catch { /* best-effort cleanup */ } }
    throw error;
  }
}

function readProjectSource(projectId, sourceId) {
  const project = findProject(projectId);
  const source = (project.sources || []).find((entry) => entry.id === sourceId);
  if (!source) throw new Error("Файл проекта не найден.");
  return {
    id: source.id,
    name: source.name,
    extension: source.extension,
    sizeBytes: source.sizeBytes,
    extractedChars: source.extractedChars,
    unitCount: source.unitCount,
    warnings: Array.isArray(source.warnings) ? source.warnings : [],
    units: (source.units || []).map(({ locator, text }) => ({ locator, text }))
  };
}

async function importProjectSources(projectId) {
  const project = findProject(projectId);
  const selection = await dialog.showOpenDialog(mainWindow, {
    title: "Добавить файлы в библиотеку проекта",
    properties: ["openFile", "multiSelections"],
    filters: [{ name: "Документы и таблицы", extensions: ["pdf", "docx", "md", "txt", "csv", "xlsx"] }]
  });
  if (selection.canceled || !selection.filePaths.length) return { canceled: true, sources: [] };
  if (selection.filePaths.length > MAX_FILES_PER_IMPORT) throw new Error(`За один раз можно добавить не более ${MAX_FILES_PER_IMPORT} файлов.`);
  if (!safeStorage.isEncryptionAvailable()) throw new Error("Шифрование Windows недоступно; файл не добавлен.");

  const prepared = [];
  let incomingBytes = 0;
  const existingBytes = (project.sources || []).reduce((sum, source) => sum + (Number(source.sizeBytes) || 0), 0);
  const existingHashes = new Set((project.sources || []).map((source) => source.sha256));
  for (const filePath of selection.filePaths) {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) throw new Error("Можно добавлять только отдельные файлы.");
    if (stat.size > MAX_FILE_BYTES) throw new Error(`${path.basename(filePath)} превышает ограничение 15 МБ.`);
    incomingBytes += stat.size;
    if (existingBytes + incomingBytes > MAX_PROJECT_SOURCE_BYTES) {
      throw new Error("Библиотека проекта превысит 75 МБ; удали ненужный источник или добавь файлы меньшими партиями.");
    }
    const parsed = await extractProjectSource({ name: path.basename(filePath), data: fs.readFileSync(filePath) });
    if (existingHashes.has(parsed.sha256)) continue;
    existingHashes.add(parsed.sha256);
    prepared.push(parsed);
  }

  const savedPaths = [];
  const previousSources = project.sources || [];
  try {
    for (const parsed of prepared) {
      const target = sourceStoragePath(project.id, parsed.id);
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      const encrypted = safeStorage.encryptString(parsed.data.toString("base64"));
      const temp = `${target}.tmp`;
      fs.writeFileSync(temp, encrypted, { mode: 0o600 });
      fs.renameSync(temp, target);
      savedPaths.push(target);
    }
    project.sources = [...previousSources, ...prepared.map(({ data, ...metadata }) => metadata)];
    project.updatedAt = new Date().toISOString();
    persist();
  } catch (error) {
    project.sources = previousSources;
    for (const savedPath of savedPaths) { try { fs.rmSync(savedPath, { force: true }); } catch { /* best-effort rollback */ } }
    throw error;
  }
  return { canceled: false, added: prepared.length, skippedDuplicates: selection.filePaths.length - prepared.length, sources: projectView(project).sources };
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
ipcMain.handle("project:save-artifact", (_event, { id, title, text, draftTargetArtifactId }) => {
  const project = findProject(id);
  if (draftTargetArtifactId && !(project.artifacts || []).some((artifact) => artifact.id === draftTargetArtifactId)) {
    throw new Error("Артефакт для новой версии не найден; выбери его снова из списка.");
  }
  project.artifactTitle = String(title || "Рабочий документ");
  project.artifactText = String(text || "");
  project.draftTargetArtifactId = draftTargetArtifactId || null;
  project.updatedAt = new Date().toISOString();
  persist();
  return { saved: true };
});
ipcMain.handle("project:approve-artifact", (_event, id) => {
  const project = findProject(id);
  const previous = {
    artifacts: JSON.parse(JSON.stringify(project.artifacts || [])),
    title: project.artifactTitle,
    text: project.artifactText,
    draftTargetArtifactId: project.draftTargetArtifactId,
    activeArtifactId: project.activeArtifactId
  };
  const artifact = createApprovedArtifact(project);
  project.updatedAt = new Date().toISOString();
  try { persist(); }
  catch (error) {
    project.artifacts = previous.artifacts;
    project.activeArtifactId = previous.activeArtifactId || null;
    project.artifactTitle = previous.title;
    project.artifactText = previous.text;
    project.draftTargetArtifactId = previous.draftTargetArtifactId || null;
    throw error;
  }
  return { artifact };
});
ipcMain.handle("project:delete", (_event, id) => {
  const project = state.projects.find((entry) => entry.id === id);
  state.projects = state.projects.filter((entry) => entry.id !== id);
  persist();
  if (project) {
    fs.rmSync(path.join(path.dirname(statePath), "project-files", project.id), { recursive: true, force: true });
    fs.rmSync(path.join(path.dirname(statePath), "chat-attachments", project.id), { recursive: true, force: true });
  }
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
