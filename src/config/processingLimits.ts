export interface ProcessingLimitsConfig {
  maxFileSizeBytes: number;
  maxTotalSizeBytes: number;
  maxFilesCount: number;
  maxSplitOutputs: number;
  jobTimeoutMs: number;
  devTestMaxFileSizeBytes: number;
  organizeThumbnailLazyThreshold: number;
  organizeThumbnailHardCap: number;
  organizeThumbnailMaxCached: number;
  organizeThumbnailMaxCachedLarge: number;
  organizeThumbnailByteBudget: number;
  organizeThumbnailQuality: number;
  organizeThumbnailTargetWidthPx: number;
  organizeThumbnailMaxDpr: number;
  organizeThumbnailRootMarginPx: number;
  organizeThumbnailPreloadAhead: number;
  organizeThumbnailPreloadBehind: number;
  organizeThumbnailMaxConcurrent: number;
  maxOrganizePages: number;
  compressImageRecompressMinSavingsRatio: number;
  compressMode3MaxPixelsPerPage: number;
  compressMode3MaxPages: number;
  compressImageQualityMin: number;
  compressImageQualityMax: number;
  compressMaxImageDimensionMin: number;
  compressMaxImageDimensionMax: number;
}

// Conservative defaults for mobile browser Web Worker memory budgets.
// maxSplitOutputs is capped at 50 because each split PDF allocates independent
// document/object structures and uncompressed output buffers before ZIP packaging.
// Organize thumbnail thresholds (300 lazy-only, 1000 hard cap, 1000/800 cached URLs,
// 16 MB Blob byte budget, q=0.70 JPEG at 160px max 2x DPR, 2 concurrent renders,
// 2000 output pages) and Compress Mode 3 caps (250 pages, 4M px/page) are conservative
// defaults — to be validated on real devices.
export const PROCESSING_LIMITS: ProcessingLimitsConfig = {
  maxFileSizeBytes: 25 * 1024 * 1024, // 25 MB per file
  maxTotalSizeBytes: 50 * 1024 * 1024, // 50 MB total job payload
  maxFilesCount: 10, // 10 files per job
  maxSplitOutputs: 50, // max 50 output PDFs generated in a single Split run
  jobTimeoutMs: 60_000, // 60s watchdog timeout per job
  devTestMaxFileSizeBytes: 50 * 1024 * 1024, // 50 MB ceiling for dev pipeline inspection
  organizeThumbnailLazyThreshold: 300, // Above 300 pages, show lazy-scroll info notice (to be validated on real devices)
  organizeThumbnailHardCap: 1000, // Above 1000 pages, disable thumbnails and organize by page number (to be validated on real devices)
  organizeThumbnailMaxCached: 1000, // Keep up to 1000 JPEG ObjectURLs for <=300-page PDFs when under byte budget (to be validated on real devices)
  organizeThumbnailMaxCachedLarge: 800, // Keep up to 800 JPEG ObjectURLs for 301..1000-page PDFs when under byte budget (to be validated on real devices)
  organizeThumbnailByteBudget: 16 * 1024 * 1024, // 16 MB max cached thumbnail Blob bytes before farthest-first eviction (to be validated on real devices)
  organizeThumbnailQuality: 0.7, // JPEG quality 0.70 for small cached thumbnails (to be validated on real devices)
  organizeThumbnailTargetWidthPx: 160, // CSS width matching card grid preview size
  organizeThumbnailMaxDpr: 2, // Cap canvas render DPR at 2x (max 320px wide)
  organizeThumbnailRootMarginPx: 300, // IntersectionObserver pre-render margin around viewport (to be validated on real devices)
  organizeThumbnailPreloadAhead: 8, // Pre-render up to 8 pages ahead in scroll direction (to be validated on real devices)
  organizeThumbnailPreloadBehind: 2, // Keep small 2-page buffer behind viewport (to be validated on real devices)
  organizeThumbnailMaxConcurrent: 2, // Max 2 concurrent pdf.js page renders (to be validated on real devices)
  maxOrganizePages: 2000, // Max page operations per Organize PDF run (to be validated on real devices)
  compressImageRecompressMinSavingsRatio: 0.1, // Require >= 10% byte savings per JPEG stream before replacing (to be validated on real devices)
  compressMode3MaxPixelsPerPage: 4_000_000, // Max 4M canvas pixels per rasterized page in Mode 3 (to be validated on real devices)
  compressMode3MaxPages: 250, // Max pages per Mode 3 rasterize run (to be validated on real devices)
  compressImageQualityMin: 0.3,
  compressImageQualityMax: 0.95,
  compressMaxImageDimensionMin: 200,
  compressMaxImageDimensionMax: 4000,
};

