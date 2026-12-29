const test = require("node:test");
const assert = require("node:assert/strict");
const { estimateTokens, shouldCheckpoint, rankArchive, selectArchiveMessages, rankProjectSources } = require("../src/continuity");
const { messagesForCheckpoint } = require("../src/chat-state");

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

test("uses provider-reported usage so checkpoint is not delayed by the local text estimate", () => {
  const messages = [
    { role: "system", content: "project instructions" },
    { role: "user", content: "question" },
    { role: "assistant", content: "answer" },
    { role: "user", content: "follow-up" }
  ];
  assert.equal(shouldCheckpoint(messages, "next", 4000, 0.65, {
    prompt_tokens: 2400,
    completion_tokens: 300
  }), true);
  assert.equal(shouldCheckpoint(messages, "next", 4000, 0.65, {
    prompt_tokens: 1000,
    completion_tokens: 200
  }), false);
});

test("reserves context budget for attached images", () => {
  const textOnly = estimateTokens([{ role: "user", content: "Look at this" }]);
  const withImage = estimateTokens([{ role: "user", content: "Look at this", attachments: [{ dataUrl: "data:image/png;base64,..." }] }]);
  assert.ok(withImage >= textOnly + 1024);
});

test("reserves context budget for bounded document excerpts", () => {
  const textOnly = estimateTokens([{ role: "user", content: "Read this" }]);
  const withDocument = estimateTokens([{ role: "user", content: "Read this", attachments: [{ kind: "document", unitCount: 1 }] }]);
  assert.ok(withDocument >= textOnly + 2000);
});

test("checkpoint estimate ignores full local document units beyond the bounded API excerpt", () => {
  const largeDocument = "project detail ".repeat(3600);
  const previousMessages = [
    { role: "system", content: "Project instructions." },
    { role: "user", content: "Read this document", attachments: [{
      kind: "document",
      units: [{ locator: "pages 1-60", text: largeDocument }]
    }] }
  ];

  assert.ok(largeDocument.length > 50_000);
  assert.ok(estimateTokens(previousMessages) < 3_000);
  assert.equal(shouldCheckpoint(previousMessages, "One short follow-up", 16_000, 0.65), false);
});

test("retrieves a relevant archived segment and skips unrelated ones", () => {
  const segments = [
    { id: "book", messages: [{ role: "user", content: "The author approved the ending of chapter three." }] },
    { id: "weather", messages: [{ role: "user", content: "The sea temperature in Nice was 18 degrees." }] }
  ];
  const result = rankArchive(segments, "approved ending chapter three", 2);
  assert.equal(result[0].id, "book");
});

test("archive retrieval selects the matched passage instead of an unrelated segment tail", () => {
  const messages = [
    { role: "user", content: "The author approved the ending of chapter three." },
    { role: "assistant", content: "The approved ending is the quiet return home." },
    ...Array.from({ length: 14 }, (_, index) => ({ role: index % 2 ? "assistant" : "user", content: `Unrelated later discussion ${index} about weather and lunch.` }))
  ];
  const ranked = rankArchive([{ id: "long-project", messages }], "approved ending chapter three", 2);
  assert.equal(ranked[0].id, "long-project");
  const excerpt = selectArchiveMessages(ranked[0].messages, ranked[0].matches, 12, 5000);
  const excerptText = excerpt.map(({ message }) => message.content).join("\n");
  assert.match(excerptText, /approved the ending of chapter three/);
  assert.match(excerptText, /quiet return home/);
  assert.doesNotMatch(excerptText, /Unrelated later discussion 13/);
});

test("archive retrieval keeps an anchor at the beginning of a long message in the model excerpt", () => {
  const marker = "EARLY_ARCHIVE_ANCHOR_7F3A";
  const content = `${marker} author-approved decision. ${"later discussion filler ".repeat(500)}`;
  const ranked = rankArchive([{ id: "long-segment", messages: [{ role: "user", content }] }], marker, 2);
  const excerpt = selectArchiveMessages(ranked[0].messages, ranked[0].matches, 12, 5000);
  const promptExcerpt = excerpt.map(({ message }) => message.content).join("\n");
  assert.match(promptExcerpt, new RegExp(marker));
  assert.ok(promptExcerpt.length <= 5000);
});

test("archive retrieval extracts a matched passage beyond the first 5000 characters", () => {
  const marker = "LATE_ARCHIVE_ANCHOR_9B2C";
  const content = `${"unrelated opening material ".repeat(350)} ${marker} this is the sought decision. ${"unrelated tail material ".repeat(350)}`;
  const ranked = rankArchive([{ id: "long-segment", messages: [{ role: "user", content }] }], marker, 2);
  const excerpt = selectArchiveMessages(ranked[0].messages, ranked[0].matches, 12, 5000);
  const promptExcerpt = excerpt.map(({ message }) => message.content).join("\n");
  assert.match(promptExcerpt, new RegExp(marker));
  assert.match(promptExcerpt, /sought decision/);
  assert.ok(promptExcerpt.length <= 5000);
});

