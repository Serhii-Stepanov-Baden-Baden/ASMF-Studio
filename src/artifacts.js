const crypto = require("node:crypto");

function normalizeProjectArtifacts(project) {
  let changed = false;
  if (!Array.isArray(project.artifacts)) {
    project.artifacts = [];
    changed = true;
  }
  if (typeof project.artifactTitle !== "string" || !project.artifactTitle.trim()) {
    project.artifactTitle = "Рабочий документ";
    changed = true;
  }
  if (typeof project.artifactText !== "string") {
    project.artifactText = "";
    changed = true;
  }
  if (project.draftTargetArtifactId === undefined) {
    project.draftTargetArtifactId = null;
    changed = true;
  }
  const validIds = new Set(project.artifacts.map((artifact) => artifact.id));
  if (project.activeArtifactId && !validIds.has(project.activeArtifactId)) {
    project.activeArtifactId = null;
    changed = true;
  }
  if (project.draftTargetArtifactId && !validIds.has(project.draftTargetArtifactId)) {
    project.draftTargetArtifactId = null;
    changed = true;
  }
  return changed;
}

function currentApprovedVersion(artifact) {
  if (!artifact || !Array.isArray(artifact.versions)) return null;
  return artifact.versions.find((version) => version.id === artifact.currentVersionId) || artifact.versions.at(-1) || null;
}

function createApprovedArtifact(project, options = {}, now = new Date().toISOString()) {
  if (typeof options === "string") {
    now = options;
    options = {};
  }
  const title = String(project.artifactTitle || "Рабочий документ").trim().slice(0, 180) || "Рабочий документ";
  const text = String(project.artifactText || "").trim();
  if (!text) throw new Error("В черновике нет текста для утверждения.");
  const versionId = crypto.randomUUID();
  project.artifacts ||= [];
  const targetId = options.artifactId || project.draftTargetArtifactId || null;
  let artifact;
  if (targetId) {
    artifact = project.artifacts.find((entry) => entry.id === targetId);
    if (!artifact) throw new Error("Артефакт для новой версии не найден; выбери его снова из списка.");
    const nextVersion = Math.max(0, ...(artifact.versions || []).map((version) => Number(version.version) || 0)) + 1;
    artifact.versions ||= [];
    artifact.versions.push({ id: versionId, version: nextVersion, approvedAt: now, title, text });
    artifact.currentVersionId = versionId;
    artifact.title = title;
    artifact.updatedAt = now;
  } else {
    const id = crypto.randomUUID();
    artifact = {
      id,
      title,
      createdAt: now,
      currentVersionId: versionId,
      versions: [{ id: versionId, version: 1, approvedAt: now, title, text }]
    };
    project.artifacts.push(artifact);
  }
  project.activeArtifactId = artifact.id;
  project.artifactTitle = "Рабочий документ";
  project.artifactText = "";
  project.draftTargetArtifactId = null;
  return artifact;
}

function approvedArtifacts(project) {
  return (project?.artifacts || [])
    .map((artifact) => ({ artifact, version: currentApprovedVersion(artifact) }))
    .filter(({ version }) => Boolean(version));
}

module.exports = { normalizeProjectArtifacts, currentApprovedVersion, createApprovedArtifact, approvedArtifacts };
