const path = require("node:path");

const MAX_ATTACHMENTS = 3;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

function sanitizeAttachments(input) {
  if (!Array.isArray(input)) return [];
  if (input.length > MAX_ATTACHMENTS) throw new Error(`Можно прикрепить не более ${MAX_ATTACHMENTS} изображений к одному сообщению.`);

  return input.map((item) => {
    const dataUrl = String(item?.dataUrl || "");
    const match = dataUrl.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/);
    if (!match || !ALLOWED_IMAGE_TYPES.has(match[1])) {
      throw new Error("Поддерживаются только изображения PNG, JPEG и WebP.");
    }
    const bytes = Buffer.from(match[2], "base64");
    if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) {
      throw new Error("Размер каждого изображения должен быть не более 5 МБ.");
    }
    const name = path.basename(String(item?.name || "image")).replace(/[\r\n\0]/g, "").slice(0, 180) || "image";
    return { name, mimeType: match[1], dataUrl, sizeBytes: bytes.length };
  });
}

function toApiMessages(messages) {
  return messages.map((message) => {
    const attachments = Array.isArray(message.attachments) ? message.attachments : [];
    if (attachments.length === 0) return { role: message.role, content: message.content };
    const parts = [];
    if (String(message.content || "").length) parts.push({ type: "text", text: String(message.content) });
    for (const attachment of attachments) {
      parts.push({ type: "image_url", image_url: { url: attachment.dataUrl } });
    }
    return { role: message.role, content: parts };
  });
}

function extractCompletion(result) {
  const choice = result?.choices?.[0];
  const finishReason = choice?.finish_reason ?? null;
  let content = choice?.message?.content ?? choice?.text ?? result?.text ?? "";
  if (Array.isArray(content)) {
    content = content.map((part) => {
      if (typeof part === "string") return part;
      return part?.text || part?.content || "";
    }).join("");
  }
  if (typeof content !== "string" || !content.trim()) {
    if (/length/i.test(String(finishReason || ""))) {
      throw new Error("Модель исчерпала лимит генерации, не успев выдать видимый текст (finish_reason=length). Это не ошибка API-ключа; сообщение сохранено. Попробуй повторить запрос с меньшим объёмом контекста или увеличенным максимумом ответа.");
    }
    throw new Error(`Модель не вернула видимый текст. Ответ сервера: ${JSON.stringify(result).slice(0, 700)}`);
  }
  return {
    content,
    usage: result.usage ?? null,
    finishReason
  };
}

function connectionErrorMessage(error, timeoutMs) {
  const detail = `${error?.name || ""} ${error?.message || error || ""}`;
  if (/timeout|timed out|abort/i.test(detail)) {
    const seconds = Math.round(timeoutMs / 1000);
    return `Модель не ответила за ${seconds} секунд; запрос был остановлен по таймауту. Это не обязательно ошибка API-ключа. Проверь подключение и повтори запрос — сообщение и проект сохранены.`;
  }
  return `Не удалось связаться с API: ${String(error?.message || error || "неизвестная сетевая ошибка")}`;
}

module.exports = {
  MAX_ATTACHMENTS,
  MAX_IMAGE_BYTES,
  sanitizeAttachments,
  toApiMessages,
  extractCompletion,
  connectionErrorMessage
};
