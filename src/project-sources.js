const crypto = require("node:crypto");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const MAX_FILE_BYTES = 15 * 1024 * 1024;
const MAX_FILES_PER_IMPORT = 5;
const MAX_PROJECT_SOURCE_BYTES = 75 * 1024 * 1024;
const MAX_ZIP_UNPACKED_BYTES = 64 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 3000;
const MAX_EXTRACTED_CHARS = 500_000;
const MAX_UNITS_PER_SOURCE = 1500;
const MAX_PDF_PAGES = 300;
const MAX_SPREADSHEET_ROWS = 15_000;
const MAX_SPREADSHEET_COLUMNS = 128;
const MAX_SPREADSHEET_SHEETS = 50;
const MAX_CSV_ROWS = 15_000;
const CHUNK_CHARS = 2400;
const SUPPORTED_EXTENSIONS = new Set([".pdf", ".docx", ".md", ".txt", ".csv", ".xlsx"]);

function cleanFileName(name) {
  const base = path.basename(String(name || "")).replace(/[\r\n\0]/g, "").trim().slice(0, 180);
  return base || "project-file";
}

function decodeText(buffer) {
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return new TextDecoder("utf-16le").decode(buffer.subarray(2));
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    let littleEndian = Buffer.from(buffer.subarray(2));
    if (littleEndian.length % 2) littleEndian = littleEndian.subarray(0, -1);
    littleEndian.swap16();
    return new TextDecoder("utf-16le").decode(littleEndian);
  }
  const input = buffer.length >= 3 && buffer.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))
    ? buffer.subarray(3)
    : buffer;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(input);
  } catch {
    const cyrillic = new TextDecoder("windows-1251").decode(input);
    const western = new TextDecoder("windows-1252").decode(input);
    const cyrillicCount = (cyrillic.match(/[А-Яа-яЁё]/g) || []).length;
    const westernCount = (western.match(/[A-Za-zÀ-ÿ]/g) || []).length;
    return cyrillicCount > westernCount ? cyrillic : western;
  }
}

function chunkLines(lines, locatorPrefix, maxChars = CHUNK_CHARS) {
  const units = [];
  let current = [];
  let length = 0;
  let firstIndex = 1;
  let lastIndex = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = String(lines[i] ?? "").trimEnd();
    if (!line.trim()) continue;
    const nextLength = line.length + (current.length ? 1 : 0);
    if (current.length && length + nextLength > maxChars) {
      units.push({ locator: `${locatorPrefix} ${firstIndex}-${lastIndex}`, text: current.join("\n") });
      if (units.length >= MAX_UNITS_PER_SOURCE) return units;
      current = [];
      length = 0;
      firstIndex = i + 1;
    }
    current.push(line);
    length += nextLength;
    lastIndex = i + 1;
  }
  if (current.length && units.length < MAX_UNITS_PER_SOURCE) {
    units.push({ locator: `${locatorPrefix} ${firstIndex}-${lastIndex}`, text: current.join("\n") });
  }
  return units;
}

function paragraphUnits(text, label) {
  const paragraphs = String(text || "").replace(/\r\n?/g, "\n").split(/\n\s*\n/).map((part) => part.trim()).filter(Boolean);
  if (!paragraphs.length && String(text || "").trim()) paragraphs.push(String(text).trim());
  const lines = [];
  let paragraphCount = 0;
  for (const paragraph of paragraphs) {
    if (paragraph.length <= CHUNK_CHARS) {
      lines.push(paragraph);
      paragraphCount += 1;
      continue;
    }
    for (let offset = 0; offset < paragraph.length; offset += CHUNK_CHARS) {
      lines.push(paragraph.slice(offset, offset + CHUNK_CHARS));
      paragraphCount += 1;
    }
  }
  return chunkLines(lines, `${label} paragraphs`);
}

function detectPdf(buffer) {
  return buffer.subarray(0, Math.min(buffer.length, 1024)).includes(Buffer.from("%PDF-"));
}

function isZip(buffer) {
  return buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && [0x03, 0x05, 0x07].includes(buffer[2]) && [0x04, 0x06, 0x08].includes(buffer[3]);
}

