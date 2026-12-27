const test = require("node:test");
const assert = require("node:assert/strict");
const { getRetryableMessage, messagesForCheckpoint, recoverInterruptedMessages } = require("../src/chat-state");

test("retry returns the original last failed user turn with its exact attachments", () => {
  const attachments = [{ name: "screen.png", mimeType: "image/png", dataUrl: "data:image/png;base64,abc" }];
  const original = { id: "m_12345678", role: "user", content: "Посмотри скриншот", attachments, deliveryStatus: "failed" };
  const selected = getRetryableMessage([original], original.id);
  assert.equal(selected, original);
  assert.equal(selected.content, "Посмотри скриншот");
  assert.equal(selected.attachments, attachments);
});

test("retry rejects a missing, non-failed, or non-last turn so it cannot duplicate or reorder context", () => {
  const failed = { id: "failed_123", role: "user", content: "Старый запрос", deliveryStatus: "failed" };
  const later = { id: "later_1234", role: "user", content: "Новый запрос", deliveryStatus: "sending" };
  assert.throws(() => getRetryableMessage([failed, later], failed.id), /только последнее/);
  assert.throws(() => getRetryableMessage([{ ...failed, deliveryStatus: "sent" }], failed.id), /только последнее/);
  assert.throws(() => getRetryableMessage([failed], "missing_123"), /только последнее/);
});

test("checkpoint snapshot excludes the failed turn being retried but preserves earlier context", () => {
  const earlier = { id: "earlier_123", role: "assistant", content: "Контекст проекта" };
  const retrying = { id: "retrying_123", role: "user", content: "Текущий запрос" };
  assert.deepEqual(messagesForCheckpoint([earlier, retrying], retrying.id), [earlier]);
  assert.deepEqual(messagesForCheckpoint([earlier, retrying]), [earlier, retrying]);
});

test("startup migration converts a pending prompt into one recoverable failed message and keeps its image", () => {
  const attachment = { name: "capture.webp", dataUrl: "data:image/webp;base64,xyz" };
  const project = { activeMessages: [], pendingMessage: "Разбери это", pendingAttachments: [attachment] };
  assert.equal(recoverInterruptedMessages([project], () => "m_recovered_123"), true);
  assert.equal(project.activeMessages.length, 1);
  assert.equal(project.activeMessages[0].id, "m_recovered_123");
  assert.equal(project.activeMessages[0].content, "Разбери это");
  assert.equal(project.activeMessages[0].attachments[0], attachment);
  assert.equal(project.activeMessages[0].deliveryStatus, "failed");
  assert.equal(project.pendingMessage, undefined);
  assert.equal(project.pendingAttachments, undefined);
});

test("startup migration restores an old v0.2.0 trailing user turn or a stale sending turn", () => {
  const oldTurn = { role: "user", content: "Старый запрос", attachments: [] };
  const sending = { id: "m_sending_123", role: "user", content: "Прервано", deliveryStatus: "sending" };
  const projects = [{ activeMessages: [oldTurn] }, { activeMessages: [sending] }];
  assert.equal(recoverInterruptedMessages(projects, (() => { let i = 0; return () => `recovered_${++i}`; })()), true);
  assert.equal(oldTurn.deliveryStatus, "failed");
  assert.equal(oldTurn.id, "recovered_1");
  assert.equal(sending.deliveryStatus, "failed");
  assert.match(sending.deliveryError, /после перезапуска|до получения ответа/);
});
