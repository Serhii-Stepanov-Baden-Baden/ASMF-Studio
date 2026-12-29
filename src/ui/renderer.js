const $ = (selector) => document.querySelector(selector);
const els = {
  projectList: $("#projectList"), projectHeading: $("#projectHeading"), emptyState: $("#emptyState"), workspace: $("#workspace"),
  messageList: $("#messageList"), chatForm: $("#chatForm"), chatInput: $("#chatInput"), sendButton: $("#sendButton"),
  projectGoal: $("#projectGoal"), checkpointText: $("#checkpointText"), documentTitle: $("#documentTitle"), documentText: $("#documentText"),
  documentSaveStatus: $("#documentSaveStatus"), archiveCount: $("#archiveCount"), providerBadge: $("#providerBadge"), chatStatus: $("#chatStatus"), toast: $("#toast"),
  attachmentPreview: $("#attachmentPreview"), imageInput: $("#imageInput"), documentInput: $("#documentInput"), attachmentMenu: $("#attachmentMenu"), attachmentMenuButton: $("#attachmentMenuButton"), appVersion: $("#appVersion"),
  artifactList: $("#artifactList"), artifactReadDialog: $("#artifactReadDialog"), artifactReadTitle: $("#artifactReadTitle"), artifactReadMeta: $("#artifactReadMeta"), artifactReadText: $("#artifactReadText"),
  draftDialog: $("#draftDialog"), draftRevisionNote: $("#draftRevisionNote"), clearDraftRevisionButton: $("#clearDraftRevisionButton")
};
let appState;
let currentProject;
let consentedProjects = new Set();
let currentReadArtifactId = null;
let artifactTimer;
let toastTimer;
let pendingAttachments = [];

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

function isTruncated(finishReason) { return /length|max_tokens/i.test(String(finishReason || "")); }

function messageMeta(message) {
  const bits = [];
  const usage = message.usage;
  if (usage) {
    const input = usage.prompt_tokens ?? usage.input_tokens;
    const output = usage.completion_tokens ?? usage.output_tokens;
    const total = usage.total_tokens;
    if (input != null || output != null || total != null) bits.push(`Токены · вход ${input ?? "?"} · ответ ${output ?? "?"} · всего ${total ?? "?"}`);
  }
  if (isTruncated(message.finishReason)) bits.push(`Возможно, ответ достиг лимита модели (${message.finishReason}). Увеличь максимум ответа или попроси продолжить.`);
  return bits.join(" · ");
}

