import {useCallback, useEffect, useRef, useState} from 'react';
import type {
  PDFDocumentLoadingTask,
  PDFDocumentProxy,
  RenderTask,
} from 'pdfjs-dist/types/src/display/api';
import {PROCESSING_LIMITS} from '../../../config/processingLimits';
import {
  type ThumbnailScrollDirection,
  planThumbnailCacheStep,
} from './thumbnailCacheScheduler';
import {selectNextThumbnailPage} from './thumbnailScheduler';

export interface ThumbnailEntry {
  status: 'idle' | 'loading' | 'ready' | 'error';
  url?: string;
  width?: number;
  height?: number;
  bytes?: number;
}

export type ThumbnailNoticeMode =
  | 'none'
  | 'lazy-large'
  | 'hard-cap'
  | 'load-failed';

export interface UsePdfThumbnailsParams {
  sourceBuffer: ArrayBuffer | null;
  fileKey: string;
  pageCount: number;
  orderedPages?: readonly number[];
  enabled: boolean;
}

export interface UsePdfThumbnailsResult {
  thumbnails: Record<number, ThumbnailEntry>;
  noticeMode: ThumbnailNoticeMode;
  isLibraryLoading: boolean;
  registerCardElement: (pageNumber: number, el: HTMLElement | null) => void;
}

interface CachedThumbnailMeta {
  url: string;
  bytes: number;
}

interface InFlightRenderRecord {
  task: RenderTask | null;
  cancelled: boolean;
}

function canvasToJpegBlob(canvas: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob(
      (blob) => {
        resolve(blob);
      },
      'image/jpeg',
      PROCESSING_LIMITS.organizeThumbnailQuality
    );
  });
}