export const PRODUCTION_TOOL_LIMITS = {
  maxFileSizeBytes: PROCESSING_LIMITS.maxFileSizeBytes,
  maxTotalSizeBytes: PROCESSING_LIMITS.maxTotalSizeBytes,
  maxFilesCount: PROCESSING_LIMITS.maxFilesCount,
  maxSplitOutputs: PROCESSING_LIMITS.maxSplitOutputs,
  jobTimeoutMs: PROCESSING_LIMITS.jobTimeoutMs,
  organizeThumbnailLazyThreshold: PROCESSING_LIMITS.organizeThumbnailLazyThreshold,
  organizeThumbnailHardCap: PROCESSING_LIMITS.organizeThumbnailHardCap,
  maxOrganizePages: PROCESSING_LIMITS.maxOrganizePages,
  compressMode3MaxPages: PROCESSING_LIMITS.compressMode3MaxPages,
  compressMode3MaxPixelsPerPage: PROCESSING_LIMITS.compressMode3MaxPixelsPerPage,
} as const;

export interface LimitValidationFailure {
  code: 'INVALID_FILE' | 'FILE_TOO_LARGE' | 'TOO_MANY_FILES';
  fileName?: string;
  developerDetail: string;
}

export function validateJobLimits(
  files: ReadonlyArray<{name: string; size: number}>,
  overrides: Partial<ProcessingLimitsConfig> = {}
): LimitValidationFailure | null {
  const maxFileSizeBytes =
    overrides.maxFileSizeBytes ?? PROCESSING_LIMITS.maxFileSizeBytes;
  const maxTotalSizeBytes =
    overrides.maxTotalSizeBytes ?? PROCESSING_LIMITS.maxTotalSizeBytes;
  const maxFilesCount =
    overrides.maxFilesCount ?? PROCESSING_LIMITS.maxFilesCount;

  if (files.length === 0) {
    return {
      code: 'INVALID_FILE',
      developerDetail: 'No files were supplied for processing.',
    };
  }

  if (files.length > maxFilesCount) {
    return {
      code: 'TOO_MANY_FILES',
      developerDetail: `Received ${files.length} files, exceeding maxFilesCount=${maxFilesCount}.`,
    };
  }

  let totalBytes = 0;

  for (const file of files) {
    if (!Number.isFinite(file.size) || file.size <= 0) {
      return {
        code: 'INVALID_FILE',
        fileName: file.name,
        developerDetail: `File "${file.name}" is empty (0 bytes).`,
      };
    }

    if (file.size > maxFileSizeBytes) {
      return {
        code: 'FILE_TOO_LARGE',
        fileName: file.name,
        developerDetail: `File "${file.name}" (${file.size} bytes) exceeds maxFileSizeBytes (${maxFileSizeBytes}).`,
      };
    }

    totalBytes += file.size;
  }

  if (totalBytes > maxTotalSizeBytes) {
    return {
      code: 'FILE_TOO_LARGE',
      developerDetail: `Combined payload (${totalBytes} bytes) exceeds maxTotalSizeBytes (${maxTotalSizeBytes}).`,
    };
  }

  return null;
}
