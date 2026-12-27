import type {
  PDFDocumentLoadingTask,
  PDFDocumentProxy,
  RenderTask,
} from 'pdfjs-dist/types/src/display/api';
import {PROCESSING_LIMITS} from '../../../config/processingLimits';
import {createProcessingError, mapPdfLibError} from '../engine';
import type {ProcessingProgress} from '../engine';
import type {RasterizedPageInput} from '../engine/engines/pdfCompressEngine';

export interface RasterizePdfParams {
  sourceBuffer: ArrayBuffer;
  pageDpi: number;
  imageQuality: number;
  maxPixelsPerPage?: number;
  maxPages?: number;
  signal: AbortSignal;
  onProgress?: (progress: ProcessingProgress) => void;
}

function canvasToJpegBlob(
  canvas: HTMLCanvasElement,
  quality: number
): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob(
      (blob) => {
        resolve(blob);
      },
      'image/jpeg',
      quality
    );
  });
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw createProcessingError('CANCELLED', 'Mode 3 rasterization cancelled.');
  }
}

/**
 * Lazily loads pdf.js on the main thread ONLY when Mode 3 executes, rendering one
 * PDF page at a time to a single white-backed canvas with strict pixel & memory bounds.
 */
export async function rasterizePdfPages({
  sourceBuffer,
  pageDpi,
  imageQuality,
  maxPixelsPerPage = PROCESSING_LIMITS.compressMode3MaxPixelsPerPage,
  maxPages = PROCESSING_LIMITS.compressMode3MaxPages,
  signal,
  onProgress,
}: RasterizePdfParams): Promise<RasterizedPageInput[]> {
  throwIfAborted(signal);

  if (typeof window === 'undefined' || typeof document === 'undefined') {
    throw createProcessingError(
      'FEATURE_UNSUPPORTED',
      'HTMLCanvasElement rasterization requires a browser window.'
    );
  }

  const probeCanvas = document.createElement('canvas');
  const has2d = Boolean(probeCanvas.getContext?.('2d'));
  const hasToBlob = typeof probeCanvas.toBlob === 'function';
  probeCanvas.width = 0;
  probeCanvas.height = 0;

  if (!has2d || !hasToBlob) {
    throw createProcessingError(
      'FEATURE_UNSUPPORTED',
      'Canvas 2D context or canvas.toBlob() is unavailable in this browser.'
    );
  }

  onProgress?.({
    mode: 'determinate',
    percent: 4,
    stageLabel: 'Loading PDF renderer',
  });

  const [pdfjs, workerUrlModule] = await Promise.all([
    import('pdfjs-dist/legacy/build/pdf.mjs'),
    import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'),
  ]);
  throwIfAborted(signal);

  pdfjs.GlobalWorkerOptions.workerSrc = workerUrlModule.default;

  const pdfBytesCopy = new Uint8Array(sourceBuffer.slice(0));
  const initParams = {
    data: pdfBytesCopy,
    cMapUrl: '/pdfjs/cmaps/',
    cMapPacked: true,
    standardFontDataUrl: '/pdfjs/standard_fonts/',
    wasmUrl: '/pdfjs/wasm/',
    iccUrl: '/pdfjs/iccs/',
    enableXfa: false,
    disableAutoFetch: true,
    disableStream: true,
    isEvalSupported: false,
  };

  let loadingTask: PDFDocumentLoadingTask | null = null;
  let pdfDoc: PDFDocumentProxy | null = null;
  let activeRenderTask: RenderTask | null = null;

  const onAbort = () => {
    activeRenderTask?.cancel();
  };
  signal.addEventListener('abort', onAbort, {once: true});

  try {
    loadingTask = pdfjs.getDocument(
      initParams as Parameters<typeof pdfjs.getDocument>[0]
    );
    pdfDoc = await loadingTask.promise;
    throwIfAborted(signal);

    const totalPages = pdfDoc.numPages;
    if (totalPages < 1) {
      throw createProcessingError('CORRUPT_PDF', 'Document contains 0 pages.');
    }
    if (totalPages > maxPages) {
      throw createProcessingError(
        'INVALID_OPTIONS',
        `Mode 3 page count (${totalPages}) exceeds limit (${maxPages}).`
      );
    }

    const dpiScale = Math.max(0.25, pageDpi / 72);
    const rasterized: RasterizedPageInput[] = [];

    for (let pageNumber = 1; pageNumber <= totalPages; pageNumber += 1) {
      throwIfAborted(signal);

      onProgress?.({
        mode: 'determinate',
        percent: 8 + Math.round(((pageNumber - 1) / totalPages) * 70),
        stageLabel: `Rendering page ${pageNumber} of ${totalPages}`,
      });

      const canvas = document.createElement('canvas');
      let pdfPage: Awaited<ReturnType<PDFDocumentProxy['getPage']>> | null =
        null;

      try {
        pdfPage = await pdfDoc.getPage(pageNumber);
        throwIfAborted(signal);

        const baseViewport = pdfPage.getViewport({scale: 1});
        const widthPt = Math.max(1, baseViewport.width);
        const heightPt = Math.max(1, baseViewport.height);

        const desiredWidthPx = widthPt * dpiScale;
        const desiredHeightPx = heightPt * dpiScale;
        const desiredPixels = desiredWidthPx * desiredHeightPx;
        const areaClamp =
          desiredPixels > maxPixelsPerPage
            ? Math.sqrt(maxPixelsPerPage / desiredPixels)
            : 1;
        const renderScale = dpiScale * areaClamp;

        const viewport = pdfPage.getViewport({scale: renderScale});
        canvas.width = Math.max(1, Math.round(viewport.width));
        canvas.height = Math.max(1, Math.round(viewport.height));

        const renderTask = pdfPage.render({
          canvas,
          viewport,
          background: '#ffffff',
        });
        activeRenderTask = renderTask;
        await renderTask.promise;
        activeRenderTask = null;

        throwIfAborted(signal);

        const blob = await canvasToJpegBlob(canvas, imageQuality);
        throwIfAborted(signal);

        if (!blob || blob.size === 0) {
          throw createProcessingError(
            'CORRUPT_PDF',
            `Canvas failed to encode JPEG for page ${pageNumber}.`
          );
        }

        const jpegBuffer = await blob.arrayBuffer();
        rasterized.push({
          jpegBytes: new Uint8Array(jpegBuffer),
          widthPt,
          heightPt,
          downscaledByPixelCap: areaClamp < 1,
        });
      } finally {
        activeRenderTask?.cancel();
        activeRenderTask = null;
        canvas.width = 0;
        canvas.height = 0;
        pdfPage?.cleanup();
      }
    }

    onProgress?.({
      mode: 'determinate',
      percent: 80,
      stageLabel: 'Assembling compressed PDF',
    });

    return rasterized;
  } catch (err) {
    if (signal.aborted) {
      throw createProcessingError(
        'CANCELLED',
        'Mode 3 rasterization aborted by user.'
      );
    }
    throw mapPdfLibError(err);
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (pdfDoc) {
      await pdfDoc.cleanup(false).catch(() => {});
      await pdfDoc.loadingTask.destroy().catch(() => {});
    }
    if (loadingTask) {
      await loadingTask.destroy().catch(() => {});
    }
  }
}
