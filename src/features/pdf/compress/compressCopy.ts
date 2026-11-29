export const COMPRESS_COPY = {
  heading: '1. Choose Compression Mode & Settings',
  modeLabel: 'Compression mode',
  modeStructureLabel: 'Clean PDF structure (keep text & images untouched)',
  modeStructureDesc:
    'Rewrites cross-reference tables with compressed object streams and optionally clears metadata. Keeps all text, fonts, vectors, and embedded images intact.',
  modeImagesLabel: 'Recompress embedded JPEG images',
  modeImagesDesc:
    'Resizes and re-encodes compatible embedded JPEG photos alongside structure cleanup. Keeps selectable text and vectors intact; skips PNG/Flate, CMYK, and masked images.',
  modeRasterizeLabel: 'Convert pages into JPEG images (for scans)',
  modeRasterizeDesc:
    'Renders every page via your browser canvas into a new JPEG-based PDF. Often makes image-heavy scans smaller, but removes text selection and links.',
  mode3PreRunWarningTitle: 'Pages will become flat images',
  mode3PreRunWarningBody:
    'This mode converts every page into a JPEG image. Selectable text, document search, clickable links, bookmarks, and fillable form fields will be removed from the compressed PDF. Keep your original file as a backup.',
  mode3PageCapErrorPrefix:
    'Converting pages into images is capped at',
  mode3PageCapErrorSuffix:
    'pages to protect browser memory. Choose a smaller document or use Clean PDF structure / Recompress images mode instead.',
  presetLabel: 'Quality & resolution preset',
  presetLightLabel: 'Light (JPEG quality 0.85 · max 2000 px / 150 DPI)',
  presetBalancedLabel: 'Balanced (JPEG quality 0.72 · max 1500 px / 120 DPI)',
  presetStrongLabel: 'Strong (JPEG quality 0.55 · max 1000 px / 96 DPI)',
  stripMetadataLabel: 'Strip document metadata',
  stripMetadataDesc:
    'Removes document title, author, creator, producer, and XMP metadata fields when saving.',
  summaryPrefix: 'Selected:',
  runButton: 'Compress PDF',
  featureUnsupportedHelp:
    'Switch to Clean PDF structure mode below to optimize object streams and metadata without browser canvas encoding.',
  switchToStructureButton: 'Switch to Clean PDF structure',
  resultHeading: 'Compression Summary',
  notSmallerHeading: 'Compressed file was not smaller',
  notSmallerBody:
    'The rebuilt PDF was the same size or larger than your original document, so PDF Master did not return it as a compressed download.',
  originalSizeLabel: 'Original size',
  outputSizeLabel: 'Result size',
  savedLabel: 'Size difference',
  recompressedImagesLabel: 'JPEG images recompressed',
  skippedImagesLabel: 'Images kept untouched',
  tryStrongerImagesButton: 'Try Recompress embedded JPEG images',
  tryStrongerRasterizeButton: 'Try Convert pages into images',
  downloadAnywayButton: 'Download larger file anyway',
  mode3ResultWarningTitle: 'Text and interactive elements removed',
  mode3ResultWarningBody:
    'All pages in this PDF were converted to JPEG images. Selectable text, search, hyperlinks, bookmarks, and form fields are no longer present in the output file.',
} as const;
