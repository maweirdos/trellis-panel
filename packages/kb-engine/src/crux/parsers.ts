/**
 * Crux Multi-Format Document Processors (`DocumentProcessor` pipeline).
 *
 * Reuses Crux's already-installed libraries dynamically at runtime (`js-yaml`,
 * `csv-parse/sync`, `parse5`, `fflate`, `mammoth`, `pdfjs-dist`) with zero
 * static npm dependencies and built-in Node (`node:zlib`) + pure-TS fallbacks
 * so standalone `team-service` handles MD/TXT/Code/JSON/CSV/HTML/DOCX/XLSX
 * natively without desktop dependencies.
 */

import { createRequire } from "node:module";
import { basename, extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { inflateRawSync } from "node:zlib";
import {
  getFrontmatterYaml,
  parseSimpleYaml,
  stripFrontmatter,
} from "@kb-engine/upstream/metadata";
import type { DocumentProcessor } from "@kb-engine/upstream/processors";
import type { KbDocumentFormat } from "./types";

export const PARSER_PIPELINE_FINGERPRINT = "crux-parsers-v1";

export interface ParsedDocument {
  title: string;
  markdown: string;
  format: KbDocumentFormat;
  tags: string[];
  covers?: string[];
  summary?: string;
  stale?: boolean;
  staleReason?: string;
  frontmatter?: Record<string, unknown>;
  isCode: boolean;
  processorFingerprint: string;
}

const CODE_EXTENSIONS = new Set([
  ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs",
  ".py", ".go", ".rs", ".java", ".kt", ".c", ".cpp", ".h", ".hpp", ".cs",
  ".sql", ".css", ".scss", ".less", ".yaml", ".yml", ".toml", ".ini",
  ".sh", ".bash", ".zsh", ".ps1", ".bat", ".cmd", ".vue", ".svelte", ".xml", ".graphql",
]);

const CODE_LANG_MAP: Record<string, string> = {
  ".ts": "typescript", ".tsx": "tsx", ".mts": "typescript", ".cts": "typescript",
  ".js": "javascript", ".jsx": "jsx", ".mjs": "javascript", ".cjs": "javascript",
  ".py": "python", ".go": "go", ".rs": "rust", ".java": "java", ".kt": "kotlin",
  ".c": "c", ".cpp": "cpp", ".cs": "csharp", ".sql": "sql", ".css": "css",
  ".scss": "scss", ".yaml": "yaml", ".yml": "yaml", ".toml": "toml",
  ".sh": "bash", ".ps1": "powershell", ".vue": "vue", ".svelte": "svelte", ".xml": "xml",
};

const optionalModuleCache = new Map<string, unknown | null>();

/**
 * Runtime optional module loader that avoids static bundler/TypeScript resolution
 * errors when running inside minimal packages (e.g. standalone `team-service`).
 */
async function loadOptionalModule<T>(specifier: string): Promise<T | null> {
  if (optionalModuleCache.has(specifier)) {
    return optionalModuleCache.get(specifier) as T | null;
  }
  const loaders: Array<() => Promise<unknown>> = [
    () => import(/* @vite-ignore */ specifier),
    async () => {
      const req = createRequire(import.meta.url);
      const resolved = req.resolve(specifier);
      return import(/* @vite-ignore */ pathToFileURL(resolved).href);
    },
    async () => {
      const req = createRequire(join(process.cwd(), "package.json"));
      const resolved = req.resolve(specifier);
      return import(/* @vite-ignore */ pathToFileURL(resolved).href);
    },
  ];
  for (const load of loaders) {
    try {
      const mod = await load();
      if (mod) {
        optionalModuleCache.set(specifier, mod);
        return mod as T;
      }
    } catch {
      // Try next resolution strategy
    }
  }
  optionalModuleCache.set(specifier, null);
  return null;
}

export function detectDocumentFormat(filename: string): KbDocumentFormat {
  const ext = extname(filename).toLowerCase();
  if (ext === ".md" || ext === ".markdown" || ext === ".mdx") return "md";
  if (ext === ".txt" || ext === ".log") return "txt";
  if (ext === ".pdf") return "pdf";
  if (ext === ".docx") return "docx";
  if (ext === ".xlsx") return "xlsx";
  if (ext === ".csv" || ext === ".tsv") return "csv";
  if (ext === ".json" || ext === ".jsonl") return "json";
  if (ext === ".html" || ext === ".htm") return "html";
  if (CODE_EXTENSIONS.has(ext)) return "code";
  return "txt";
}

export const SUPPORTED_INGEST_EXTENSIONS = new Set([
  ".md", ".markdown", ".mdx", ".txt", ".pdf", ".docx", ".xlsx",
  ".csv", ".tsv", ".json", ".jsonl", ".html", ".htm", ...CODE_EXTENSIONS,
]);

function decodeUtf8(bytes: Uint8Array): string {
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function firstMarkdownHeading(markdown: string): string | null {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n").slice(0, 40);
  for (const line of lines) {
    const m = /^#\s+(.{1,120})\s*$/.exec(line.trim());
    if (m) return m[1]!.replace(/#+\s*$/, "").trim();
  }
  return null;
}

function fallbackTitle(filename: string): string {
  const base = basename(filename);
  const ext = extname(base);
  return ext ? base.slice(0, -ext.length) : base;
}

function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return Array.from(new Set(value.map(v => String(v).trim()).filter(Boolean)));
  }
  if (typeof value === "string" && value.trim()) {
    return Array.from(new Set(value.split(/[,，]/).map(s => s.trim()).filter(Boolean)));
  }
  return [];
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&amp;/g, "&");
}

