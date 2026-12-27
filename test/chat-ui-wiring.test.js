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

test("chat supports image selection and clipboard paste with explicit provider consent", () => {
  assert.match(html, /id="attachImageButton"/);
  assert.match(html, /id="imageInput"[^>]*accept="image\/png,image\/jpeg,image\/webp"/);
  assert.match(renderer, /addEventListener\("paste"/);
  assert.match(renderer, /приложенные изображения будут отправлены провайдеру/);
  assert.match(main, /toApiMessages\(messages\)/);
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
  assert.match(renderer, /Версия \$\{appState\?\.version/);
});

test("Enter sends, Shift+Enter inserts a newline, and Windows input-language help is visible", () => {
  assert.match(renderer, /event\.key === "Enter" && !event\.shiftKey && !event\.isComposing/);
  assert.match(html, /Enter — отправить · Shift\+Enter — новая строка/);
  assert.match(html, /Win\+Пробел/);
  assert.match(html, /Язык и регион/);
});
