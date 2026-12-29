const test = require("node:test");
const assert = require("node:assert/strict");
const {
  normalizeProjectArtifacts,
  createApprovedArtifact,
  currentApprovedVersion,
  approvedArtifacts
} = require("../src/artifacts");

test("legacy editable project document migrates as a draft, never as an approved artifact", () => {
  const project = { artifactTitle: "Old notes", artifactText: "Still being discussed" };
  assert.equal(normalizeProjectArtifacts(project), true);
  assert.equal(project.artifactTitle, "Old notes");
  assert.equal(project.artifactText, "Still being discussed");
  assert.deepEqual(project.artifacts, []);
  assert.equal(project.activeArtifactId, undefined);
});

test("normalization is idempotent and keeps existing approved artifacts", () => {
  const project = {
    artifactTitle: "Draft",
    artifactText: "Unapproved",
    activeArtifactId: "artifact-1",
    artifacts: [{ id: "artifact-1", currentVersionId: "version-1", versions: [{ id: "version-1", version: 1, text: "Approved" }] }]
  };
  assert.equal(normalizeProjectArtifacts(project), true);
  assert.equal(normalizeProjectArtifacts(project), false);
  assert.equal(currentApprovedVersion(project.artifacts[0]).text, "Approved");
});

test("approving a draft creates a read-only snapshot and clears only the draft", () => {
  const project = { artifactTitle: "Design", artifactText: "Approved wording", artifacts: [] };
  const artifact = createApprovedArtifact(project, "2026-12-29T10:00:00.000Z");
  const snapshot = currentApprovedVersion(artifact);
  assert.equal(artifact.title, "Design");
  assert.equal(snapshot.text, "Approved wording");
  assert.equal(snapshot.approvedAt, "2026-12-29T10:00:00.000Z");
  assert.equal(snapshot.version, 1);
  assert.equal(project.activeArtifactId, artifact.id);
  assert.equal(project.artifactText, "");
  assert.equal(project.artifacts.length, 1);
  project.artifactText = "Later unapproved edits";
  assert.equal(currentApprovedVersion(project.artifacts[0]).text, "Approved wording");
  assert.equal(approvedArtifacts(project).length, 1);
});

test("empty drafts cannot be approved", () => {
  const project = { artifactTitle: "Empty", artifactText: "  ", artifacts: [] };
  assert.throws(() => createApprovedArtifact(project), /нет текста для утверждения/);
  assert.deepEqual(project.artifacts, []);
});

test("approving an explicit revision appends an immutable version to the same artifact", () => {
  const project = { artifactTitle: "Engine", artifactText: "Approved engine spec", artifacts: [] };
  const artifact = createApprovedArtifact(project, "2026-12-29T10:00:00.000Z");
  const first = currentApprovedVersion(artifact);
  project.draftTargetArtifactId = artifact.id;
  project.artifactTitle = "Engine — revised";
  project.artifactText = "Updated engine spec";
  const revised = createApprovedArtifact(project, { artifactId: artifact.id }, "2026-12-29T11:00:00.000Z");
  assert.equal(revised.id, artifact.id);
  assert.equal(revised.versions.length, 2);
  assert.deepEqual(revised.versions.map((version) => version.version), [1, 2]);
  assert.equal(first.text, "Approved engine spec");
  assert.equal(first.title, "Engine");
  assert.equal(currentApprovedVersion(revised).text, "Updated engine spec");
  assert.equal(currentApprovedVersion(revised).title, "Engine — revised");
  assert.equal(project.activeArtifactId, artifact.id);
  assert.equal(project.draftTargetArtifactId, null);
  assert.equal(project.artifactText, "");
});

test("an invalid revision target cannot silently create a new artifact", () => {
  const project = { artifactTitle: "Draft", artifactText: "Text", draftTargetArtifactId: "missing", artifacts: [] };
  assert.throws(() => createApprovedArtifact(project), /не найден/);
  assert.equal(project.artifacts.length, 0);
  assert.equal(project.artifactText, "Text");
});