/* ---------------- Built-in ZIP reader (node:zlib, zero external deps) ---------------- */

function readZipEntriesNode(bytes: Uint8Array): Map<string, Uint8Array> {
  const entries = new Map<string, Uint8Array>();
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // Locate End of Central Directory (EOCD) signature 0x06054b50
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return entries;

  const cdCount = buf.readUInt16LE(eocdOffset + 10);
  let offset = buf.readUInt32LE(eocdOffset + 16);

  for (let i = 0; i < cdCount && offset + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buf.readUInt16LE(offset + 10);
    const compSize = buf.readUInt32LE(offset + 20);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localHeaderOffset = buf.readUInt32LE(offset + 42);
    const name = buf.subarray(offset + 46, offset + 46 + nameLen).toString("utf8");
    offset += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith("/") || localHeaderOffset + 30 > buf.length) continue;
    if (buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;

    const lhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) continue;

    const compressed = buf.subarray(dataStart, dataEnd);
    try {
      if (method === 0) {
        entries.set(name, new Uint8Array(compressed));
      } else if (method === 8) {
        entries.set(name, new Uint8Array(inflateRawSync(compressed)));
      }
    } catch {
      // Skip unreadable entry
    }
  }
  return entries;
}

async function readZipEntries(bytes: Uint8Array): Promise<Map<string, Uint8Array>> {
  type FflateMod = { unzipSync?: (data: Uint8Array) => Record<string, Uint8Array> };
  const fflate = await loadOptionalModule<FflateMod>("fflate");
  if (fflate?.unzipSync) {
    try {
      const files = fflate.unzipSync(bytes);
      return new Map(Object.entries(files));
    } catch {
      // Fall back to built-in zlib reader
    }
  }
  return readZipEntriesNode(bytes);
}

/* ---------------- HTML -> Markdown ---------------- */

interface Parse5Node {
  nodeName: string;
  tagName?: string;
  value?: string;
  attrs?: Array<{ name: string; value: string }>;
  childNodes?: Parse5Node[];
}

