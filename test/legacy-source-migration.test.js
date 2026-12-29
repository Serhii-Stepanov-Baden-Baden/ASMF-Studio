const test = require("node:test");
const assert = require("node:assert/strict");
const { migrateLegacySourcesToArchive } = require("../src/legacy-source-migration");

test("legacy v0.2.5 project sources move into archived message attachments, not a live library", () => {
  const project = {
    id: "project-1",
    sources: [{
      id: "source-1",
      name: "History.pdf",
      extension: ".pdf",
      sizeBytes: 1234,
      extractedChars: 33,
      unitCount: 1,
      units: [{ locator: "page 4", text: "The approved design uses a steel frame." }]
    }],
    archives: []
  };

  assert.equal(migrateLegacySourcesToArchive(project, "2026-12-29T12:00:00.000Z"), true);
  assert.deepEqual(project.sources, []);
  assert.equal(project.archives.length, 1);
  assert.equal(project.archives[0].messages.length, 1);
  const [message] = project.archives[0].messages;
  assert.equal(message.attachments[0].name, "History.pdf");
  assert.equal(message.attachments[0].units[0].locator, "page 4");
  assert.match(message.attachments[0].units[0].text, /steel frame/);
  assert.equal(project.legacySourceArchiveMigrationCompleted, true);
  assert.equal(migrateLegacySourcesToArchive(project), false);
  assert.equal(project.archives.length, 1);
});
