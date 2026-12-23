const $ = (selector) => document.querySelector(selector);
const els = {
  projectList: $("#projectList"), projectHeading: $("#projectHeading"), emptyState: $("#emptyState"), workspace: $("#workspace"),
  messageList: $("#messageList"), chatForm: $("#chatForm"), chatInput: $("#chatInput"), sendButton: $("#sendButton"),
  projectGoal: $("#projectGoal"), checkpointText: $("#checkpointText"), documentTitle: $("#documentTitle"), documentText: $("#documentText"),
  documentSaveStatus: $("#documentSaveStatus"), archiveCount: $("#archiveCount"), providerBadge: $("#providerBadge"), chatStatus: $("#chatStatus"), toast: $("#toast")
};
let appState;
let currentProject;
let consentedProjects = new Set();
let artifactTimer;
let toastTimer;

function showToast(message) {
  els.toast.textContent = message;
  els.toast.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.add("hidden"), 3200);
}

function escapeText(value) { return String(value ?? ""); }

function showWelcome() {
  els.messageList.innerHTML = "<div class='welcome-chat'><div class='spark'>✳</div><h3>С чего начнём?</h3><p>Расскажи о следующем шаге. Studio сохранит локальное состояние проекта и архивирует рабочие отрезки до того, как контекст модели станет тесным.</p></div>";
}

function addMessage(role, content, meta = "") {
  const row = document.createElement("div");
  row.className = `message ${role}`;
  const avatar = document.createElement("div");
  avatar.className = "avatar";
  avatar.textContent = role === "user" ? "Я" : role === "error" ? "!" : "A";
  const body = document.createElement("div");
  body.className = "message-body";
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  bubble.textContent = content;
  body.appendChild(bubble);
  if (meta) {
    const info = document.createElement("div");
    info.className = "message-meta";
    info.textContent = meta;
    body.appendChild(info);
  }
  row.append(avatar, body);
  els.messageList.appendChild(row);
}

function renderHistory(project) {
  els.messageList.replaceChildren();
  const timeline = [];
  for (const archive of project.archives ?? []) {
    timeline.push({ type: "marker", label: `Отрезок архивирован · ${(archive.messages ?? []).length} сообщений` });
    for (const message of archive.messages ?? []) timeline.push(message);
  }
  for (const message of project.activeMessages ?? []) timeline.push(message);
  if (project.pendingMessage && project.activeMessages?.at(-1)?.content !== project.pendingMessage) {
    timeline.push({ role: "user", content: project.pendingMessage });
  }
  if (timeline.length === 0) return showWelcome();
  for (const entry of timeline) {
    if (entry.type === "marker") {
      const marker = document.createElement("div");
      marker.className = "system-message";
      marker.textContent = entry.label;
      els.messageList.appendChild(marker);
    } else {
      addMessage(entry.role === "assistant" ? "assistant" : "user", entry.content);
    }
  }
  els.messageList.scrollTop = els.messageList.scrollHeight;
}

function renderProjects() {
  els.projectList.replaceChildren();
  for (const project of appState.projects) {
    const button = document.createElement("button");
    button.className = `project-item ${currentProject?.id === project.id ? "active" : ""}`;
    button.innerHTML = "<span class='project-glyph'>▧</span>";
    const title = document.createElement("span");
    title.textContent = project.name;
    button.appendChild(title);
    button.addEventListener("click", () => openProject(project.id));
    els.projectList.appendChild(button);
  }
}

function renderSettingsBadge() {
  const configured = appState?.settings?.hasApiKey && appState?.settings?.model;
  els.providerBadge.textContent = configured ? `Модель · ${appState.settings.model}` : "Модель не настроена";
}

async function refreshState() {
  appState = await window.studio.getState();
  renderProjects();
  renderSettingsBadge();
  if (!currentProject && appState.projects.length > 0) await openProject(appState.projects[0].id);
  if (appState.projects.length === 0) showEmpty();
}

function showEmpty() {
  currentProject = null;
  els.projectHeading.textContent = "Создай свой первый проект";
  els.workspace.classList.add("hidden");
  els.emptyState.classList.remove("hidden");
  renderProjects();
}

