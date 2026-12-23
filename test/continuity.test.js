const test = require("node:test");
const assert = require("node:assert/strict");
const { estimateTokens, shouldCheckpoint, rankArchive } = require("../src/continuity");

test("estimates non-zero token usage from project messages", () => {
  assert.ok(estimateTokens([{ role: "user", content: "Продолжаем работу над первой главой книги." }]) > 0);
});

test("checkpoints before the configured context budget is exceeded", () => {
  const messages = [
    { role: "user", content: "x".repeat(90) },
    { role: "assistant", content: "y".repeat(90) },
    { role: "user", content: "z".repeat(90) },
    { role: "assistant", content: "w".repeat(90) }
  ];
  assert.equal(shouldCheckpoint(messages, "next", 100, 0.5), true);
  assert.equal(shouldCheckpoint([{ role: "user", content: "short" }], "next", 100, 0.5), false);
});

test("reserves context budget for attached images", () => {
  const textOnly = estimateTokens([{ role: "user", content: "Look at this" }]);
  const withImage = estimateTokens([{ role: "user", content: "Look at this", attachments: [{ dataUrl: "data:image/png;base64,..." }] }]);
  assert.ok(withImage >= textOnly + 1024);
});

test("retrieves a relevant archived segment and skips unrelated ones", () => {
  const segments = [
    { id: "book", messages: [{ role: "user", content: "The author approved the ending of chapter three." }] },
    { id: "weather", messages: [{ role: "user", content: "The sea temperature in Nice was 18 degrees." }] }
  ];
  const result = rankArchive(segments, "approved ending chapter three", 2);
  assert.equal(result[0].id, "book");
});