function htmlFallbackToMarkdown(html: string): { title: string | null; markdown: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeXmlEntities(titleMatch[1]!.replace(/\s+/g, " ").trim()) : null;

  let text = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|svg|iframe)[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, lvl, inner) => `\n\n${"#".repeat(Number(lvl))} ${inner.replace(/<[^>]+>/g, "").trim()}\n\n`)
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner) => `\n- ${inner.replace(/<[^>]+>/g, "").trim()}`)
    .replace(/<pre[^>]*><code[^>]*>([\s\S]*?)<\/code><\/pre>/gi, (_m, code) => `\n\n\`\`\`\n${decodeXmlEntities(code)}\n\`\`\`\n\n`)
    .replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_m, code) => `\`${decodeXmlEntities(code)}\``)
    .replace(/<(?:p|div|section|article|tr|br|hr)[^>]*\/?>/gi, "\n")
    .replace(/<(?:td|th)[^>]*>/gi, " | ")
    .replace(/<[^>]+>/g, "");

  text = decodeXmlEntities(text)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return { title, markdown: text };
}

async function parseHtmlToMarkdown(html: string): Promise<{ title: string | null; markdown: string }> {
  type Parse5Mod = { parse?: (input: string) => Parse5Node };
  const parse5 = await loadOptionalModule<Parse5Mod>("parse5");
  if (!parse5?.parse) {
    return htmlFallbackToMarkdown(html);
  }

  try {
    const doc = parse5.parse(html);
    let pageTitle: string | null = null;
    const out: string[] = [];
    const SKIP_TAGS = new Set(["script", "style", "noscript", "svg", "iframe", "template", "head"]);

    const collectText = (node: Parse5Node): string => {
      if (node.nodeName === "#text") return node.value ?? "";
      if (!node.childNodes) return "";
      return node.childNodes.map(collectText).join("");
    };

    const walk = (node: Parse5Node): void => {
      const tag = (node.tagName ?? node.nodeName).toLowerCase();
      if (tag === "title" && !pageTitle) {
        const t = collectText(node).replace(/\s+/g, " ").trim();
        if (t) pageTitle = t;
        return;
      }
      if (SKIP_TAGS.has(tag)) {
        if (tag === "head" && node.childNodes) {
          for (const child of node.childNodes) {
            if ((child.tagName ?? child.nodeName).toLowerCase() === "title") walk(child);
          }
        }
        return;
      }
      if (node.nodeName === "#text") {
        const txt = (node.value ?? "").replace(/\s+/g, " ");
        if (txt.trim()) out.push(txt);
        return;
      }
      if (/^h[1-6]$/.test(tag)) {
        const lvl = Number(tag[1]);
        const heading = collectText(node).replace(/\s+/g, " ").trim();
        if (heading) out.push(`\n\n${"#".repeat(lvl)} ${heading}\n\n`);
        return;
      }
      if (tag === "pre") {
        const code = collectText(node).trimEnd();
        if (code) out.push(`\n\n\`\`\`\n${code}\n\`\`\`\n\n`);
        return;
      }
      if (tag === "code") {
        const code = collectText(node).trim();
        if (code) out.push(`\`${code}\``);
        return;
      }
      if (tag === "li") {
        const item = collectText(node).replace(/\s+/g, " ").trim();
        if (item) out.push(`\n- ${item}`);
        return;
      }
      if (tag === "tr") {
        const cells = (node.childNodes ?? [])
          .filter(c => ["td", "th"].includes((c.tagName ?? "").toLowerCase()))
          .map(c => collectText(c).replace(/\s+/g, " ").trim());
        if (cells.length > 0) out.push(`\n| ${cells.join(" | ")} |`);
        return;
      }
      const isBlock = ["p", "div", "section", "article", "main", "header", "footer", "blockquote", "ul", "ol", "table", "br", "hr"].includes(tag);
      if (isBlock) out.push("\n");
      for (const child of node.childNodes ?? []) walk(child);
      if (isBlock) out.push("\n");
    };

    walk(doc);
    const markdown = out.join("")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();

    return { title: pageTitle, markdown };
  } catch {
    return htmlFallbackToMarkdown(html);
  }
}

/* ---------------- CSV -> Markdown ---------------- */

