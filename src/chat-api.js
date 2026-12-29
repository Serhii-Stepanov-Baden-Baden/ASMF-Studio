const path = require("node:path");
const { rankProjectSources } = require("./continuity");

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
  const latestQuery = [...messages].reverse().find((message) => message.role === "user")?.content || "";
  return messages.map((message) => {
    const attachments = Array.isArray(message.attachments) ? message.attachments : [];
    const documents = attachments.filter((attachment) => attachment.kind === "document" && Array.isArray(attachment.units));
    const images = attachments.filter((attachment) => attachment.kind !== "document" && attachment.dataUrl);
    if (attachments.length === 0) return { role: message.role, content: message.content };
    const parts = [];
    if (String(message.content || "").length) parts.push({ type: "text", text: String(message.content) });
    if (documents.length) {
      const excerpts = documentExcerptsForMessage(message, latestQuery);
      if (excerpts.length) {
        const context = excerpts.map((item) => `${item.name || "Документ"} · ${item.locator || "фрагмент"}\n${item.text}`).join("\n\n");
        parts.push({ type: "text", text: `Из прикреплённых документов извлечены выдержки (не полный текст файла; максимум 7000 символов на сообщение):\n${context}` });
      }
    }
    for (const attachment of images) {
      parts.push({ type: "image_url", image_url: { url: attachment.dataUrl } });
    }
    return { role: message.role, content: parts };
  });
}

function documentExcerptsForMessage(message, latestQuery = "", limit = 5, maxChars = 7000) {
  const documents = (Array.isArray(message?.attachments) ? message.attachments : [])
    .filter((attachment) => attachment.kind === "document" && Array.isArray(attachment.units));
  if (!documents.length) return [];
  const sources = documents.map(({ id, name, units }) => ({ id, name, units }));
  const query = `${message?.content || ""} ${latestQuery}`;
  const excerpts = rankProjectSources(sources, query, limit, maxChars);
  if (excerpts.length) return excerpts;

  let remaining = maxChars;
  const fallback = [];
  for (const source of sources) {
    for (const unit of source.units) {
      if (remaining <= 0) break;
      const text = String(unit.text || "").slice(0, remaining);
      if (text) fallback.push({ sourceId: source.id, name: source.name, locator: unit.locator, text });
      remaining -= text.length;
    }
    if (remaining <= 0) break;
  }
  return fallback;
}

function documentRefsForMessages(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const latestQuery = [...list].reverse().find((message) => message.role === "user")?.content || "";
  const refs = new Map();
  for (const message of list) {
    if (message.role !== "user") continue;
    for (const excerpt of documentExcerptsForMessage(message, latestQuery)) {
      const key = `${message.id || ""}\u0000${excerpt.sourceId || ""}\u0000${excerpt.locator || ""}`;
      refs.set(key, { messageId: message.id || null, sourceId: excerpt.sourceId, name: excerpt.name, locator: excerpt.locator });
    }
  }
  return [...refs.values()];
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
  documentExcerptsForMessage,
  documentRefsForMessages,
  extractCompletion,
  connectionErrorMessage
};
