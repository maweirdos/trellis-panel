/**
 * Ported & enhanced from tobi/qmd (MIT) — src/remote-http.ts
 * Upstream commit: 335195b753096a232a6a0171ec9c1e11f0d51719
 *
 * Bounded JSON POST shared by remote embedding and rerank clients.
 * Enhanced for Crux to support direct apiKey injection (from protectedStorage)
 * and injectable fetchImpl (e.g. proxiedFetch / Electron net.fetch).
 */

const MAX_REQUEST_BYTES = 2 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

export type RemoteFetchImpl = (input: string, init?: RequestInit) => Promise<Response>;

export interface PostModelJsonOptions {
  apiKey?: string;
  apiKeyEnv?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: RemoteFetchImpl;
}

export async function postModelJson(
  url: string,
  payload: unknown,
  optionsOrApiKeyEnv?: string | PostModelJsonOptions,
  callerSignal?: AbortSignal
): Promise<unknown> {
  const opts: PostModelJsonOptions = typeof optionsOrApiKeyEnv === "string"
    ? { apiKeyEnv: optionsOrApiKeyEnv, signal: callerSignal }
    : { ...(optionsOrApiKeyEnv ?? {}), ...(callerSignal ? { signal: callerSignal } : {}) };

  const body = JSON.stringify(payload);
  if (Buffer.byteLength(body, "utf8") > MAX_REQUEST_BYTES) {
    throw new Error("Remote model request exceeds byte limit");
  }

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  let resolvedKey = opts.apiKey;
  if (!resolvedKey && opts.apiKeyEnv !== undefined) {
    resolvedKey = process.env[opts.apiKeyEnv];
    if (!resolvedKey) {
      throw new Error("Remote model credential unavailable");
    }
  }
  if (resolvedKey) {
    if (!/^[\x21-\x7e]+$/.test(resolvedKey)) {
      throw new Error("Remote model credential contains invalid characters");
    }
    headers.Authorization = `Bearer ${resolvedKey}`;
  }

  const controller = new AbortController();
  const signal = opts.signal
    ? AbortSignal.any([opts.signal, controller.signal])
    : controller.signal;
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  timer.unref?.();

  let cancelBody: (() => Promise<void>) | undefined;
  const fetchFn: RemoteFetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));

  try {
    signal.throwIfAborted();
    const response = await fetchFn(url, { method: "POST", headers, body, signal, redirect: "error" });
    signal.throwIfAborted();
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const length = response.headers.get("content-length");
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_RESPONSE_BYTES)) {
      throw new Error("Response exceeds byte limit");
    }
    if (!response.body) throw new Error("Empty response body");

    const reader = response.body.getReader();
    cancelBody = () => reader.cancel();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw new Error("Response stream exceeds byte limit");
      chunks.push(value);
    }
    const result: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes))
    );
    signal.throwIfAborted();
    return result;
  } catch (err) {
    if (signal.aborted) throw new Error("Remote model request aborted");
    throw err instanceof Error ? err : new Error("Remote model request failed");
  } finally {
    clearTimeout(timer);
    if (cancelBody) await cancelBody().catch(() => {});
    controller.abort();
  }
}