function parseCsvFallback(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell.trim());
      cell = "";
    } else if (ch === "\n") {
      row.push(cell.trim());
      if (row.some(c => c.length > 0)) rows.push(row);
      row = [];
      cell = "";
    } else if (ch !== "\r") {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell.trim());
    if (row.some(c => c.length > 0)) rows.push(row);
  }
  return rows;
}

function rowsToMarkdownTable(rows: string[][], maxRows = 5000): string {
  if (rows.length === 0) return "";
  const capped = rows.slice(0, maxRows);
  const colCount = Math.max(...capped.map(r => r.length));
  if (colCount === 0) return "";

  const escapeCell = (v: string): string => v.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
  const normalizeRow = (r: string[]): string => {
    const cells: string[] = [];
    for (let i = 0; i < colCount; i++) cells.push(escapeCell(r[i] ?? ""));
    return `| ${cells.join(" | ")} |`;
  };

  const lines = [
    normalizeRow(capped[0]!),
    `| ${Array.from({ length: colCount }, () => "---").join(" | ")} |`,
    ...capped.slice(1).map(normalizeRow),
  ];
  return lines.join("\n");
}

async function parseCsvToMarkdown(text: string, filename: string): Promise<string> {
  const delimiter = extname(filename).toLowerCase() === ".tsv" ? "\t" : ",";
  type CsvParseMod = { parse?: (input: string, opts?: Record<string, unknown>) => string[][] };
  const csvParse = await loadOptionalModule<CsvParseMod>("csv-parse/sync");
  let rows: string[][] = [];
  if (csvParse?.parse) {
    try {
      rows = csvParse.parse(text, { delimiter, relax_column_count: true, skip_empty_lines: true });
    } catch {
      rows = parseCsvFallback(text, delimiter);
    }
  } else {
    rows = parseCsvFallback(text, delimiter);
  }
  return rowsToMarkdownTable(rows);
}

/* ---------------- DOCX -> Markdown ---------------- */

async function parseDocxToMarkdown(bytes: Uint8Array): Promise<string> {
  type MammothMod = {
    convertToHtml?: (input: { buffer: Buffer }) => Promise<{ value: string }>;
    extractRawText?: (input: { buffer: Buffer }) => Promise<{ value: string }>;
    default?: {
      convertToHtml?: (input: { buffer: Buffer }) => Promise<{ value: string }>;
      extractRawText?: (input: { buffer: Buffer }) => Promise<{ value: string }>;
    };
  };
  const mammothMod = await loadOptionalModule<MammothMod>("mammoth");
  const mammoth = mammothMod?.convertToHtml ? mammothMod : mammothMod?.default;

  if (mammoth?.convertToHtml) {
    try {
      const res = await mammoth.convertToHtml({ buffer: Buffer.from(bytes) });
      if (res?.value) {
        const { markdown } = await parseHtmlToMarkdown(res.value);
        if (markdown) return markdown;
      }
    } catch {
      // Fall through to XML extraction
    }
  }

  // Zero-dependency fallback: extract word/document.xml paragraphs directly from DOCX ZIP
  const entries = await readZipEntries(bytes);
  const xmlBytes = entries.get("word/document.xml");
  if (!xmlBytes) {
    throw new Error("DOCX archive missing word/document.xml");
  }
  const xml = decodeUtf8(xmlBytes);
  const paragraphs: string[] = [];
  for (const pMatch of xml.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g)) {
    const pBody = pMatch[1]!;
    const styleMatch = pBody.match(/<w:pStyle\s+w:val="Heading(\d)"/i);
    const texts: string[] = [];
    for (const tMatch of pBody.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)) {
      texts.push(decodeXmlEntities(tMatch[1]!));
    }
    const line = texts.join("").trim();
    if (!line) continue;
    if (styleMatch) {
      const lvl = Math.min(6, Math.max(1, Number(styleMatch[1])));
      paragraphs.push(`${"#".repeat(lvl)} ${line}`);
    } else {
      paragraphs.push(line);
    }
  }
  return paragraphs.join("\n\n");
}