async function openProject(id) {
  await flushArtifact();
  currentProject = await window.studio.loadProject(id);
  els.projectHeading.textContent = currentProject.name;
  els.projectGoal.textContent = currentProject.goal || "Цель пока не указана.";
  els.checkpointText.textContent = currentProject.checkpoint || "После длинного рабочего отрезка Studio подготовит краткую передачу: что решили, где остановились и что дальше.";
  els.checkpointText.classList.toggle("empty", !currentProject.checkpoint);
  els.documentTitle.value = currentProject.artifactTitle || "Рабочий документ";
  els.documentText.value = currentProject.artifactText || "";
  els.archiveCount.textContent = String(currentProject.archives?.length ?? 0);
  els.emptyState.classList.add("hidden");
  els.workspace.classList.remove("hidden");
  els.chatStatus.textContent = currentProject.checkpoint ? "Продолжение проекта готово" : "Рабочая сессия";
  renderHistory(currentProject);
  renderProjects();
}

function openNewProject() { $("#newProjectDialog").showModal(); $("#newProjectName").focus(); }

$("#newProjectButton").addEventListener("click", openNewProject);
$("#emptyNewProjectButton").addEventListener("click", openNewProject);
$("#closeNewProjectButton").addEventListener("click", () => $("#newProjectDialog").close());
$("#cancelNewProjectButton").addEventListener("click", () => $("#newProjectDialog").close());
$("#newProjectForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    const project = await window.studio.createProject({ name: $("#newProjectName").value, goal: $("#newProjectGoal").value });
    $("#newProjectForm").reset();
    $("#newProjectDialog").close();
    await refreshState();
    await openProject(project.id);
    showToast("Проект создан и сохранён локально.");
  } catch (error) { showToast(error.message); }
});

$("#settingsButton").addEventListener("click", async () => {
  const settings = appState.settings;
  $("#apiBaseUrl").value = settings.baseUrl || "https://api.openai.com/v1";
  $("#apiModel").value = settings.model || "";
  $("#apiKey").value = "";
  $("#apiKey").placeholder = settings.hasApiKey ? "Ключ уже сохранён; пустое поле оставит его без изменений" : "Вставь API key";
  $("#contextBudget").value = settings.contextBudgetTokens || 16000;
  $("#settingsDialog").showModal();
});
$("#closeSettingsButton").addEventListener("click", () => $("#settingsDialog").close());
$("#cancelSettingsButton").addEventListener("click", () => $("#settingsDialog").close());
$("#settingsForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    const settings = await window.studio.saveSettings({
      baseUrl: $("#apiBaseUrl").value,
      model: $("#apiModel").value,
      apiKey: $("#apiKey").value,
      contextBudgetTokens: Number($("#contextBudget").value)
    });
    appState.settings = settings;
    $("#apiKey").value = "";
    $("#settingsDialog").close();
    renderSettingsBadge();
    showToast("Настройки сохранены в защищённом локальном хранилище.");
  } catch (error) { showToast(error.message); }
});

function saveArtifact(showConfirmation = false) {
  if (!currentProject) return;
  clearTimeout(artifactTimer);
  els.documentSaveStatus.textContent = "Сохраняю…";
  const snapshot = { id: currentProject.id, title: els.documentTitle.value, text: els.documentText.value };
  artifactTimer = setTimeout(async () => {
    try {
      await window.studio.saveArtifact(snapshot);
      if (currentProject?.id === snapshot.id) {
        currentProject.artifactTitle = snapshot.title;
        currentProject.artifactText = snapshot.text;
        els.documentSaveStatus.textContent = `Сохранено локально · ${new Date().toLocaleTimeString()}`;
      }
      if (showConfirmation) showToast("Документ сохранён.");
    } catch (error) {
      if (currentProject?.id === snapshot.id) els.documentSaveStatus.textContent = "Не удалось сохранить.";
      showToast(error.message);
    }
  }, showConfirmation ? 0 : 650);
}
async function flushArtifact() {
  if (!currentProject) return;
  clearTimeout(artifactTimer);
  const snapshot = { id: currentProject.id, title: els.documentTitle.value, text: els.documentText.value };
  await window.studio.saveArtifact(snapshot);
  if (currentProject?.id === snapshot.id) {
    currentProject.artifactTitle = snapshot.title;
    currentProject.artifactText = snapshot.text;
  }
}
$("#saveDocumentButton").addEventListener("click", () => saveArtifact(true));
els.documentText.addEventListener("input", () => saveArtifact(false));
els.documentTitle.addEventListener("input", () => saveArtifact(false));

