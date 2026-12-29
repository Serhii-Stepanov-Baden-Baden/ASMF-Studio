function migrateLegacySourcesToArchive(project, now = new Date().toISOString()) {
  if (project.legacySourceArchiveMigrationCompleted) return false;
  const sources = Array.isArray(project.sources) ? project.sources : [];
  project.sources = [];
  project.legacySourceArchiveMigrationCompleted = true;
  if (!sources.length) return true;

  project.archives ||= [];
  const messages = sources.map((source, index) => {
    const units = (Array.isArray(source.units) ? source.units : []).map(({ locator, text }) => ({
      locator: String(locator || "Фрагмент"),
      text: String(text || "")
    }));
    return {
      id: `legacy-source-${source.id || index}`,
      role: "user",
      content: `Материал «${source.name || "без имени"}» был импортирован в библиотеку до v0.2.6. Он перенесён в историю проекта как архивное вложение и больше не является постоянно активным источником.`,
      createdAt: source.addedAt || now,
      attachments: [{
        id: source.id || `legacy-source-${index}`,
        kind: "document",
        name: source.name || "Исторический файл",
        extension: source.extension,
        mimeType: source.mimeType,
        sizeBytes: source.sizeBytes,
        extractedChars: source.extractedChars || units.reduce((sum, unit) => sum + unit.text.length, 0),
        unitCount: source.unitCount || units.length,
        warnings: Array.isArray(source.warnings) ? source.warnings : [],
        units
      }]
    };
  });

  project.archives.push({
    id: `legacy-imports-${project.id || "project"}`,
    createdAt: now,
    messages
  });
  return true;
}

module.exports = { migrateLegacySourcesToArchive };
