const crypto = require("node:crypto");

function getRetryableMessage(activeMessages, messageId) {
  const messages = Array.isArray(activeMessages) ? activeMessages : [];
  const message = messages.at(-1);
  if (!message || message.id !== messageId || message.role !== "user" || message.deliveryStatus !== "failed") {
    throw new Error("Повторить можно только последнее неотправленное сообщение проекта.");
  }
  return message;
}

function messagesForCheckpoint(activeMessages, excludedMessageId = null) {
  const messages = Array.isArray(activeMessages) ? activeMessages : [];
  return messages.filter((message) => !excludedMessageId || message.id !== excludedMessageId);
}

function recoverInterruptedMessages(projects, createId = () => crypto.randomUUID()) {
  let recovered = false;
  for (const project of Array.isArray(projects) ? projects : []) {
    project.activeMessages ||= [];
    const pendingText = project.pendingMessage;
    if (pendingText) {
      const last = project.activeMessages.at(-1);
      const message = last?.role === "user" && last.content === pendingText
        ? last
        : { role: "user", content: pendingText, attachments: project.pendingAttachments || [], createdAt: new Date().toISOString() };
      message.id ||= createId();
      message.deliveryStatus = "failed";
      message.deliveryError = "Запрос остался незавершённым после перезапуска. Исходное сообщение сохранено; можно повторить.";
      if (message !== last) project.activeMessages.push(message);
      delete project.pendingMessage;
      delete project.pendingAttachments;
      recovered = true;
    }
    const last = project.activeMessages.at(-1);
    if (last?.role === "user" && (!last.deliveryStatus || last.deliveryStatus === "sending")) {
      last.id ||= createId();
      last.deliveryStatus = "failed";
      last.deliveryError ||= "Предыдущий запрос завершился до получения ответа. Сообщение сохранено; можно повторить.";
      recovered = true;
    }
  }
  return recovered;
}

module.exports = { getRetryableMessage, messagesForCheckpoint, recoverInterruptedMessages };