function typingIndicator() {
  const node = document.createElement("div");
  node.className = "typing-indicator";
  node.innerHTML = "ASMF готовит ответ и сохраняет проект <span>•••</span>";
  els.messageList.appendChild(node);
  els.messageList.scrollTop = els.messageList.scrollHeight;
  return node;
}

async function submitChat(event) {
  event.preventDefault();
  if (!currentProject) return openNewProject();
  try { await flushArtifact(); } catch (error) { showToast(`Документ не сохранён: ${error.message}`); return; }
  const text = els.chatInput.value.trim();
  if (!text) return;
  if (!appState.settings.hasApiKey || !appState.settings.model) {
    $("#settingsButton").click();
    showToast("Сначала настрой подключение к модели.");
    return;
  }
  if (!consentedProjects.has(currentProject.id)) {
    const agreed = window.confirm(`Сообщения этого проекта и выбранные Studio фрагменты архива будут отправляться провайдеру ${appState.settings.model}. Ты разрешаешь сетевой запрос?`);
    if (!agreed) return;
    consentedProjects.add(currentProject.id);
  }
  els.chatInput.value = "";
  addMessage("user", text);
  els.sendButton.disabled = true;
  const indicator = typingIndicator();
  try {
    const result = await window.studio.sendMessage({ projectId: currentProject.id, text });
    indicator.remove();
    const meta = result.retrievedArchiveIds?.length ? `Найдены фрагменты архива: ${result.retrievedArchiveIds.length}` : "";
    addMessage("assistant", result.answer, meta);
    if (result.checkpointUpdated) showToast("Рабочий отрезок заархивирован, контекст продолжен из контрольной точки.");
    currentProject = await window.studio.loadProject(currentProject.id);
    els.checkpointText.textContent = currentProject.checkpoint || "Контрольная точка появится перед достижением заданного бюджета контекста.";
    els.checkpointText.classList.toggle("empty", !currentProject.checkpoint);
    els.archiveCount.textContent = String(currentProject.archives.length);
    appState = await window.studio.getState();
    renderProjects();
  } catch (error) {
    indicator.remove();
    addMessage("error", error.message, "Запрос не завершён. Локальный проект сохранён; можно повторить.");
  } finally {
    els.sendButton.disabled = false;
    els.chatInput.focus();
    els.messageList.scrollTop = els.messageList.scrollHeight;
  }
}
els.chatForm.addEventListener("submit", submitChat);
els.chatInput.addEventListener("keydown", (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
    event.preventDefault();
    els.chatForm.requestSubmit();
  }
});

$("#archiveButton").addEventListener("click", async () => {
  if (!currentProject) return;
  const archives = await window.studio.readArchive(currentProject.id);
  const container = $("#archiveList");
  container.replaceChildren();
  if (!archives.length) {
    const empty = document.createElement("p");
    empty.className = "modal-description";
    empty.textContent = "Архивных отрезков пока нет. Studio создаст checkpoint перед приближением к настроенному бюджету контекста.";
    container.appendChild(empty);
  }
  for (const archive of archives) {
    const card = document.createElement("article");
    card.className = "archive-item";
    const date = document.createElement("time");
    date.textContent = new Date(archive.createdAt).toLocaleString();
    const pre = document.createElement("pre");
    pre.textContent = (archive.messages || []).map((message) => `${message.role}: ${message.content}`).join("\n\n");
    card.append(date, pre);
    container.appendChild(card);
  }
  $("#archiveDialog").showModal();
});
$("#closeArchiveButton").addEventListener("click", () => $("#archiveDialog").close());

$("#deleteProjectButton").addEventListener("click", async () => {
  if (!currentProject) return;
  const confirmed = window.confirm(`Удалить проект «${currentProject.name}» вместе с документом, сессиями, архивом и контрольной точкой? Это необратимое действие.`);
  if (!confirmed) return;
  await window.studio.deleteProject(currentProject.id);
  consentedProjects.delete(currentProject.id);
  currentProject = null;
  await refreshState();
  showToast("Проект и его архив удалены из локального хранилища.");
});

window.addEventListener("beforeunload", () => {
  if (currentProject && (els.documentText.value !== currentProject.artifactText || els.documentTitle.value !== currentProject.artifactTitle)) saveArtifact(false);
});

refreshState().catch((error) => showToast(error.message));
