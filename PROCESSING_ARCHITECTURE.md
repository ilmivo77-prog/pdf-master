# PDF Master — Processing Architecture (Milestone 6A)

This document describes the browser-first PDF processing infrastructure introduced in Milestone 4, expanded with page tools in Milestone 5A, visual page organization in Milestone 5B, and PDF compression in Milestone 6A.

## 1. Architecture Summary
- **Execution Model**: All PDF parsing, inspection, page copying, rotation, compression assembly, and ZIP packaging run inside a dedicated ES module Web Worker (`src/features/pdf/engine/worker/pdfWorker.ts`) so the React main thread remains responsive.
- **Lazy Loading**: `PdfWorkerClient`, `pdf-lib`, and `jszip` are excluded from the initial application bundle. `ToolWorkspace`, `OrganizerWorkspace`, and `CompressWorkspace` are each lazy-loaded on their respective routes. `pdfjs-dist` (`usePdfThumbnails` / `usePdfRasterize`) is loaded **only** on `/organize-pdf` and inside `/compress-pdf` when Mode 3 (`pages-as-images`) actually runs (Modes 1 and 2 on `/compress-pdf` never load `pdf.js`). `jszip` is dynamically imported inside the worker only when a multi-output split runs.
- **Self-Hosted `pdf.js` Assets**: Page thumbnails (`/organize-pdf`) and Mode 3 rasterization (`/compress-pdf`) use self-hosted `pdfjs-dist/legacy/build/pdf.mjs` + `pdf.worker.min.mjs` with `/pdfjs/{cmaps,standard_fonts,wasm,iccs}/` (`enableXfa: false`, `disableAutoFetch: true`, `disableStream: true`, scripting disabled) and zero third-party requests.
- **Public Tool Status (Milestone 6A)**:
  - **Available (`status: 'available'`)**: `merge-pdf` (`pdf-merge`), `split-pdf` (`pdf-split`), `extract-pages` (`pdf-extract`), `remove-pages` (`pdf-remove`), `organize-pdf` (`pdf-organize`), `compress-pdf` (`pdf-compress`).
  - **Planned (`status: 'planned'`)**: All remaining tools (`pdf-to-word`, `word-to-pdf`, `jpg-to-pdf`, `pdf-to-jpg`, `rotate-pdf`, `protect-pdf`, `unlock-pdf`) remain in validation preview.

## 2. Compress PDF (`pdf-compress`) Modes & Guarantees
1. **Mode 1 (`structure`)**: Rewrites cross-reference tables with `{ useObjectStreams: true }` and optionally strips trailer `/Info` and catalog XMP `/Metadata` without modifying page contents or embedded images.
2. **Mode 2 (`images`)**: Walks page `/Resources` (including inherited parent `/Pages /Resources`) and nested Form XObjects (cycle-guarded, depth-capped) to find unique baseline `DCTDecode` JPEG image streams (`DeviceRGB` / `DeviceGray`, 8 bpc, without `/SMask`, `/Mask`, `/ImageMask`, or `/Decode`). Recompresses images via an injectable `ImageRecompressor` (browser default uses `createImageBitmap` + `OffscreenCanvas.convertToBlob`, returning `FEATURE_UNSUPPORTED` if unavailable) and replaces a stream in-place only if byte savings are **at least 10%** (`compressImageRecompressMinSavingsRatio: 0.1`). Images carrying `/SMask` are skipped so alpha transparency mattes remain aligned.
3. **Mode 3 (`pages-as-images`)**: Main-thread `usePdfRasterize` renders one page at a time onto a single white-backed `<canvas>` (`canvas.width = 0; canvas.height = 0; pdfPage.cleanup()` per page), clamps pixel count (`<= 4_000_000` pixels/page), encodes JPEG bytes, and sends them to the worker `pdf-compress` engine to assemble and verify a flat JPEG-based PDF. Selectable text, search, hyperlinks, bookmarks, and form fields are removed — disclosed inline before running and repeated in `ResultPanel`.
4. **"Never Larger" Guarantee**: Across all 3 modes, if rebuilt output bytes `>=` original file bytes (`notSmaller: true`), `pdf-compress` returns `outputs: []` and surfaces both actual byte sizes so users can switch to a stronger mode (or explicitly opt into `allowLargerOutput: true`).

## 3. Job Status State Machine

```text
               START_VALIDATING                 QUEUE                  START_PROCESSING
   [idle] -------------------------> [validating] -------> [queued] ---------------------> [processing]
     |                                    |                   |                                 |
     | CANCEL                             | FAIL / CANCEL     | FAIL / CANCEL                   +--> [succeeded]
     v                                    v                   v                                 +--> [failed]
 [cancelled]                      [failed|cancelled]  [failed|cancelled]                        +--> [cancelled]
```

## 4. Conservative Limits (`src/config/processingLimits.ts`)
Defaults chosen conservatively for mobile browser Web Worker and canvas memory budgets (**to be validated on real devices**):
- `maxFileSizeBytes`: `25 MB` per file
- `maxTotalSizeBytes`: `50 MB` total job payload
- `maxFilesCount`: `10` files per batch (`1` for Compress PDF)
- `maxSplitOutputs`: `50` output PDFs per split run
- `maxOrganizePages`: `2000` operations per `pdf-organize` run
- `organizeThumbnailLazyThreshold`: `300` pages; `organizeThumbnailHardCap`: `1000` pages; `organizeThumbnailMaxCached`: `1000` / `800` (large); `organizeThumbnailByteBudget`: `16 MB` (`160 px` wide, max 2x DPR, JPEG quality `0.7`, max `2` concurrent renders)
- `compressImageRecompressMinSavingsRatio`: `0.1` (`10%` per-JPEG savings threshold)
- `compressMode3MaxPixelsPerPage`: `4_000_000` pixels per rasterized page
- `compressMode3MaxPages`: `250` pages per Mode 3 run
- `jobTimeoutMs`: `60_000` ms per job

## 5. Known PDF Structure Limitations & Unverified Live-Browser Behavior
- **Password-Protected PDFs**: Public tools reject password-protected PDFs with `ENCRYPTED_PDF` (`ignoreEncryption` is never used).
- **Interactive & Structural Features**: `pdf-lib` page operations may not preserve form fields (`AcroForm`), bookmarks/outlines (`Outlines`), tagged structure (`StructTreeRoot`), or annotations/links (`Annots`). Mode 3 intentionally removes them by rasterizing pages into JPEG images.
- **Unverified in Live Browser**: Real browser rendering, `OffscreenCanvas.convertToBlob` / `createImageBitmap` JPEG size ratios and color accuracy on real photographs, `<canvas>` pixel caps and DPI scaling via `pdf.js`, Safari WebKit canvas behavior, live drag/drop, and keyboard focus timing cannot be run without a live browser in this environment and require live browser verification.

## 6. Temporary File & ObjectURL Lifecycle (`src/services/file/downloadManager.ts`, `usePdfThumbnails.ts`, `usePdfRasterize.ts`)
1. **Selection & Inspection**: Magic bytes (`sniffFileSignature`) check the leading 1,024 bytes, and page counts + tail/tree integrity are verified in the worker.
2. **Outputs & Downloads**: Generated PDF/ZIP `Uint8Array` bytes stay in browser session memory; `triggerOutputDownload()` revokes created ObjectURLs automatically after download.
3. **Explicit Cleanup**: Clicking **Start over** / **Clear Queue** / **Discard results** (or unmounting workspaces) aborts active jobs, terminates workers, clears cached buffers, resets canvases, destroys `pdf.js` loading tasks, and revokes all tracked ObjectURLs.
