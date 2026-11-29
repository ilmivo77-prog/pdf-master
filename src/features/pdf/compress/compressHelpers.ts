import {formatBytes} from '../../../services/file/fileValidation';

export type CompressionMode = 'structure' | 'images' | 'pages-as-images';
export type CompressionPreset = 'light' | 'balanced' | 'strong';

export interface CompressPresetConfig {
  preset: CompressionPreset;
  imageQuality: number;
  maxImageDimension: number;
  pageDpi: number;
}

export const COMPRESSION_PRESET_CONFIGS: Record<
  CompressionPreset,
  CompressPresetConfig
> = {
  light: {
    preset: 'light',
    imageQuality: 0.85,
    maxImageDimension: 2000,
    pageDpi: 150,
  },
  balanced: {
    preset: 'balanced',
    imageQuality: 0.72,
    maxImageDimension: 1500,
    pageDpi: 120,
  },
  strong: {
    preset: 'strong',
    imageQuality: 0.55,
    maxImageDimension: 1000,
    pageDpi: 96,
  },
};

export function getCompressPresetConfig(
  preset: CompressionPreset
): CompressPresetConfig {
  return COMPRESSION_PRESET_CONFIGS[preset];
}

export interface SizeDeltaSummary {
  beforeBytes: number;
  afterBytes: number;
  beforeFormatted: string;
  afterFormatted: string;
  deltaBytes: number;
  percentSaved: number | null;
  notSmaller: boolean;
}

export function formatSizeDeltaSummary(
  beforeBytes: number,
  afterBytes: number
): SizeDeltaSummary {
  const safeBefore = Number.isFinite(beforeBytes) ? Math.max(0, beforeBytes) : 0;
  const safeAfter = Number.isFinite(afterBytes) ? Math.max(0, afterBytes) : 0;
  const notSmaller = safeAfter >= safeBefore;
  const deltaBytes = safeBefore - safeAfter;
  const percentSaved =
    !notSmaller && safeBefore > 0
      ? Math.round((deltaBytes / safeBefore) * 1000) / 10
      : null;

  return {
    beforeBytes: safeBefore,
    afterBytes: safeAfter,
    beforeFormatted: formatBytes(safeBefore),
    afterFormatted: formatBytes(safeAfter),
    deltaBytes,
    percentSaved,
    notSmaller,
  };
}
