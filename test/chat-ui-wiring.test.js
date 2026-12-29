const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const html = fs.readFileSync(path.join(root, "src/ui/index.html"), "utf8");
const renderer = fs.readFileSync(path.join(root, "src/ui/renderer.js"), "utf8");
const main = fs.readFileSync(path.join(root, "src/main.js"), "utf8");
const preload = fs.readFileSync(path.join(root, "src/preload.js"), "utf8");
const styles = fs.readFileSync(path.join(root, "src/ui/styles.css"), "utf8");

test("UI exposes independent context and response token limits", () => {
  assert.match(html, /id="contextBudget"/);
  assert.match(html, /id="maxOutputTokens"/);
  assert.match(renderer, /maxOutputTokens: Number\(\$\("#maxOutputTokens"\)\.value\)/);
});

test("main stylesheet is linked and contains the base application layout", () => {
  assert.match(html, /<link rel="stylesheet" href="styles\.css"/);
  for (const selector of [".app-shell", ".sidebar", ".main-area", ".workspace", ".composer"]) {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    assert.match(styles, new RegExp(`${escaped}\\s*\\{`), `missing base style for ${selector}`);
  }
});

test("chat supports image and document attachments through the plus menu and file drop", () => {
  assert.match(html, /id="attachmentMenuButton"/);
  assert.match(html, /id="chooseImagesButton"/);
  assert.match(html, /id="chooseDocumentsButton"/);
  assert.match(html, /id="imageInput"[^>]*accept="image\/png,image\/jpeg,image\/webp"/);
  assert.match(html, /id="documentInput"[^>]*accept="\.pdf,\.docx,\.md,\.txt,\.csv,\.xlsx"/);
  assert.match(renderer, /addEventListener\("paste"/);
  assert.match(renderer, /addEventListener\("drop"/);
  assert.match(renderer, /извлечённые выдержки из прикреплённых документов/);
  assert.match(main, /toApiMessages\(messages\)/);
});

test("documents are attached to chat history, originals are encrypted locally, and text excerpts are bounded", () => {
  assert.match(main, /async function prepareChatAttachments/);
  assert.match(main, /kind: "document"/);
  assert.match(main, /chatAttachmentStoragePath\(projectId, parsed\.id\)/);
  assert.match(main, /safeStorage\.encryptString\(data\.toString\("base64"\)\)/);
  assert.match(main, /extractedRemaining = 60_000/);
  assert.match(main, /chat-attachments/);
  assert.match(main, /retrievedProjectSources: sourceRefs/);
  assert.match(main, /projectContext\(project, userText\) \+ archive\.text/);
  assert.doesNotMatch(main, /projectSourceContext\(project/, "legacy project sources must not be active context");
  assert.match(renderer, /Использованы файлы:/);
});

test("only approved artifacts are listed and opened read-only; autosaved legacy text remains a draft", () => {
  assert.match(html, /id="artifactList"/);
  assert.match(html, /id="draftDialog"/);
  assert.match(html, /id="approveDraftButton"/);
  assert.match(html, /id="artifactReadDialog"/);
  assert.match(html, /id="artifactReadText" class="artifact-read-text"/);
  assert.match(html, /id="createArtifactRevisionButton"/);
  assert.match(html, /id="draftRevisionNote"/);
  assert.match(renderer, /approveArtifact\(projectId\)/);
  assert.match(renderer, /createArtifactRevisionButton/);
  assert.match(renderer, /draftTargetArtifactId/);
  assert.match(html, /УТВЕРЖДЁННЫЙ АРТЕФАКТ · ТОЛЬКО ЧТЕНИЕ/);
  assert.match(preload, /approveArtifact:.*project:approve-artifact/);
  assert.match(main, /ipcMain\.handle\("project:approve-artifact"/);
  assert.match(main, /normalizeProjectArtifacts\(project\)/);
  assert.match(main, /CURRENT APPROVED ARTIFACT/);
  assert.match(main, /APPROVED ARTIFACT INDEX/);
  assert.match(main, /RELEVANT OTHER APPROVED ARTIFACT EXCERPTS/);
  assert.match(main, /rankProjectSources\(otherArtifacts, query, 3, 6000\)/);
  assert.match(main, /UNAPPROVED WORKING DRAFT/);
  assert.match(main, /createApprovedArtifact\(project\)/);
  assert.match(main, /draftTargetArtifactId/);
  assert.match(styles, /\.artifact-read-text/);
  assert.match(styles, /\.artifact-list/);
});

test("assistant provenance identifies the document extracts used for the answer", () => {
  assert.match(main, /retrievedProjectSources: sourceRefs/);
  assert.match(main, /documentRefsForMessages\(active\)/);
  assert.match(renderer, /entry\.retrievedProjectSources \|\| \[\]/);
  assert.match(renderer, /source\.name.*source\.locator/);
  assert.doesNotMatch(renderer, /openProjectSource|renderProjectSources/);
  assert.doesNotMatch(html, /projectSourceList/);
});

test("assistant responses show the archive segments actually used for retrieval", () => {
  assert.match(main, /retrievedArchiveIds: archiveIds/);
  assert.match(renderer, /entry\.retrievedArchiveIds \|\| \[\]/);
  assert.match(renderer, /Использованы архивы:/);
});

test("every message gets a copy action and provider finish reason is retained", () => {
  assert.match(renderer, /Копировать текст/);
  assert.match(preload, /copyText:.*clipboard:write/);
  assert.match(main, /finishReason: result\.finishReason/);
});

test("failed chat turns persist their delivery error and retry the original message by ID", () => {
  assert.match(main, /message\.deliveryStatus = "failed"/);
  assert.match(main, /message\.deliveryError = savedErrorText\(error\)/);
  assert.match(main, /ipcMain\.handle\("chat:retry"/);
  assert.match(preload, /retryMessage:.*chat:retry/);
  assert.match(renderer, /Повторить это сообщение/);
  assert.match(renderer, /retryMessage\(\{ projectId, messageId \}\)/);
  assert.match(renderer, /renderHistory\(currentProject\)/);
});

test("late send responses do not replace the project selected while the model was responding", () => {
  const submit = renderer.slice(renderer.indexOf("async function submitChat"), renderer.indexOf("async function retryFailedMessage"));
  assert.match(submit, /const projectId = currentProject\.id/);
  assert.match(submit, /const refreshedProject = await window\.studio\.loadProject\(projectId\);\s*if \(currentProject\?\.id === projectId\) \{\s*currentProject = refreshedProject;\s*renderHistory\(currentProject\);/);
  assert.match(submit, /catch \(error\) \{[\s\S]*?const refreshedProject = await window\.studio\.loadProject\(projectId\);\s*if \(currentProject\?\.id === projectId\) \{\s*currentProject = refreshedProject;/);
});

test("late retry responses do not replace the project selected while retry was running", () => {
  const retry = renderer.slice(renderer.indexOf("async function retryFailedMessage"), renderer.indexOf('els.chatForm.addEventListener'));
  assert.match(retry, /const projectId = currentProject\.id/);
  assert.match(retry, /const refreshedProject = await window\.studio\.loadProject\(projectId\);\s*if \(currentProject\?\.id === projectId\) \{\s*currentProject = refreshedProject;\s*renderHistory\(currentProject\);/);
  assert.match(retry, /catch \(error\) \{[\s\S]*?const refreshedProject = await window\.studio\.loadProject\(projectId\);\s*if \(currentProject\?\.id === projectId\) \{\s*currentProject = refreshedProject;/);
});

test("a message that triggers a checkpoint is appended only after the current active messages are archived", () => {
  const checkpoint = main.slice(main.indexOf("async function createCheckpoint"), main.indexOf("function checkpointDue"));
  const send = main.slice(main.indexOf("async function sendMessage"), main.indexOf("async function retryMessage"));
  assert.match(checkpoint, /messages: messagesForCheckpoint\(project\.activeMessages, carryForwardMessageId\)/);
  assert.match(send, /if \(checkpointDue\(project, cleanText, attachments\)\)\s*\{\s*try \{\s*archivedId = await createCheckpoint\(project\);[\s\S]*?\}\s*\}\s*\n\s*project\.activeMessages\.push\(userMessage\)/);
});

test("archiveContext forwards matched excerpts into the model system prompt", () => {
  const archiveContext = main.slice(main.indexOf("function archiveContext"), main.indexOf("function projectSourceContext"));
  const buildMessages = main.slice(main.indexOf("function buildMessages"), main.indexOf("async function callModel"));
  assert.match(archiveContext, /selectArchiveMessages\(segment\.messages, segment\.matches, 12, 5000\)/);
  assert.match(archiveContext, /RELEVANT PROJECT ARCHIVE EXCERPTS[\s\S]*?\$\{text\}/);
  assert.match(buildMessages, /const system = projectContext\(project, userText\) \+ archive\.text/);
});

test("HTTP 503 remains visible as a temporary service failure, not a key diagnosis", () => {
  assert.match(main, /response\.status === 503/);
  assert.match(main, /временно недоступна \(HTTP 503\)/);
  assert.match(main, /Сообщение и вложения сохранены/);
});

test("checkpoint generation gives Gemini Helium a larger concise-output budget and rejects truncation", () => {
  assert.match(main, /payload\.reasoning_effort = options\.reasoningEffort/);
  assert.match(main, /callModel\(checkpointPrompt, 2048, \{ reasoningEffort: "minimal" \}\)/);
  assert.match(main, /Модель оборвала контрольную точку по лимиту генерации/);
});

test("checkpoint threshold uses provider usage and retry repeats the checkpoint check", () => {
  assert.match(main, /project\.lastUsage\s*\n\s*\);/);
  assert.match(main, /if \(checkpointDue\(project, userMessage\.content, userMessage\.attachments \|\| \[\], userMessage\.id\)\)/);
  assert.match(main, /project\.lastUsage = null/);
});

test("retry checkpoint excludes the message being retried and keeps it active once", () => {
  assert.match(main, /async function createCheckpoint\(project, carryForwardMessageId = null\)/);
  assert.match(main, /messages: messagesForCheckpoint\(project\.activeMessages, carryForwardMessageId\)/);
  assert.match(main, /project\.activeMessages = carryForwardMessage \? \[carryForwardMessage\] : \[\]/);
  assert.match(main, /createCheckpoint\(project, userMessage\.id\)/);
});

test("checkpoint card wraps long unbroken text instead of requiring horizontal scrolling", () => {
  assert.match(styles, /\.checkpoint-card\{[^}]*overflow-wrap:anywhere[^}]*word-break:break-word/);
});

test("application version is exposed and visible in the sidebar", () => {
  assert.match(main, /version: app\.getVersion\(\)/);
  assert.match(html, /id="appVersion"/);
  assert.match(html, /Developer: Serhii Stepanov/);
  assert.match(renderer, /Версия \$\{appState\?\.version/);
});

test("Enter sends, Shift+Enter inserts a newline, and Windows input-language help is visible", () => {
  assert.match(renderer, /event\.key === "Enter" && !event\.shiftKey && !event\.isComposing/);
  assert.match(html, /Enter — отправить · Shift\+Enter — новая строка/);
  assert.match(html, /Win\+Пробел/);
  assert.match(html, /Язык и регион/);
});