function addMessage(role, content, meta = "", attachments = [], finishReason = null, usage = null, delivery = {}, sourceRefs = [], archiveIds = []) {
  const row = document.createElement("div");
  row.className = `message ${role}`;
  if (delivery.id) row.dataset.messageId = delivery.id;
  const avatar = document.createElement("div");
  avatar.className = "avatar";
  avatar.textContent = role === "user" ? "Я" : role === "error" ? "!" : "A";
  const body = document.createElement("div");
  body.className = "message-body";
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  bubble.textContent = content;
  body.appendChild(bubble);
  if (sourceRefs.length || archiveIds.length) {
    const provenance = document.createElement("div");
    provenance.className = "source-provenance";
    const details = [];
    if (archiveIds.length) {
      const labels = archiveIds.map((id) => {
        const date = new Date(id);
        return Number.isNaN(date.getTime()) ? id : date.toLocaleString();
      });
      details.push(`Использованы архивы: ${labels.join("; ")}`);
    }
    if (sourceRefs.length) details.push(`Использованы файлы: ${sourceRefs.map((source) => `${source.name} · ${source.locator}`).join("; ")}`);
    provenance.textContent = details.join(" · ");
    body.appendChild(provenance);
  }
  for (const attachment of attachments || []) {
    if (attachment?.kind === "document" || !attachment?.dataUrl) {
      const label = document.createElement("div");
      label.className = "archived-attachment-label";
      label.textContent = attachment.kind === "document"
        ? `Документ в истории архива: ${attachment.name || "без имени"} · извлечено ${new Intl.NumberFormat("ru-RU").format(attachment.extractedChars || 0)} символов`
        : `Изображение сохранено в истории архива: ${attachment.name || "без имени"}`;
      body.appendChild(label);
      continue;
    }
    const image = document.createElement("img");
    image.className = "message-image";
    image.src = attachment.dataUrl;
    image.alt = attachment.name || "Прикреплённое изображение";
    image.title = attachment.name || "Прикреплённое изображение";
    image.loading = "lazy";
    body.appendChild(image);
  }
  const combinedMeta = [meta, messageMeta({ finishReason, usage })].filter(Boolean).join(" · ");
  const actions = document.createElement("div");
  actions.className = "message-actions";
  const copy = document.createElement("button");
  copy.type = "button";
  copy.className = "copy-message-button";
  copy.textContent = "Копировать текст";
  copy.addEventListener("click", async () => {
    try { await window.studio.copyText(content); showToast("Текст сообщения скопирован."); }
    catch (error) { showToast(`Не удалось скопировать: ${error.message}`); }
  });
  actions.appendChild(copy);
  if (combinedMeta) {
    const info = document.createElement("div");
    info.className = `message-meta ${isTruncated(finishReason) ? "warning" : ""}`;
    info.textContent = combinedMeta;
    actions.appendChild(info);
  }
  if (delivery.status === "sending") {
    const status = document.createElement("div");
    status.className = "message-meta delivery-status";
    status.textContent = "Отправляется…";
    actions.appendChild(status);
  } else if (delivery.status === "failed") {
    const status = document.createElement("div");
    status.className = "message-meta delivery-status failed";
    status.textContent = `Не доставлено · ${delivery.error || "ответ не получен"}`;
    actions.appendChild(status);
    if (delivery.canRetry && delivery.id) {
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "retry-message-button";
      retry.textContent = "Повторить это сообщение";
      retry.addEventListener("click", () => retryFailedMessage(delivery.id));
      actions.appendChild(retry);
    }
  } else if (delivery.status === "included") {
    const status = document.createElement("div");
    status.className = "message-meta delivery-status";
    status.textContent = `Ранее не доставлено; затем повторно передано в контексте следующего запроса.${delivery.error ? ` Первоначальная ошибка: ${delivery.error}` : ""}`;
    actions.appendChild(status);
  }
  body.appendChild(actions);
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
    timeline.push({ role: "user", content: project.pendingMessage, attachments: project.pendingAttachments || [] });
  }
  if (timeline.length === 0) return showWelcome();
  for (const entry of timeline) {
    if (entry.type === "marker") {
      const marker = document.createElement("div");
      marker.className = "system-message";
      marker.textContent = entry.label;
      els.messageList.appendChild(marker);
    } else {
      const lastActive = project.activeMessages?.at(-1);
      addMessage(entry.role === "assistant" ? "assistant" : "user", entry.content, entry.meta || "", entry.attachments || [], entry.finishReason, entry.usage, {
        id: entry.id,
        status: entry.deliveryStatus,
        error: entry.deliveryError,
        canRetry: entry.deliveryStatus === "failed" && entry.id === lastActive?.id
      }, entry.retrievedProjectSources || [], entry.retrievedArchiveIds || []);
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

function approvedVersion(artifact) {
  return artifact?.versions?.find((version) => version.id === artifact.currentVersionId) || artifact?.versions?.at(-1) || null;
}

function renderArtifacts(project) {
  els.artifactList.replaceChildren();
  const artifacts = project.artifacts || [];
  if (!artifacts.length) {
    const empty = document.createElement("div");
    empty.className = "artifact-empty";
    empty.textContent = "Утверждённых артефактов пока нет.";
    els.artifactList.appendChild(empty);
    return;
  }
  for (const artifact of artifacts) {
    const version = approvedVersion(artifact);
    if (!version) continue;
    const button = document.createElement("button");
    button.type = "button";
    button.className = `artifact-item ${project.activeArtifactId === artifact.id ? "active" : ""}`;
    const title = document.createElement("span");
    title.className = "artifact-item-title";
    title.textContent = version.title || artifact.title || "Без названия";
    const meta = document.createElement("small");
    meta.textContent = `Версия ${version.version || 1} · ${new Date(version.approvedAt || artifact.createdAt).toLocaleDateString()}`;
    button.append(title, meta);
    button.addEventListener("click", () => openApprovedArtifact(project.id, artifact.id));
    els.artifactList.appendChild(button);
  }
}

async function openApprovedArtifact(projectId, artifactId) {
  const project = currentProject?.id === projectId ? currentProject : await window.studio.loadProject(projectId);
  const artifact = (project.artifacts || []).find((entry) => entry.id === artifactId);
  const version = approvedVersion(artifact);
  if (!artifact || !version) return showToast("Утверждённая версия артефакта не найдена.");
  currentReadArtifactId = artifactId;
  els.artifactReadTitle.textContent = version.title || artifact.title || "Артефакт";
  els.artifactReadMeta.textContent = `Утверждено ${new Date(version.approvedAt || artifact.createdAt).toLocaleString()} · версия ${version.version || 1} · неизменяемый снимок`;
  els.artifactReadText.textContent = version.text || "";
  els.artifactReadDialog.showModal();
}

function syncDraftRevisionUi() {
  const targetId = currentProject?.draftTargetArtifactId || null;
  const target = (currentProject?.artifacts || []).find((artifact) => artifact.id === targetId);
  const latest = approvedVersion(target);
  const hasTarget = Boolean(target && latest);
  els.draftRevisionNote.classList.toggle("hidden", !hasTarget);
  els.clearDraftRevisionButton.classList.toggle("hidden", !hasTarget);
  els.draftRevisionNote.textContent = hasTarget
    ? `Черновик создаёт новую версию артефакта «${latest.title || target.title}». Ранее утверждённые версии останутся неизменными.`
    : "";
  $("#approveDraftButton").textContent = hasTarget
    ? `Утвердить версию ${(target.versions || []).reduce((max, version) => Math.max(max, Number(version.version) || 0), 0) + 1}`
    : "Утвердить как артефакт";
}

function renderSettingsBadge() {
  if (els.appVersion) els.appVersion.textContent = `Версия ${appState?.version || "неизвестна"}`;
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
  syncDraftRevisionUi();
  pendingAttachments = [];
  renderAttachmentPreview();
  els.archiveCount.textContent = String(currentProject.archives?.length ?? 0);
  els.emptyState.classList.add("hidden");
  els.workspace.classList.remove("hidden");
  els.chatStatus.textContent = currentProject.checkpoint ? "Продолжение проекта готово" : "Рабочая сессия";
  renderHistory(currentProject);
  renderArtifacts(currentProject);
  renderProjects();
}

function formatFileSize(bytes) {
  let value = Number(bytes);
  if (!Number.isFinite(value) || value < 0) return "Размер неизвестен";
  const units = ["Б", "КБ", "МБ", "ГБ"];
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${new Intl.NumberFormat("ru-RU", { maximumFractionDigits: unit ? 1 : 0 }).format(value)} ${units[unit]}`;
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
  $("#maxOutputTokens").value = settings.maxOutputTokens || 4096;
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
      contextBudgetTokens: Number($("#contextBudget").value),
      maxOutputTokens: Number($("#maxOutputTokens").value)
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
  const snapshot = { id: currentProject.id, title: els.documentTitle.value, text: els.documentText.value, draftTargetArtifactId: currentProject.draftTargetArtifactId || null };
  artifactTimer = setTimeout(async () => {
    try {
      await window.studio.saveArtifact(snapshot);
      if (currentProject?.id === snapshot.id) {
        currentProject.artifactTitle = snapshot.title;
        currentProject.artifactText = snapshot.text;
        currentProject.draftTargetArtifactId = snapshot.draftTargetArtifactId;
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
  const snapshot = { id: currentProject.id, title: els.documentTitle.value, text: els.documentText.value, draftTargetArtifactId: currentProject.draftTargetArtifactId || null };
  await window.studio.saveArtifact(snapshot);
  if (currentProject?.id === snapshot.id) {
    currentProject.artifactTitle = snapshot.title;
    currentProject.artifactText = snapshot.text;
    currentProject.draftTargetArtifactId = snapshot.draftTargetArtifactId;
  }
}
$("#saveDocumentButton").addEventListener("click", () => saveArtifact(true));
els.documentText.addEventListener("input", () => saveArtifact(false));
els.documentTitle.addEventListener("input", () => saveArtifact(false));

$("#openDraftButton").addEventListener("click", () => els.draftDialog.showModal());
els.clearDraftRevisionButton.addEventListener("click", () => {
  if (!currentProject?.draftTargetArtifactId) return;
  currentProject.draftTargetArtifactId = null;
  syncDraftRevisionUi();
  saveArtifact(true);
});
$("#closeDraftButton").addEventListener("click", async () => {
  try { await flushArtifact(); els.draftDialog.close(); }
  catch (error) { showToast(`Черновик не сохранён: ${error.message}`); }
});
$("#approveDraftButton").addEventListener("click", async () => {
  if (!currentProject) return;
  const projectId = currentProject.id;
  const title = els.documentTitle.value.trim() || "Рабочий документ";
  if (!els.documentText.value.trim()) return showToast("Сначала добавь текст в черновик.");
  const target = (currentProject.artifacts || []).find((artifact) => artifact.id === currentProject.draftTargetArtifactId);
  const nextVersion = target ? (target.versions || []).reduce((max, version) => Math.max(max, Number(version.version) || 0), 0) + 1 : null;
  const confirmation = target
    ? `Утвердить «${title}» как версию ${nextVersion} артефакта «${target.title}»? Все ранее утверждённые версии останутся неизменными.`
    : `Утвердить «${title}» как неизменяемый новый артефакт? Изменения потребуют отдельного нового утверждения.`;
  if (!window.confirm(confirmation)) return;
  try {
    await flushArtifact();
    const result = await window.studio.approveArtifact(projectId);
    const refreshed = await window.studio.loadProject(projectId);
    if (currentProject?.id === projectId) {
      currentProject = refreshed;
      els.documentTitle.value = currentProject.artifactTitle || "Рабочий документ";
      els.documentText.value = currentProject.artifactText || "";
      syncDraftRevisionUi();
      renderArtifacts(currentProject);
    }
    els.draftDialog.close();
    const latest = approvedVersion(result.artifact);
    showToast(`Утверждена версия ${latest?.version || 1} артефакта «${latest?.title || result.artifact.title}». Предыдущие снимки сохранены отдельно.`);
  } catch (error) { showToast(error.message); }
});
$("#closeArtifactReadButton").addEventListener("click", () => els.artifactReadDialog.close());
$("#createArtifactRevisionButton").addEventListener("click", async () => {
  if (!currentProject || !currentReadArtifactId) return;
  const artifact = (currentProject.artifacts || []).find((entry) => entry.id === currentReadArtifactId);
  const version = approvedVersion(artifact);
  if (!artifact || !version) return showToast("Утверждённая версия артефакта не найдена.");
  if (els.documentText.value.trim() && !window.confirm("Заменить текущий черновик копией этого утверждённого артефакта? Его исходная версия не изменится.")) return;
  const previous = { title: els.documentTitle.value, text: els.documentText.value, targetId: currentProject.draftTargetArtifactId || null };
  currentProject.draftTargetArtifactId = artifact.id;
  els.documentTitle.value = version.title || artifact.title || "Рабочий документ";
  els.documentText.value = version.text || "";
  syncDraftRevisionUi();
  try {
    await flushArtifact();
    els.artifactReadDialog.close();
    els.draftDialog.showModal();
  } catch (error) {
    currentProject.draftTargetArtifactId = previous.targetId;
    els.documentTitle.value = previous.title;
    els.documentText.value = previous.text;
    syncDraftRevisionUi();
    showToast(`Редакция не создана: ${error.message}`);
  }
});

const MAX_ATTACHMENTS = 3;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_DOCUMENT_BYTES = 15 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const DOCUMENT_EXTENSIONS = new Set([".pdf", ".docx", ".md", ".txt", ".csv", ".xlsx"]);

function renderAttachmentPreview() {
  els.attachmentPreview.replaceChildren();
  els.attachmentPreview.classList.toggle("hidden", pendingAttachments.length === 0);
  pendingAttachments.forEach((attachment, index) => {
    const item = document.createElement("div");
    item.className = "attachment-chip";
    if (attachment.kind === "document") {
      const icon = document.createElement("span");
      icon.className = "attachment-file-icon";
      icon.textContent = (attachment.name.match(/\.([^.]+)$/)?.[1] || "FILE").slice(0, 5).toUpperCase();
      item.appendChild(icon);
    } else {
      const image = document.createElement("img");
      image.src = attachment.dataUrl;
      image.alt = "";
      item.appendChild(image);
    }
    const name = document.createElement("span");
    name.textContent = `${attachment.name} · ${formatFileSize(attachment.sizeBytes)}`;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "×";
    remove.setAttribute("aria-label", `Удалить ${attachment.name}`);
    remove.addEventListener("click", () => {
      pendingAttachments.splice(index, 1);
      renderAttachmentPreview();
    });
    item.append(name, remove);
    els.attachmentPreview.appendChild(item);
  });
}

function totalPendingBytes() { return pendingAttachments.reduce((sum, attachment) => sum + (Number(attachment.sizeBytes) || 0), 0); }

function readAsAttachment(file, kind) {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => {
      pendingAttachments.push({ kind, name: file.name || (kind === "image" ? "image" : "document"), mimeType: file.type || "application/octet-stream", dataUrl: String(reader.result), sizeBytes: file.size });
      renderAttachmentPreview();
      resolve();
    };
    reader.onerror = () => { showToast(`Не удалось прочитать «${file.name || "файл"}».`); resolve(); };
    reader.readAsDataURL(file);
  });
}

function addImageFile(file) {
  if (!file || !["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
    showToast("Поддерживаются изображения PNG, JPEG и WebP.");
    return Promise.resolve();
  }
  if (file.size > MAX_IMAGE_BYTES) {
    showToast("Изображение больше 5 МБ — уменьши его и попробуй снова.");
    return Promise.resolve();
  }
  if (pendingAttachments.length >= MAX_ATTACHMENTS) {
    showToast("Можно добавить не более трёх вложений к одному сообщению.");
    return Promise.resolve();
  }
  if (totalPendingBytes() + file.size > MAX_TOTAL_ATTACHMENT_BYTES) {
    showToast("Суммарный размер вложений не должен превышать 20 МБ.");
    return Promise.resolve();
  }
  return readAsAttachment(file, "image");
}

function addDocumentFile(file) {
  if (!file) return Promise.resolve();
  const extension = `.${String(file.name || "").split(".").at(-1).toLowerCase()}`;
  if (!DOCUMENT_EXTENSIONS.has(extension)) {
    showToast("Для документов доступны PDF, DOCX, MD, TXT, CSV и XLSX.");
    return Promise.resolve();
  }
  if (file.size > MAX_DOCUMENT_BYTES) {
    showToast("Документ больше 15 МБ; уменьши файл или раздели его на части.");
    return Promise.resolve();
  }
  if (pendingAttachments.length >= MAX_ATTACHMENTS) {
    showToast("Можно добавить не более трёх вложений к одному сообщению.");
    return Promise.resolve();
  }
  if (totalPendingBytes() + file.size > MAX_TOTAL_ATTACHMENT_BYTES) {
    showToast("Суммарный размер вложений не должен превышать 20 МБ.");
    return Promise.resolve();
  }
  return readAsAttachment(file, "document");
}

async function addAnyFile(file) {
  if (String(file?.type || "").startsWith("image/")) return addImageFile(file);
  return addDocumentFile(file);
}

els.attachmentMenuButton.addEventListener("click", () => {
  const open = els.attachmentMenu.classList.toggle("hidden") === false;
  els.attachmentMenuButton.setAttribute("aria-expanded", String(open));
});
$("#chooseImagesButton").addEventListener("click", () => { els.attachmentMenu.classList.add("hidden"); els.attachmentMenuButton.setAttribute("aria-expanded", "false"); els.imageInput.click(); });
$("#chooseDocumentsButton").addEventListener("click", () => { els.attachmentMenu.classList.add("hidden"); els.attachmentMenuButton.setAttribute("aria-expanded", "false"); els.documentInput.click(); });
els.imageInput.addEventListener("change", async () => {
  for (const file of Array.from(els.imageInput.files || [])) await addImageFile(file);
  els.imageInput.value = "";
});
els.documentInput.addEventListener("change", async () => {
  for (const file of Array.from(els.documentInput.files || [])) await addDocumentFile(file);
  els.documentInput.value = "";
});
els.chatInput.addEventListener("paste", async (event) => {
  const files = Array.from(event.clipboardData?.items || [])
    .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
    .map((item) => item.getAsFile()).filter(Boolean);
  if (!files.length) return;
  event.preventDefault();
  for (const file of files) await addImageFile(file);
});
els.messageList.addEventListener("dragover", (event) => { if (event.dataTransfer?.types.includes("Files")) event.preventDefault(); });
els.messageList.addEventListener("drop", async (event) => {
  const files = Array.from(event.dataTransfer?.files || []);
  if (!files.length) return;
  event.preventDefault();
  for (const file of files) await addAnyFile(file);
});

function typingIndicator() {
  const node = document.createElement("div");
  node.className = "typing-indicator";
  node.innerHTML = "Жду ответ модели (иногда до 2 минут); проект сохраняется <span>•••</span>";
  els.messageList.appendChild(node);
  els.messageList.scrollTop = els.messageList.scrollHeight;
  return node;
}

async function submitChat(event) {
  event.preventDefault();
  if (!currentProject) return openNewProject();
  const projectId = currentProject.id;
  const text = els.chatInput.value.trim();
  const attachments = [...pendingAttachments];
  try { await flushArtifact(); } catch (error) { showToast(`Черновик не сохранён: ${error.message}`); return; }
  if (currentProject?.id !== projectId) return;
  if (!text && attachments.length === 0) return;
  if (!appState.settings.hasApiKey || !appState.settings.model) {
    $("#settingsButton").click();
    showToast("Сначала настрой подключение к модели.");
    return;
  }
  if (!consentedProjects.has(projectId)) {
    const agreed = window.confirm(`Сообщения и выбранные фрагменты архива, извлечённые выдержки из прикреплённых документов и приложенные изображения будут отправлены провайдеру ${appState.settings.model}. Оригиналы документов хранятся локально зашифрованными. Ты разрешаешь сетевой запрос?`);
    if (!agreed) return;
    consentedProjects.add(projectId);
  }
  els.chatInput.value = "";
  pendingAttachments = [];
  renderAttachmentPreview();
  const messageId = `m_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
  addMessage("user", text || "Пожалуйста, изучи приложенные материалы.", "", attachments, null, null, { id: messageId, status: "sending" });
  els.sendButton.disabled = true;
  const indicator = typingIndicator();
  try {
    const result = await window.studio.sendMessage({ projectId, messageId, text, attachments });
    indicator.remove();
    if (result.checkpointUpdated) showToast("Рабочий отрезок заархивирован, контекст продолжен из контрольной точки.");
    const refreshedProject = await window.studio.loadProject(projectId);
    if (currentProject?.id === projectId) {
      currentProject = refreshedProject;
      renderHistory(currentProject);
      els.checkpointText.textContent = currentProject.checkpoint || "Контрольная точка появится перед достижением заданного бюджета контекста.";
      els.checkpointText.classList.toggle("empty", !currentProject.checkpoint);
      els.archiveCount.textContent = String(currentProject.archives.length);
    }
    appState = await window.studio.getState();
    renderProjects();
  } catch (error) {
    indicator.remove();
    try {
      const refreshedProject = await window.studio.loadProject(projectId);
      if (currentProject?.id === projectId) {
        currentProject = refreshedProject;
        renderHistory(currentProject);
      }
    } catch {
      if (currentProject?.id === projectId) addMessage("error", error.message, "Не удалось восстановить локальную историю. Проверь состояние проекта.");
    }
    showToast(error.message);
  } finally {
    els.sendButton.disabled = false;
    if (currentProject?.id === projectId) {
      els.chatInput.focus();
      els.messageList.scrollTop = els.messageList.scrollHeight;
    }
  }
}

async function retryFailedMessage(messageId) {
  if (!currentProject || els.sendButton.disabled) return;
  const projectId = currentProject.id;
  els.sendButton.disabled = true;
  const indicator = typingIndicator();
  try {
    await window.studio.retryMessage({ projectId, messageId });
    indicator.remove();
    const refreshedProject = await window.studio.loadProject(projectId);
    if (currentProject?.id === projectId) {
      currentProject = refreshedProject;
      renderHistory(currentProject);
      els.checkpointText.textContent = currentProject.checkpoint || "Контрольная точка появится перед достижением заданного бюджета контекста.";
      els.checkpointText.classList.toggle("empty", !currentProject.checkpoint);
      els.archiveCount.textContent = String(currentProject.archives.length);
    }
    appState = await window.studio.getState();
    renderProjects();
    showToast("Повтор выполнен; ответ и исходное сообщение сохранены в проекте.");
  } catch (error) {
    indicator.remove();
    try {
      const refreshedProject = await window.studio.loadProject(projectId);
      if (currentProject?.id === projectId) {
        currentProject = refreshedProject;
        renderHistory(currentProject);
      }
    } catch { /* Keep the current view if the project could not be reloaded. */ }
    showToast(error.message);
  } finally {
    els.sendButton.disabled = false;
    if (currentProject?.id === projectId) els.messageList.scrollTop = els.messageList.scrollHeight;
  }
}
els.chatForm.addEventListener("submit", submitChat);
els.chatInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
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
    pre.textContent = (archive.messages || []).map((message) => {
      const files = (message.attachments || []).filter((attachment) => attachment.kind === "document").map((attachment) => attachment.name);
      const fileLabel = files.length ? `\n[Архивные документы: ${files.join(", ")}]` : "";
      return `${message.role}: ${message.content}${fileLabel}`;
    }).join("\n\n");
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