function validateZipLimits(buffer) {
  const signature = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
  const eocd = buffer.lastIndexOf(signature, buffer.length - 22);
  if (eocd < Math.max(0, buffer.length - 65_557)) throw new Error("Office-файл повреждён: не найдена центральная ZIP-директория.");
  const entries = buffer.readUInt16LE(eocd + 10);
  const centralSize = buffer.readUInt32LE(eocd + 12);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  if (entries === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    throw new Error("ZIP64 Office-файлы пока не поддерживаются.");
  }
  if (entries > MAX_ZIP_ENTRIES) throw new Error(`Office-файл содержит более ${MAX_ZIP_ENTRIES} элементов.`);
  if (centralOffset + centralSize > eocd || centralOffset + centralSize > buffer.length) {
    throw new Error("Office-файл повреждён: неверные границы ZIP-директории.");
  }
  let position = centralOffset;
  let unpackedBytes = 0;
  for (let index = 0; index < entries; index += 1) {
    if (position + 46 > eocd || buffer.readUInt32LE(position) !== 0x02014b50) {
      throw new Error("Office-файл повреждён: неверная запись ZIP-директории.");
    }
    const uncompressedSize = buffer.readUInt32LE(position + 24);
    if (uncompressedSize === 0xffffffff) throw new Error("ZIP64 Office-файлы пока не поддерживаются.");
    unpackedBytes += uncompressedSize;
    if (unpackedBytes > MAX_ZIP_UNPACKED_BYTES) {
      throw new Error("Office-файл превышает лимит 64 МБ после распаковки.");
    }
    position += 46 + buffer.readUInt16LE(position + 28) + buffer.readUInt16LE(position + 30) + buffer.readUInt16LE(position + 32);
  }
  if (position > centralOffset + centralSize) throw new Error("Office-файл повреждён: центральная ZIP-директория некорректна.");
}

function csvDelimiter(text) {
  const firstLine = String(text).split(/\r?\n/, 1)[0] || "";
  const candidates = [",", ";", "\t", "|"];
  let selected = ",";
  let highest = 0;
  for (const delimiter of candidates) {
    let quoted = false;
    let count = 0;
    for (let i = 0; i < firstLine.length; i += 1) {
      if (firstLine[i] === '"') {
        if (quoted && firstLine[i + 1] === '"') i += 1;
        else quoted = !quoted;
      } else if (!quoted && firstLine[i] === delimiter) count += 1;
    }
    if (count > highest) { highest = count; selected = delimiter; }
  }
  return selected;
}

function parseCsv(text) {
  const delimiter = csvDelimiter(text);
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  const input = String(text).replace(/^\uFEFF/, "");
  for (let i = 0; i < input.length; i += 1) {
    const char = input[i];
    if (inQuotes) {
      if (char === '"' && input[i + 1] === '"') { field += '"'; i += 1; }
      else if (char === '"') inQuotes = false;
      else field += char;
    } else if (char === '"' && field.length === 0) {
      inQuotes = true;
    } else if (char === delimiter) {
      row.push(field); field = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && input[i + 1] === "\n") i += 1;
      row.push(field); field = "";
      if (row.some((value) => value.trim() !== "")) rows.push(row);
      row = [];
      if (rows.length > MAX_CSV_ROWS) throw new Error(`В таблице больше ${MAX_CSV_ROWS} строк; импорт остановлен.`);
    } else {
      field += char;
    }
  }
  if (inQuotes) throw new Error("CSV содержит незакрытую кавычку; проверь файл и повтори импорт.");
  row.push(field);
  if (row.some((value) => value.trim() !== "")) rows.push(row);
  if (rows.length > MAX_CSV_ROWS) throw new Error(`В таблице больше ${MAX_CSV_ROWS} строк; импорт остановлен.`);
  return rows;
}

function csvUnits(rows) {
  const lines = rows.slice(0, MAX_CSV_ROWS).map((row, rowIndex) => {
    const cells = row.slice(0, MAX_SPREADSHEET_COLUMNS).map((value, columnIndex) => {
      const column = columnName(columnIndex + 1);
      return `${column}${rowIndex + 1}: ${String(value).slice(0, 500)}`;
    });
    return `Row ${rowIndex + 1}: ${cells.join(" | ")}`;
  });
  return chunkLines(lines, "rows");
}