export function usePdfThumbnails({
  sourceBuffer,
  fileKey,
  pageCount,
  orderedPages,
  enabled,
}: UsePdfThumbnailsParams): UsePdfThumbnailsResult {
  const [thumbnails, setThumbnails] = useState<Record<number, ThumbnailEntry>>(
    {}
  );
  const [noticeMode, setNoticeMode] = useState<ThumbnailNoticeMode>('none');
  const [isLibraryLoading, setIsLibraryLoading] = useState(false);

  const generationRef = useRef(0);
  const pdfDocRef = useRef<PDFDocumentProxy | null>(null);
  const loadingTaskRef = useRef<PDFDocumentLoadingTask | null>(null);
  const pageCountRef = useRef(pageCount);
  pageCountRef.current = pageCount;

  const orderedPagesRef = useRef<readonly number[] | undefined>(orderedPages);
  orderedPagesRef.current = orderedPages;

  const elementByPageRef = useRef<Map<number, HTMLElement>>(new Map());
  const pageByElementRef = useRef<Map<HTMLElement, number>>(new Map());
  const visiblePagesRef = useRef<Set<number>>(new Set());
  const inFlightRef = useRef<Map<number, InFlightRenderRecord>>(new Map());
  const failedPagesRef = useRef<Set<number>>(new Set());
  const liveEntriesRef = useRef<Map<number, CachedThumbnailMeta>>(new Map());
  const statusMapRef = useRef<Map<number, ThumbnailEntry>>(new Map());
  const observerRef = useRef<IntersectionObserver | null>(null);

  const scrollDirectionRef = useRef<ThumbnailScrollDirection>('down');
  const anchorPageRef = useRef<number>(1);
  const lastScrollYRef = useRef<number>(0);

  const maxCachedRef = useRef<number>(
    PROCESSING_LIMITS.organizeThumbnailMaxCached
  );
  const hardCapRef = useRef<boolean>(false);

  const revokeAllThumbnailUrls = useCallback(() => {
    for (const meta of liveEntriesRef.current.values()) {
      URL.revokeObjectURL(meta.url);
    }
    liveEntriesRef.current.clear();
    statusMapRef.current.clear();
    failedPagesRef.current.clear();
  }, []);

  const syncEntriesBatch = useCallback(
    (updates: Array<[number, ThumbnailEntry]>, generation: number) => {
      if (generation !== generationRef.current || updates.length === 0) {
        return;
      }
      for (const [pageNumber, entry] of updates) {
        statusMapRef.current.set(pageNumber, entry);
      }
      setThumbnails((prev) => {
        let changed = false;
        const next = {...prev};
        for (const [pageNumber, entry] of updates) {
          const existing = prev[pageNumber];
          if (
            existing?.status === entry.status &&
            existing?.url === entry.url &&
            existing?.width === entry.width &&
            existing?.height === entry.height
          ) {
            continue;
          }
          next[pageNumber] = entry;
          changed = true;
        }
        return changed ? next : prev;
      });
    },
    []
  );

  const getCachedSizeMap = useCallback((): Map<number, number> => {
    const map = new Map<number, number>();
    for (const [page, meta] of liveEntriesRef.current.entries()) {
      map.set(page, meta.bytes);
    }
    return map;
  }, []);

  const applyEvictions = useCallback(
    (evictPages: readonly number[], generation: number) => {
      if (evictPages.length === 0 || generation !== generationRef.current) {
        return;
      }
      const updates: Array<[number, ThumbnailEntry]> = [];
      for (const page of evictPages) {
        const meta = liveEntriesRef.current.get(page);
        if (meta) {
          URL.revokeObjectURL(meta.url);
          liveEntriesRef.current.delete(page);
        }
        updates.push([page, {status: 'idle'}]);
      }
      syncEntriesBatch(updates, generation);
    },
    [syncEntriesBatch]
  );

  const scheduleRenderStepRef = useRef<(generation: number) => void>(() => {});

  const renderSinglePage = useCallback(
    async (pageNumber: number, generation: number) => {
      const doc = pdfDocRef.current;
      if (
        !doc ||
        generation !== generationRef.current ||
        hardCapRef.current ||
        inFlightRef.current.has(pageNumber)
      ) {
        return;
      }

      const flightRecord: InFlightRenderRecord = {
        task: null,
        cancelled: false,
      };
      inFlightRef.current.set(pageNumber, flightRecord);
      syncEntriesBatch([[pageNumber, {status: 'loading'}]], generation);

      const canvas = document.createElement('canvas');
      let pdfPage: Awaited<ReturnType<PDFDocumentProxy['getPage']>> | null =
        null;

      try {
        pdfPage = await doc.getPage(pageNumber);
        if (generation !== generationRef.current || flightRecord.cancelled) {
          return;
        }

        const baseViewport = pdfPage.getViewport({scale: 1});
        const dpr = Math.min(
          typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1,
          PROCESSING_LIMITS.organizeThumbnailMaxDpr
        );
        const scale =
          (PROCESSING_LIMITS.organizeThumbnailTargetWidthPx /
            Math.max(1, baseViewport.width)) *
          dpr;
        const viewport = pdfPage.getViewport({scale});

        canvas.width = Math.max(1, Math.round(viewport.width));
        canvas.height = Math.max(1, Math.round(viewport.height));

        const renderTask = pdfPage.render({
          canvas,
          viewport,
          background: '#ffffff',
        });
        flightRecord.task = renderTask;
        await renderTask.promise;

        if (generation !== generationRef.current || flightRecord.cancelled) {
          return;
        }

        const blob = await canvasToJpegBlob(canvas);
        if (generation !== generationRef.current || flightRecord.cancelled) {
          return;
        }
        if (!blob || blob.size === 0) {
          failedPagesRef.current.add(pageNumber);
          syncEntriesBatch([[pageNumber, {status: 'error'}]], generation);
          return;
        }

        // Enforce byte and count budgets before inserting the new ObjectURL.
        const preInsertDecision = planThumbnailCacheStep({
          totalPages: pageCountRef.current,
          orderedPages: orderedPagesRef.current,
          visiblePages: visiblePagesRef.current,
          cachedPages: getCachedSizeMap(),
          inFlightPages: new Set(inFlightRef.current.keys()),
          failedPages: failedPagesRef.current,
          scrollDirection: scrollDirectionRef.current,
          anchorPage: anchorPageRef.current,
          pendingEntryBytes: blob.size,
          pendingEntryPage: pageNumber,
          maxCachedCount: maxCachedRef.current,
          maxCachedBytes: PROCESSING_LIMITS.organizeThumbnailByteBudget,
          maxConcurrent: PROCESSING_LIMITS.organizeThumbnailMaxConcurrent,
        });
        applyEvictions(preInsertDecision.pagesToEvict, generation);

        const previousMeta = liveEntriesRef.current.get(pageNumber);
        if (previousMeta) {
          URL.revokeObjectURL(previousMeta.url);
        }

        const objectUrl = URL.createObjectURL(blob);
        if (generation !== generationRef.current || flightRecord.cancelled) {
          URL.revokeObjectURL(objectUrl);
          return;
        }

        liveEntriesRef.current.set(pageNumber, {
          url: objectUrl,
          bytes: blob.size,
        });
        syncEntriesBatch(
          [
            [
              pageNumber,
              {
                status: 'ready',
                url: objectUrl,
                width: Math.round(baseViewport.width),
                height: Math.round(baseViewport.height),
                bytes: blob.size,
              },
            ],
          ],
          generation
        );
      } catch (err) {
        const isCancelledError =
          flightRecord.cancelled ||
          generation !== generationRef.current ||
          (err instanceof Error &&
            (err.name === 'RenderingCancelledException' ||
              err.message.toLowerCase().includes('cancelled')));

        if (isCancelledError) {
          if (
            generation === generationRef.current &&
            !liveEntriesRef.current.has(pageNumber)
          ) {
            syncEntriesBatch([[pageNumber, {status: 'idle'}]], generation);
          }
        } else if (generation === generationRef.current) {
          failedPagesRef.current.add(pageNumber);
          syncEntriesBatch([[pageNumber, {status: 'error'}]], generation);
        }
      } finally {
        const activeRecord = inFlightRef.current.get(pageNumber);
        if (activeRecord === flightRecord) {
          inFlightRef.current.delete(pageNumber);
        }
        if (
          flightRecord.cancelled &&
          generation === generationRef.current &&
          !liveEntriesRef.current.has(pageNumber) &&
          !failedPagesRef.current.has(pageNumber)
        ) {
          syncEntriesBatch([[pageNumber, {status: 'idle'}]], generation);
        }
        canvas.width = 0;
        canvas.height = 0;
        pdfPage?.cleanup();

        if (generation === generationRef.current) {
          scheduleRenderStepRef.current(generation);
        }
      }
    },
    [applyEvictions, getCachedSizeMap, syncEntriesBatch]
  );

  const scheduleRenderStep = useCallback(
    (generation: number) => {
      if (
        generation !== generationRef.current ||
        !pdfDocRef.current ||
        hardCapRef.current
      ) {
        return;
      }

      const decision = planThumbnailCacheStep({
        totalPages: pageCountRef.current,
        orderedPages: orderedPagesRef.current,
        visiblePages: visiblePagesRef.current,
        cachedPages: getCachedSizeMap(),
        inFlightPages: new Set(inFlightRef.current.keys()),
        failedPages: failedPagesRef.current,
        scrollDirection: scrollDirectionRef.current,
        anchorPage: anchorPageRef.current,
        maxCachedCount: maxCachedRef.current,
        maxCachedBytes: PROCESSING_LIMITS.organizeThumbnailByteBudget,
        maxConcurrent: PROCESSING_LIMITS.organizeThumbnailMaxConcurrent,
      });

      for (const cancelPage of decision.pagesToCancel) {
        const record = inFlightRef.current.get(cancelPage);
        if (record && !record.cancelled) {
          record.cancelled = true;
          record.task?.cancel();
        }
      }

      applyEvictions(decision.pagesToEvict, generation);

      // The cache planner supplies priority order and eviction; the pure
      // thumbnailScheduler gates each candidate against the lazy/hard caps and
      // concurrent render ceiling (1 render at a time for large documents).
      const cachedPages = new Set<number>([
        ...getCachedSizeMap().keys(),
        ...failedPagesRef.current,
      ]);
      const inFlightPages = new Set(inFlightRef.current.keys());
      const caps = {
        pageCount: pageCountRef.current,
        lazyPageThreshold: PROCESSING_LIMITS.organizeThumbnailLazyThreshold,
        hardPageCap: PROCESSING_LIMITS.organizeThumbnailHardCap,
        maxConcurrentRenders:
          pageCountRef.current > PROCESSING_LIMITS.organizeThumbnailLazyThreshold
            ? 1
            : PROCESSING_LIMITS.organizeThumbnailMaxConcurrent,
      };
      for (const candidatePage of decision.nextPagesToRender) {
        const nextPage = selectNextThumbnailPage({
          visiblePages: new Set([candidatePage]),
          cachedPages,
          inFlightPages,
          caps,
        });
        if (nextPage === null) {
          break;
        }
        inFlightPages.add(nextPage);
        void renderSinglePage(nextPage, generation);
      }
    },
    [applyEvictions, getCachedSizeMap, renderSinglePage]
  );

  scheduleRenderStepRef.current = scheduleRenderStep;

  useEffect(() => {
    if (enabled && pdfDocRef.current && !hardCapRef.current) {
      scheduleRenderStep(generationRef.current);
    }
  }, [orderedPages, enabled, scheduleRenderStep]);

  const registerCardElement = useCallback(
    (pageNumber: number, el: HTMLElement | null) => {
      const prevEl = elementByPageRef.current.get(pageNumber);
      if (prevEl && prevEl !== el) {
        observerRef.current?.unobserve(prevEl);
        pageByElementRef.current.delete(prevEl);
        elementByPageRef.current.delete(pageNumber);
        // Keep the page marked visible while React swaps refs. Clearing here
        // made every thumbnail state update cancel the in-flight render.
      }

      if (!el) {
        return;
      }

      elementByPageRef.current.set(pageNumber, el);
      pageByElementRef.current.set(el, pageNumber);

      if (observerRef.current) {
        observerRef.current.observe(el);
      } else {
        visiblePagesRef.current.add(pageNumber);
        scheduleRenderStep(generationRef.current);
      }
    },
    [scheduleRenderStep]
  );

  useEffect(() => {
    const generation = generationRef.current + 1;
    generationRef.current = generation;

    for (const record of inFlightRef.current.values()) {
      record.cancelled = true;
      record.task?.cancel();
    }
    inFlightRef.current.clear();
    visiblePagesRef.current.clear();
    scrollDirectionRef.current = 'down';
    anchorPageRef.current = 1;
    lastScrollYRef.current =
      typeof window !== 'undefined' ? window.scrollY : 0;

    observerRef.current?.disconnect();
    observerRef.current = null;

    revokeAllThumbnailUrls();
    setThumbnails({});

    const prevDoc = pdfDocRef.current;
    const prevTask = loadingTaskRef.current;
    pdfDocRef.current = null;
    loadingTaskRef.current = null;
    if (prevDoc) {
      void prevDoc.cleanup(false).catch(() => {});
      void prevDoc.loadingTask.destroy().catch(() => {});
    }
    void prevTask?.destroy().catch(() => {});

    if (
      typeof window === 'undefined' ||
      !enabled ||
      !sourceBuffer ||
      pageCount <= 0
    ) {
      hardCapRef.current = false;
      setNoticeMode('none');
      setIsLibraryLoading(false);
      return;
    }

    if (pageCount > PROCESSING_LIMITS.organizeThumbnailHardCap) {
      hardCapRef.current = true;
      setNoticeMode('hard-cap');
      setIsLibraryLoading(false);
      return;
    }

    hardCapRef.current = false;
    const isLargeDoc =
      pageCount > PROCESSING_LIMITS.organizeThumbnailLazyThreshold;
    maxCachedRef.current = isLargeDoc
      ? PROCESSING_LIMITS.organizeThumbnailMaxCachedLarge
      : PROCESSING_LIMITS.organizeThumbnailMaxCached;
    setNoticeMode(isLargeDoc ? 'lazy-large' : 'none');

    const handleWindowScroll = () => {
      if (generation !== generationRef.current) {
        return;
      }
      const nextY = window.scrollY;
      const delta = nextY - lastScrollYRef.current;
      if (Math.abs(delta) >= 4) {
        scrollDirectionRef.current = delta > 0 ? 'down' : 'up';
        lastScrollYRef.current = nextY;
        scheduleRenderStep(generation);
      }
    };
    window.addEventListener('scroll', handleWindowScroll, {passive: true});

    if (typeof IntersectionObserver !== 'undefined') {
      const rootMargin = `${PROCESSING_LIMITS.organizeThumbnailRootMarginPx}px 0px`;
      observerRef.current = new IntersectionObserver(
        (entries) => {
          if (generation !== generationRef.current) {
            return;
          }
          for (const entry of entries) {
            const pageNum = pageByElementRef.current.get(
              entry.target as HTMLElement
            );
            if (pageNum === undefined) {
              continue;
            }
            if (entry.isIntersecting) {
              visiblePagesRef.current.add(pageNum);
            } else {
              visiblePagesRef.current.delete(pageNum);
            }
          }

          if (visiblePagesRef.current.size > 0) {
            const order = orderedPagesRef.current;
            const visiblePositions = Array.from(visiblePagesRef.current).map(
              (page) => {
                const idx = order ? order.indexOf(page) : page - 1;
                return idx >= 0 ? idx + 1 : page;
              }
            );
            const avgPos =
              visiblePositions.reduce((acc, v) => acc + v, 0) /
              visiblePositions.length;
            if (avgPos > anchorPageRef.current + 0.5) {
              scrollDirectionRef.current = 'down';
            } else if (avgPos < anchorPageRef.current - 0.5) {
              scrollDirectionRef.current = 'up';
            }
            anchorPageRef.current = Math.round(avgPos);
          }

          scheduleRenderStep(generation);
        },
        {rootMargin, threshold: 0.01}
      );

      for (const el of elementByPageRef.current.values()) {
        observerRef.current.observe(el);
      }
    }

    let disposed = false;
    setIsLibraryLoading(true);

    void (async () => {
      try {
        const [pdfjs, workerUrlModule] = await Promise.all([
          import('pdfjs-dist/legacy/build/pdf.mjs'),
          import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'),
        ]);
        if (disposed || generation !== generationRef.current) {
          return;
        }

        pdfjs.GlobalWorkerOptions.workerSrc = workerUrlModule.default;

        // Pass an explicit ArrayBuffer copy so pdf.js worker transfer/detach never
        // invalidates OrganizerWorkspace's cached source buffer for final pdf-lib output.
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

        const loadingTask = pdfjs.getDocument(
          initParams as Parameters<typeof pdfjs.getDocument>[0]
        );
        loadingTaskRef.current = loadingTask;

        const doc = await loadingTask.promise;
        if (disposed || generation !== generationRef.current) {
          await doc.cleanup(false).catch(() => {});
          await loadingTask.destroy().catch(() => {});
          return;
        }

        pdfDocRef.current = doc;
        setIsLibraryLoading(false);

        // Small documents fit the conservative 80-image cache, so render every
        // registered card immediately instead of waiting for an observer callback.
        // Large documents keep strict IntersectionObserver-driven lazy rendering.
        const shouldRenderAllRegisteredPages =
          typeof IntersectionObserver === 'undefined' ||
          pageCount <= PROCESSING_LIMITS.organizeThumbnailLazyThreshold;
        if (shouldRenderAllRegisteredPages) {
          for (const pageNum of elementByPageRef.current.keys()) {
            visiblePagesRef.current.add(pageNum);
          }
        }
        scheduleRenderStep(generation);
      } catch {
        if (!disposed && generation === generationRef.current) {
          setIsLibraryLoading(false);
          setNoticeMode('load-failed');
        }
      }
    })();

    return () => {
      disposed = true;
      generationRef.current += 1;
      window.removeEventListener('scroll', handleWindowScroll);

      for (const record of inFlightRef.current.values()) {
        record.cancelled = true;
        record.task?.cancel();
      }
      inFlightRef.current.clear();
      visiblePagesRef.current.clear();
      observerRef.current?.disconnect();
      observerRef.current = null;
      revokeAllThumbnailUrls();

      const docToDestroy = pdfDocRef.current;
      const taskToDestroy = loadingTaskRef.current;
      pdfDocRef.current = null;
      loadingTaskRef.current = null;
      if (docToDestroy) {
        void docToDestroy.cleanup(false).catch(() => {});
        void docToDestroy.loadingTask.destroy().catch(() => {});
      }
      void taskToDestroy?.destroy().catch(() => {});
    };
  }, [
    sourceBuffer,
    fileKey,
    pageCount,
    enabled,
    revokeAllThumbnailUrls,
    scheduleRenderStep,
  ]);

  return {
    thumbnails,
    noticeMode,
    isLibraryLoading,
    registerCardElement,
  };
}
