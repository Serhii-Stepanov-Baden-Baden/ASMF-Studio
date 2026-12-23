const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const html = fs.readFileSync(path.join(__dirname, "../src/ui/index.html"), "utf8");
const renderer = fs.readFileSync(path.join(__dirname, "../src/ui/renderer.js"), "utf8");

test("settings cancel and close buttons bypass form validation and close the dialog", () => {
  assert.match(html, /<form id="settingsForm">/);
  for (const id of ["closeSettingsButton", "cancelSettingsButton"]) {
    assert.match(html, new RegExp(`<button type="button" id="${id}"`));
    assert.match(renderer, new RegExp(`#${id}\\"\\)\\.addEventListener\\(\\"click\\", \\(\\) => \\$\\(\\"#settingsDialog\\"\\)\\.close\\(\\)\\)`));
  }
});

test("new-project cancel and close buttons also bypass required-form validation", () => {
  assert.match(html, /<form id="newProjectForm">/);
  for (const id of ["closeNewProjectButton", "cancelNewProjectButton"]) {
    assert.match(html, new RegExp(`<button type="button" id="${id}"`));
    assert.match(renderer, new RegExp(`#${id}\\"\\)\\.addEventListener\\(\\"click\\", \\(\\) => \\$\\(\\"#newProjectDialog\\"\\)\\.close\\(\\)\\)`));
  }
});
