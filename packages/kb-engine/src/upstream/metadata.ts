/**
 * Ported & adapted from tobi/qmd (MIT) — src/metadata.ts
 * Upstream commit: 335195b753096a232a6a0171ec9c1e11f0d51719
 *
 * Adapted to avoid hard npm dependency on `yaml` — uses a built-in zero-dependency
 * YAML frontmatter parser by default and accepts an optional custom YAML parser hook.
 */

export type MetadataScalar = string | number | boolean;
export type MetadataValueType = "string" | "number" | "boolean";

export type MetadataScalarArray =
  | readonly string[]
  | readonly number[]
  | readonly boolean[];

export type MetadataValue = MetadataScalar | MetadataScalarArray;
export type DocumentMetadata = Record<string, MetadataValue>;

export interface MetadataExtractionResult {
  metadata: DocumentMetadata;
  error?: string;
  extractionVersion: number;
}

export const METADATA_EXTRACTION_VERSION = 1;

export const METADATA_LIMITS = {
  maxFrontmatterBytes: 64 * 1024,
  maxKeys: 64,
  maxKeyBytes: 128,
  maxStringLength: 1024,
  maxArrayLength: 128,
  maxYamlAliasCount: 100,
  maxErrorLength: 200,
} as const;

const FRONTMATTER_FILE_EXTENSIONS = new Set([".md", ".markdown", ".mdx"]);

export type YamlParser = (yamlText: string) => unknown;

/**
 * Lightweight built-in YAML subset parser covering standard Markdown frontmatter
 * (scalars, quoted strings, inline arrays `[a, b]`, block lists, and nested objects).
 */
export function parseSimpleYaml(yamlText: string): Record<string, unknown> {
  const lines = yamlText.replace(/\r\n/g, "\n").split("\n");
  const root: Record<string, unknown> = {};
  const stack: Array<{ indent: number; target: Record<string, unknown> }> = [{ indent: -1, target: root }];
  let currentList: { indent: number; key: string; target: Record<string, unknown>; items: unknown[] } | null = null;

  const parseScalar = (raw: string): unknown => {
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed === "null" || trimmed === "~") return null;
    if (trimmed === "true") return true;
    if (trimmed === "false") return false;
    if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n)) return n;
    }
    if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
      return trimmed.slice(1, -1);
    }
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      const inner = trimmed.slice(1, -1).trim();
      if (!inner) return [];
      return inner.split(",").map(part => parseScalar(part)).filter(v => v !== null);
    }
    return trimmed;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = rawLine.length - rawLine.trimStart().length;

    if (trimmed.startsWith("- ")) {
      if (currentList && indent >= currentList.indent) {
        const val = parseScalar(trimmed.slice(2));
        if (val !== null) currentList.items.push(val);
        continue;
      }
    } else if (currentList && indent <= currentList.indent) {
      currentList = null;
    }

    const colonIdx = trimmed.indexOf(":");
    if (colonIdx <= 0) continue;
    const key = trimmed.slice(0, colonIdx).trim().replace(/^['"]|['"]$/g, "");
    const rest = trimmed.slice(colonIdx + 1).trim();

    while (stack.length > 1 && stack[stack.length - 1]!.indent >= indent) {
      stack.pop();
    }
    const parent = stack[stack.length - 1]!.target;

    if (rest === "") {
      // Peek next non-empty line to distinguish list vs nested map
      const idx = lines.indexOf(rawLine);
      let nextNonEmpty = "";
      for (let j = idx + 1; j < lines.length; j++) {
        const cand = lines[j]!.trim();
        if (cand && !cand.startsWith("#")) {
          nextNonEmpty = cand;
          break;
        }
      }
      if (nextNonEmpty.startsWith("- ")) {
        const items: unknown[] = [];
        parent[key] = items;
        currentList = { indent, key, target: parent, items };
      } else {
        const child: Record<string, unknown> = {};
        parent[key] = child;
        stack.push({ indent, target: child });
        currentList = null;
      }
    } else {
      parent[key] = parseScalar(rest);
      currentList = null;
    }
  }

  return root;
}

