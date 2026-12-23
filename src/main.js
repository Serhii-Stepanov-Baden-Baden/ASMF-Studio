const { app, BrowserWindow, ipcMain, safeStorage, dialog, Menu } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const crypto = require("node:crypto");
const { estimateTokens, shouldCheckpoint, rankArchive } = require("./continuity");

let mainWindow;
let state = { settings: { baseUrl: "https://api.openai.com/v1", model: "", contextBudgetTokens: 16000 }, projects: [] };
let statePath;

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
}

function publicSettings() {
  const { baseUrl, model, contextBudgetTokens } = state.settings;
  return { baseUrl, model, contextBudgetTokens, hasApiKey: Boolean(state.settings.apiKey) };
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
  if (relevant.length === 0) return { text: "", ids: [] };
  const text = relevant.map((segment) => {
    const excerpt = (segment.messages ?? [])
      .slice(-12)
      .map((message) => `${message.role}: ${message.content}`)
      .join("\n")
      .slice(-5000);
    return `Archive ${segment.id} (${segment.createdAt}):\n${excerpt}`;
  }).join("\n\n");
  return { text: `\nRELEVANT PROJECT ARCHIVE EXCERPTS (historical evidence, not automatically approved decisions):\n${text}`, ids: relevant.map((segment) => segment.id) };
}

function buildMessages(project, userText) {
  const archive = archiveContext(project, userText);
  const system = projectContext(project) + archive.text;
  const active = [...project.activeMessages];
  const alreadyPending = active.at(-1)?.role === "user" && active.at(-1)?.content === userText;
  if (!alreadyPending) active.push({ role: "user", content: userText });
  return { messages: [{ role: "system", content: system }, ...active], archiveIds: archive.ids };
}

async function callModel(messages, maxTokens = 800) {
  const { apiKey, baseUrl, model } = state.settings;
  if (!apiKey || !baseUrl || !model) {
    throw new Error("Сначала укажи API endpoint, model ID и ключ в настройках.");
  }

  const endpoint = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;

  const payload = {
    model,
    messages,
    temperature: 0.4
  };

  // Newer OpenAI-style and Gemini OpenAI-compatible endpoints prefer max_completion_tokens
  if (/gemini-|gpt-(5|6)|o[1-9]/i.test(model)) {
    payload.max_completion_tokens = maxTokens;
  } else {
    payload.max_tokens = maxTokens;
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
      signal: AbortSignal.timeout(90000)
    });
  } catch (error) {
    throw new Error(`Не удалось связаться с API: ${error.message}`);
  }

  const raw = await response.text();
  let result;
  try {
    result = JSON.parse(raw);
  } catch {
    throw new Error(`API вернул не-JSON ответ (HTTP ${response.status}): ${raw.slice(0, 400)}`);
  }

  if (!response.ok) {
    const detail =
      result?.error?.message ||
      result?.error?.code ||
      result?.message ||
      result?.error ||
      `HTTP ${response.status}`;
    throw new Error(`Ошибка API: ${String(detail).slice(0, 600)}`);
  }

  const choice = result?.choices?.[0];
  let content = choice?.message?.content ?? choice?.text ?? result?.text ?? "";

  // Gemini / some providers return content as an array of parts
  if (Array.isArray(content)) {
    content = content
      .map((part) => {
        if (typeof part === "string") return part;
        return part?.text || part?.content || "";
      })
      .join("");
  }

  if (typeof content !== "string" || !content.trim()) {
    const debug = JSON.stringify(result).slice(0, 700);
    throw new Error(`Модель не вернула видимый текст. Ответ сервера: ${debug}`);
  }

  return {
    content: content.trim(),
    usage: result.usage ?? null
  };
}

async function createCheckpoint(project) {
  const segment = {
    id: new Date().toISOString(),
    createdAt: new Date().toISOString(),
    messages: [...project.activeMessages]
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
  const result = await callModel(checkpointPrompt, 1100);
  project.archives.push(segment);
  project.checkpoint = result.content;
  project.activeMessages = [];
  project.updatedAt = new Date().toISOString();
  persist();
  return segment.id;
}

async function sendMessage(projectId, userText) {
  const project = findProject(projectId);
  const cleanText = String(userText ?? "").trim();
  if (!cleanText) throw new Error("Сообщение пустое.");
  project.pendingMessage = cleanText;
  persist();

  const contextBefore = buildMessages(project, cleanText).messages;
  const budget = Math.max(2000, Number(state.settings.contextBudgetTokens) || 16000);
  let checkpointUpdated = false;
  let archivedId = null;
  if (shouldCheckpoint(contextBefore.slice(0, -1), cleanText, budget, 0.65)) {
    archivedId = await createCheckpoint(project);
    checkpointUpdated = true;
  }

  const { messages, archiveIds } = buildMessages(project, cleanText);
  const userAlreadyStored = project.activeMessages.at(-1)?.role === "user" && project.activeMessages.at(-1)?.content === cleanText;
  if (!userAlreadyStored) project.activeMessages.push({ role: "user", content: cleanText });
  delete project.pendingMessage;
  project.updatedAt = new Date().toISOString();
  persist();
  const result = await callModel(messages, 1000);
  project.activeMessages.push({ role: "assistant", content: result.content });
  project.updatedAt = new Date().toISOString();
  project.lastUsage = result.usage;
  persist();

  const reportedTokens = Number(result.usage?.prompt_tokens ?? result.usage?.input_tokens ?? 0) || null;
  return {
    answer: result.content,
    checkpointUpdated,
    archivedId,
    retrievedArchiveIds: archiveIds,
    estimatedPromptTokens: reportedTokens || estimateTokens(messages),
    providerUsageAvailable: Boolean(reportedTokens)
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
ipcMain.handle("project:load", (_event, id) => findProject(id));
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
ipcMain.handle("chat:send", (_event, { projectId, text }) => sendMessage(projectId, text));
ipcMain.handle("archive:read", (_event, projectId) => findProject(projectId).archives);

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