function columnName(number) {
  let value = number;
  let result = "";
  while (value > 0) {
    const remainder = (value - 1) % 26;
    result = String.fromCharCode(65 + remainder) + result;
    value = Math.floor((value - 1) / 26);
  }
  return result;
}

function sheetCellText(value) {
  if (value == null) return "";
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map(sheetCellText).filter(Boolean).join(" ");
  if (typeof value === "object") {
    if (Array.isArray(value.richText)) return value.richText.map((part) => part.text || "").join("");
    if (value.formula) return `formula=${value.formula}${value.result != null ? `; result=${sheetCellText(value.result)}` : ""}`;
    if (value.text != null) return String(value.text);
    if (value.result != null) return sheetCellText(value.result);
    return "";
  }
  return "";
}

function xlsxUnits(sheets) {
  const units = [];
  for (const sheet of sheets.slice(0, MAX_SPREADSHEET_SHEETS)) {
    const rows = Array.isArray(sheet.data) ? sheet.data.slice(0, MAX_SPREADSHEET_ROWS) : [];
    let rowLines = [];
    let firstRow = 1;
    for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
      const row = Array.isArray(rows[rowIndex]) ? rows[rowIndex] : [];
      const cells = [];
      for (let columnIndex = 0; columnIndex < Math.min(row.length, MAX_SPREADSHEET_COLUMNS); columnIndex += 1) {
        const text = sheetCellText(row[columnIndex]);
        if (text) cells.push(`${columnName(columnIndex + 1)}${rowIndex + 1}: ${text.slice(0, 500)}`);
      }
      if (cells.length) rowLines.push(`Row ${rowIndex + 1}: ${cells.join(" | ")}`);
      const boundary = rowLines.join("\n").length >= CHUNK_CHARS || rowIndex === rows.length - 1;
      if (boundary && rowLines.length) {
        units.push({ locator: `sheet ${String(sheet.sheet || "Sheet").slice(0, 100)}, rows ${firstRow}-${rowIndex + 1}`, text: rowLines.join("\n") });
        if (units.length >= MAX_UNITS_PER_SOURCE) return units;
        rowLines = [];
        firstRow = rowIndex + 2;
      }
    }
    if (rows.length > MAX_SPREADSHEET_ROWS) {
      units.push({ locator: `sheet ${String(sheet.sheet || "Sheet").slice(0, 100)}`, text: `[Only the first ${MAX_SPREADSHEET_ROWS} rows were indexed.]` });
    }
  }
  if (sheets.length > MAX_SPREADSHEET_SHEETS) {
    units.push({ locator: "workbook", text: `[Only the first ${MAX_SPREADSHEET_SHEETS} sheets were indexed.]` });
  }
  return units.slice(0, MAX_UNITS_PER_SOURCE);
}

function capUnits(units) {
  let remaining = MAX_EXTRACTED_CHARS;
  const output = [];
  for (const unit of units) {
    if (remaining <= 0) break;
    const text = String(unit.text || "").slice(0, remaining);
    if (text.trim()) output.push({ locator: String(unit.locator || "source").slice(0, 180), text });
    remaining -= text.length;
  }
  return output;
}

async function extractPdf(buffer) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const standardFontDir = path.resolve(path.dirname(require.resolve("pdfjs-dist/legacy/build/pdf.mjs")), "../../standard_fonts") + path.sep;
  const standardFontDataUrl = pathToFileURL(standardFontDir).href;
  const task = pdfjs.getDocument({
    data: new Uint8Array(buffer),
    isEvalSupported: false,
    useSystemFonts: false,
    standardFontDataUrl
  });
  const units = [];
  try {
    const document = await task.promise;
    if (document.numPages > MAX_PDF_PAGES) {
      throw new Error(`PDF содержит ${document.numPages} страниц; максимум для alpha — ${MAX_PDF_PAGES}.`);
    }
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
      const page = await document.getPage(pageNumber);
      const content = await page.getTextContent();
      const pageText = content.items.map((item) => typeof item.str === "string" ? item.str : "").filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
      page.cleanup();
      if (!pageText) continue;
      for (let offset = 0; offset < pageText.length; offset += CHUNK_CHARS) {
        units.push({ locator: `page ${pageNumber}${pageText.length > CHUNK_CHARS ? `, part ${Math.floor(offset / CHUNK_CHARS) + 1}` : ""}`, text: pageText.slice(offset, offset + CHUNK_CHARS) });
        if (units.length >= MAX_UNITS_PER_SOURCE) return units;
      }
    }
    if (!units.length) throw new Error("В PDF не найден текстовый слой. Сканированные PDF пока не поддерживаются; для них потребуется OCR.");
    return units;
  } finally {
    await task.destroy().catch(() => {});
  }
}

