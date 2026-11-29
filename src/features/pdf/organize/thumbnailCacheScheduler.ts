import {PROCESSING_LIMITS} from '../../../config/processingLimits';

export type ThumbnailScrollDirection = 'down' | 'up' | 'idle';

export interface ThumbnailSchedulerInput {
  totalPages: number;
  orderedPages?: readonly number[];
  visiblePages: ReadonlySet<number>;
  cachedPages: ReadonlyMap<number, number>;
  inFlightPages: ReadonlySet<number>;
  failedPages?: ReadonlySet<number>;
  scrollDirection?: ThumbnailScrollDirection;
  anchorPage?: number;
  pendingEntryBytes?: number;
  pendingEntryPage?: number;
  maxCachedCount: number;
  maxCachedBytes: number;
  maxConcurrent?: number;
  preloadAhead?: number;
  preloadBehind?: number;
}

export interface ThumbnailSchedulerDecision {
  nextPageToRender: number | null;
  nextPagesToRender: number[];
  pagesToCancel: number[];
  pagesToEvict: number[];
  activeWindowPages: number[];
  totalCachedBytes: number;
  anchorIndex: number;
}

/**
 * Pure thumbnail cache scheduling and eviction planner.
 *
 * - Prioritizes visible pages closest to the viewport center, followed by a
 *   small directional preload buffer ahead in the scroll direction and a tiny
 *   trailing buffer behind.
 * - Cancels in-flight renders that scrolled out of the active render window.
 * - Enforces both count and byte budgets by evicting cached thumbnails farthest
 *   from the viewport anchor first, never evicting currently visible or
 *   in-flight pages.
 */
