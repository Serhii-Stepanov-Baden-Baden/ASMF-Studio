const STOP_WORDS = new Set([
  "это", "как", "что", "для", "или", "его", "её", "они", "при", "над", "под",
  "the", "and", "for", "that", "with", "from", "this", "have", "you", "your",
  "what", "who", "is", "are", "was", "were", "project"
]);

function messageText(message) {
  if (!message) return "";
  const content = typeof message.content === "string" ? message.content : "";
  const documentText = (Array.isArray(message.attachments) ? message.attachments : [])
    .filter((attachment) => attachment.kind === "document" && Array.isArray(attachment.units))
    .flatMap((attachment) => attachment.units.map((unit) => `${attachment.name || "Документ"} ${unit.locator || ""}\n${unit.text || ""}`));
  return [content, ...documentText].filter(Boolean).join("\n\n");
}

// Conservative approximation only; use provider-reported usage when available.
function estimateTokens(messages) {
  if (!Array.isArray(messages)) return Math.ceil(String(messages ?? "").length / 3.5);
  // Local document units are for retrieval; the API receives only bounded excerpts.
  const text = messages.map((message) => String(message?.content ?? "")).join(" ");
  // Image token costs vary by provider and resolution; reserve a conservative estimate per image.
  const imageReserve = messages.reduce((sum, message) => sum + (Array.isArray(message.attachments)
    ? message.attachments.filter((attachment) => attachment.kind !== "document").length * 1024
    : 0), 0);
  // Reserve for up to 7,000 excerpt characters plus filenames, locators, and prompt labels.
  const documentReserve = messages.reduce((sum, message) => sum + (Array.isArray(message.attachments)
    && message.attachments.some((attachment) => attachment.kind === "document") ? 2600 : 0), 0);
  return Math.ceil(text.length / 3.5) + imageReserve + documentReserve;
}

function shouldCheckpoint(messages, nextUserText, budgetTokens, threshold = 0.65, previousUsage = null) {
  if (!Array.isArray(messages) || messages.length < 2) return false;
  const nextMessage = typeof nextUserText === "object" && nextUserText !== null
    ? { role: "user", ...nextUserText }
    : { role: "user", content: nextUserText };
  const projected = estimateTokens([...messages, nextMessage]);
  const previousPrompt = Number(previousUsage?.prompt_tokens ?? previousUsage?.input_tokens ?? 0);
  const previousCompletion = Number(previousUsage?.completion_tokens ?? previousUsage?.output_tokens ?? 0);
  const providerProjected = previousPrompt > 0
    ? previousPrompt + previousCompletion + estimateTokens([nextMessage])
    : 0;
  return Math.max(projected, providerProjected) >= Math.floor(budgetTokens * threshold);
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
      const counts = new Map();
      const matches = [];
      for (const [index, message] of (segment.messages ?? []).entries()) {
        const content = messageText(message);
        const messageCounts = new Map();
        const offsets = [];
        for (const token of content.matchAll(/[\p{L}\p{N}]{3,}/gu)) {
          const term = token[0].toLocaleLowerCase();
          messageCounts.set(term, (messageCounts.get(term) ?? 0) + 1);
          if (queryTerms.has(term)) offsets.push({ index: token.index, length: token[0].length, term });
        }
        let messageScore = 0;
        for (const term of queryTerms) {
          const count = messageCounts.get(term) ?? 0;
          if (count) {
            counts.set(term, (counts.get(term) ?? 0) + count);
            messageScore += Math.min(3, count);
          }
        }
        if (messageScore > 0) matches.push({ index, score: messageScore, offsets });
      }
      let score = 0;
      for (const term of queryTerms) {
        if (counts.has(term)) score += Math.min(3, counts.get(term));
      }
      return { segment, score, matches };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ segment, score, matches }) => ({ ...segment, score, matches }));
}

function selectArchiveMessages(messages, matches, limit = 12, maxChars = 5000) {
  const source = Array.isArray(messages) ? messages : [];
  const candidateIndexes = [];
  const seen = new Set();
  const addIndex = (index) => {
    if (index < 0 || index >= source.length || seen.has(index)) return;
    seen.add(index);
    candidateIndexes.push(index);
  };
  const rankedMatches = [...(matches ?? [])].sort((a, b) => b.score - a.score || a.index - b.index);
  for (const match of rankedMatches) {
    addIndex(match.index);
    addIndex(match.index - 1);
    addIndex(match.index + 1);
  }

  let remaining = maxChars;
  const selected = [];
  for (const index of candidateIndexes) {
    if (selected.length >= limit || remaining <= 0) break;
    const message = source[index];
    const content = messageText(message);
    const attachments = Array.isArray(message?.attachments) ? message.attachments : [];
    if (!content.trim() && attachments.length === 0) continue;
    const matched = rankedMatches.find((candidate) => candidate.index === index);
    const clipped = content.length > remaining && matched?.offsets?.length
      ? excerptAround(content, matched.offsets, remaining)
      : content.slice(0, remaining);
    selected.push({
      index,
      message: {
        ...message,
        content: clipped,
        attachments: attachments.filter((attachment) => attachment.kind !== "document")
      }
    });
    remaining -= clipped.length;
  }
  return selected.sort((a, b) => a.index - b.index);
}

