const test = require("node:test");
const assert = require("node:assert/strict");
const {
  sanitizeAttachments,
  toApiMessages,
  documentRefsForMessages,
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

test("document attachments send only bounded relevant text excerpts with filename and locator", () => {
  const messages = toApiMessages([{
    role: "user",
    content: "What is the approved project budget?",
    attachments: [{
      id: "document-1",
      kind: "document",
      name: "Budget.md",
      units: [
        { locator: "page 1", text: "Unrelated background about the project history." },
        { locator: "page 8", text: "The approved project budget is 420 euros." }
      ]
    }]
  }]);
  assert.equal(messages[0].content[0].text, "What is the approved project budget?");
  assert.match(messages[0].content[1].text, /Budget\.md · page 8/);
  assert.match(messages[0].content[1].text, /420 euros/);
  assert.doesNotMatch(messages[0].content[1].text, /Unrelated background/);
  assert.match(messages[0].content[1].text, /не полный текст файла/);
});

test("broad document requests fall back to an initial excerpt instead of silently sending no file text", () => {
  const messages = toApiMessages([{
    role: "user",
    content: "Изучи этот файл",
    attachments: [{ kind: "document", name: "Notes.txt", units: [{ locator: "paragraphs 1-2", text: "Important opening notes." }] }]
  }]);
  assert.match(messages[0].content[1].text, /Notes\.txt · paragraphs 1-2/);
  assert.match(messages[0].content[1].text, /Important opening notes/);
});

test("document provenance points to the same excerpts actually sent for earlier attached messages", () => {
  const history = [
    {
      id: "turn_old_0001",
      role: "user",
      content: "What was the launch date?",
      attachments: [{
        id: "document-old",
        kind: "document",
        name: "Timeline.md",
        units: [
          { locator: "page 1", text: "The launch date was April 12." },
          { locator: "page 9", text: "Unrelated details about staffing." }
        ]
      }]
    },
    { role: "assistant", content: "It was April 12." },
    { id: "turn_new_0001", role: "user", content: "Please summarize the current status." }
  ];
  const payload = toApiMessages(history);
  const refs = documentRefsForMessages(history);
  assert.deepEqual(refs, [{ messageId: "turn_old_0001", sourceId: "document-old", name: "Timeline.md", locator: "page 1" }]);
  assert.match(payload[0].content[1].text, /Timeline\.md · page 1/);
  assert.doesNotMatch(payload[0].content[1].text, /page 9/);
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
