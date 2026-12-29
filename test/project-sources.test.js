const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  MAX_FILE_BYTES,
  cleanFileName,
  parseCsv,
  columnName,
  extractProjectSource
} = require("../src/project-sources");

test("source ingestion extracts Markdown and text with provenance and a content hash", async () => {
  const source = await extractProjectSource({
    name: "continuity.md",
    mimeType: "text/markdown",
    data: Buffer.from("# Goal\n\nPreserve approved decisions.\n\nNext: index old project files.", "utf8")
  });
  assert.equal(source.extension, ".md");
  assert.match(source.sha256, /^[0-9a-f]{64}$/);
  assert.ok(source.units.some((unit) => unit.text.includes("Preserve approved decisions")));
  assert.match(source.units[0].locator, /markdown paragraphs/);
  assert.equal(source.data.toString("utf8").startsWith("# Goal"), true);
});

test("CSV parsing handles quoted separators, escaped quotes, multiline cells and semicolon dialects", () => {
  assert.deepEqual(parseCsv('Name;Notes\r\n"A; B";"A ""quoted"" note"\r\nC;"two\nlines"'), [
    ["Name", "Notes"],
    ["A; B", 'A "quoted" note'],
    ["C", "two\nlines"]
  ]);
});

test("CSV source units retain row and spreadsheet column locators", async () => {
  const source = await extractProjectSource({
    name: "budget.csv",
    data: Buffer.from("Item,Amount\nDesign,120\nResearch,240", "utf8")
  });
  assert.equal(source.extension, ".csv");
  assert.match(source.units[0].locator, /rows 1-3/);
  assert.match(source.units[0].text, /A1: Item/);
  assert.match(source.units[0].text, /B3: 240/);
});

test("text decoding supports UTF-16LE and UTF-16BE BOMs", async () => {
  const content = "Память проекта";
  const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(content, "utf16le")]);
  const beBody = Buffer.from(content, "utf16le");
  beBody.swap16();
  const be = Buffer.concat([Buffer.from([0xfe, 0xff]), beBody]);
  assert.match((await extractProjectSource({ name: "le.txt", data: le })).units[0].text, /Память проекта/);
  assert.match((await extractProjectSource({ name: "be.txt", data: be })).units[0].text, /Память проекта/);
});

test("source filename cleanup and Excel column labels are deterministic", () => {
  assert.equal(cleanFileName("  notes\nfinal.md  "), "notesfinal.md");
  assert.equal(columnName(1), "A");
  assert.equal(columnName(26), "Z");
  assert.equal(columnName(27), "AA");
  assert.equal(columnName(703), "AAA");
});

test("unsupported, empty, oversized and invalid Office files are rejected", async () => {
  await assert.rejects(extractProjectSource({ name: "macro.xlsm", data: Buffer.from("data") }), /не поддерживается/);
  await assert.rejects(extractProjectSource({ name: "empty.txt", data: Buffer.alloc(0) }), /Файл пуст/);
  await assert.rejects(extractProjectSource({ name: "large.txt", data: Buffer.alloc(MAX_FILE_BYTES + 1, 65) }), /превышает ограничение 15 МБ/);
  await assert.rejects(extractProjectSource({ name: "broken.xlsx", data: Buffer.from("not a zip") }), /не похоже на файл Office/);
  await assert.rejects(extractProjectSource({ name: "broken.pdf", data: Buffer.from("not a pdf") }), /не похоже на PDF/);
});

test("CSV with an unterminated quoted cell is rejected rather than silently misindexed", () => {
  assert.throws(() => parseCsv('heading\n"unterminated'), /незакрытую кавычку/);
});

test("PDF parser extracts searchable page text with a page locator", async () => {
  const data = fs.readFileSync(path.join(__dirname, "fixtures", "sample.pdf"));
  const source = await extractProjectSource({ name: "sample.pdf", data });
  assert.equal(source.units.length, 1);
  assert.equal(source.units[0].locator, "page 1");
  assert.match(source.units[0].text, /PDF memory is searchable/);
});

test("DOCX parser extracts raw text without running document macros", async () => {
  const data = fs.readFileSync(path.join(__dirname, "fixtures", "sample.docx"));
  const source = await extractProjectSource({ name: "sample.docx", data });
  assert.match(source.units[0].text, /DOCX continuity decisions survive model changes/);
  assert.match(source.units[0].locator, /document paragraphs/);
});

test("XLSX parser reads every workbook sheet and records sheet/row provenance", async () => {
  const data = fs.readFileSync(path.join(__dirname, "fixtures", "two-sheets.xlsx"));
  const source = await extractProjectSource({ name: "two-sheets.xlsx", data });
  assert.equal(source.units.length, 2);
  assert.ok(source.units.some((unit) => unit.locator.includes("sheet Decisions") && unit.text.includes("Keep author approval")));
  assert.ok(source.units.some((unit) => unit.locator.includes("sheet Budget") && unit.text.includes("42")));
});

test("Office ZIP expansion limits reject an oversized entry before parsing", async () => {
  const data = Buffer.from(fs.readFileSync(path.join(__dirname, "fixtures", "two-sheets.xlsx")));
  const centralEntry = data.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  assert.ok(centralEntry > 0);
  data.writeUInt32LE(0xffffffff, centralEntry + 24);
  await assert.rejects(extractProjectSource({ name: "oversized.xlsx", data }), /ZIP64 Office-файлы/);
});