function excerptAround(content, offsets, maxChars) {
  if (content.length <= maxChars) return content;
  const marker = "\n[… omitted …]\n";
  const showOmissionMarkers = maxChars > marker.length * 2;
  const innerLength = showOmissionMarkers ? maxChars - marker.length * 2 : maxChars;
  const maxStart = Math.max(0, content.length - innerLength);
  const clampStart = (start) => Math.max(0, Math.min(start, maxStart));
  const starts = new Set([0, maxStart]);
  for (const match of offsets) {
    starts.add(clampStart(match.index - Math.floor(innerLength / 2)));
    starts.add(clampStart(match.index));
    starts.add(clampStart(match.index + match.length - innerLength));
  }

  const orderedOffsets = [...offsets].sort((a, b) => a.index - b.index);
  const orderedStarts = [...starts].sort((a, b) => a - b);
  const termCounts = new Map();
  let left = 0;
  let right = 0;
  let centerTotal = 0;
  let bestStart = 0;
  let bestDistinctTerms = -1;
  let bestOccurrences = -1;
  let bestCenterDistance = Infinity;
  for (const start of orderedStarts) {
    const end = start + innerLength;
    while (right < orderedOffsets.length && orderedOffsets[right].index + orderedOffsets[right].length <= end) {
      const match = orderedOffsets[right];
      const term = match.term;
      termCounts.set(term, (termCounts.get(term) ?? 0) + 1);
      centerTotal += match.index + match.length / 2;
      right += 1;
    }
    while (left < right && orderedOffsets[left].index < start) {
      const match = orderedOffsets[left];
      const term = match.term;
      const count = termCounts.get(term) ?? 0;
      if (count <= 1) termCounts.delete(term);
      else termCounts.set(term, count - 1);
      centerTotal -= match.index + match.length / 2;
      left += 1;
    }
    const occurrences = right - left;
    const windowCenter = start + innerLength / 2;
    const matchCenter = occurrences ? centerTotal / occurrences : windowCenter;
    const centerDistance = Math.abs(windowCenter - matchCenter);
    if (termCounts.size > bestDistinctTerms ||
      (termCounts.size === bestDistinctTerms && occurrences > bestOccurrences) ||
      (termCounts.size === bestDistinctTerms && occurrences === bestOccurrences && centerDistance < bestCenterDistance)) {
      bestStart = start;
      bestDistinctTerms = termCounts.size;
      bestOccurrences = occurrences;
      bestCenterDistance = centerDistance;
    }
  }
  if (!showOmissionMarkers) return content.slice(bestStart, bestStart + innerLength);
  const start = bestStart;
  const end = start + innerLength;
  return `${marker}${content.slice(start, end)}${marker}`;
}

function rankProjectSources(sources, query, limit = 5, maxChars = 7000) {
  const queryTerms = new Set(terms(query).filter((term) => !STOP_WORDS.has(term)));
  if (queryTerms.size === 0) return [];
  const ranked = [];
  for (const source of sources ?? []) {
    for (const unit of source.units ?? []) {
      const text = String(unit.text ?? "");
      const counts = new Map();
      const offsets = [];
      // A filename may label the result, but must not make every unit in that file look relevant.
      for (const token of text.matchAll(/[\p{L}\p{N}]{3,}/gu)) {
        const term = token[0].toLocaleLowerCase();
        counts.set(term, (counts.get(term) ?? 0) + 1);
        if (queryTerms.has(term)) offsets.push({ index: token.index, length: token[0].length, term });
      }
      let score = 0;
      for (const term of queryTerms) if (counts.has(term)) score += Math.min(3, counts.get(term));
      if (score > 0) ranked.push({ sourceId: source.id, name: source.name, locator: unit.locator, text, score, offsets });
    }
  }
  ranked.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  const selected = [];
  let remaining = maxChars;
  for (const item of ranked) {
    if (selected.length >= limit || remaining <= 0) break;
    const text = item.text.length > remaining && item.offsets.length
      ? excerptAround(item.text, item.offsets, remaining)
      : item.text.slice(0, remaining);
    if (!text.trim()) continue;
    const { offsets, ...metadata } = item;
    selected.push({ ...metadata, text });
    remaining -= text.length;
  }
  return selected;
}

module.exports = { estimateTokens, shouldCheckpoint, rankArchive, selectArchiveMessages, rankProjectSources };
