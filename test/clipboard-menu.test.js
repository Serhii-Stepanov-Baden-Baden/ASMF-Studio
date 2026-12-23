const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const main = fs.readFileSync(path.join(__dirname, "../src/main.js"), "utf8");

test("application Edit menu exposes native paste and preserves File > Exit", () => {
  assert.match(main, /Menu\.setApplicationMenu\(menu\)/);
  assert.match(main, /role: "paste", label: "Вставить"/);
  assert.match(main, /role: "quit", label: "Выход"/);
});

test("editable fields expose a native context-menu paste action", () => {
  assert.match(main, /webContents\.on\("context-menu", \(_event, params\) => \{/);
  assert.match(main, /if \(!params\.isEditable\) return/);
  assert.match(main, /Menu\.buildFromTemplate\(\[/);
});