async function extractDocx(buffer) {
  const mammoth = require("mammoth");
  const result = await mammoth.extractRawText({ buffer });
  const units = paragraphUnits(result.value || "", "document");
  if (!units.length) throw new Error("В DOCX не найден текст для индексации.");
  return { units, warnings: (result.messages || []).map((message) => String(message.message || "").slice(0, 240)).slice(0, 20) };
}

async function extractXlsx(buffer) {
  const { default: readExcelFile } = await import("read-excel-file/node");
  const sheets = await readExcelFile(buffer);
  const units = xlsxUnits(sheets);
  if (!units.length) throw new Error("В XLSX не найдено содержимое листов для индексации.");
  return units;
}

async function extractProjectSource(input) {
  const name = cleanFileName(input?.name);
  const extension = path.extname(name).toLowerCase();
  if (!SUPPORTED_EXTENSIONS.has(extension)) {
    throw new Error(`Формат ${extension || "без расширения"} пока не поддерживается. Допустимы PDF, DOCX, MD, TXT, CSV и XLSX.`);
  }
  const data = input?.data instanceof Uint8Array
    ? Buffer.from(input.data)
    : input?.data instanceof ArrayBuffer
      ? Buffer.from(input.data)
      : Buffer.isBuffer(input?.data)
        ? input.data
        : null;
  if (!data || data.length === 0) throw new Error("Файл пуст или не удалось прочитать его данные.");
  if (data.length > MAX_FILE_BYTES) throw new Error(`Файл ${name} превышает ограничение 15 МБ.`);
  if (extension === ".pdf" && !detectPdf(data)) throw new Error(`${name}: содержимое не похоже на PDF.`);
  if ([".docx", ".xlsx"].includes(extension) && !isZip(data)) throw new Error(`${name}: содержимое не похоже на файл Office ${extension}.`);
  if ([".docx", ".xlsx"].includes(extension)) validateZipLimits(data);

  let units;
  let warnings = [];
  if (extension === ".pdf") units = await extractPdf(data);
  else if (extension === ".docx") {
    const parsed = await extractDocx(data);
    units = parsed.units;
    warnings = parsed.warnings;
  } else if (extension === ".xlsx") units = await extractXlsx(data);
  else if (extension === ".csv") {
    const rows = parseCsv(decodeText(data));
    if (!rows.length) throw new Error(`${name}: таблица пуста.`);
    units = csvUnits(rows);
  } else {
    const text = decodeText(data).replace(/\0/g, "").trim();
    if (!text) throw new Error(`${name}: текст не найден.`);
    units = paragraphUnits(text, extension === ".md" ? "markdown" : "text");
  }

  units = capUnits(units);
  if (!units.length) throw new Error(`${name}: не удалось извлечь содержимое для поиска.`);
  const extractedChars = units.reduce((sum, unit) => sum + unit.text.length, 0);
  return {
    id: crypto.randomUUID(),
    name,
    extension,
    mimeType: String(input?.mimeType || "application/octet-stream").slice(0, 120),
    sizeBytes: data.length,
    sha256: crypto.createHash("sha256").update(data).digest("hex"),
    addedAt: new Date().toISOString(),
    extractedChars,
    unitCount: units.length,
    warnings,
    units,
    data
  };
}

module.exports = {
  MAX_FILE_BYTES,
  MAX_FILES_PER_IMPORT,
  MAX_PROJECT_SOURCE_BYTES,
  MAX_EXTRACTED_CHARS,
  SUPPORTED_EXTENSIONS,
  cleanFileName,
  parseCsv,
  columnName,
  extractProjectSource
};
