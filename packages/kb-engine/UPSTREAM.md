# Upstream Provenance (`tobi/qmd`)

This package (`@crux/kb-engine`) is a genuine fork and deep Crux-native optimization of **QMD (Query Markup Documents)**.

## Upstream Source

- **Repository**: `https://github.com/tobi/qmd`
- **Upstream Author**: Tobi Lutke
- **License**: MIT (verbatim copy preserved at [`LICENSE`](./LICENSE))
- **Cloned Tag / Release Line**: `v2.9.0` (`aa247d0ee2e5dc3b83e1270714c0f06ca94e2514`) + `#1169`
- **Exact Pinned Commit SHA**: `335195b753096a232a6a0171ec9c1e11f0d51719` (`2026-12-05`, `feat(rerank): support external decision model endpoints and batch/choice/openai-decisions shapes (#1169)`)

## Kept & Ported Upstream Modules (`src/upstream/`)

| Upstream File (`tobi/qmd`) | Ported Location | Role |
| :--- | :--- | :--- |
| `src/db.ts` | `src/upstream/db.ts` | Unified SQLite `Database` / `Statement` contract |
| `src/store.ts` (chunking) | `src/upstream/chunking.ts` | `BREAK_PATTERNS`, `scanBreakPoints`, `findCodeFences`, `isInsideCodeFence`, `findBestCutoff`, `mergeBreakPoints`, `chunkDocumentWithBreakPoints`, UTF-16 surrogate boundary guards, `addLineNumbers` |
| `src/store.ts` (RRF) | `src/upstream/rrf.ts` | `reciprocalRankFusion` (`k=60`, top-rank bonus), `buildRrfTrace`, strong-signal thresholds |
| `src/store.ts` (snippets & CJK) | `src/upstream/snippet.ts` | `extractSnippet`, `extractIntentTerms`, `normalizeCjkForFTS` |
| `src/metadata.ts` | `src/upstream/metadata.ts` | Frontmatter extraction, defensive limits, typed metadata normalization |
| `src/metadata-filter.ts` | `src/upstream/metadata-filter.ts` | Recursive metadata predicate AST (`and/or/not`, typed comparison/membership/text ops), strict validator, parameterized SQL compiler |
| `src/metadata-store.ts` | `src/upstream/metadata-store.ts` | `document_metadata` & `document_metadata_values` schema and atomic sync |
| `src/processors.ts` | `src/upstream/processors.ts` | `DocumentProcessor` contract, fingerprint validation, bounded async execution |
| `src/remote-http.ts` | `src/upstream/remote-http.ts` | Bounded streaming JSON POST with AbortSignal, timeout, byte caps |
| `src/remote-embed.ts` | `src/upstream/remote-embed.ts` | OpenAI-compatible remote embedding client (`RemoteEmbedder`) |
| `src/jev.ts` | `src/upstream/jev.ts` | External decision-model reranker (`JevReranker`, `pair`/`batch`/`choice`, `system-one` & `openai-decisions`) |

## Removed Upstream Modules & Native Dependencies

To guarantee 100% native execution inside Crux's Windows Electron desktop app and standalone Node.js `team-service` with zero Docker, Python, or C++ native-addon ABI risks, the following upstream components were intentionally omitted:

- `better-sqlite3` & `bun:sqlite` native bindings (replaced by Node 24 built-in `node:sqlite`)
- `sqlite-vec` native DLL (`vec0`) & `src/vec-layout.ts` / legacy vector migration (`src/store-migrations.ts` `vec0` steps)
- `node-llama-cpp` local GGUF runner (`src/llm.ts`)
- `web-tree-sitter` & `tree-sitter-*` native grammars (`src/ast.ts`)
- `fast-glob`, `picomatch`, `yaml` npm runtime dependencies (replaced by Node 24 built-ins & optional dynamic loader)
- Standalone CLI (`src/cli/*`), benchmark harness (`src/bench/*`), and standalone MCP HTTP server (`src/mcp/*` — Crux integrates MCP via its own host layer)

## Deep Optimizations for Crux (`src/crux/`)

1. **Zero-Native-Addon `node:sqlite` Adapter (`node-sqlite-adapter.ts`)**: Uses Node 24's built-in `DatabaseSync` with injectable `configureDatabase(db)` so desktop wires `applyBoundedSqlitePragmas()` + `ResourceGovernor` while `team-service` applies bounded WAL pragmas.
2. **Pure-SQLite Float32 BLOB Vector Store (`blob-vector-store.ts`)**: Stores L2-normalized `Float32Array` embeddings directly in SQLite `content_vectors.vector_blob` with strict SQL scope/ACL/metadata pre-filtering executed BEFORE fast V8 dot-product cosine ranking.
3. **Upgraded CJK Bigram + Code Identifier Tokenizer (`cjk-code-tokenizer.ts`)**: Extends `qmd`'s CJK FTS normalization with overlapping CJK bigrams + unigram fallback + `camelCase` / `PascalCase` / `snake_case` / `kebab-case` Latin identifier splitting for chunk-level FTS5 BM25 search and exact highlight spans.
4. **3-Tier Hybrid Embedding & Rerank (`local-fallback-embedder.ts`, `embedder.ts`)**:
   - Deterministic 256-dim pure-TS offline feature-hashing + sublinear TF-IDF normalized vector embedder fused with FTS5 BM25 via `qmd`'s `reciprocalRankFusion(k=60)` + title/heading boost (100% zero-API offline hybrid search).
   - Optional OpenAI-compatible / Ollama remote embeddings (`RemoteEmbedder` + injectable `apiKey` & custom `fetchImpl`).
   - Optional external reranking (`JevReranker` + standard `/rerank` Cohere/Jina/BGE-compatible JSON shape).
5. **Structure-Aware Chunking with Citation Spans (`chunker.ts`)**: Builds on `qmd`'s break-point & code-fence-safe splitter to emit `headingPath[]`, 1-based `startLine`/`endLine`, `charStart`/`charEnd`, `charCount`, `tokenEstimate`, `pageNumber?`, and `sheetName?` on every chunk.
6. **Multi-Format Document Processors (`parsers.ts`)**: Handles Markdown + YAML frontmatter (`title`, `tags`, `covers`, `summary`, `stale`), plain text, source code, JSON, CSV/TSV, HTML/Web Clips, DOCX, XLSX, and PDF — dynamically leveraging Crux's already-installed libraries (`pdfjs-dist`, `mammoth`, `csv-parse`, `fflate`, `parse5`, `js-yaml`) with built-in Node (`node:zlib`) and pure-TS fallbacks so standalone `team-service` stays zero-extra-deps.
7. **Incremental SHA-256 Sync & Content Deduplication (`schema.ts`, `engine.ts`)**: Skips re-chunking and re-embedding when content hash + processor fingerprint are unchanged; tracks `status` (`ready | indexing | error | disabled`) and `enabled` flag.
8. **Team Collaboration Scope/ACL & Pinned Snapshots (`scope-acl.ts`)**: Strict parameterized SQL scoping across `personal | team | project` spaces, visibility (`personal | project | team`), `ownerId` / `teamId` / `projectId` / `spaceId` ACL enforcement, `materialId` / `materialVersionId` / `pinnedTaskIds` snapshot retrieval, integrated with `qmd`'s `MetadataFilter` SQL AST.
9. **Budgeted Agent RAG Evidence Pack (`rag-pack.ts`)**: Produces bounded, UTF-16-safe evidence packs with structured chunk citations and `evidenceLevel` (`high | medium | low | insufficient`) grading.