export function planThumbnailCacheStep(
  input: ThumbnailSchedulerInput
): ThumbnailSchedulerDecision {
  const {
    totalPages,
    orderedPages,
    visiblePages,
    cachedPages,
    inFlightPages,
    failedPages,
    scrollDirection = 'down',
    anchorPage,
    pendingEntryBytes,
    pendingEntryPage,
    maxCachedCount,
    maxCachedBytes,
    maxConcurrent = PROCESSING_LIMITS.organizeThumbnailMaxConcurrent,
    preloadAhead = PROCESSING_LIMITS.organizeThumbnailPreloadAhead,
    preloadBehind = PROCESSING_LIMITS.organizeThumbnailPreloadBehind,
  } = input;

  const length = orderedPages ? orderedPages.length : Math.max(0, totalPages);

  let totalCachedBytes = 0;
  for (const bytes of cachedPages.values()) {
    totalCachedBytes += Math.max(0, bytes);
  }

  if (length <= 0) {
    return {
      nextPageToRender: null,
      nextPagesToRender: [],
      pagesToCancel: Array.from(inFlightPages),
      pagesToEvict: [],
      activeWindowPages: [],
      totalCachedBytes,
      anchorIndex: 0,
    };
  }

  let indexByPage: Map<number, number> | null = null;
  if (orderedPages) {
    indexByPage = new Map<number, number>();
    for (let i = 0; i < orderedPages.length; i += 1) {
      indexByPage.set(orderedPages[i], i);
    }
  }

  const getPageAt = (idx: number): number =>
    orderedPages ? orderedPages[idx] : idx + 1;

  const getIndexOf = (page: number): number | undefined => {
    if (indexByPage) {
      return indexByPage.get(page);
    }
    if (Number.isInteger(page) && page >= 1 && page <= length) {
      return page - 1;
    }
    return undefined;
  };

  const visibleIndices: number[] = [];
  for (const page of visiblePages) {
    const idx = getIndexOf(page);
    if (idx !== undefined) {
      visibleIndices.push(idx);
    }
  }
  visibleIndices.sort((a, b) => a - b);

  let anchorIndex = 0;
  if (visibleIndices.length > 0) {
    anchorIndex =
      (visibleIndices[0] + visibleIndices[visibleIndices.length - 1]) / 2;
  } else if (anchorPage !== undefined) {
    const idx = getIndexOf(anchorPage);
    if (idx !== undefined) {
      anchorIndex = idx;
    }
  }

  const visiblePriorityIndices = [...visibleIndices].sort((a, b) => {
    const distDiff = Math.abs(a - anchorIndex) - Math.abs(b - anchorIndex);
    if (distDiff !== 0) {
      return distDiff;
    }
    return scrollDirection === 'up' ? b - a : a - b;
  });

  const aheadIndices: number[] = [];
  const behindIndices: number[] = [];

  if (visibleIndices.length > 0 || anchorPage !== undefined) {
    const minIdx =
      visibleIndices.length > 0
        ? visibleIndices[0]
        : Math.floor(anchorIndex);
    const maxIdx =
      visibleIndices.length > 0
        ? visibleIndices[visibleIndices.length - 1]
        : Math.floor(anchorIndex);

    const safeAhead = Math.max(0, preloadAhead);
    const safeBehind = Math.max(0, preloadBehind);

    if (scrollDirection === 'up') {
      for (let step = 1; step <= safeAhead; step += 1) {
        const idx = minIdx - step;
        if (idx >= 0) {
          aheadIndices.push(idx);
        }
      }
      for (let step = 1; step <= safeBehind; step += 1) {
        const idx = maxIdx + step;
        if (idx < length) {
          behindIndices.push(idx);
        }
      }
    } else {
      for (let step = 1; step <= safeAhead; step += 1) {
        const idx = maxIdx + step;
        if (idx < length) {
          aheadIndices.push(idx);
        }
      }
      for (let step = 1; step <= safeBehind; step += 1) {
        const idx = minIdx - step;
        if (idx >= 0) {
          behindIndices.push(idx);
        }
      }
    }
  }

  const activeWindowSet = new Set<number>();
  const priorityPages: number[] = [];

  for (const idx of [
    ...visiblePriorityIndices,
    ...aheadIndices,
    ...behindIndices,
  ]) {
    const page = getPageAt(idx);
    if (!activeWindowSet.has(page)) {
      activeWindowSet.add(page);
      priorityPages.push(page);
    }
  }

  const pagesToCancel: number[] = [];
  for (const page of inFlightPages) {
    if (!activeWindowSet.has(page)) {
      pagesToCancel.push(page);
    }
  }

  const slotsAvailable = Math.max(0, maxConcurrent - inFlightPages.size);
  const nextPagesToRender: number[] = [];
  for (const page of priorityPages) {
    if (nextPagesToRender.length >= slotsAvailable) {
      break;
    }
    if (
      cachedPages.has(page) ||
      inFlightPages.has(page) ||
      failedPages?.has(page)
    ) {
      continue;
    }
    nextPagesToRender.push(page);
  }

  const extraCount =
    pendingEntryBytes !== undefined &&
    (pendingEntryPage === undefined || !cachedPages.has(pendingEntryPage))
      ? 1
      : 0;
  const previousPendingBytes =
    pendingEntryPage !== undefined ? (cachedPages.get(pendingEntryPage) ?? 0) : 0;
  const extraBytes =
    pendingEntryBytes !== undefined
      ? Math.max(0, pendingEntryBytes) - previousPendingBytes
      : 0;

  let projectedCount = cachedPages.size + extraCount;
  let projectedBytes = totalCachedBytes + extraBytes;

  const pagesToEvict: number[] = [];
  if (projectedCount > maxCachedCount || projectedBytes > maxCachedBytes) {
    const candidates: Array<{
      page: number;
      bytes: number;
      inActiveWindow: boolean;
      distance: number;
    }> = [];

    for (const [page, bytes] of cachedPages.entries()) {
      if (
        visiblePages.has(page) ||
        inFlightPages.has(page) ||
        page === pendingEntryPage
      ) {
        continue;
      }
      const idx = getIndexOf(page);
      const distance =
        idx !== undefined
          ? Math.abs(idx - anchorIndex)
          : Number.MAX_SAFE_INTEGER;
      candidates.push({
        page,
        bytes: Math.max(0, bytes),
        inActiveWindow: activeWindowSet.has(page),
        distance,
      });
    }

    candidates.sort((a, b) => {
      // Keep directional preload items unless even non-window entries are exhausted.
      if (a.inActiveWindow !== b.inActiveWindow) {
        return a.inActiveWindow ? 1 : -1;
      }
      if (b.distance !== a.distance) {
        return b.distance - a.distance;
      }
      return b.bytes - a.bytes;
    });

    for (const candidate of candidates) {
      if (projectedCount <= maxCachedCount && projectedBytes <= maxCachedBytes) {
        break;
      }
      pagesToEvict.push(candidate.page);
      projectedCount -= 1;
      projectedBytes -= candidate.bytes;
    }
  }

  return {
    nextPageToRender: nextPagesToRender[0] ?? null,
    nextPagesToRender,
    pagesToCancel,
    pagesToEvict,
    activeWindowPages: priorityPages,
    totalCachedBytes,
    anchorIndex,
  };
}