/* ---------------- XLSX -> Markdown ---------------- */

function colLettersToIndex(ref: string): number {
  const letters = ref.replace(/\d+/g, "").toUpperCase();
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, idx - 1);
}

async function parseXlsxToMarkdown(bytes: Uint8Array): Promise<string> {
  const entries = await readZipEntries(bytes);
  if (entries.size === 0) throw new Error("Invalid XLSX archive");

  // 1. Parse shared strings table
  const sharedStrings: string[] = [];
  const ssBytes = entries.get("xl/sharedStrings.xml");
  if (ssBytes) {
    const ssXml = decodeUtf8(ssBytes);
    for (const siMatch of ssXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
      const parts: string[] = [];
      for (const tMatch of siMatch[1]!.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)) {
        parts.push(decodeXmlEntities(tMatch[1]!));
      }
      sharedStrings.push(parts.join(""));
    }
  }

  // 2. Discover sheet names & paths
  const sheetNames: string[] = [];
  const wbBytes = entries.get("xl/workbook.xml");
  if (wbBytes) {
    const wbXml = decodeUtf8(wbBytes);
    for (const m of wbXml.matchAll(/<sheet\b[^>]*\bname="([^"]+)"/g)) {
      sheetNames.push(decodeXmlEntities(m[1]!));
    }
  }

  const sheetFiles = Array.from(entries.keys())
    .filter(k => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
    .sort((a, b) => {
      const na = Number(a.match(/sheet(\d+)\.xml/i)?.[1] ?? 0);
      const nb = Number(b.match(/sheet(\d+)\.xml/i)?.[1] ?? 0);
      return na - nb;
    });

  const sections: string[] = [];
  for (let i = 0; i < sheetFiles.length; i++) {
    const sheetPath = sheetFiles[i]!;
    const sheetName = sheetNames[i] ?? `Sheet${i + 1}`;
    const xml = decodeUtf8(entries.get(sheetPath)!);
    const rows: string[][] = [];

    for (const rowMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const rowCells: string[] = [];
      for (const cMatch of rowMatch[1]!.matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
        const attrs = cMatch[1]!;
        const body = cMatch[2]!;
        const refMatch = attrs.match(/\br="([A-Z]+\d+)"/i);
        const typeMatch = attrs.match(/\bt="([^"]+)"/i);
        const cellType = typeMatch ? typeMatch[1] : "";
        const colIdx = refMatch ? colLettersToIndex(refMatch[1]!) : rowCells.length;

        let val = "";
        if (cellType === "inlineStr") {
          const tParts: string[] = [];
          for (const tm of body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)) tParts.push(decodeXmlEntities(tm[1]!));
          val = tParts.join("");
        } else {
          const vMatch = body.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
          const rawV = vMatch ? decodeXmlEntities(vMatch[1]!) : "";
          if (cellType === "s") {
            const idx = Number(rawV);
            val = Number.isInteger(idx) && sharedStrings[idx] !== undefined ? sharedStrings[idx]! : rawV;
          } else if (cellType === "b") {
            val = rawV === "1" ? "TRUE" : "FALSE";
          } else {
            val = rawV;
          }
        }
        while (rowCells.length < colIdx) rowCells.push("");
        rowCells[colIdx] = val;
      }
      if (rowCells.some(c => c.trim().length > 0)) rows.push(rowCells);
    }

    if (rows.length > 0) {
      sections.push(`<!-- sheet:${sheetName} -->\n## ${sheetName}\n\n${rowsToMarkdownTable(rows)}`);
    }
  }

  return sections.join("\n\n");
}

/* ---------------- PDF -> Markdown (via pdfjs-dist) ---------------- */