/**
 * Slice the YAML between a leading `---` line and a closing `---` or `...` line.
 */
export function getFrontmatterYaml(content: string): string | null {
  const body = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  const openMatch = body.match(/^---[ \t]*\r?\n/);
  if (!openMatch) return null;

  const yamlStart = openMatch[0].length;
  const closePattern = /^(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/m;
  const closeMatch = body.slice(yamlStart).match(closePattern);
  if (!closeMatch || closeMatch.index === undefined) return null;

  return body.slice(yamlStart, yamlStart + closeMatch.index);
}

/**
 * Strip leading YAML frontmatter block if present, returning body text.
 */
export function stripFrontmatter(content: string): string {
  const body = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  const openMatch = body.match(/^---[ \t]*\r?\n/);
  if (!openMatch) return body;
  const yamlStart = openMatch[0].length;
  const closePattern = /^(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/m;
  const closeMatch = body.slice(yamlStart).match(closePattern);
  if (!closeMatch || closeMatch.index === undefined) return body;
  return body.slice(yamlStart + closeMatch.index + closeMatch[0].length);
}

/**
 * Extract `qmd.metadata` from a document's leading YAML frontmatter.
 * Never throws.
 */
export function extractDocumentMetadata(
  content: string,
  path: string,
  yamlParser: YamlParser = parseSimpleYaml
): MetadataExtractionResult {
  const success = (metadata: DocumentMetadata): MetadataExtractionResult =>
    ({ metadata, extractionVersion: METADATA_EXTRACTION_VERSION });

  const failure = (message: string): MetadataExtractionResult => ({
    metadata: {},
    error: truncateErrorMessage(message),
    extractionVersion: METADATA_EXTRACTION_VERSION,
  });

  if (!hasFrontmatterFileExtension(path)) return success({});

  const frontmatterYaml = getFrontmatterYaml(content);
  if (frontmatterYaml === null) return success({});

  if (Buffer.byteLength(frontmatterYaml, "utf-8") > METADATA_LIMITS.maxFrontmatterBytes) {
    return failure(`frontmatter exceeds ${METADATA_LIMITS.maxFrontmatterBytes} bytes`);
  }

  let frontmatter: unknown;
  try {
    frontmatter = yamlParser(frontmatterYaml);
  } catch (err) {
    return failure(`invalid frontmatter YAML: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (!isPlainObject(frontmatter)) return success({});

  const qmdNamespace = frontmatter["qmd"];
  if (qmdNamespace === undefined) return success({});
  if (!isPlainObject(qmdNamespace)) {
    return failure("frontmatter 'qmd' must be a mapping");
  }

  const rawMetadata = qmdNamespace["metadata"];
  if (rawMetadata === undefined) return success({});
  if (!isPlainObject(rawMetadata)) {
    return failure("frontmatter 'qmd.metadata' must be a mapping");
  }

  try {
    return success(normalizeMetadata(rawMetadata));
  } catch (err) {
    return failure(err instanceof Error ? err.message : String(err));
  }
}

function hasFrontmatterFileExtension(path: string): boolean {
  const dotIndex = path.lastIndexOf(".");
  if (dotIndex < 0) return false;
  return FRONTMATTER_FILE_EXTENSIONS.has(path.slice(dotIndex).toLowerCase());
}

/**
 * Normalize raw metadata into canonical `DocumentMetadata`.
 */
export function normalizeMetadata(rawMetadata: Record<string, unknown>): DocumentMetadata {
  const keys = Object.keys(rawMetadata);
  if (keys.length > METADATA_LIMITS.maxKeys) {
    throw new Error(`metadata has ${keys.length} keys (max ${METADATA_LIMITS.maxKeys})`);
  }

  const entries: [string, MetadataValue][] = [];
  for (const key of keys) {
    validateMetadataKey(key);
    entries.push([key, normalizeMetadataValue(key, rawMetadata[key])]);
  }
  return Object.fromEntries(entries);
}

/**
 * Best-effort sanitizer that drops invalid/null keys rather than throwing.
 */
export function sanitizeMetadata(rawMetadata: Record<string, unknown>): DocumentMetadata {
  const entries: [string, MetadataValue][] = [];
  for (const [key, value] of Object.entries(rawMetadata)) {
    if (entries.length >= METADATA_LIMITS.maxKeys) break;
    if (value === undefined || value === null) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    try {
      validateMetadataKey(key);
      entries.push([key, normalizeMetadataValue(key, value)]);
    } catch {
      // Skip unsupported values cleanly
    }
  }
  return Object.fromEntries(entries);
}

function validateMetadataKey(key: string): void {
  if (key.length === 0) {
    throw new Error("metadata keys must be non-empty strings");
  }
  if (Buffer.byteLength(key, "utf-8") > METADATA_LIMITS.maxKeyBytes) {
    throw new Error(`metadata key exceeds ${METADATA_LIMITS.maxKeyBytes} bytes`);
  }
  if (/[\u0000-\u001f\u007f]/.test(key)) {
    throw new Error("metadata keys must not contain control characters");
  }
}

function normalizeMetadataValue(key: string, rawValue: unknown): MetadataValue {
  if (Array.isArray(rawValue)) {
    return normalizeMetadataArray(key, rawValue);
  }
  return normalizeMetadataScalar(key, rawValue);
}

function normalizeMetadataScalar(key: string, rawValue: unknown): MetadataScalar {
  if (typeof rawValue === "string") {
    if (rawValue.length > METADATA_LIMITS.maxStringLength) {
      throw new Error(`metadata key "${key}": string exceeds ${METADATA_LIMITS.maxStringLength} characters`);
    }
    return rawValue;
  }
  if (typeof rawValue === "number") {
    if (!Number.isFinite(rawValue)) {
      throw new Error(`metadata key "${key}": numbers must be finite`);
    }
    return rawValue;
  }
  if (typeof rawValue === "boolean") return rawValue;
  if (rawValue === null) {
    throw new Error(`metadata key "${key}": null is not supported — omit the key instead`);
  }
  throw new Error(`metadata key "${key}": unsupported value type — use strings, numbers, booleans, or flat arrays of one of those`);
}

function normalizeMetadataArray(key: string, rawValues: unknown[]): MetadataScalarArray {
  if (rawValues.length === 0) {
    throw new Error(`metadata key "${key}": empty arrays are not supported — omit the key instead`);
  }
  if (rawValues.length > METADATA_LIMITS.maxArrayLength) {
    throw new Error(`metadata key "${key}": array exceeds ${METADATA_LIMITS.maxArrayLength} values`);
  }

  const scalars = rawValues.map(rawValue => {
    if (Array.isArray(rawValue)) {
      throw new Error(`metadata key "${key}": nested arrays are not supported`);
    }
    return normalizeMetadataScalar(key, rawValue);
  });

  if (scalars.every((scalar): scalar is string => typeof scalar === "string")) {
    return Array.from(new Set(scalars));
  }
  if (scalars.every((scalar): scalar is number => typeof scalar === "number")) {
    return Array.from(new Set(scalars));
  }
  if (scalars.every((scalar): scalar is boolean => typeof scalar === "boolean")) {
    return Array.from(new Set(scalars));
  }
  throw new Error(`metadata key "${key}": mixed-type arrays are not supported`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function truncateErrorMessage(message: string): string {
  const singleLine = message.replace(/\s+/g, " ").trim();
  if (singleLine.length <= METADATA_LIMITS.maxErrorLength) return singleLine;
  return singleLine.slice(0, METADATA_LIMITS.maxErrorLength - 3) + "...";
}
