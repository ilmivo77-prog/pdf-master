export interface ThumbnailSchedulerCaps {
  pageCount: number;
  lazyPageThreshold: number;
  hardPageCap: number;
  maxConcurrentRenders: number;
}

export interface ThumbnailSchedulerInput {
  visiblePages: ReadonlySet<number>;
  cachedPages: ReadonlySet<number>;
  inFlightPages: ReadonlySet<number>;
  caps: ThumbnailSchedulerCaps;
}

/**
 * Pure decision step for the organize thumbnail render queue.
 *
 * The caller owns DOM observation, pdf.js rendering, and object URL cleanup.
 * This function only decides which page should be rendered next so the choice
 * can be unit-tested for small, lazy, and hard-capped documents.
 */
export function selectNextThumbnailPage({
  visiblePages,
  cachedPages,
  inFlightPages,
  caps,
}: ThumbnailSchedulerInput): number | null {
  const {pageCount, lazyPageThreshold, hardPageCap, maxConcurrentRenders} = caps;

  if (
    !Number.isInteger(pageCount) ||
    pageCount < 1 ||
    pageCount > hardPageCap ||
    maxConcurrentRenders < 1
  ) {
    return null;
  }

  const isLargeDocument = pageCount > lazyPageThreshold;
  const effectiveMaxRenders = isLargeDocument
    ? Math.min(maxConcurrentRenders, 1)
    : maxConcurrentRenders;

  let inFlightCount = 0;
  for (const page of inFlightPages) {
    if (
      Number.isInteger(page) &&
      page >= 1 &&
      page <= pageCount &&
      !cachedPages.has(page)
    ) {
      inFlightCount += 1;
    }
  }
  if (inFlightCount >= effectiveMaxRenders) {
    return null;
  }

  let nextPage: number | null = null;
  for (const page of visiblePages) {
    if (!Number.isInteger(page) || page < 1 || page > pageCount) {
      continue;
    }
    if (cachedPages.has(page) || inFlightPages.has(page)) {
      continue;
    }
    if (nextPage === null || page < nextPage) {
      nextPage = page;
    }
  }

  return nextPage;
}
