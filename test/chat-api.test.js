const test = require("node:test");
const assert = require("node:assert/strict");
const {
  sanitizeAttachments,
  toApiMessages,
  extractCompletion,
  connectionErrorMessage,
  MAX_IMAGE_BYTES
} = require("../src/chat-api");

const tinyPng = `data:image/png;base64,${Buffer.from("png-test").toString("base64")}`;

test("validates and normalizes supported image attachments", () => {
  const [image] = sanitizeAttachments([{ name: "../screen.png", dataUrl: tinyPng }]);
  assert.equal(image.name, "screen.png");
  assert.equal(image.mimeType, "image/png");
  assert.equal(image.dataUrl, tinyPng);
});

test("rejects unsupported image types, oversized files and too many attachments", () => {
  assert.throws(() => sanitizeAttachments([{ name: "bad.svg", dataUrl: "data:image/svg+xml;base64,PHN2Zy8+" }]), /PNG, JPEG и WebP/);
  const tooLarge = `data:image/png;base64,${Buffer.alloc(MAX_IMAGE_BYTES + 1).toString("base64")}`;
  assert.throws(() => sanitizeAttachments([{ name: "large.png", dataUrl: tooLarge }]), /5 МБ/);
  assert.throws(() => sanitizeAttachments(Array(4).fill({ name: "x.png", dataUrl: tinyPng })), /не более 3/);
});

test("converts image-bearing user messages to OpenAI-compatible multimodal parts", () => {
  const messages = toApiMessages([
    { role: "system", content: "Keep context." },
    { role: "user", content: "Read this", attachments: [{ dataUrl: tinyPng }] }
  ]);
  assert.deepEqual(messages[0], { role: "system", content: "Keep context." });
  assert.deepEqual(messages[1].content, [
    { type: "text", text: "Read this" },
    { type: "image_url", image_url: { url: tinyPng } }
  ]);
});

test("extracts assistant content, usage and finish reason without discarding truncation metadata", () => {
  const completion = extractCompletion({
    choices: [{ message: { content: "Partial response" }, finish_reason: "length" }],
    usage: { prompt_tokens: 120, completion_tokens: 900, total_tokens: 1020 }
  });
  assert.equal(completion.content, "Partial response");
  assert.equal(completion.finishReason, "length");
  assert.equal(completion.usage.total_tokens, 1020);
});

test("extracts text from Gemini-compatible alternative response content shapes", () => {
  const completion = extractCompletion({
    choices: [{ message: { content: [{ text: "Gemini ", content: "ignored" }, { content: "reply" }] }, finish_reason: "stop" }]
  });
  assert.equal(completion.content, "Gemini reply");
  assert.equal(completion.finishReason, "stop");
});

test("explains an empty completion stopped by the generation length limit", () => {
  assert.throws(() => extractCompletion({
    choices: [{ message: { role: "assistant" }, finish_reason: "length" }],
    usage: { prompt_tokens: 9255, completion_tokens: 0, total_tokens: 10361 }
  }), /лимит генерации.*finish_reason=length.*не ошибка API-ключа/);
});

test("explains request timeout separately from invalid credentials or connection errors", () => {
  const timeout = connectionErrorMessage({ name: "TimeoutError", message: "The operation was aborted due to timeout" }, 120000);
  assert.match(timeout, /120 секунд/);
  assert.match(timeout, /не обязательно ошибка API-ключа/);
  assert.match(connectionErrorMessage(new Error("offline"), 120000), /offline/);
});
