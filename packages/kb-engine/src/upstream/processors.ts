/**
 * Ported from tobi/qmd (MIT) — src/processors.ts
 * Upstream commit: 335195b753096a232a6a0171ec9c1e11f0d51719
 *
 * Pluggable fingerprinted DocumentProcessor contract with bounded async execution
 * and strict output validation.
 */

export interface ProcessorInput {
  version: 1;
  collection: string;
  relativePath: string;
  hash: string;
  modifiedAt: string;
  bytes: Uint8Array;
}

export interface ProcessorDocument {
  key: string;
  markdown: string;
}

export interface DocumentProcessor {
  /** Must change whenever implementation or configuration changes. */
  fingerprint: string;
  process(input: ProcessorInput, signal: AbortSignal): Promise<readonly ProcessorDocument[]>;
}

export const PROCESSOR_INPUT_LIMIT = 20 * 1024 * 1024;
const MARKDOWN_LIMIT = 16 * 1024 * 1024;

export class ProcessorFailure extends Error {
  constructor(public readonly code: string, message?: string) {
    super(message ?? code);
    this.name = "ProcessorFailure";
  }
}

function exactObject(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).every(key => keys.includes(key));
}

export function processorFingerprint(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 4096) {
    throw new ProcessorFailure("PROCESSOR_FINGERPRINT_INVALID");
  }
  return value;
}

export function snapshotProcessor(processor: DocumentProcessor): Readonly<DocumentProcessor> {
  const fingerprint = processorFingerprint(processor.fingerprint);
  const process = processor.process;
  if (typeof process !== "function") throw new ProcessorFailure("PROCESSOR_INVALID");
  return Object.freeze({ fingerprint, process: process.bind(processor) });
}

export function validateProcessorDocuments(value: unknown): readonly ProcessorDocument[] {
  if (!Array.isArray(value) || value.length > 1000) {
    throw new ProcessorFailure("PROCESSOR_OUTPUT_INVALID");
  }
  const seen = new Set<string>();
  let size = 0;
  return value.map(item => {
    if (!exactObject(item, ["key", "markdown"]) || typeof item.key !== "string" || typeof item.markdown !== "string") {
      throw new ProcessorFailure("PROCESSOR_OUTPUT_INVALID");
    }
    const key = item.key;
    if (!key || Buffer.byteLength(key) > 256 || /[\\\x00-\x1f\x7f-\x9f:]/.test(key)
      || key.split("/").some(part => !part || part === "." || part === "..") || seen.has(key)) {
      throw new ProcessorFailure("PROCESSOR_KEY_INVALID");
    }
    seen.add(key);
    size += Buffer.byteLength(item.markdown);
    if (size > MARKDOWN_LIMIT) throw new ProcessorFailure("PROCESSOR_OUTPUT_LIMIT");
    return { key, markdown: item.markdown };
  });
}

export async function executeProcessor(
  processor: DocumentProcessor,
  input: ProcessorInput,
  signal?: AbortSignal,
  timeoutMs = 60_000
): Promise<readonly ProcessorDocument[]> {
  const owned = snapshotProcessor(processor);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort = (): void => {};
  try {
    return await new Promise((resolve, reject) => {
      abort = () => { controller.abort(); reject(new ProcessorFailure("PROCESSOR_ABORTED")); };
      signal?.addEventListener("abort", abort, { once: true });
      timer = setTimeout(() => { controller.abort(); reject(new ProcessorFailure("PROCESSOR_TIMEOUT")); }, timeoutMs);
      if (signal?.aborted) { abort(); return; }
      Promise.resolve()
        .then(() => owned.process({ ...input, bytes: new Uint8Array(input.bytes) }, controller.signal))
        .then(
          value => { if (!controller.signal.aborted) resolve(validateProcessorDocuments(value)); },
          error => reject(error instanceof ProcessorFailure ? error : new ProcessorFailure("PROCESSOR_FAILED", error instanceof Error ? error.message : String(error)))
        )
        .catch(error => reject(error instanceof ProcessorFailure ? error : new ProcessorFailure("PROCESSOR_OUTPUT_INVALID")));
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}
