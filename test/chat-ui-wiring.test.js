const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const html = fs.readFileSync(path.join(root, "src/ui/index.html"), "utf8");
const renderer = fs.readFileSync(path.join(root, "src/ui/renderer.js"), "utf8");
const main = fs.readFileSync(path.join(root, "src/main.js"), "utf8");
const preload = fs.readFileSync(path.join(root, "src/preload.js"), "utf8");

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

test("Enter sends, Shift+Enter inserts a newline, and Windows input-language help is visible", () => {
  assert.match(renderer, /event\.key === "Enter" && !event\.shiftKey && !event\.isComposing/);
  assert.match(html, /Enter — отправить · Shift\+Enter — новая строка/);
  assert.match(html, /Win\+Пробел/);
  assert.match(html, /Язык и регион/);
});