test("archive retrieval keeps a middle anchor more than 5000 characters from both ends", () => {
  const marker = "MIDDLE_ARCHIVE_ANCHOR_4D8E";
  const prefix = "opening material without the query term. ".repeat(180);
  const suffix = "closing material without the query term. ".repeat(180);
  const content = `${prefix}${marker} this is the exact middle decision. ${suffix}`;
  const markerOffset = content.indexOf(marker);
  assert.ok(markerOffset > 5000);
  assert.ok(content.length - markerOffset > 5000);

  const ranked = rankArchive([{ id: "middle-anchor", messages: [{ role: "user", content }] }], marker, 2);
  const excerpt = selectArchiveMessages(ranked[0].messages, ranked[0].matches, 12, 5000);
  const promptExcerpt = excerpt.map(({ message }) => message.content).join("\n");
  assert.match(promptExcerpt, new RegExp(marker));
  assert.match(promptExcerpt, /exact middle decision/);
  assert.ok(promptExcerpt.length <= 5000);
});

test("archive excerpt prefers the window containing the most distinct query terms", () => {
  const query = "героиня наследство";
  const filler = "обычное описание событий без искомых слов. ".repeat(300);
  const fact = "Важный факт: героиня получила наследство после решения совета.";
  const content = `В начале текста героиня упомянута отдельно. ${filler}${fact}${filler}`;
  const ranked = rankArchive([{ id: "multi-term-window", messages: [{ role: "user", content }] }], query, 2);
  const excerpt = selectArchiveMessages(ranked[0].messages, ranked[0].matches, 12, 5000);
  const promptExcerpt = excerpt.map(({ message }) => message.content).join("\n");
  assert.match(promptExcerpt, /Важный факт: героиня получила наследство/);
  assert.ok(promptExcerpt.length <= 5000);
});

test("archive retrieval finds a matching message older than the latest twelve messages", () => {
  const marker = "OLD_ARCHIVE_ANCHOR_6C1F";
  const messages = [
    { role: "user", content: `An approved early decision: ${marker}.` },
    ...Array.from({ length: 18 }, (_, index) => ({
      role: index % 2 ? "assistant" : "user",
      content: `Recent unrelated message ${index} about ordinary project housekeeping.`
    }))
  ];
  assert.ok(messages.length - 12 > 0);
  const ranked = rankArchive([{ id: "old-message", messages }], marker, 2);
  const excerpt = selectArchiveMessages(ranked[0].messages, ranked[0].matches, 12, 5000);
  assert.equal(excerpt.some(({ index }) => index === 0), true);
  assert.match(excerpt.map(({ message }) => message.content).join("\n"), new RegExp(marker));
});

test("archive retrieval searches extracted document text and forwards only the matched text, not document units twice", () => {
  const marker = "ARCHIVED_DOCUMENT_FACT_51D2";
  const message = {
    role: "user",
    content: "Study this attached document",
    attachments: [{ kind: "document", name: "source.pdf", units: [{ locator: "page 12", text: `Recorded finding: ${marker} belongs to the approved calculation.` }] }]
  };
  const ranked = rankArchive([{ id: "source-archive", messages: [message] }], marker, 2);
  assert.equal(ranked[0].id, "source-archive");
  const excerpts = selectArchiveMessages(ranked[0].messages, ranked[0].matches, 12, 5000);
  assert.match(excerpts[0].message.content, new RegExp(marker));
  assert.equal(excerpts[0].message.attachments.length, 0);
});

test("a large message that triggers checkpoint stays active and enters the archive only at the next checkpoint", () => {
  const previous = [
    { role: "user", content: "short opening note" },
    { role: "assistant", content: "short answer" }
  ];
  const largeMessage = { role: "user", content: `LONG_MESSAGE_MARKER ${"project detail ".repeat(2000)}` };
  assert.equal(shouldCheckpoint(previous, largeMessage.content, 2000, 0.65), true);
  const firstCheckpoint = messagesForCheckpoint(previous);
  assert.equal(firstCheckpoint.some((message) => message.content === largeMessage.content), false);

  const activeAfterResponse = [...previous, largeMessage, { role: "assistant", content: "response to the large message" }];
  assert.equal(shouldCheckpoint(activeAfterResponse, "next short message", 2000, 0.65), true);
  const nextCheckpoint = messagesForCheckpoint(activeAfterResponse);
  assert.equal(nextCheckpoint.some((message) => message.content === largeMessage.content), true);
});

test("retrieves relevant project-file chunks with provenance and ignores filename-only matches", () => {
  const sources = [
    { id: "s1", name: "decisions.md", units: [{ locator: "markdown paragraphs 1-2", text: "The author approved chapter three ending." }] },
    { id: "s2", name: "weather.txt", units: [{ locator: "text paragraphs 1-1", text: "Sea temperature was eighteen degrees." }] }
  ];
  const result = rankProjectSources(sources, "approved chapter three ending", 3, 200);
  assert.equal(result.length, 1);
  assert.equal(result[0].sourceId, "s1");
  assert.equal(result[0].name, "decisions.md");
  assert.equal(result[0].locator, "markdown paragraphs 1-2");
  assert.equal(result[0].text.includes("approved"), true);
  assert.equal(rankProjectSources(sources, "approved chapter three ending", 0).length, 0);
  assert.equal(rankProjectSources(sources, "please read decisions", 3).length, 0);
});

test("project-file retrieval keeps a matched passage in the middle of a long unit", () => {
  const text = `${"Unrelated opening words. ".repeat(500)}The encrypted token is ORBIT-729.${" Unrelated ending words.".repeat(500)}`;
  const result = rankProjectSources([{ id: "artifact-1", name: "Continuity", units: [{ locator: "approved artifact v1", text }] }], "encrypted token ORBIT-729", 1, 180);
  assert.equal(result.length, 1);
  assert.match(result[0].text, /encrypted token is ORBIT-729/);
  assert.ok(result[0].text.length <= 180);
});