async function parsePdfToMarkdown(bytes: Uint8Array): Promise<string> {
  type PdfJsMod = {
    getDocument?: (params: Record<string, unknown>) => {
      promise: Promise<{
        numPages: number;
        getPage: (n: number) => Promise<{
          getTextContent: () => Promise<{ items: Array<{ str?: string; hasEOL?: boolean }> }>;
        }>;
        destroy?: () => Promise<void>;
      }>;
    };
  };

  const pdfjs =
    (await loadOptionalModule<PdfJsMod>("pdfjs-dist/legacy/build/pdf.mjs")) ??
    (await loadOptionalModule<PdfJsMod>("pdfjs-dist"));

  if (!pdfjs?.getDocument) {
    throw new Error("PDF parser (pdfjs-dist) is unavailable in this runtime");
  }

  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    useSystemFonts: true,
    isEvalSupported: false,
    disableFontFace: true,
    verbosity: 0,
  });

  const pdfDoc = await loadingTask.promise;
  try {
    const pages: string[] = [];
    for (let pageNo = 1; pageNo <= pdfDoc.numPages; pageNo++) {
      const page = await pdfDoc.getPage(pageNo);
      const content = await page.getTextContent();
      const parts: string[] = [];
      for (const item of content.items) {
        if (typeof item.str === "string") {
          parts.push(item.str);
          parts.push(item.hasEOL ? "\n" : " ");
        }
      }
      const text = parts.join("").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
      if (text) {
        pages.push(`<!-- page:${pageNo} -->\n${text}`);
      }
    }
    return pages.join("\n\n");
  } finally {
    await pdfDoc.destroy?.().catch(() => {});
  }
}

/* ---------------- YAML Frontmatter Helper ---------------- */

async function parseFrontmatterObject(yamlText: string): Promise<Record<string, unknown>> {
  type JsYamlMod = { load?: (input: string) => unknown; default?: { load?: (input: string) => unknown } };
  const jsYaml = await loadOptionalModule<JsYamlMod>("js-yaml");
  const loadFn = jsYaml?.load ?? jsYaml?.default?.load;
  if (loadFn) {
    try {
      const loaded = loadFn(yamlText);
      if (loaded && typeof loaded === "object" && !Array.isArray(loaded)) {
        return loaded as Record<string, unknown>;
      }
    } catch {
      // Fall back to built-in parser
    }
  }
  return parseSimpleYaml(yamlText);
}

/* ---------------- Main Entrypoint ---------------- */

/**
 * Parse raw file bytes into structured Markdown + frontmatter metadata.
 */
