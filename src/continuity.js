const STOP_WORDS = new Set([
  "это", "как", "что", "для", "или", "его", "её", "они", "при", "над", "под",
  "the", "and", "for", "that", "with", "from", "this", "have", "you", "your"
]);

function messageText(message) {
  if (!message) return "";
  return typeof message.content === "string" ? message.content : "";
}

// Conservative approximation only; use provider-reported usage when available.
function estimateTokens(messages) {
  const text = Array.isArray(messages)
    ? messages.map(messageText).join(" ")
    : String(messages ?? "");
  return Math.ceil(text.length / 3.5);
}

function shouldCheckpoint(messages, nextUserText, budgetTokens, threshold = 0.65) {
  if (!Array.isArray(messages) || messages.length < 4) return false;
  const projected = estimateTokens([...messages, { role: "user", content: nextUserText }]);
  return projected >= Math.floor(budgetTokens * threshold);
}

function terms(text) {
  return String(text ?? "")
    .toLocaleLowerCase()
    .match(/[\p{L}\p{N}]{3,}/gu) ?? [];
}

function rankArchive(segments, query, limit = 3) {
  const queryTerms = new Set(terms(query).filter((term) => !STOP_WORDS.has(term)));
  if (queryTerms.size === 0) return [];

  return (segments ?? [])
    .map((segment) => {
      const corpus = (segment.messages ?? []).map(messageText).join(" ");
      const corpusTerms = terms(corpus);
      const counts = new Map();
      for (const term of corpusTerms) counts.set(term, (counts.get(term) ?? 0) + 1);
      let score = 0;
      for (const term of queryTerms) {
        if (counts.has(term)) score += Math.min(3, counts.get(term));
      }
      return { segment, score };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ segment, score }) => ({ ...segment, score }));
}

module.exports = { estimateTokens, shouldCheckpoint, rankArchive };