export async function parseDocumentBuffer(
  filename: string,
  bytes: Uint8Array,
  overrideTitle?: string
): Promise<ParsedDocument> {
  const format = detectDocumentFormat(filename);
  const ext = extname(filename).toLowerCase();

  if (format === "md") {
    const raw = decodeUtf8(bytes);
    const fmYaml = getFrontmatterYaml(raw);
    const frontmatter = fmYaml ? await parseFrontmatterObject(fmYaml) : undefined;
    const body = stripFrontmatter(raw).trim();
    const fmTitle = typeof frontmatter?.title === "string" && frontmatter.title.trim()
      ? frontmatter.title.trim()
      : null;
    const title = overrideTitle?.trim() || fmTitle || firstMarkdownHeading(body) || fallbackTitle(filename);
    const tags = asStringArray(frontmatter?.tags);
    const covers = asStringArray(frontmatter?.covers);
    const summary = typeof frontmatter?.summary === "string" ? frontmatter.summary.trim() : undefined;
    const stale = typeof frontmatter?.stale === "boolean" ? frontmatter.stale : undefined;
    const staleReason = typeof frontmatter?.stale_reason === "string" ? frontmatter.stale_reason
      : typeof frontmatter?.staleReason === "string" ? frontmatter.staleReason : undefined;

    return {
      title,
      markdown: raw,
      format: "md",
      tags,
      ...(covers.length > 0 ? { covers } : {}),
      ...(summary ? { summary } : {}),
      ...(stale !== undefined ? { stale } : {}),
      ...(staleReason ? { staleReason } : {}),
      ...(frontmatter ? { frontmatter } : {}),
      isCode: false,
      processorFingerprint: `${PARSER_PIPELINE_FINGERPRINT}:md`,
    };
  }

  if (format === "pdf") {
    const markdown = await parsePdfToMarkdown(bytes);
    return {
      title: overrideTitle?.trim() || fallbackTitle(filename),
      markdown,
      format: "pdf",
      tags: [],
      isCode: false,
      processorFingerprint: `${PARSER_PIPELINE_FINGERPRINT}:pdf`,
    };
  }

  if (format === "docx") {
    const markdown = await parseDocxToMarkdown(bytes);
    return {
      title: overrideTitle?.trim() || firstMarkdownHeading(markdown) || fallbackTitle(filename),
      markdown,
      format: "docx",
      tags: [],
      isCode: false,
      processorFingerprint: `${PARSER_PIPELINE_FINGERPRINT}:docx`,
    };
  }

  if (format === "xlsx") {
    const markdown = await parseXlsxToMarkdown(bytes);
    return {
      title: overrideTitle?.trim() || fallbackTitle(filename),
      markdown,
      format: "xlsx",
      tags: [],
      isCode: false,
      processorFingerprint: `${PARSER_PIPELINE_FINGERPRINT}:xlsx`,
    };
  }

  if (format === "csv") {
    const markdown = await parseCsvToMarkdown(decodeUtf8(bytes), filename);
    return {
      title: overrideTitle?.trim() || fallbackTitle(filename),
      markdown,
      format: "csv",
      tags: [],
      isCode: false,
      processorFingerprint: `${PARSER_PIPELINE_FINGERPRINT}:csv`,
    };
  }

  if (format === "html") {
    const { title: htmlTitle, markdown } = await parseHtmlToMarkdown(decodeUtf8(bytes));
    return {
      title: overrideTitle?.trim() || htmlTitle || firstMarkdownHeading(markdown) || fallbackTitle(filename),
      markdown,
      format: "html",
      tags: [],
      isCode: false,
      processorFingerprint: `${PARSER_PIPELINE_FINGERPRINT}:html`,
    };
  }

  if (format === "json") {
    const raw = decodeUtf8(bytes);
    let formatted = raw;
    try {
      formatted = JSON.stringify(JSON.parse(raw), null, 2);
    } catch {
      // Keep original text for JSONL or malformed JSON
    }
    return {
      title: overrideTitle?.trim() || fallbackTitle(filename),
      markdown: formatted,
      format: "json",
      tags: [],
      isCode: true,
      processorFingerprint: `${PARSER_PIPELINE_FINGERPRINT}:json`,
    };
  }

  if (format === "code") {
    const raw = decodeUtf8(bytes);
    const lang = CODE_LANG_MAP[ext] ?? ext.slice(1);
    return {
      title: overrideTitle?.trim() || basename(filename),
      markdown: raw,
      format: "code",
      tags: lang ? [lang] : [],
      isCode: true,
      processorFingerprint: `${PARSER_PIPELINE_FINGERPRINT}:code`,
    };
  }

  const raw = decodeUtf8(bytes);
  return {
    title: overrideTitle?.trim() || firstMarkdownHeading(raw) || fallbackTitle(filename),
    markdown: raw,
    format: "txt",
    tags: [],
    isCode: false,
    processorFingerprint: `${PARSER_PIPELINE_FINGERPRINT}:txt`,
  };
}

/**
 * Expose Crux's built-in multi-format parser as an upstream QMD `DocumentProcessor`.
 */
export function createBuiltinDocumentProcessor(): DocumentProcessor {
  return {
    fingerprint: PARSER_PIPELINE_FINGERPRINT,
    async process(input, signal) {
      signal.throwIfAborted();
      const parsed = await parseDocumentBuffer(input.relativePath, input.bytes);
      const key = input.relativePath.endsWith(".md") ? input.relativePath : `${input.relativePath}.md`;
      return [{ key, markdown: parsed.markdown }];
    },
  };
}
