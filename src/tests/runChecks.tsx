import assert from 'node:assert/strict';
import JSZip from 'jszip';
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  StandardFonts,
  degrees,
} from 'pdf-lib';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {MemoryRouter, Route, Routes} from 'react-router-dom';
import {PdfMasterLogo} from '../components/brand/PdfMasterLogo';
import {Footer} from '../components/layout/Footer';
import {Header} from '../components/layout/Header';
import {
  Accordion,
  Alert,
  Badge,
  Breadcrumbs,
  Button,
  EmptyState,
  Pagination,
  ProgressBar,
  Spinner,
  Switch,
  ToastProvider,
} from '../components/ui';
import {
  PROCESSING_LIMITS,
  PRODUCTION_TOOL_LIMITS,
  validateJobLimits,
} from '../config/processingLimits';
import {
  getAllCategories,
  getAllTools,
  getFeaturedTools,
  getPopularTools,
  getToolBySlug,
  getToolsByCategory,
  searchTools,
} from '../config/toolsRegistry';
import {ErrorPanel} from '../features/pdf/components/ErrorPanel';
import {FileDropzone} from '../features/pdf/components/FileDropzone';
import {ProcessingPanel} from '../features/pdf/components/ProcessingPanel';
import {ResultPanel} from '../features/pdf/components/ResultPanel';
import {ToolWorkspace} from '../features/pdf/components/ToolWorkspace';
import {
  EngineRegistry,
  IllegalJobTransitionError,
  createProcessingError,
  createProcessingJob,
  jobReducer,
  mapPdfLibError,
  type PdfEngine,
  type ProcessingErrorCode,
} from '../features/pdf/engine';
import {getToolRichContent} from '../config/toolPageContent';
import {COMPRESS_COPY} from '../features/pdf/compress/compressCopy';
import {
  formatSizeDeltaSummary,
  getCompressPresetConfig,
} from '../features/pdf/compress/compressHelpers';
import {CompressWorkspace} from '../features/pdf/compress/CompressWorkspace';
import {
  createPdfCompressEngine,
  inspectImageXObjectEligibility,
  pdfCompressEngine,
} from '../features/pdf/engine/engines/pdfCompressEngine';
import {pdfExtractEngine} from '../features/pdf/engine/engines/pdfExtractEngine';
import {pdfInspectEngine} from '../features/pdf/engine/engines/pdfInspectEngine';
import {pdfMergeEngine} from '../features/pdf/engine/engines/pdfMergeEngine';
import {
  pdfOrganizeEngine,
  validateOrganizeOperations,
} from '../features/pdf/engine/engines/pdfOrganizeEngine';
import {pdfRemoveEngine} from '../features/pdf/engine/engines/pdfRemoveEngine';
import {pdfSplitEngine} from '../features/pdf/engine/engines/pdfSplitEngine';
import {
  checkPdfTailHeuristic,
  preparePdfBytes,
  verifyPdfPageIntegrity,
  verifySavedPdfOutput,
} from '../features/pdf/engine/engines/sharedPdfUtils';
import {
  buildOrganizeOperations,
  createInitialOrganizeState,
  getOrganizeCounts,
  organizeReducer,
} from '../features/pdf/organize/organizeReducer';
import {planThumbnailCacheStep} from '../features/pdf/organize/thumbnailCacheScheduler';
import {
  OrganizeGridSection,
  OrganizerWorkspace,
} from '../features/pdf/organize/OrganizerWorkspace';
import {selectNextThumbnailPage} from '../features/pdf/organize/thumbnailScheduler';
import {
  readJpegDimensions,
  readJpegExifOrientation,
} from '../features/pdf/utils/jpegInfo';
import {pdfProcessingService} from '../features/pdf/services/PdfProcessingService';
import {
  chunkPagesBySize,
  invertPageSelection,
  parsePageRanges,
  splitEveryPage,
} from '../features/pdf/utils/pageRanges';
import {cn} from '../lib/cn';
import {EN_COMMON_DICTIONARY} from '../locales/en/common';
import {AboutPage} from '../pages/AboutPage';
import {ContactPage} from '../pages/ContactPage';
import {DesignSystemPage} from '../pages/DesignSystemPage';
import {DevPipelinePage} from '../pages/DevPipelinePage';
import {HomePage} from '../pages/HomePage';
import {NotFoundPage} from '../pages/NotFoundPage';
import {PrivacyPage} from '../pages/PrivacyPage';
import {TermsPage} from '../pages/TermsPage';
import {ToolLandingPage} from '../pages/ToolLandingPage';
import {ToolsPage} from '../pages/ToolsPage';
import {
  buildOutputFileName,
  createTrackedObjectUrl,
  getTrackedObjectUrlCount,
  revokeAllTrackedObjectUrls,
  triggerOutputDownload,
} from '../services/file/downloadManager';
import {
  detectMagicByteKind,
  isPdfSignatureValid,
  sanitizeFileName,
  sniffFileSignature,
  validateSelectedFiles,
  validateSelectedFilesWithPdfSignature,
} from '../services/file/fileValidation';
import {LocaleProvider} from '../services/localization/i18nService';
import {
  buildCanonicalUrl,
  buildHreflangAlternates,
  generateSitemapEntries,
  resolveBaseOrigin,
} from '../services/seo/seoService';
import {buildFaqPageStructuredData} from '../services/seo/structuredData';

const BANNED_CLAIMS = [
  'million',
  'users trust',
  '5 stars',
  'free forever',
  'always free',
  '100% secure',
  '100% safe',
  'encrypted',
  'deleted after',
  'no data stored',
  'no data collected',
  'unlimited',
  'strictly',
  'never uploaded',
  'zero ',
  'guaranteed',
  'safe',
  'private by',
  'ten tools',
  'all ten',
  'trusted',
  'lightning',
  'instant',
  'blazing',
  'best-in-class',
  'industry-leading',
  'bank-level',
  'military-grade',
  'no limits',
  'fast',
  'secure',
  'up to ',
  'reduce by',
  'guaranteed smaller',
  'without losing quality',
  'lossless',
  'best compression',
  'high quality',
] as const;

// Minimal valid 4x4 RGBA PNG (triggers /SMask creation in pdf-lib) and RGB PNG (FlateDecode without SMask)
const TINY_RGBA_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAEklEQVR4nGOo2HKnARkzkC4AAF+PKIFwnmzrAAAAAElFTkSuQmCC';
const TINY_RGB_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEUlEQVR4nGOo2HIHjhiI4wAARyEggb95EpAAAAAASUVORK5CYII=';

function makeDeterministicRgbJpeg(
  width = 800,
  height = 600,
  commentPaddingBytes = 0
): Uint8Array {
  const comSegment =
    commentPaddingBytes > 0
      ? [
          0xff,
          0xfe,
          ((commentPaddingBytes + 2) >> 8) & 0xff,
          (commentPaddingBytes + 2) & 0xff,
          ...Array<number>(commentPaddingBytes).fill(0x41),
        ]
      : [];
  return Uint8Array.from([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x01,
    0x00, 0x48, 0x00, 0x48, 0x00, 0x00,
    ...comSegment,
    0xff, 0xc0, 0x00, 0x11, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00,
    0xff, 0xda, 0x00, 0x0c, 0x03, 0x01, 0x00, 0x02, 0x00, 0x03,
    0x00, 0x00, 0x3f, 0x00, 0xbf, 0x00,
    0xff, 0xd9,
  ]);
}

function makeExifApp1Segment(
  orientation: number,
  littleEndian = true
): Uint8Array {
  const tiff = new Uint8Array(8 + 2 + 12 + 4);
  const writeU16 = (at: number, value: number) => {
    if (littleEndian) {
      tiff[at] = value & 0xff;
      tiff[at + 1] = (value >> 8) & 0xff;
    } else {
      tiff[at] = (value >> 8) & 0xff;
      tiff[at + 1] = value & 0xff;
    }
  };
  const writeU32 = (at: number, value: number) => {
    if (littleEndian) {
      tiff[at] = value & 0xff;
      tiff[at + 1] = (value >> 8) & 0xff;
      tiff[at + 2] = (value >> 16) & 0xff;
      tiff[at + 3] = (value >> 24) & 0xff;
    } else {
      tiff[at] = (value >>> 24) & 0xff;
      tiff[at + 1] = (value >>> 16) & 0xff;
      tiff[at + 2] = (value >>> 8) & 0xff;
      tiff[at + 3] = value & 0xff;
    }
  };
  if (littleEndian) {
    tiff[0] = 0x49;
    tiff[1] = 0x49;
  } else {
    tiff[0] = 0x4d;
    tiff[1] = 0x4d;
  }
  writeU16(2, 0x002a);
  writeU32(4, 8); // IFD0 offset
  writeU16(8, 1); // 1 IFD0 entry
  writeU16(10, 0x0112); // Orientation tag
  writeU16(12, 3); // SHORT
  writeU32(14, 1); // count 1
  writeU16(18, orientation);
  writeU32(24, 0); // next IFD offset
  const payload = new Uint8Array(6 + tiff.byteLength);
  payload.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 0); // "Exif\0\0"
  payload.set(tiff, 6);
  return Uint8Array.from([
    0xff,
    0xe1,
    ((payload.byteLength + 2) >> 8) & 0xff,
    (payload.byteLength + 2) & 0xff,
    ...payload,
  ]);
}

function makeJpegWithExif(
  options: {
    width?: number;
    height?: number;
    orientation?: number | null;
    littleEndian?: boolean;
    exifMode?: 'valid' | 'truncated' | 'garbage' | 'extra-apps';
    paddingBytes?: number;
  } = {}
): Uint8Array {
  const {
    width = 900,
    height = 700,
    orientation = null,
    littleEndian = true,
    exifMode = 'valid',
    paddingBytes = 0,
  } = options;
  const parts: number[] = [
    0xff,
    0xd8, // SOI
    0xff,
    0xe0,
    0x00,
    0x10,
    0x4a,
    0x46,
    0x49,
    0x46,
    0x00,
    0x01,
    0x01,
    0x01,
    0x00,
    0x48,
    0x00,
    0x48,
    0x00,
    0x00, // APP0 JFIF
  ];

  if (exifMode === 'extra-apps') {
    // Non-Exif APP1 and ICC APP2 before the real Exif APP1.
    parts.push(0xff, 0xe1, 0x00, 0x06, 0x58, 0x4d, 0x00, 0x00);
    parts.push(0xff, 0xe2, 0x00, 0x04, 0x00, 0x00);
  }

  if (orientation !== null) {
    if (exifMode === 'truncated' || exifMode === 'garbage') {
      const garbage = Uint8Array.from([
        0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0x49, 0x49, 0x00, 0x2a, 0xff,
        0xff, 0xff, 0xff,
      ]);
      const payload =
        exifMode === 'truncated' ? garbage.slice(0, 8) : garbage;
      parts.push(
        0xff,
        0xe1,
        ((payload.byteLength + 2) >> 8) & 0xff,
        (payload.byteLength + 2) & 0xff,
        ...payload
      );
    } else {
      parts.push(...makeExifApp1Segment(orientation, littleEndian));
    }
  }

  if (paddingBytes > 0) {
    parts.push(
      0xff,
      0xfe,
      ((paddingBytes + 2) >> 8) & 0xff,
      (paddingBytes + 2) & 0xff,
      ...Array<number>(paddingBytes).fill(0x41)
    );
  }

  parts.push(
    0xff,
    0xc0,
    0x00,
    0x11,
    0x08,
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    0x03,
    0x01,
    0x11,
    0x00,
    0x02,
    0x11,
    0x00,
    0x03,
    0x11,
    0x00,
    0xff,
    0xda,
    0x00,
    0x0c,
    0x03,
    0x01,
    0x00,
    0x02,
    0x00,
    0x03,
    0x00,
    0x00,
    0x3f,
    0x00,
    0xbf,
    0x00,
    0xff,
    0xd9
  );
  return Uint8Array.from(parts);
}

// Minimal valid PDF 1.4 containing /Encrypt dictionary and garbled /Info strings
// (pdf-lib cannot create encrypted PDFs directly, so we embed this deterministic base64 fixture).
const ENCRYPTED_PDF_FIXTURE_BASE64 =
  'JVBERi0xLjQKMSAwIG9iaiA8PCAvVHlwZSAvQ2F0YWxvZyAvUGFnZXMgMiAwIFIgPj4gZW5kb2JqCjIgMCBvYmogPDwgL1R5cGUgL1BhZ2VzIC9LaWRzIFszIDAgUl0gL0NvdW50IDEgPj4gZW5kb2JqCjMgMCBvYmogPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCAyIDAgUiAvTWVkaWFCb3ggWzAgMCAyMDAgMjAwXSA+PiBlbmRvYmoKNCAwIG9iaiA8PCAvRmlsdGVyIC9TdGFuZGFyZCAvViAxIC9SIDIgL08gKDAxMjM0NTY3ODlhYmNkZWYwMTIzNDU2Nzg5YWJjZGVmKSAvVSAoMDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWYpIC9QIC00ID4+IGVuZG9iago1IDAgb2JqIDw8IC9UaXRsZSAoR2FyYmxlZEVuY3J5cHRlZFRpdGxlKSAvUHJvZHVjZXIgKEdhcmJsZWRFbmNyeXB0ZWRQcm9kdWNlcikgPj4gZW5kb2JqCnhyZWYKMCA2CjAwMDAwMDAwMDAgNjU1MzUgZiAKMDAwMDAwMDAwOSAwMDAwMCBuIAowMDAwMDAwMDU4IDAwMDAwIG4gCjAwMDAwMDAxMTUgMDAwMDAgbiAKMDAwMDAwMDE4MSAwMDAwMCBuIAowMDAwMDAwMzE1IDAwMDAwIG4gCnRyYWlsZXIgPDwgL1NpemUgNiAvUm9vdCAxIDAgUiAvRW5jcnlwdCA0IDAgUiAvSW5mbyA1IDAgUiA+PgpzdGFydHhyZWYKMzkyCiUlRU9G';

function assertNoBannedPhrases(sourceLabel: string, text: string) {
  const lower = text.toLowerCase();
  for (const phrase of BANNED_CLAIMS) {
    assert.equal(
      lower.includes(phrase),
      false,
      `${sourceLabel} must not contain banned phrase "${phrase}"`
    );
  }
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ');
}

function visibleTextFromHtml(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/\s+/g, ' ')
    .trim();
}

function extractSeoTitle(html: string): string {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return match ? decodeHtmlEntities(match[1]).trim() : '';
}

function extractMetaDescription(html: string): string {
  const match =
    html.match(/<meta[^>]+name="description"[^>]+content="([^"]*)"[^>]*>/i) ??
    html.match(/<meta[^>]+content="([^"]*)"[^>]+name="description"[^>]*>/i);
  return match ? decodeHtmlEntities(match[1]).trim() : '';
}

async function createMarkedPdf(
  pageWidths: readonly number[],
  options: {title?: string; withOutlines?: boolean} = {}
): Promise<ArrayBuffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);

  if (options.title) {
    doc.setTitle(options.title);
  }

  for (let i = 0; i < pageWidths.length; i += 1) {
    const width = pageWidths[i];
    const page = doc.addPage([width, 500]);
    page.drawText(`Page marker ${i + 1} (w=${width})`, {
      x: 24,
      y: 440,
      size: 14,
      font,
    });
  }

  if (options.withOutlines) {
    const outlinesDict = doc.context.obj({Type: 'Outlines', Count: 0});
    const outlinesRef = doc.context.register(outlinesDict);
    doc.catalog.set(PDFName.of('Outlines'), outlinesRef);
  }

  const saved = await doc.save();
  return saved.slice().buffer;
}

async function readPageWidths(pdfBytes: Uint8Array): Promise<number[]> {
  const loaded = await PDFDocument.load(pdfBytes);
  return loaded.getPages().map((page) => Math.round(page.getSize().width));
}

async function run() {
  // 1. Class helper
  assert.equal(cn('a', false, null, undefined, 'b'), 'a b');

  // 2. Registry, search ranking, synonyms, available tools & category helpers
  const tools = getAllTools();
  const categories = getAllCategories();
  assert.equal(tools.length, 13);
  assert.equal(categories.length, 8);

  const availableIds = tools
    .filter((tool) => tool.status === 'available')
    .map((tool) => tool.id)
    .sort();
  assert.deepEqual(availableIds, [
    'compress-pdf',
    'extract-pages',
    'merge-pdf',
    'organize-pdf',
    'remove-pages',
    'split-pdf',
  ]);
  assert.ok(
    tools
      .filter((tool) => !availableIds.includes(tool.id))
      .every((tool) => tool.status === 'planned')
  );

  // Confirm production limits match real tools (not devTestMaxFileSizeBytes)
  assert.equal(PROCESSING_LIMITS.maxFileSizeBytes, 25 * 1024 * 1024);
  assert.equal(PROCESSING_LIMITS.maxTotalSizeBytes, 50 * 1024 * 1024);
  assert.equal(PROCESSING_LIMITS.maxFilesCount, 10);
  assert.equal(PROCESSING_LIMITS.maxSplitOutputs, 50);
  assert.ok(
    PROCESSING_LIMITS.devTestMaxFileSizeBytes > PRODUCTION_TOOL_LIMITS.maxFileSizeBytes
  );
  for (const id of availableIds) {
    const toolDef = getToolBySlug(id);
    assert.ok(toolDef);
    assert.equal(toolDef.maxFileSizeBytes, PRODUCTION_TOOL_LIMITS.maxFileSizeBytes);
    assert.ok(toolDef.maxFilesCount <= PRODUCTION_TOOL_LIMITS.maxFilesCount);
  }

  assert.ok(getToolBySlug('extract-pages'));
  assert.ok(getToolBySlug('remove-pages'));
  assert.equal(getToolBySlug('missing-tool'), undefined);

  assert.equal(searchTools('combine')[0].id, 'merge-pdf');
  assert.equal(searchTools('select pages')[0].id, 'extract-pages');
  assert.equal(searchTools('delete pages')[0].id, 'remove-pages');
  assert.equal(searchTools('shrink')[0].id, 'compress-pdf');
  assert.equal(searchTools('   MéRgE   pDf  ')[0].id, 'merge-pdf');
  assert.equal(searchTools('').length, tools.length);
  assert.equal(searchTools('nonexistent-xyz-query').length, 0);

  assert.deepEqual(
    getPopularTools(4).map((tool) => tool.id),
    ['merge-pdf', 'split-pdf', 'compress-pdf', 'pdf-to-word']
  );
  assert.equal(getFeaturedTools().length, 4);

  const totalCategoryToolCount = categories.reduce(
    (sum, category) => sum + getToolsByCategory(category.id).length,
    0
  );
  assert.equal(totalCategoryToolCount, tools.length);

  // 3. SEO sitemap includes live tools and excludes planned + dev routes
  const sitemapPaths = generateSitemapEntries().map((entry) => entry.path);
  assert.ok(sitemapPaths.includes('/'));
  assert.ok(sitemapPaths.includes('/tools'));
  assert.ok(sitemapPaths.includes('/merge-pdf'));
  assert.ok(sitemapPaths.includes('/split-pdf'));
  assert.ok(sitemapPaths.includes('/extract-pages'));
  assert.ok(sitemapPaths.includes('/remove-pages'));
  assert.ok(sitemapPaths.includes('/organize-pdf'));
  assert.ok(sitemapPaths.includes('/compress-pdf'));
  assert.equal(sitemapPaths.includes('/protect-pdf'), false);
  assert.equal(sitemapPaths.includes('/dev/pipeline'), false);

  // 4. File validation, sanitization & magic-byte sniffing
  assert.equal(sanitizeFileName('../../evil<script>.pdf'), 'evil_script_.pdf');
  assert.equal(
    detectMagicByteKind(new TextEncoder().encode('%PDF-1.7\n')),
    'pdf'
  );
  assert.equal(
    isPdfSignatureValid(new TextEncoder().encode('%PDF-1.4\n')),
    true
  );
  assert.equal(
    isPdfSignatureValid(new TextEncoder().encode('MZ\x90\x00exe')),
    false
  );
  assert.equal(detectMagicByteKind(new Uint8Array(0)), 'unknown');
  assert.equal(
    isPdfSignatureValid(new TextEncoder().encode('%PDF')),
    false
  );

  // 5. Output filename generation (path traversal, unicode, long names, empty suffix for merged.pdf)
  assert.equal(buildOutputFileName('merged', '', '.pdf'), 'merged.pdf');
  assert.equal(
    buildOutputFileName('../../evil/secret.pdf', 'processed', '.pdf'),
    'secret-processed.pdf'
  );
  assert.equal(
    buildOutputFileName('résumé_日本語.pdf', 'roundtrip', '.pdf'),
    'résumé_日本語-roundtrip.pdf'
  );
  const longGenerated = buildOutputFileName(
    `${'a'.repeat(240)}.pdf`,
    'processed',
    '.pdf'
  );
  assert.ok(longGenerated.length <= 180);
  assert.ok(longGenerated.endsWith('-processed.pdf'));

  // 6. Limits validation
  assert.equal(validateJobLimits([])?.code, 'INVALID_FILE');
  assert.equal(
    validateJobLimits([{name: 'empty.pdf', size: 0}])?.code,
    'INVALID_FILE'
  );
  assert.equal(
    validateJobLimits([{name: 'big.pdf', size: 26 * 1024 * 1024}])?.code,
    'FILE_TOO_LARGE'
  );
  assert.equal(
    validateJobLimits([
      {name: 'a.pdf', size: 20 * 1024 * 1024},
      {name: 'b.pdf', size: 20 * 1024 * 1024},
      {name: 'c.pdf', size: 20 * 1024 * 1024},
    ])?.code,
    'FILE_TOO_LARGE'
  );
  assert.equal(
    validateJobLimits(
      Array.from({length: 11}, (_, i) => ({name: `f${i}.pdf`, size: 1024}))
    )?.code,
    'TOO_MANY_FILES'
  );
  assert.equal(validateJobLimits([{name: 'ok.pdf', size: 1024}]), null);

  // 7. Page Range Parser comprehensive suite
  const parsedStandard = parsePageRanges(' 1-3, 5 , 8 - 10 ', 10);
  assert.equal(parsedStandard.ok, true);
  if (parsedStandard.ok) {
    assert.deepEqual(parsedStandard.value.sortedPages, [1, 2, 3, 5, 8, 9, 10]);
    assert.deepEqual(parsedStandard.value.orderedPages, [1, 2, 3, 5, 8, 9, 10]);
    assert.equal(parsedStandard.value.segments.length, 3);
  }

  const parsedOrderedOverlap = parsePageRanges('5, 1-3, 2, 3-4', 10);
  assert.equal(parsedOrderedOverlap.ok, true);
  if (parsedOrderedOverlap.ok) {
    assert.deepEqual(parsedOrderedOverlap.value.orderedPages, [5, 1, 2, 3, 4]);
    assert.deepEqual(parsedOrderedOverlap.value.sortedPages, [1, 2, 3, 4, 5]);
  }

  // Reject invalid inputs, 0/negatives, unicode/full-width digits, reversed, out-of-range, empty, too long
  const assertRangeError = (
    input: string,
    pageCount: number,
    expectedCode: string
  ) => {
    const res = parsePageRanges(input, pageCount);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.error.code, expectedCode);
    }
  };

  assertRangeError('', 5, 'EMPTY_INPUT');
  assertRangeError('   ', 5, 'EMPTY_INPUT');
  assertRangeError('0', 5, 'ZERO_OR_NEGATIVE_PAGE');
  assertRangeError('-2', 5, 'ZERO_OR_NEGATIVE_PAGE');
  assertRangeError('0-3', 5, 'ZERO_OR_NEGATIVE_PAGE');
  assertRangeError('5-2', 5, 'REVERSED_RANGE');
  assertRangeError('1, 9', 5, 'PAGE_OUT_OF_RANGE');

  const syntaxOut = parsePageRanges('1, abc, 3', 5);
  assert.equal(syntaxOut.ok, false);
  if (!syntaxOut.ok) {
    assert.equal(syntaxOut.error.code, 'INVALID_SYNTAX');
    assert.equal(syntaxOut.error.position, 3);
  }
  // Reject Unicode / full-width digits and punctuation
  assertRangeError('١-٣', 5, 'INVALID_SYNTAX');
  assertRangeError('१-३', 5, 'INVALID_SYNTAX');
  assertRangeError('１-３', 5, 'INVALID_SYNTAX');
  assertRangeError('1，3', 5, 'INVALID_SYNTAX');
  assertRangeError('1,,3', 5, 'INVALID_SYNTAX');
  assertRangeError('1,', 5, 'INVALID_SYNTAX');
  assertRangeError('1-2-3', 5, 'INVALID_SYNTAX');
  assertRangeError('1,'.repeat(1100), 100, 'INPUT_TOO_LONG');

  // 10,000-page parser performance check
  const perfStart = performance.now();
  const largeRange = parsePageRanges('1-10000, 500-2500', 10000);
  const perfElapsedMs = performance.now() - perfStart;
  assert.equal(largeRange.ok, true);
  if (largeRange.ok) {
    assert.equal(largeRange.value.sortedPages.length, 10000);
    assert.equal(largeRange.value.orderedPages.length, 10000);
  }
  assert.ok(perfElapsedMs < 150, `10k parser took ${perfElapsedMs}ms`);

  // Helpers: invert, chunk, splitEveryPage
  assert.deepEqual(invertPageSelection([1, 3, 5], 5), [2, 4]);
  assert.deepEqual(invertPageSelection([1, 2, 3], 3), []);
  assert.deepEqual(chunkPagesBySize(5, 2), [[1, 2], [3, 4], [5]]);
  assert.deepEqual(splitEveryPage(3), [[1], [2], [3]]);

  // 8. Job state machine legal & illegal transitions + monotonic progress
  let job = createProcessingJob({
    id: 'job-1',
    toolId: 'merge-pdf',
    inputFiles: [{id: 'f1', name: 'doc.pdf', size: 100, mimeType: 'application/pdf'}],
    options: {},
  });
  assert.equal(job.status, 'idle');
  assert.throws(
    () => jobReducer(job, {type: 'START_PROCESSING'}),
    IllegalJobTransitionError
  );
  job = jobReducer(job, {type: 'START_VALIDATING'});
  job = jobReducer(job, {type: 'QUEUE'});
  job = jobReducer(job, {type: 'START_PROCESSING'});
  job = jobReducer(job, {
    type: 'PROGRESS',
    progress: {mode: 'determinate', percent: 60},
  });
  job = jobReducer(job, {
    type: 'PROGRESS',
    progress: {mode: 'determinate', percent: 30},
  });
  assert.equal(job.progress.percent, 60);

  // 9. Error taxonomy & EngineRegistry
  const allErrorCodes: ProcessingErrorCode[] = [
    'INVALID_FILE',
    'NOT_A_PDF',
    'ENCRYPTED_PDF',
    'CORRUPT_PDF',
    'FILE_TOO_LARGE',
    'TOO_MANY_FILES',
    'TOO_MANY_OUTPUTS',
    'NO_PAGES_REMAINING',
    'INVALID_OPTIONS',
    'OUT_OF_MEMORY',
    'WORKER_CRASHED',
    'CANCELLED',
    'FEATURE_UNSUPPORTED',
    'ENGINE_NOT_FOUND',
    'NOT_IMPLEMENTED',
    'UNKNOWN',
  ];
  for (const code of allErrorCodes) {
    const err = createProcessingError(code, 'internal detail');
    assert.ok(EN_COMMON_DICTIONARY.processingErrors[err.messageKey]);
  }
  assert.equal(
    mapPdfLibError(new Error('Input document to PDFDocument.load is encrypted')).code,
    'ENCRYPTED_PDF'
  );

  const registry = new EngineRegistry();
  registry.registerEngine(pdfInspectEngine);
  registry.registerEngine(pdfMergeEngine);
  registry.registerEngine(pdfSplitEngine);
  registry.registerEngine(pdfExtractEngine);
  registry.registerEngine(pdfRemoveEngine);
  registry.registerEngine(pdfOrganizeEngine);
  registry.registerEngine(pdfCompressEngine);
  assert.equal(registry.resolveEngineForTool('merge-pdf').engine?.id, 'pdf-merge');
  assert.equal(registry.resolveEngineForTool('split-pdf').engine?.id, 'pdf-split');
  assert.equal(
    registry.resolveEngineForTool('extract-pages').engine?.id,
    'pdf-extract'
  );
  assert.equal(
    registry.resolveEngineForTool('remove-pages').engine?.id,
    'pdf-remove'
  );
  assert.equal(
    registry.resolveEngineForTool('organize-pdf').engine?.id,
    'pdf-organize'
  );
  assert.equal(
    registry.resolveEngineForTool('compress-pdf').engine?.id,
    'pdf-compress'
  );
  assert.equal(
    registry.resolveEngineForTool('protect-pdf').error?.code,
    'ENGINE_NOT_FOUND'
  );

  // 10. M4 Carry-over Regression: Encrypted PDF metadata omission + tool rejection
  const encryptedBytes = Uint8Array.from(
    Buffer.from(ENCRYPTED_PDF_FIXTURE_BASE64, 'base64')
  ).buffer;

  const encryptedInspect = await pdfInspectEngine.run(
    [
      {
        name: 'locked.pdf',
        mimeType: 'application/pdf',
        size: encryptedBytes.byteLength,
        bytes: encryptedBytes.slice(0),
      },
    ],
    {mode: 'inspect'},
    {onProgress: () => {}, signal: new AbortController().signal}
  );
  assert.equal(encryptedInspect.stats.isEncrypted, true);
  assert.equal(encryptedInspect.stats.pageCount, 1);
  assert.equal(encryptedInspect.stats.metadata?.title, undefined);
  assert.equal(encryptedInspect.stats.metadata?.producer, undefined);

  const encryptedResultMarkup = renderToStaticMarkup(
    <LocaleProvider>
      <ResultPanel result={encryptedInspect} onDiscard={() => {}} />
    </LocaleProvider>
  );
  assert.ok(encryptedResultMarkup.includes('Protected or restricted'));
  assert.equal(encryptedResultMarkup.includes('GarbledEncrypted'), false);

  // Public engines MUST reject encrypted PDFs with ENCRYPTED_PDF
  const validPdf1 = await createMarkedPdf([301, 302], {title: 'Doc A'});
  const validPdf2 = await createMarkedPdf([401], {withOutlines: true});
  const validPdf3 = await createMarkedPdf([501, 502, 503]);
  const fivePagePdf = await createMarkedPdf([601, 602, 603, 604, 605], {
    withOutlines: true,
  });

  for (const [label, fn] of [
    [
      'merge',
      () =>
        pdfMergeEngine.run(
          [
            {
              name: 'locked.pdf',
              mimeType: 'application/pdf',
              size: encryptedBytes.byteLength,
              bytes: encryptedBytes.slice(0),
            },
            {
              name: 'ok.pdf',
              mimeType: 'application/pdf',
              size: validPdf1.byteLength,
              bytes: validPdf1.slice(0),
            },
          ],
          {},
          {onProgress: () => {}, signal: new AbortController().signal}
        ),
    ],
    [
      'split',
      () =>
        pdfSplitEngine.run(
          [
            {
              name: 'locked.pdf',
              mimeType: 'application/pdf',
              size: encryptedBytes.byteLength,
              bytes: encryptedBytes.slice(0),
            },
          ],
          {mode: 'every-page'},
          {onProgress: () => {}, signal: new AbortController().signal}
        ),
    ],
    [
      'extract',
      () =>
        pdfExtractEngine.run(
          [
            {
              name: 'locked.pdf',
              mimeType: 'application/pdf',
              size: encryptedBytes.byteLength,
              bytes: encryptedBytes.slice(0),
            },
          ],
          {rangesText: '1'},
          {onProgress: () => {}, signal: new AbortController().signal}
        ),
    ],
    [
      'remove',
      () =>
        pdfRemoveEngine.run(
          [
            {
              name: 'locked.pdf',
              mimeType: 'application/pdf',
              size: encryptedBytes.byteLength,
              bytes: encryptedBytes.slice(0),
            },
          ],
          {rangesText: '1'},
          {onProgress: () => {}, signal: new AbortController().signal}
        ),
    ],
  ] as const) {
    await assert.rejects(
      fn,
      (err: {code?: string}) => err?.code === 'ENCRYPTED_PDF',
      `${label} must reject encrypted PDFs with ENCRYPTED_PDF`
    );
  }

  // 11. Real PDF Engine Tests (Merge, Split all 3 modes + ZIP, Extract, Remove, Cancellation)
  // 11a. MERGE 3 files -> verify page count, exact order via page widths, interactive limitation flag
  const mergeProgress: number[] = [];
  const mergeRes = await pdfMergeEngine.run(
    [
      {name: 'a.pdf', mimeType: 'application/pdf', size: validPdf1.byteLength, bytes: validPdf1.slice(0)},
      {name: 'b.pdf', mimeType: 'application/pdf', size: validPdf2.byteLength, bytes: validPdf2.slice(0)},
      {name: 'c.pdf', mimeType: 'application/pdf', size: validPdf3.byteLength, bytes: validPdf3.slice(0)},
    ],
    {},
    {
      onProgress: (p) => mergeProgress.push(p.percent),
      signal: new AbortController().signal,
    }
  );
  assert.equal(mergeRes.outputs.length, 1);
  assert.equal(mergeRes.outputs[0].name, 'merged.pdf');
  assert.equal(mergeRes.archive, undefined);
  assert.equal(mergeRes.stats.pageCount, 6);
  assert.equal(mergeRes.stats.interactiveFeaturesDetected, true);
  assert.deepEqual(
    await readPageWidths(mergeRes.outputs[0].bytes),
    [301, 302, 401, 501, 502, 503]
  );
  assert.ok(mergeProgress[mergeProgress.length - 1] === 100);

  // Merge < 2 files rejected
  await assert.rejects(
    () =>
      pdfMergeEngine.run(
        [{name: 'a.pdf', mimeType: 'application/pdf', size: validPdf1.byteLength, bytes: validPdf1.slice(0)}],
        {},
        {onProgress: () => {}, signal: new AbortController().signal}
      ),
    (err: {code?: string}) => err?.code === 'INVALID_FILE'
  );

  // 11b. SPLIT Mode (a): Single range -> 1 PDF directly (no ZIP)
  const splitOneRes = await pdfSplitEngine.run(
    [{name: 'five.pdf', mimeType: 'application/pdf', size: fivePagePdf.byteLength, bytes: fivePagePdf.slice(0)}],
    {mode: 'ranges', rangesText: '2-4'},
    {onProgress: () => {}, signal: new AbortController().signal}
  );
  assert.equal(splitOneRes.outputs.length, 1);
  assert.equal(splitOneRes.archive, undefined);
  assert.deepEqual(await readPageWidths(splitOneRes.outputs[0].bytes), [602, 603, 604]);

  // 11c. SPLIT Mode (a): Multiple ranges -> individual PDFs + valid ZIP readable with JSZip
  const splitMultiRangesRes = await pdfSplitEngine.run(
    [{name: '../../evil/Quarterly.pdf', mimeType: 'application/pdf', size: fivePagePdf.byteLength, bytes: fivePagePdf.slice(0)}],
    {mode: 'ranges', rangesText: '1-2, 4, 5'},
    {onProgress: () => {}, signal: new AbortController().signal}
  );
  assert.equal(splitMultiRangesRes.outputs.length, 3);
  assert.ok(splitMultiRangesRes.archive);
  assert.equal(splitMultiRangesRes.archive.name, 'Quarterly-split.zip');
  assert.equal(splitMultiRangesRes.archive.mimeType, 'application/zip');
  assert.deepEqual(await readPageWidths(splitMultiRangesRes.outputs[0].bytes), [601, 602]);
  assert.deepEqual(await readPageWidths(splitMultiRangesRes.outputs[1].bytes), [604]);
  assert.deepEqual(await readPageWidths(splitMultiRangesRes.outputs[2].bytes), [605]);

  const loadedZip = await JSZip.loadAsync(splitMultiRangesRes.archive.bytes);
  const zipEntries = Object.keys(loadedZip.files);
  assert.equal(zipEntries.length, 3);
  for (const outPdf of splitMultiRangesRes.outputs) {
    const zipFileObj = loadedZip.file(outPdf.name);
    assert.ok(zipFileObj, `ZIP missing ${outPdf.name}`);
    const zipEntryBytes = await zipFileObj.async('uint8array');
    assert.deepEqual(
      await readPageWidths(zipEntryBytes),
      await readPageWidths(outPdf.bytes)
    );
  }

  // 11d. SPLIT Mode (b): Every N pages (everyN=2 on 5-page PDF -> 2, 2, 1)
  const splitEveryNRes = await pdfSplitEngine.run(
    [{name: 'five.pdf', mimeType: 'application/pdf', size: fivePagePdf.byteLength, bytes: fivePagePdf.slice(0)}],
    {mode: 'every-n', everyN: 2},
    {onProgress: () => {}, signal: new AbortController().signal}
  );
  assert.equal(splitEveryNRes.outputs.length, 3);
  assert.ok(splitEveryNRes.archive);
  assert.deepEqual(await readPageWidths(splitEveryNRes.outputs[0].bytes), [601, 602]);
  assert.deepEqual(await readPageWidths(splitEveryNRes.outputs[1].bytes), [603, 604]);
  assert.deepEqual(await readPageWidths(splitEveryNRes.outputs[2].bytes), [605]);
  const everyNZip = await JSZip.loadAsync(splitEveryNRes.archive.bytes);
  assert.equal(Object.keys(everyNZip.files).length, 3);

  // 11e. SPLIT Mode (c): Every page separately on 3-page PDF -> 3 individual PDFs + ZIP
  const splitEveryPageRes = await pdfSplitEngine.run(
    [{name: 'three.pdf', mimeType: 'application/pdf', size: validPdf3.byteLength, bytes: validPdf3.slice(0)}],
    {mode: 'every-page'},
    {onProgress: () => {}, signal: new AbortController().signal}
  );
  assert.equal(splitEveryPageRes.outputs.length, 3);
  assert.ok(splitEveryPageRes.archive);
  assert.deepEqual(await readPageWidths(splitEveryPageRes.outputs[0].bytes), [501]);
  assert.deepEqual(await readPageWidths(splitEveryPageRes.outputs[1].bytes), [502]);
  assert.deepEqual(await readPageWidths(splitEveryPageRes.outputs[2].bytes), [503]);

  // Split cap rejection (> 50 outputs)
  const overCapRanges = Array.from({length: 51}, () => '1').join(',');
  await assert.rejects(
    () =>
      pdfSplitEngine.run(
        [{name: 'five.pdf', mimeType: 'application/pdf', size: fivePagePdf.byteLength, bytes: fivePagePdf.slice(0)}],
        {mode: 'ranges', rangesText: overCapRanges},
        {onProgress: () => {}, signal: new AbortController().signal}
      ),
    (err: {code?: string}) => err?.code === 'TOO_MANY_OUTPUTS'
  );

  // 11f. EXTRACT PAGES: order preserved, duplicates deduped ("5, 1-3, 2" -> [5, 1, 2, 3])
  const extractRes = await pdfExtractEngine.run(
    [{name: 'five.pdf', mimeType: 'application/pdf', size: fivePagePdf.byteLength, bytes: fivePagePdf.slice(0)}],
    {rangesText: '5, 1-3, 2'},
    {onProgress: () => {}, signal: new AbortController().signal}
  );
  assert.equal(extractRes.outputs.length, 1);
  assert.equal(extractRes.outputs[0].name, 'five-extracted.pdf');
  assert.deepEqual(
    await readPageWidths(extractRes.outputs[0].bytes),
    [605, 601, 602, 603]
  );

  // 11g. REMOVE PAGES: keeps remaining pages in order; rejects removing ALL pages
  const removeRes = await pdfRemoveEngine.run(
    [{name: 'five.pdf', mimeType: 'application/pdf', size: fivePagePdf.byteLength, bytes: fivePagePdf.slice(0)}],
    {rangesText: '2, 4'},
    {onProgress: () => {}, signal: new AbortController().signal}
  );
  assert.equal(removeRes.outputs.length, 1);
  assert.equal(removeRes.outputs[0].name, 'five-trimmed.pdf');
  assert.deepEqual(await readPageWidths(removeRes.outputs[0].bytes), [601, 603, 605]);

  await assert.rejects(
    () =>
      pdfRemoveEngine.run(
        [{name: 'five.pdf', mimeType: 'application/pdf', size: fivePagePdf.byteLength, bytes: fivePagePdf.slice(0)}],
        {rangesText: '1-5'},
        {onProgress: () => {}, signal: new AbortController().signal}
      ),
    (err: {code?: string}) => err?.code === 'NO_PAGES_REMAINING'
  );

  // 11g2. ORGANIZE REDUCER pure state unit tests
  {
    let st = createInitialOrganizeState(4);
    assert.equal(st.items.length, 4);
    assert.deepEqual(
      st.items.map((x) => x.originalPageNumber),
      [1, 2, 3, 4]
    );
    assert.deepEqual(getOrganizeCounts(st), {
      totalCount: 4,
      keptCount: 4,
      deletedCount: 0,
      selectedCount: 0,
    });

    // Move step earlier/later + boundary no-op
    st = organizeReducer(st, {type: 'MOVE_STEP', sourcePageIndex: 0, delta: -1});
    assert.deepEqual(
      st.items.map((x) => x.sourcePageIndex),
      [0, 1, 2, 3]
    );
    st = organizeReducer(st, {type: 'MOVE_STEP', sourcePageIndex: 2, delta: -1});
    assert.deepEqual(
      st.items.map((x) => x.sourcePageIndex),
      [0, 2, 1, 3]
    );
    assert.ok(st.lastAnnouncement.includes('Page 3 moved to position 2 of 4'));

    st = organizeReducer(st, {type: 'MOVE_TO_INDEX', fromIndex: 3, toIndex: 0});
    assert.deepEqual(
      st.items.map((x) => x.sourcePageIndex),
      [3, 0, 2, 1]
    );

    // Rotation wrapping (0 -> 270 -> 180 -> 90 -> 0)
    st = organizeReducer(st, {type: 'ROTATE_PAGE', sourcePageIndex: 0, step: -90});
    assert.equal(st.items.find((x) => x.sourcePageIndex === 0)?.rotationDelta, 270);
    st = organizeReducer(st, {type: 'ROTATE_PAGE', sourcePageIndex: 0, step: -90});
    assert.equal(st.items.find((x) => x.sourcePageIndex === 0)?.rotationDelta, 180);
    st = organizeReducer(st, {type: 'ROTATE_PAGE', sourcePageIndex: 0, step: 90});
    assert.equal(st.items.find((x) => x.sourcePageIndex === 0)?.rotationDelta, 270);
    st = organizeReducer(st, {type: 'ROTATE_PAGE', sourcePageIndex: 0, step: 90});
    assert.equal(st.items.find((x) => x.sourcePageIndex === 0)?.rotationDelta, 0);
    st = organizeReducer(st, {type: 'ROTATE_PAGE', sourcePageIndex: 2, step: 90});

    // Selection + delete + auto-deselect + restore
    st = organizeReducer(st, {type: 'TOGGLE_SELECT_PAGE', sourcePageIndex: 1});
    st = organizeReducer(st, {type: 'TOGGLE_SELECT_PAGE', sourcePageIndex: 3});
    assert.equal(getOrganizeCounts(st).selectedCount, 2);
    st = organizeReducer(st, {type: 'ROTATE_SELECTED', step: 90});
    assert.equal(st.items.find((x) => x.sourcePageIndex === 1)?.rotationDelta, 90);
    assert.equal(st.items.find((x) => x.sourcePageIndex === 3)?.rotationDelta, 90);

    st = organizeReducer(st, {type: 'TOGGLE_DELETE_PAGE', sourcePageIndex: 1});
    assert.equal(st.items.find((x) => x.sourcePageIndex === 1)?.deleted, true);
    assert.equal(st.items.find((x) => x.sourcePageIndex === 1)?.selected, false);
    // Selecting a deleted page is ignored
    st = organizeReducer(st, {type: 'TOGGLE_SELECT_PAGE', sourcePageIndex: 1});
    assert.equal(st.items.find((x) => x.sourcePageIndex === 1)?.selected, false);
    assert.deepEqual(buildOrganizeOperations(st), [
      {sourcePageIndex: 3, rotationDelta: 90},
      {sourcePageIndex: 0, rotationDelta: 0},
      {sourcePageIndex: 2, rotationDelta: 90},
    ]);

    st = organizeReducer(st, {type: 'SELECT_ALL_ACTIVE'});
    assert.equal(getOrganizeCounts(st).selectedCount, 3);
    st = organizeReducer(st, {type: 'DELETE_SELECTED'});
    assert.deepEqual(getOrganizeCounts(st), {
      totalCount: 4,
      keptCount: 0,
      deletedCount: 4,
      selectedCount: 0,
    });
    assert.deepEqual(buildOrganizeOperations(st), []);

    st = organizeReducer(st, {type: 'RESTORE_ALL'});
    assert.equal(getOrganizeCounts(st).keptCount, 4);

    st = organizeReducer(st, {type: 'RESET_ORDER'});
    assert.deepEqual(buildOrganizeOperations(st), [
      {sourcePageIndex: 0, rotationDelta: 0},
      {sourcePageIndex: 1, rotationDelta: 0},
      {sourcePageIndex: 2, rotationDelta: 0},
      {sourcePageIndex: 3, rotationDelta: 0},
    ]);

    st = organizeReducer(st, {type: 'REVERSE_ORDER'});
    assert.deepEqual(
      buildOrganizeOperations(st).map((o) => o.sourcePageIndex),
      [3, 2, 1, 0]
    );
  }

  // 11g2b. Thumbnail Cache Scheduler & Eviction Unit Tests (3, 10, 60, 300, 1000 pages, scroll down/up, byte budget)
  {
    assert.equal(PROCESSING_LIMITS.organizeThumbnailQuality, 0.7);
    assert.equal(PROCESSING_LIMITS.organizeThumbnailByteBudget, 16 * 1024 * 1024);
    assert.ok(PROCESSING_LIMITS.organizeThumbnailMaxCached >= 300);
    assert.ok(PROCESSING_LIMITS.organizeThumbnailMaxCachedLarge >= 500);
    assert.ok(
      PROCESSING_LIMITS.organizeThumbnailMaxConcurrent >= 1 &&
        PROCESSING_LIMITS.organizeThumbnailMaxConcurrent <= 2
    );

    // 3 pages: visible pages prioritized closest-to-center, capped at maxConcurrent=2
    const step3 = planThumbnailCacheStep({
      totalPages: 3,
      visiblePages: new Set([1, 2, 3]),
      cachedPages: new Map(),
      inFlightPages: new Set(),
      maxCachedCount: PROCESSING_LIMITS.organizeThumbnailMaxCached,
      maxCachedBytes: PROCESSING_LIMITS.organizeThumbnailByteBudget,
      maxConcurrent: 2,
    });
    assert.equal(step3.nextPageToRender, 2);
    assert.deepEqual(step3.nextPagesToRender, [2, 1]);
    assert.deepEqual(step3.pagesToEvict, []);
    assert.deepEqual(step3.pagesToCancel, []);

    // 10 pages: directional preload forward on 'down' vs backward on 'up'
    const step10Down = planThumbnailCacheStep({
      totalPages: 10,
      visiblePages: new Set([4, 5]),
      cachedPages: new Map([
        [4, 15_000],
        [5, 15_000],
      ]),
      inFlightPages: new Set(),
      scrollDirection: 'down',
      maxCachedCount: 1000,
      maxCachedBytes: 16 * 1024 * 1024,
      maxConcurrent: 2,
      preloadAhead: 4,
      preloadBehind: 1,
    });
    assert.equal(step10Down.nextPageToRender, 6);
    assert.deepEqual(step10Down.nextPagesToRender, [6, 7]);

    const step10Up = planThumbnailCacheStep({
      totalPages: 10,
      visiblePages: new Set([4, 5]),
      cachedPages: new Map([
        [4, 15_000],
        [5, 15_000],
      ]),
      inFlightPages: new Set(),
      scrollDirection: 'up',
      maxCachedCount: 1000,
      maxCachedBytes: 16 * 1024 * 1024,
      maxConcurrent: 2,
      preloadAhead: 4,
      preloadBehind: 1,
    });
    assert.equal(step10Up.nextPageToRender, 3);
    assert.deepEqual(step10Up.nextPagesToRender, [3, 2]);

    // 60 pages: fast scroll cancels in-flight renders outside active window and respects failedPages + maxConcurrent
    const step60Cancel = planThumbnailCacheStep({
      totalPages: 60,
      visiblePages: new Set([45, 46, 47]),
      cachedPages: new Map([[46, 18_000]]),
      inFlightPages: new Set([3, 45]),
      failedPages: new Set([47]),
      scrollDirection: 'down',
      maxCachedCount: 1000,
      maxCachedBytes: 16 * 1024 * 1024,
      maxConcurrent: 2,
      preloadAhead: 4,
      preloadBehind: 1,
    });
    assert.deepEqual(step60Cancel.pagesToCancel, [3]);
    assert.equal(step60Cancel.nextPagesToRender.length, 0); // 2 already inFlight

    const step60AfterCancel = planThumbnailCacheStep({
      totalPages: 60,
      visiblePages: new Set([45, 46, 47]),
      cachedPages: new Map([[46, 18_000]]),
      inFlightPages: new Set([45]),
      failedPages: new Set([47]),
      scrollDirection: 'down',
      maxCachedCount: 1000,
      maxCachedBytes: 16 * 1024 * 1024,
      maxConcurrent: 2,
      preloadAhead: 4,
      preloadBehind: 1,
    });
    assert.equal(step60AfterCancel.nextPageToRender, 48); // skips cached 46, inFlight 45, failed 47
    assert.deepEqual(step60AfterCancel.nextPagesToRender, [48]);

    // 300 pages: scrolling down 1 -> 300 and back up to 1 keeps ALL thumbnails under 16 MB budget (zero re-renders!)
    const cache300 = new Map<number, number>();
    for (let p = 1; p <= 300; p += 1) {
      cache300.set(p, 20_000); // 300 * 20 KB = 6.0 MB (< 16 MB)
    }
    const step300AtBottom = planThumbnailCacheStep({
      totalPages: 300,
      visiblePages: new Set([295, 296, 297, 298, 299, 300]),
      cachedPages: cache300,
      inFlightPages: new Set(),
      scrollDirection: 'down',
      maxCachedCount: PROCESSING_LIMITS.organizeThumbnailMaxCached,
      maxCachedBytes: PROCESSING_LIMITS.organizeThumbnailByteBudget,
      maxConcurrent: PROCESSING_LIMITS.organizeThumbnailMaxConcurrent,
    });
    assert.deepEqual(step300AtBottom.pagesToEvict, []);
    assert.equal(step300AtBottom.nextPageToRender, null);

    const step300BackToTop = planThumbnailCacheStep({
      totalPages: 300,
      visiblePages: new Set([1, 2, 3, 4, 5, 6]),
      cachedPages: cache300,
      inFlightPages: new Set(),
      scrollDirection: 'up',
      maxCachedCount: PROCESSING_LIMITS.organizeThumbnailMaxCached,
      maxCachedBytes: PROCESSING_LIMITS.organizeThumbnailByteBudget,
      maxConcurrent: PROCESSING_LIMITS.organizeThumbnailMaxConcurrent,
    });
    assert.deepEqual(step300BackToTop.pagesToEvict, []);
    assert.equal(step300BackToTop.nextPageToRender, null);
    assert.deepEqual(step300BackToTop.nextPagesToRender, []);

    // 1000 pages: large-doc count cap keeps most thumbnails (800) and evicts farthest-first when exceeded
    const cache1000 = new Map<number, number>();
    for (let p = 1; p <= 802; p += 1) {
      cache1000.set(p, 12_000); // ~9.6 MB (< 16 MB), exceeds 800 count cap by 2
    }
    const step1000 = planThumbnailCacheStep({
      totalPages: 1000,
      visiblePages: new Set([800, 801, 802]),
      cachedPages: cache1000,
      inFlightPages: new Set(),
      scrollDirection: 'down',
      maxCachedCount: PROCESSING_LIMITS.organizeThumbnailMaxCachedLarge,
      maxCachedBytes: PROCESSING_LIMITS.organizeThumbnailByteBudget,
      maxConcurrent: 2,
    });
    assert.deepEqual(step1000.pagesToEvict, [1, 2]); // farthest from 801 evicted first
    assert.equal(step1000.nextPageToRender, 803);

    // Byte budget eviction: evicts farthest-from-viewport pages first when byte cap is exceeded,
    // never evicting visible or in-flight pages, and supports pre-insertion pendingEntryBytes
    const byteBudgetCache = new Map<number, number>([
      [1, 40_000],
      [10, 40_000],
      [48, 30_000],
      [50, 30_000],
    ]);
    const byteBudgetStep = planThumbnailCacheStep({
      totalPages: 100,
      visiblePages: new Set([50]),
      cachedPages: byteBudgetCache,
      inFlightPages: new Set([48]),
      scrollDirection: 'down',
      maxCachedCount: 1000,
      maxCachedBytes: 95_000,
      maxConcurrent: 2,
    });
    // Total is 140,000 > 95,000; page 1 (dist 49, leaving 100,000) then page 10 (dist 40, leaving 60,000) must be evicted
    assert.deepEqual(byteBudgetStep.pagesToEvict, [1, 10]);
    assert.equal(byteBudgetStep.totalCachedBytes, 140_000);

    // Pre-insertion byte budget check + 16 MB real-scale byte cap check
    const bigByteCache = new Map<number, number>();
    for (let p = 1; p <= 400; p += 1) {
      bigByteCache.set(p, 41_000); // 16.4 MB > 16 MB (16,777,216) when adding 410 KB
    }
    const sixteenMbCheck = planThumbnailCacheStep({
      totalPages: 500,
      visiblePages: new Set([398, 399, 400]),
      cachedPages: bigByteCache,
      inFlightPages: new Set(),
      pendingEntryBytes: 500_000,
      pendingEntryPage: 401,
      maxCachedCount: 1000,
      maxCachedBytes: PROCESSING_LIMITS.organizeThumbnailByteBudget,
      maxConcurrent: 2,
    });
    assert.ok(sixteenMbCheck.pagesToEvict.length > 0);
    assert.equal(sixteenMbCheck.pagesToEvict[0], 1); // farthest page evicted first
    assert.equal(sixteenMbCheck.pagesToEvict.includes(398), false);

    // Reordered grid follows visual order for directional preload and eviction distance
    const reorderedStep = planThumbnailCacheStep({
      totalPages: 5,
      orderedPages: [5, 4, 3, 2, 1],
      visiblePages: new Set([5]),
      cachedPages: new Map(),
      inFlightPages: new Set(),
      scrollDirection: 'down',
      maxCachedCount: 100,
      maxCachedBytes: 16 * 1024 * 1024,
      maxConcurrent: 2,
    });
    assert.deepEqual(reorderedStep.nextPagesToRender, [5, 4]);
  }

  // 11g2c. ORGANIZE thumbnail scheduler pure unit tests (3, 10, 60, 500 pages)
  {
    const pageSet = (...pages: number[]) => new Set<number>(pages);
    const rangeSet = (start: number, end: number) => {
      const result = new Set<number>();
      for (let page = start; page <= end; page += 1) {
        result.add(page);
      }
      return result;
    };
    const capsFor = (
      pageCount: number,
      overrides: {
        lazyPageThreshold?: number;
        hardPageCap?: number;
        maxConcurrentRenders?: number;
      } = {}
    ) => ({
      pageCount,
      lazyPageThreshold: PROCESSING_LIMITS.organizeThumbnailLazyThreshold,
      hardPageCap: PROCESSING_LIMITS.organizeThumbnailHardCap,
      maxConcurrentRenders: 1,
      ...overrides,
    });

    // 3 pages: all cards are visible and no render is cached or in flight.
    assert.equal(
      selectNextThumbnailPage({
        visiblePages: rangeSet(1, 3),
        cachedPages: pageSet(),
        inFlightPages: pageSet(),
        caps: capsFor(3),
      }),
      1
    );
    assert.equal(
      selectNextThumbnailPage({
        visiblePages: rangeSet(1, 3),
        cachedPages: pageSet(),
        inFlightPages: pageSet(1),
        caps: capsFor(3, {maxConcurrentRenders: 2}),
      }),
      2
    );
    assert.equal(
      selectNextThumbnailPage({
        visiblePages: rangeSet(1, 3),
        cachedPages: pageSet(1, 2),
        inFlightPages: pageSet(),
        caps: capsFor(3),
      }),
      3
    );
    assert.equal(
      selectNextThumbnailPage({
        visiblePages: rangeSet(1, 3),
        cachedPages: rangeSet(1, 3),
        inFlightPages: pageSet(),
        caps: capsFor(3),
      }),
      null
    );

    // 10 pages: cached and in-flight pages are skipped; the concurrent cap is honored.
    assert.equal(
      selectNextThumbnailPage({
        visiblePages: rangeSet(1, 10),
        cachedPages: pageSet(1, 2),
        inFlightPages: pageSet(3),
        caps: capsFor(10, {maxConcurrentRenders: 2}),
      }),
      4
    );
    assert.equal(
      selectNextThumbnailPage({
        visiblePages: rangeSet(1, 10),
        cachedPages: pageSet(1, 2),
        inFlightPages: pageSet(3),
        caps: capsFor(10, {maxConcurrentRenders: 1}),
      }),
      null
    );

    // 60 pages: only observer-visible pages are candidates.
    assert.equal(
      selectNextThumbnailPage({
        visiblePages: rangeSet(40, 45),
        cachedPages: pageSet(40, 41),
        inFlightPages: pageSet(42),
        caps: capsFor(60, {maxConcurrentRenders: 3}),
      }),
      43
    );
    assert.equal(
      selectNextThumbnailPage({
        visiblePages: rangeSet(40, 45),
        cachedPages: rangeSet(40, 45),
        inFlightPages: pageSet(),
        caps: capsFor(60),
      }),
      null
    );

    // 500 pages: large-document mode keeps a single live render and respects the hard cap.
    assert.equal(
      selectNextThumbnailPage({
        visiblePages: rangeSet(251, 260),
        cachedPages: rangeSet(251, 255),
        inFlightPages: pageSet(),
        caps: capsFor(500, {maxConcurrentRenders: 4}),
      }),
      256
    );
    assert.equal(
      selectNextThumbnailPage({
        visiblePages: rangeSet(251, 260),
        cachedPages: rangeSet(251, 255),
        inFlightPages: pageSet(256),
        caps: capsFor(500, {maxConcurrentRenders: 4}),
      }),
      null
    );
    assert.equal(
      selectNextThumbnailPage({
        visiblePages: pageSet(),
        cachedPages: pageSet(),
        inFlightPages: pageSet(),
        caps: capsFor(500),
      }),
      null
    );
    assert.equal(
      selectNextThumbnailPage({
        visiblePages: rangeSet(1, 1200),
        cachedPages: pageSet(),
        inFlightPages: pageSet(),
        caps: capsFor(1200),
      }),
      null
    );
  }

  // 11g3. ORGANIZE PDF Engine real-PDF verification suite
  {
    const orgSourceBuf = await createMarkedPdf([301, 302, 303, 304]);

    // Encrypted rejected with ENCRYPTED_PDF
    await assert.rejects(
      () =>
        pdfOrganizeEngine.run(
          [
            {
              name: 'locked.pdf',
              mimeType: 'application/pdf',
              size: encryptedBytes.byteLength,
              bytes: encryptedBytes.slice(0),
            },
          ],
          {operations: [{sourcePageIndex: 0, rotationDelta: 0}]},
          {onProgress: () => {}, signal: new AbortController().signal}
        ),
      (err: {code?: string}) => err?.code === 'ENCRYPTED_PDF'
    );

    // Reorder [2, 0, 3, 1] -> [303, 301, 304, 302] + filename <base>-organized.pdf
    const reorderRes = await pdfOrganizeEngine.run(
      [
        {
          name: 'quarterly-deck.pdf',
          mimeType: 'application/pdf',
          size: orgSourceBuf.byteLength,
          bytes: orgSourceBuf.slice(0),
        },
      ],
      {
        operations: [
          {sourcePageIndex: 2, rotationDelta: 0},
          {sourcePageIndex: 0, rotationDelta: 0},
          {sourcePageIndex: 3, rotationDelta: 0},
          {sourcePageIndex: 1, rotationDelta: 0},
        ],
      },
      {onProgress: () => {}, signal: new AbortController().signal}
    );
    assert.equal(reorderRes.outputs.length, 1);
    assert.equal(reorderRes.outputs[0].name, 'quarterly-deck-organized.pdf');
    assert.equal(reorderRes.stats.pageCount, 4);
    assert.deepEqual(
      await readPageWidths(reorderRes.outputs[0].bytes),
      [303, 301, 304, 302]
    );

    // Delete subset (keep [0, 2] -> [301, 303]) & single remaining page ([2] -> [303])
    const keepTwoRes = await pdfOrganizeEngine.run(
      [{name: 'doc.pdf', mimeType: 'application/pdf', size: orgSourceBuf.byteLength, bytes: orgSourceBuf.slice(0)}],
      {
        operations: [
          {sourcePageIndex: 0, rotationDelta: 0},
          {sourcePageIndex: 2, rotationDelta: 0},
        ],
      },
      {onProgress: () => {}, signal: new AbortController().signal}
    );
    assert.deepEqual(await readPageWidths(keepTwoRes.outputs[0].bytes), [301, 303]);

    const keepOneRes = await pdfOrganizeEngine.run(
      [{name: 'doc.pdf', mimeType: 'application/pdf', size: orgSourceBuf.byteLength, bytes: orgSourceBuf.slice(0)}],
      {operations: [{sourcePageIndex: 2, rotationDelta: 180}]},
      {onProgress: () => {}, signal: new AbortController().signal}
    );
    const keepOneLoaded = await PDFDocument.load(keepOneRes.outputs[0].bytes);
    assert.equal(keepOneLoaded.getPageCount(), 1);
    assert.equal(Math.round(keepOneLoaded.getPage(0).getWidth()), 303);
    assert.equal(keepOneLoaded.getPage(0).getRotation().angle, 180);

    // Reverse [3, 2, 1, 0] -> [304, 303, 302, 301]
    const reverseRes = await pdfOrganizeEngine.run(
      [{name: 'doc.pdf', mimeType: 'application/pdf', size: orgSourceBuf.byteLength, bytes: orgSourceBuf.slice(0)}],
      {
        operations: [
          {sourcePageIndex: 3, rotationDelta: 0},
          {sourcePageIndex: 2, rotationDelta: 0},
          {sourcePageIndex: 1, rotationDelta: 0},
          {sourcePageIndex: 0, rotationDelta: 0},
        ],
      },
      {onProgress: () => {}, signal: new AbortController().signal}
    );
    assert.deepEqual(
      await readPageWidths(reverseRes.outputs[0].bytes),
      [304, 303, 302, 301]
    );

    // Rotate 0, 90, 180, 270
    const rotRes = await pdfOrganizeEngine.run(
      [{name: 'doc.pdf', mimeType: 'application/pdf', size: orgSourceBuf.byteLength, bytes: orgSourceBuf.slice(0)}],
      {
        operations: [
          {sourcePageIndex: 0, rotationDelta: 0},
          {sourcePageIndex: 1, rotationDelta: 90},
          {sourcePageIndex: 2, rotationDelta: 180},
          {sourcePageIndex: 3, rotationDelta: 270},
        ],
      },
      {onProgress: () => {}, signal: new AbortController().signal}
    );
    const rotLoaded = await PDFDocument.load(rotRes.outputs[0].bytes);
    assert.deepEqual(
      rotLoaded.getPages().map((p) => p.getRotation().angle),
      [0, 90, 180, 270]
    );

    // Existing page /Rotate 90: +90 => 180, +270 => 0
    const explicitRotDoc = await PDFDocument.create();
    const erp1 = explicitRotDoc.addPage([200, 300]);
    erp1.setRotation(degrees(90));
    const erp2 = explicitRotDoc.addPage([210, 300]);
    erp2.setRotation(degrees(90));
    const explicitRotBuf = (await explicitRotDoc.save()).slice().buffer;

    const explicitRotOut = await pdfOrganizeEngine.run(
      [{name: 'rot90.pdf', mimeType: 'application/pdf', size: explicitRotBuf.byteLength, bytes: explicitRotBuf.slice(0)}],
      {
        operations: [
          {sourcePageIndex: 0, rotationDelta: 90},
          {sourcePageIndex: 1, rotationDelta: 270},
        ],
      },
      {onProgress: () => {}, signal: new AbortController().signal}
    );
    const explicitRotLoaded = await PDFDocument.load(explicitRotOut.outputs[0].bytes);
    assert.deepEqual(
      explicitRotLoaded.getPages().map((p) => p.getRotation().angle),
      [180, 0]
    );

    // Inherited /Rotate 90 on parent /Pages tree node
    const inheritedRotDoc = await PDFDocument.create();
    inheritedRotDoc.addPage([200, 300]);
    inheritedRotDoc.addPage([210, 300]);
    const pagesDict = inheritedRotDoc.catalog.lookup(PDFName.of('Pages')) as unknown as {
      set: (k: PDFName, v: unknown) => void;
    };
    pagesDict.set(PDFName.of('Rotate'), PDFNumber.of(90));
    const inheritedRotBuf = (await inheritedRotDoc.save()).slice().buffer;

    const inheritedRotOut = await pdfOrganizeEngine.run(
      [{name: 'inherited-rot90.pdf', mimeType: 'application/pdf', size: inheritedRotBuf.byteLength, bytes: inheritedRotBuf.slice(0)}],
      {
        operations: [
          {sourcePageIndex: 0, rotationDelta: 0},
          {sourcePageIndex: 1, rotationDelta: 90},
        ],
      },
      {onProgress: () => {}, signal: new AbortController().signal}
    );
    const inheritedRotLoaded = await PDFDocument.load(inheritedRotOut.outputs[0].bytes);
    assert.deepEqual(
      inheritedRotLoaded.getPages().map((p) => p.getRotation().angle),
      [90, 180]
    );

    // Validation & rejection checks
    assert.throws(
      () => validateOrganizeOperations([], 4),
      (err: {code?: string}) => err?.code === 'NO_PAGES_REMAINING'
    );
    assert.throws(
      () =>
        validateOrganizeOperations(
          [
            {sourcePageIndex: 1, rotationDelta: 0},
            {sourcePageIndex: 1, rotationDelta: 90},
          ],
          4
        ),
      (err: {code?: string}) => err?.code === 'INVALID_OPTIONS'
    );
    assert.throws(
      () =>
        validateOrganizeOperations([{sourcePageIndex: -1, rotationDelta: 0}], 4),
      (err: {code?: string}) => err?.code === 'INVALID_OPTIONS'
    );
    assert.throws(
      () =>
        validateOrganizeOperations([{sourcePageIndex: 4, rotationDelta: 0}], 4),
      (err: {code?: string}) => err?.code === 'INVALID_OPTIONS'
    );
    assert.throws(
      () =>
        validateOrganizeOperations([{sourcePageIndex: 1.5, rotationDelta: 0}], 4),
      (err: {code?: string}) => err?.code === 'INVALID_OPTIONS'
    );
    assert.throws(
      () =>
        validateOrganizeOperations([{sourcePageIndex: 0, rotationDelta: 45}], 4),
      (err: {code?: string}) => err?.code === 'INVALID_OPTIONS'
    );
    assert.throws(
      () => validateOrganizeOperations('not-an-array', 4),
      (err: {code?: string}) => err?.code === 'INVALID_OPTIONS'
    );
    assert.throws(
      () =>
        validateOrganizeOperations(
          Array.from({length: 5}, (_, idx) => ({
            sourcePageIndex: idx,
            rotationDelta: 0,
          })),
          10,
          4
        ),
      (err: {code?: string}) => err?.code === 'INVALID_OPTIONS'
    );

    await assert.rejects(
      () =>
        pdfOrganizeEngine.run(
          [{name: 'doc.pdf', mimeType: 'application/pdf', size: orgSourceBuf.byteLength, bytes: orgSourceBuf.slice(0)}],
          {operations: []},
          {onProgress: () => {}, signal: new AbortController().signal}
        ),
      (err: {code?: string}) => err?.code === 'NO_PAGES_REMAINING'
    );
    await assert.rejects(
      () =>
        pdfOrganizeEngine.run(
          [{name: 'doc.pdf', mimeType: 'application/pdf', size: orgSourceBuf.byteLength, bytes: orgSourceBuf.slice(0)}],
          {
            operations: [
              {sourcePageIndex: 0, rotationDelta: 0},
              {sourcePageIndex: 0, rotationDelta: 90},
            ],
          },
          {onProgress: () => {}, signal: new AbortController().signal}
        ),
      (err: {code?: string}) => err?.code === 'INVALID_OPTIONS'
    );

    // Truncated input rejected with CORRUPT_PDF
    const truncOrgBytes = new Uint8Array(orgSourceBuf).slice(
      0,
      Math.floor(orgSourceBuf.byteLength * 0.5)
    );
    await assert.rejects(
      () =>
        pdfOrganizeEngine.run(
          [{name: 'trunc.pdf', mimeType: 'application/pdf', size: truncOrgBytes.byteLength, bytes: truncOrgBytes.slice().buffer}],
          {operations: [{sourcePageIndex: 0, rotationDelta: 0}]},
          {onProgress: () => {}, signal: new AbortController().signal}
        ),
      (err: {code?: string}) => err?.code === 'CORRUPT_PDF'
    );

    // Mid-run cancellation on multi-page PDF
    const manyPageDoc = await PDFDocument.create();
    for (let i = 0; i < 60; i += 1) {
      manyPageDoc.addPage([200 + i, 300]);
    }
    const manyPageBuf = (await manyPageDoc.save()).slice().buffer;
    const orgAbort = new AbortController();
    await assert.rejects(
      () =>
        pdfOrganizeEngine.run(
          [{name: 'many.pdf', mimeType: 'application/pdf', size: manyPageBuf.byteLength, bytes: manyPageBuf.slice(0)}],
          {
            operations: Array.from({length: 60}, (_, idx) => ({
              sourcePageIndex: idx,
              rotationDelta: 0,
            })),
          },
          {
            onProgress: (p) => {
              if (p.percent >= 20) {
                orgAbort.abort();
              }
            },
            signal: orgAbort.signal,
          }
        ),
      (err: {code?: string}) => err?.code === 'CANCELLED'
    );
  }

  // 11g4. COMPRESS PDF pure helper & real-PDF Mode 1 / Mode 2 / Mode 3 engine suite
  {
    assert.deepEqual(getCompressPresetConfig('light'), {
      preset: 'light',
      imageQuality: 0.85,
      maxImageDimension: 2000,
      pageDpi: 150,
    });
    assert.deepEqual(getCompressPresetConfig('balanced'), {
      preset: 'balanced',
      imageQuality: 0.72,
      maxImageDimension: 1500,
      pageDpi: 120,
    });
    assert.deepEqual(getCompressPresetConfig('strong'), {
      preset: 'strong',
      imageQuality: 0.55,
      maxImageDimension: 1000,
      pageDpi: 96,
    });

    const deltaSaved = formatSizeDeltaSummary(1000, 750);
    assert.equal(deltaSaved.notSmaller, false);
    assert.equal(deltaSaved.deltaBytes, 250);
    assert.equal(deltaSaved.percentSaved, 25);

    const deltaSame = formatSizeDeltaSummary(1000, 1000);
    assert.equal(deltaSame.notSmaller, true);
    assert.equal(deltaSame.percentSaved, null);

    const deltaLarger = formatSizeDeltaSummary(1000, 1200);
    assert.equal(deltaLarger.notSmaller, true);
    assert.equal(deltaLarger.percentSaved, null);

    // Encrypted & truncated input rejection
    await assert.rejects(
      () =>
        pdfCompressEngine.run(
          [
            {
              name: 'locked.pdf',
              mimeType: 'application/pdf',
              size: encryptedBytes.byteLength,
              bytes: encryptedBytes.slice(0),
            },
          ],
          {mode: 'structure', stripMetadata: true},
          {onProgress: () => {}, signal: new AbortController().signal}
        ),
      (err: {code?: string}) => err?.code === 'ENCRYPTED_PDF'
    );

    const truncCompressBytes = new Uint8Array(validPdf3).slice(
      0,
      Math.floor(validPdf3.byteLength * 0.5)
    );
    await assert.rejects(
      () =>
        pdfCompressEngine.run(
          [
            {
              name: 'trunc.pdf',
              mimeType: 'application/pdf',
              size: truncCompressBytes.byteLength,
              bytes: truncCompressBytes.slice().buffer,
            },
          ],
          {mode: 'structure', stripMetadata: true},
          {onProgress: () => {}, signal: new AbortController().signal}
        ),
      (err: {code?: string}) => err?.code === 'CORRUPT_PDF'
    );

    // Invalid options rejection
    await assert.rejects(
      () =>
        pdfCompressEngine.run(
          [{name: 'doc.pdf', mimeType: 'application/pdf', size: validPdf1.byteLength, bytes: validPdf1.slice(0)}],
          {mode: 'magic-ultra'},
          {onProgress: () => {}, signal: new AbortController().signal}
        ),
      (err: {code?: string}) => err?.code === 'INVALID_OPTIONS'
    );
    await assert.rejects(
      () =>
        pdfCompressEngine.run(
          [{name: 'doc.pdf', mimeType: 'application/pdf', size: validPdf1.byteLength, bytes: validPdf1.slice(0)}],
          {mode: 'images', imageQuality: 0.1},
          {onProgress: () => {}, signal: new AbortController().signal}
        ),
      (err: {code?: string}) => err?.code === 'INVALID_OPTIONS'
    );

    // Mode 1: Object stream cleanup + metadata stripping measurably shrinks an uncompressed verbose PDF
    const verboseDoc = await PDFDocument.create();
    const vFont = await verboseDoc.embedFont(StandardFonts.Helvetica);
    verboseDoc.setTitle('Confidential Quarter Report');
    verboseDoc.setAuthor('Finance Dept');
    verboseDoc.setProducer('Verbose Creator');
    verboseDoc.catalog.set(
      PDFName.of('Metadata'),
      verboseDoc.context.flateStream('<x:xmpmeta>Sample Metadata Block</x:xmpmeta>')
    );
    for (let i = 0; i < 6; i += 1) {
      const p = verboseDoc.addPage([300 + i, 400]);
      p.drawText(`Page ${i + 1}`, {x: 20, y: 360, size: 12, font: vFont});
    }
    const verboseBytes = await verboseDoc.save({useObjectStreams: false});

    const mode1Res = await pdfCompressEngine.run(
      [
        {
          name: '../../evil/report.pdf',
          mimeType: 'application/pdf',
          size: verboseBytes.byteLength,
          bytes: verboseBytes.slice().buffer,
        },
      ],
      {mode: 'structure', stripMetadata: true},
      {onProgress: () => {}, signal: new AbortController().signal}
    );
    assert.equal(mode1Res.notSmaller, false);
    assert.equal(mode1Res.outputs.length, 1);
    assert.equal(mode1Res.outputs[0].name, 'report-compressed.pdf');
    assert.ok(
      mode1Res.outputs[0].size < verboseBytes.byteLength,
      `Expected Mode 1 output (${mode1Res.outputs[0].size}) < input (${verboseBytes.byteLength})`
    );
    assert.equal(mode1Res.stats.compressionMode, 'structure');
    assert.equal(mode1Res.stats.strippedMetadata, true);
    assert.deepEqual(
      await readPageWidths(mode1Res.outputs[0].bytes),
      [300, 301, 302, 303, 304, 305]
    );
    const strippedReloaded = await PDFDocument.load(mode1Res.outputs[0].bytes, {
      updateMetadata: false,
    });
    assert.equal(strippedReloaded.getTitle(), undefined);
    assert.equal(strippedReloaded.getAuthor(), undefined);
    assert.equal(strippedReloaded.getProducer(), undefined);
    assert.equal(strippedReloaded.catalog.has(PDFName.of('Metadata')), false);

    // Strip metadata = false preserves Title
    const mode1KeepMeta = await pdfCompressEngine.run(
      [
        {
          name: 'report.pdf',
          mimeType: 'application/pdf',
          size: verboseBytes.byteLength,
          bytes: verboseBytes.slice().buffer,
        },
      ],
      {mode: 'structure', stripMetadata: false},
      {onProgress: () => {}, signal: new AbortController().signal}
    );
    assert.equal(mode1KeepMeta.stats.strippedMetadata, false);
    if (mode1KeepMeta.outputs.length > 0) {
      const keptDoc = await PDFDocument.load(mode1KeepMeta.outputs[0].bytes, {
        updateMetadata: false,
      });
      assert.equal(keptDoc.getTitle(), 'Confidential Quarter Report');
    }

    // "Never larger" enforcement: already-compact single-page PDF where output >= input
    const alreadyCompactDoc = await PDFDocument.create();
    alreadyCompactDoc.addPage([200, 200]);
    const alreadyCompactBytes = await alreadyCompactDoc.save({
      useObjectStreams: true,
    });
    const notSmallerRes = await pdfCompressEngine.run(
      [
        {
          name: 'compact.pdf',
          mimeType: 'application/pdf',
          size: alreadyCompactBytes.byteLength,
          bytes: alreadyCompactBytes.slice().buffer,
        },
      ],
      {mode: 'structure', stripMetadata: false},
      {onProgress: () => {}, signal: new AbortController().signal}
    );
    assert.equal(notSmallerRes.notSmaller, true);
    assert.equal(notSmallerRes.outputs.length, 0);
    assert.equal(notSmallerRes.stats.outputFileCount, 0);
    assert.ok(
      notSmallerRes.stats.outputTotalBytes >= notSmallerRes.stats.inputTotalBytes
    );

    const allowLargerRes = await pdfCompressEngine.run(
      [
        {
          name: 'compact.pdf',
          mimeType: 'application/pdf',
          size: alreadyCompactBytes.byteLength,
          bytes: alreadyCompactBytes.slice().buffer,
        },
      ],
      {mode: 'structure', stripMetadata: false, allowLargerOutput: true},
      {onProgress: () => {}, signal: new AbortController().signal}
    );
    assert.equal(allowLargerRes.notSmaller, true);
    assert.equal(allowLargerRes.outputs.length, 1);

    // Mode 2 eligibility unit checks + injectable ImageRecompressor end-to-end verification
    {
      const eligDoc = await PDFDocument.create();
      const rgbJpg = await eligDoc.embedJpg(makeDeterministicRgbJpeg(800, 600, 4000));
      const smallGainJpg = await eligDoc.embedJpg(makeDeterministicRgbJpeg(640, 480, 1200));
      const formJpg = await eligDoc.embedJpg(makeDeterministicRgbJpeg(1000, 800, 3500));
      const inheritedJpg = await eligDoc.embedJpg(makeDeterministicRgbJpeg(900, 700, 3200));
      const rgbaPng = await eligDoc.embedPng(
        Uint8Array.from(Buffer.from(TINY_RGBA_PNG_BASE64, 'base64'))
      );
      const rgbPng = await eligDoc.embedPng(
        Uint8Array.from(Buffer.from(TINY_RGB_PNG_BASE64, 'base64'))
      );

      // Synthetic CMYK & Decode/Mask JPEG streams for eligibility checks
      const cmykStream = PDFRawStream.of(
        eligDoc.context.obj({
          Type: 'XObject',
          Subtype: 'Image',
          Width: 10,
          Height: 10,
          ColorSpace: 'DeviceCMYK',
          BitsPerComponent: 8,
          Filter: 'DCTDecode',
        }),
        makeDeterministicRgbJpeg(10, 10)
      );
      const decodeStream = PDFRawStream.of(
        eligDoc.context.obj({
          Type: 'XObject',
          Subtype: 'Image',
          Width: 10,
          Height: 10,
          ColorSpace: 'DeviceRGB',
          BitsPerComponent: 8,
          Filter: 'DCTDecode',
          Decode: [1, 0, 1, 0, 1, 0],
        }),
        makeDeterministicRgbJpeg(10, 10)
      );
      const maskStream = PDFRawStream.of(
        eligDoc.context.obj({
          Type: 'XObject',
          Subtype: 'Image',
          Width: 10,
          Height: 10,
          ColorSpace: 'DeviceRGB',
          BitsPerComponent: 8,
          Filter: 'DCTDecode',
          ImageMask: true,
        }),
        makeDeterministicRgbJpeg(10, 10)
      );
      const smaskJpgStream = PDFRawStream.of(
        eligDoc.context.obj({
          Type: 'XObject',
          Subtype: 'Image',
          Width: 10,
          Height: 10,
          ColorSpace: 'DeviceRGB',
          BitsPerComponent: 8,
          Filter: 'DCTDecode',
          SMask: rgbPng.ref,
        }),
        makeDeterministicRgbJpeg(10, 10)
      );

      await rgbJpg.embed();
      await rgbPng.embed();
      await rgbaPng.embed();

      assert.equal(
        inspectImageXObjectEligibility(eligDoc.context.lookup(rgbJpg.ref), eligDoc).eligible,
        true
      );
      assert.deepEqual(
        inspectImageXObjectEligibility(eligDoc.context.lookup(rgbPng.ref), eligDoc),
        {eligible: false, reason: 'unsupported-filter'}
      );
      assert.deepEqual(
        inspectImageXObjectEligibility(eligDoc.context.lookup(rgbaPng.ref), eligDoc),
        {eligible: false, reason: 'has-smask'}
      );
      assert.deepEqual(
        inspectImageXObjectEligibility(smaskJpgStream, eligDoc),
        {eligible: false, reason: 'has-smask'}
      );
      assert.deepEqual(
        inspectImageXObjectEligibility(cmykStream, eligDoc),
        {eligible: false, reason: 'unsupported-colorspace'}
      );
      assert.deepEqual(
        inspectImageXObjectEligibility(decodeStream, eligDoc),
        {eligible: false, reason: 'custom-decode'}
      );
      assert.deepEqual(
        inspectImageXObjectEligibility(maskStream, eligDoc),
        {eligible: false, reason: 'has-mask'}
      );

      // Build PDF containing:
      // - Page 1: shared rgbJpg + smallGainJpg + rgbaPng (/SMask) + Form XObject wrapping formJpg
      // - Page 2: shared rgbJpg again (same PDFRef!) + inherited /Pages /Resources holding inheritedJpg
      const p1 = eligDoc.addPage([400, 500]);
      p1.drawImage(rgbJpg, {x: 10, y: 10, width: 100, height: 80});
      p1.drawImage(smallGainJpg, {x: 120, y: 10, width: 80, height: 60});
      p1.drawImage(rgbaPng, {x: 220, y: 10, width: 40, height: 40});

      const formStream = eligDoc.context.flateStream('q Q', {
        Type: 'XObject',
        Subtype: 'Form',
        BBox: [0, 0, 100, 100],
        Resources: {
          XObject: {
            ImForm: formJpg.ref,
          },
        },
      });
      const formRef = eligDoc.context.register(formStream);
      const p1Res = p1.node.lookup(PDFName.of('Resources'), PDFDict);
      const p1XObjs = p1Res.lookup(PDFName.of('XObject'), PDFDict);
      p1XObjs.set(PDFName.of('Fm1'), formRef);

      const p2 = eligDoc.addPage([400, 500]);
      p2.drawImage(rgbJpg, {x: 10, y: 10, width: 100, height: 80});
      const rootPagesNode = eligDoc.catalog.lookup(PDFName.of('Pages'), PDFDict);
      rootPagesNode.set(
        PDFName.of('Resources'),
        eligDoc.context.obj({
          XObject: {
            ImInherited: inheritedJpg.ref,
          },
        })
      );

      const multiImagePdfBytes = await eligDoc.save({useObjectStreams: false});

      // Mock recompressor: shrinks >2000-byte JPEGs down cleanly (>= 10% savings),
      // while smaller JPEGs return only ~4% savings (below 10% threshold so must stay untouched!)
      const seenSourceWidths: number[] = [];
      const mockEngine = createPdfCompressEngine({
        imageRecompressorFactory: () => ({
          async recompress(req) {
            seenSourceWidths.push(req.sourceWidth);
            if (req.sourceWidth === 640) {
              // < 10% savings -> must NOT replace
              const barelySmaller = makeDeterministicRgbJpeg(
                640,
                480,
                Math.floor(req.bytes.byteLength * 0.96)
              );
              return {
                bytes: barelySmaller.slice(0, Math.floor(req.bytes.byteLength * 0.96)),
                width: 640,
                height: 480,
              };
            }
            // Aspect-ratio-preserving half-size downscale (matches the SOF
            // ground-truth check in the engine).
            const targetW = Math.floor(req.sourceWidth / 2);
            const targetH = Math.floor(req.sourceHeight / 2);
            const smallerJpg = makeDeterministicRgbJpeg(targetW, targetH, 80);
            return {
              bytes: smallerJpg,
              width: targetW,
              height: targetH,
            };
          },
        }),
      });

      const mode2Res = await mockEngine.run(
        [
          {
            name: 'photos.pdf',
            mimeType: 'application/pdf',
            size: multiImagePdfBytes.byteLength,
            bytes: multiImagePdfBytes.slice().buffer,
          },
        ],
        {
          mode: 'images',
          stripMetadata: true,
          imageQuality: 0.72,
          maxImageDimension: 1500,
        },
        {onProgress: () => {}, signal: new AbortController().signal}
      );

      // Deduplicated: rgbJpg (800) seen once + smallGainJpg (640) + formJpg (1000) + inheritedJpg (900)
      assert.equal(seenSourceWidths.length, 4);
      assert.ok(seenSourceWidths.includes(800));
      assert.ok(seenSourceWidths.includes(640));
      assert.ok(seenSourceWidths.includes(1000));
      assert.ok(seenSourceWidths.includes(900));
      assert.equal(mode2Res.stats.recompressedImagesCount, 3);
      assert.ok((mode2Res.stats.skippedImagesCount ?? 0) >= 2); // smallGainJpg (<10%) + rgbaPng (/SMask)
      assert.equal(mode2Res.notSmaller, false);
      assert.equal(mode2Res.outputs.length, 1);
      assert.ok(mode2Res.outputs[0].size < multiImagePdfBytes.byteLength);

      // Verify replaced XObject updated /Width=400 & /Height=300 and untouched 640 stayed intact
      const reloadedMode2 = await PDFDocument.load(mode2Res.outputs[0].bytes);
      assert.equal(reloadedMode2.getPageCount(), 2);
      const replacedRgbObj = reloadedMode2.context.lookup(rgbJpg.ref) as PDFRawStream;
      assert.equal(
        (replacedRgbObj.dict.get(PDFName.of('Width')) as PDFNumber).asNumber(),
        400
      );
      const untouchedSmallObj = reloadedMode2.context.lookup(smallGainJpg.ref) as PDFRawStream;
      assert.equal(
        (untouchedSmallObj.dict.get(PDFName.of('Width')) as PDFNumber).asNumber(),
        640
      );

      // FEATURE_UNSUPPORTED when imageRecompressorFactory returns null
      const unsupportedEngine = createPdfCompressEngine({
        imageRecompressorFactory: () => null,
      });
      await assert.rejects(
        () =>
          unsupportedEngine.run(
            [
              {
                name: 'photos.pdf',
                mimeType: 'application/pdf',
                size: multiImagePdfBytes.byteLength,
                bytes: multiImagePdfBytes.slice().buffer,
              },
            ],
            {mode: 'images'},
            {onProgress: () => {}, signal: new AbortController().signal}
          ),
        (err: {code?: string}) => err?.code === 'FEATURE_UNSUPPORTED'
      );
    }

    // Mode 3: Rasterized JPEG assembly + text removal warning + page count assertion
    {
      const rasterSource = await createMarkedPdf([300, 420], {
        title: 'Scanned Contract',
        withOutlines: true,
      });
      // Pad source so rasterized compact output is smaller than input
      const paddedSource = new Uint8Array(rasterSource.byteLength + 6000);
      paddedSource.set(new Uint8Array(rasterSource), 0);

      const mode3Res = await pdfCompressEngine.run(
        [
          {
            name: 'contract.pdf',
            mimeType: 'application/pdf',
            size: paddedSource.byteLength,
            bytes: paddedSource.slice().buffer,
          },
        ],
        {
          mode: 'pages-as-images',
          stripMetadata: true,
          rasterizedPages: [
            {jpegBytes: makeDeterministicRgbJpeg(300, 500), widthPt: 300, heightPt: 500},
            {jpegBytes: makeDeterministicRgbJpeg(420, 500), widthPt: 420, heightPt: 500},
          ],
        },
        {onProgress: () => {}, signal: new AbortController().signal}
      );
      assert.equal(mode3Res.stats.compressionMode, 'pages-as-images');
      assert.equal(mode3Res.stats.rasterizedTextRemoved, true);
      assert.equal(mode3Res.notSmaller, false);
      assert.equal(mode3Res.outputs.length, 1);
      assert.ok(
        mode3Res.warnings.some((w) => w.includes('flat JPEG images'))
      );
      assert.deepEqual(
        await readPageWidths(mode3Res.outputs[0].bytes),
        [300, 420]
      );

      // Mismatched rasterizedPages count rejects cleanly
      await assert.rejects(
        () =>
          pdfCompressEngine.run(
            [
              {
                name: 'contract.pdf',
                mimeType: 'application/pdf',
                size: rasterSource.byteLength,
                bytes: rasterSource.slice(0),
              },
            ],
            {
              mode: 'pages-as-images',
              rasterizedPages: [
                {jpegBytes: makeDeterministicRgbJpeg(300, 500), widthPt: 300, heightPt: 500},
              ],
            },
            {onProgress: () => {}, signal: new AbortController().signal}
          ),
        (err: {code?: string}) => err?.code === 'INVALID_OPTIONS'
      );
    }

    // Mid-run cancellation on Compress PDF
    const compressAbort = new AbortController();
    compressAbort.abort();
    await assert.rejects(
      () =>
        pdfCompressEngine.run(
          [{name: 'a.pdf', mimeType: 'application/pdf', size: validPdf1.byteLength, bytes: validPdf1.slice(0)}],
          {mode: 'structure'},
          {onProgress: () => {}, signal: compressAbort.signal}
        ),
      (err: {code?: string}) => err?.code === 'CANCELLED'
    );
  }

  // 11g5. BUG-1: EXIF Orientation defense in depth (real JPEG bytes)
  {
    const unchangedNotice =
      EN_COMMON_DICTIONARY.processing.compressImagesLeftUnchangedNotice;
    const pixelCapNotice =
      EN_COMMON_DICTIONARY.processing.compressMode3PixelCapNotice;
    assertNoBannedPhrases('compressImagesLeftUnchangedNotice', unchangedNotice);
    assertNoBannedPhrases('compressMode3PixelCapNotice', pixelCapNotice);

    // Real-bytes SOF + EXIF Orientation parser vectors (little & big endian,
    // orientations 1/3/6/8, multiple APP markers, truncated/garbage EXIF, no EXIF).
    const parserVectors: Array<{
      label: string;
      bytes: Uint8Array;
      dims: {width: number; height: number} | null;
      orientation: number | null;
    }> = [
      {
        label: 'orientation 1 LE',
        bytes: makeJpegWithExif({orientation: 1}),
        dims: {width: 900, height: 700},
        orientation: 1,
      },
      {
        label: 'orientation 3 BE',
        bytes: makeJpegWithExif({orientation: 3, littleEndian: false}),
        dims: {width: 900, height: 700},
        orientation: 3,
      },
      {
        label: 'orientation 6 LE',
        bytes: makeJpegWithExif({orientation: 6}),
        dims: {width: 900, height: 700},
        orientation: 6,
      },
      {
        label: 'orientation 8 BE + extra APP markers + COM padding',
        bytes: makeJpegWithExif({
          orientation: 8,
          littleEndian: false,
          exifMode: 'extra-apps',
          paddingBytes: 12,
        }),
        dims: {width: 900, height: 700},
        orientation: 8,
      },
      {
        label: 'truncated EXIF',
        bytes: makeJpegWithExif({orientation: 6, exifMode: 'truncated'}),
        dims: {width: 900, height: 700},
        orientation: null,
      },
      {
        label: 'garbage EXIF',
        bytes: makeJpegWithExif({orientation: 6, exifMode: 'garbage'}),
        dims: {width: 900, height: 700},
        orientation: null,
      },
      {
        label: 'no EXIF',
        bytes: makeJpegWithExif(),
        dims: {width: 900, height: 700},
        orientation: null,
      },
      {
        label: 'orientation 6 with swapped SOF dimensions',
        bytes: makeJpegWithExif({width: 700, height: 900, orientation: 6}),
        dims: {width: 700, height: 900},
        orientation: 6,
      },
    ];
    for (const vector of parserVectors) {
      assert.deepEqual(
        readJpegDimensions(vector.bytes),
        vector.dims,
        `SOF dimensions for ${vector.label}`
      );
      assert.equal(
        readJpegExifOrientation(vector.bytes),
        vector.orientation,
        `EXIF orientation for ${vector.label}`
      );
    }
    // Truncated or random garbage never throws or invents dimensions/orientation.
    assert.equal(
      readJpegExifOrientation(
        Uint8Array.from([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff])
      ),
      null
    );
    assert.equal(
      readJpegDimensions(Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0x00])),
      null
    );
    const junkBytes = Uint8Array.from(
      Array.from({length: 64}, (_, i) => (i * 37 + 11) & 0xff)
    );
    assert.equal(readJpegExifOrientation(junkBytes), null);
    assert.equal(readJpegDimensions(junkBytes), null);

    async function makeSingleImagePdf(jpegBytes: Uint8Array): Promise<{
      pdfBytes: Uint8Array;
      imageRef: PDFRef;
    }> {
      const doc = await PDFDocument.create();
      const embedded = await doc.embedJpg(jpegBytes);
      await embedded.embed();
      const page = doc.addPage([400, 500]);
      page.drawImage(embedded, {x: 10, y: 10, width: 100, height: 80});
      const stream = doc.context.lookup(embedded.ref) as PDFRawStream;
      assert.deepEqual(
        Array.from(stream.getContents()),
        Array.from(jpegBytes),
        'embedded XObject preserves exact JPEG bytes'
      );
      return {
        pdfBytes: await doc.save({useObjectStreams: false}),
        imageRef: embedded.ref,
      };
    }

    function makeInput(pdfBytes: Uint8Array) {
      return [
        {
          name: 'exif.pdf',
          mimeType: 'application/pdf',
          size: pdfBytes.byteLength,
          bytes: pdfBytes.slice().buffer,
        },
      ];
    }

    const runOpts = {onProgress: () => {}, signal: new AbortController().signal};
    const exif6Jpeg = makeJpegWithExif({orientation: 6});
    const {pdfBytes: exif6Pdf, imageRef: exif6Ref} =
      await makeSingleImagePdf(exif6Jpeg);

    // Case 1: EXIF Orientation=6 (900x700 SOF), fake recompressor simulates the
    // reported bug by returning 700x900 swapped pixels with large savings.
    // Safest policy: skip before calling the recompressor; output must reload
    // with page count, image dimensions, and image bytes unchanged.
    const swappedCalls: number[] = [];
    const skipExifEngine = createPdfCompressEngine({
      imageRecompressorFactory: () => ({
        async recompress(req) {
          swappedCalls.push(req.sourceWidth);
          const swapped = makeJpegWithExif({
            width: 700,
            height: 900,
            paddingBytes: 300,
          });
          return {bytes: swapped, width: 700, height: 900};
        },
      }),
    });
    const exif6Res = await skipExifEngine.run(
      makeInput(exif6Pdf),
      {mode: 'images', stripMetadata: false},
      runOpts
    );
    assert.equal(swappedCalls.length, 0);
    assert.equal(exif6Res.stats.recompressedImagesCount, 0);
    assert.equal(exif6Res.stats.skippedImagesCount, 1);
    assert.ok(
      exif6Res.warnings.includes(
        unchangedNotice.replace('{count}', '1')
      ),
      'plain-language left-unchanged notice is present'
    );
    assert.equal(exif6Res.outputs.length, 1);
    const reloadedExif6 = await PDFDocument.load(exif6Res.outputs[0].bytes);
    assert.equal(reloadedExif6.getPageCount(), 1);
    const unchangedExif6Stream = reloadedExif6.context.lookup(
      exif6Ref
    ) as PDFRawStream;
    assert.equal(
      (
        unchangedExif6Stream.dict.get(PDFName.of('Width')) as PDFNumber
      ).asNumber(),
      900
    );
    assert.equal(
      (
        unchangedExif6Stream.dict.get(PDFName.of('Height')) as PDFNumber
      ).asNumber(),
      700
    );
    assert.deepEqual(
      Array.from(unchangedExif6Stream.getContents()),
      Array.from(exif6Jpeg),
      'orientation=6 image bytes are untouched'
    );

    // Case 2: no EXIF (orientation absent), fake recompressor returns swapped
    // 700x900 dimensions with big savings -> ground-truth SOF check rejects it.
    const noExifJpeg = makeJpegWithExif();
    const {pdfBytes: noExifPdf, imageRef: noExifRef} =
      await makeSingleImagePdf(noExifJpeg);
    const groundTruthCalls: number[] = [];
    const swappedDimEngine = createPdfCompressEngine({
      imageRecompressorFactory: () => ({
        async recompress(req) {
          groundTruthCalls.push(req.sourceWidth);
          const swapped = makeJpegWithExif({
            width: 700,
            height: 900,
            paddingBytes: 300,
          });
          return {bytes: swapped, width: 700, height: 900};
        },
      }),
    });
    const swappedRes = await swappedDimEngine.run(
      makeInput(noExifPdf),
      {mode: 'images', stripMetadata: false},
      runOpts
    );
    assert.equal(groundTruthCalls.length, 1);
    assert.equal(swappedRes.stats.recompressedImagesCount, 0);
    assert.equal(swappedRes.stats.skippedImagesCount, 1);
    assert.ok(
      swappedRes.warnings.includes(unchangedNotice.replace('{count}', '1'))
    );
    const reloadedSwapped = await PDFDocument.load(swappedRes.outputs[0].bytes);
    assert.equal(reloadedSwapped.getPageCount(), 1);
    const keptStream = reloadedSwapped.context.lookup(
      noExifRef
    ) as PDFRawStream;
    assert.equal(
      (keptStream.dict.get(PDFName.of('Width')) as PDFNumber).asNumber(),
      900
    );
    assert.equal(
      (keptStream.dict.get(PDFName.of('Height')) as PDFNumber).asNumber(),
      700
    );
    assert.deepEqual(Array.from(keptStream.getContents()), Array.from(noExifJpeg));

    // Case 3: re-encoded output carries a conflicting EXIF orientation -> rejected.
    const conflictingExifEngine = createPdfCompressEngine({
      imageRecompressorFactory: () => ({
        async recompress() {
          const badOutput = makeJpegWithExif({
            width: 900,
            height: 700,
            orientation: 6,
            paddingBytes: 300,
          });
          return {bytes: badOutput, width: 900, height: 700};
        },
      }),
    });
    const conflictingRes = await conflictingExifEngine.run(
      makeInput(noExifPdf),
      {mode: 'images', stripMetadata: false},
      runOpts
    );
    assert.equal(conflictingRes.stats.recompressedImagesCount, 0);
    assert.equal(conflictingRes.stats.skippedImagesCount, 1);
    assert.ok(
      conflictingRes.warnings.includes(unchangedNotice.replace('{count}', '1'))
    );
    const reloadedConflicting = await PDFDocument.load(
      conflictingRes.outputs[0].bytes
    );
    assert.equal(reloadedConflicting.getPageCount(), 1);
    assert.deepEqual(
      Array.from(
        (
          reloadedConflicting.context.lookup(noExifRef) as PDFRawStream
        ).getContents()
      ),
      Array.from(noExifJpeg)
    );

    // Case 4: orientation=1 image with >= threshold savings is still recompressed.
    const ori1Jpeg = makeJpegWithExif({orientation: 1, paddingBytes: 1200});
    const {pdfBytes: ori1Pdf, imageRef: ori1Ref} =
      await makeSingleImagePdf(ori1Jpeg);
    let ori1Calls = 0;
    const ori1Engine = createPdfCompressEngine({
      imageRecompressorFactory: () => ({
        async recompress(req) {
          ori1Calls += 1;
          assert.equal(req.sourceWidth, 900);
          assert.equal(req.sourceHeight, 700);
          // Aspect-ratio-preserving downscale with >= 10% savings.
          const smaller = makeJpegWithExif({
            width: 450,
            height: 350,
            orientation: 1,
          });
          return {bytes: smaller, width: 450, height: 350};
        },
      }),
    });
    const ori1Res = await ori1Engine.run(
      makeInput(ori1Pdf),
      {mode: 'images', stripMetadata: false},
      runOpts
    );
    assert.equal(ori1Calls, 1);
    assert.equal(ori1Res.stats.recompressedImagesCount, 1);
    assert.equal(ori1Res.stats.skippedImagesCount, 0);
    assert.equal(
      ori1Res.warnings.some((w) => w.includes('images were left unchanged')),
      false
    );
    const reloadedOri1 = await PDFDocument.load(ori1Res.outputs[0].bytes);
    assert.equal(reloadedOri1.getPageCount(), 1);
    const replacedOri1 = reloadedOri1.context.lookup(ori1Ref) as PDFRawStream;
    assert.equal(
      (replacedOri1.dict.get(PDFName.of('Width')) as PDFNumber).asNumber(),
      450
    );
    assert.equal(
      (replacedOri1.dict.get(PDFName.of('Height')) as PDFNumber).asNumber(),
      350
    );
    assert.equal(readJpegExifOrientation(replacedOri1.getContents()), 1);

    // Case 5: Mode 3 pixel-cap notice when a page was downscaled below requested DPI.
    const rasterPdfBytes = await createMarkedPdf([300, 420]);
    const paddedRasterPdf = new Uint8Array(rasterPdfBytes.byteLength + 6000);
    paddedRasterPdf.set(new Uint8Array(rasterPdfBytes), 0);
    const mode3CappedRes = await pdfCompressEngine.run(
      makeInput(paddedRasterPdf),
      {
        mode: 'pages-as-images',
        stripMetadata: true,
        rasterizedPages: [
          {
            jpegBytes: makeDeterministicRgbJpeg(300, 500),
            widthPt: 300,
            heightPt: 500,
            downscaledByPixelCap: true,
          },
          {
            jpegBytes: makeDeterministicRgbJpeg(420, 500),
            widthPt: 420,
            heightPt: 500,
            downscaledByPixelCap: false,
          },
        ],
      },
      runOpts
    );
    assert.ok(mode3CappedRes.warnings.includes(pixelCapNotice));
    assert.ok(
      mode3CappedRes.warnings.some((w) => w.includes('flat JPEG images'))
    );
    const mode3UncappedRes = await pdfCompressEngine.run(
      makeInput(paddedRasterPdf),
      {
        mode: 'pages-as-images',
        stripMetadata: true,
        rasterizedPages: [
          {
            jpegBytes: makeDeterministicRgbJpeg(300, 500),
            widthPt: 300,
            heightPt: 500,
            downscaledByPixelCap: false,
          },
          {
            jpegBytes: makeDeterministicRgbJpeg(420, 500),
            widthPt: 420,
            heightPt: 500,
            downscaledByPixelCap: false,
          },
        ],
      },
      runOpts
    );
    assert.equal(mode3UncappedRes.warnings.includes(pixelCapNotice), false);
  }

  // 11h. Mid-run cancellation via AbortSignal
  const abortMidRun = new AbortController();
  await assert.rejects(
    () =>
      pdfMergeEngine.run(
        [
          {name: 'a.pdf', mimeType: 'application/pdf', size: fivePagePdf.byteLength, bytes: fivePagePdf.slice(0)},
          {name: 'b.pdf', mimeType: 'application/pdf', size: fivePagePdf.byteLength, bytes: fivePagePdf.slice(0)},
        ],
        {},
        {
          onProgress: (p) => {
            if (p.percent >= 5) {
              abortMidRun.abort();
            }
          },
          signal: abortMidRun.signal,
        }
      ),
    (err: {code?: string}) => err?.code === 'CANCELLED'
  );

  // Non-PDF and corrupt PDF rejection across tools
  await assert.rejects(
    () =>
      pdfExtractEngine.run(
        [{name: 'bad.pdf', mimeType: 'application/pdf', size: 12, bytes: new TextEncoder().encode('MZ\x90\x00NotAPDF').buffer}],
        {rangesText: '1'},
        {onProgress: () => {}, signal: new AbortController().signal}
      ),
    (err: {code?: string}) => err?.code === 'NOT_A_PDF'
  );
  await assert.rejects(
    () =>
      pdfRemoveEngine.run(
        [{name: 'trunc.pdf', mimeType: 'application/pdf', size: 18, bytes: new TextEncoder().encode('%PDF-1.4\ntruncated').buffer}],
        {rangesText: '1'},
        {onProgress: () => {}, signal: new AbortController().signal}
      ),
    (err: {code?: string}) => err?.code === 'CORRUPT_PDF'
  );

  // 11i. FIX 1: Corrupt / Truncated PDF Integrity Verification Suite (real bytes, no mocks)
  // Valid PDF with useObjectStreams: false
  const noObjStreamDoc = await PDFDocument.create();
  const noObjStreamFont = await noObjStreamDoc.embedFont(StandardFonts.Helvetica);
  for (let p = 1; p <= 10; p += 1) {
    const page = noObjStreamDoc.addPage([400 + p, 600]);
    page.drawText(`NoObjStream Page ${p}`, {x: 24, y: 540, size: 12, font: noObjStreamFont});
  }
  const noObjStreamBytes = await noObjStreamDoc.save({useObjectStreams: false});
  const noObjStreamBuffer = noObjStreamBytes.slice().buffer;

  // Classic hand-written minimal valid PDF with classic xref table
  const classicPdfParts = [
    '%PDF-1.4\n',
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << >> /Contents 4 0 R >> endobj\n',
    '4 0 obj << /Length 0 >> stream\n\nendstream endobj\n',
  ];
  let offset = 0;
  const offsets: number[] = [];
  for (let idx = 0; idx < classicPdfParts.length; idx += 1) {
    if (idx > 0) {
      offsets.push(offset);
    }
    offset += classicPdfParts[idx].length;
  }
  const xrefStart = offset;
  const xrefLines = [
    'xref\n0 5\n0000000000 65535 f \n',
    ...offsets.map((off) => `${String(off).padStart(10, '0')} 00000 n \n`),
    `trailer << /Size 5 /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`,
  ];
  const classicXrefBytes = new TextEncoder().encode([...classicPdfParts, ...xrefLines].join(''));
  const classicXrefBuffer = classicXrefBytes.slice().buffer;

  // Blank-page PDF (no /Contents entry — legal PDF page)
  const blankPageDoc = await PDFDocument.create();
  blankPageDoc.addPage([300, 400]);
  blankPageDoc.addPage([300, 400]);
  const blankPageBuffer = (await blankPageDoc.save()).slice().buffer;

  // Multi-stream /Contents array PDF + indirect /Resources PDFRef -> PDFDict
  const multiStreamDoc = await PDFDocument.create();
  const msPage = multiStreamDoc.addPage([350, 500]);
  const stream1Ref = multiStreamDoc.context.register(
    multiStreamDoc.context.flateStream('q Q')
  );
  const stream2Ref = multiStreamDoc.context.register(
    multiStreamDoc.context.flateStream('q Q')
  );
  const resourcesRef = multiStreamDoc.context.register(
    multiStreamDoc.context.obj({})
  );
  msPage.node.set(
    PDFName.of('Contents'),
    multiStreamDoc.context.obj([stream1Ref, stream2Ref])
  );
  msPage.node.set(PDFName.of('Resources'), resourcesRef);
  const multiStreamBuffer = (await multiStreamDoc.save({useObjectStreams: false})).slice().buffer;

  for (const [fixtureName, buf] of [
    ['default object-stream PDF', validPdf3],
    ['useObjectStreams:false PDF', noObjStreamBuffer],
    ['classic xref PDF', classicXrefBuffer],
    ['blank-page PDF', blankPageBuffer],
    ['multi-stream /Contents array PDF', multiStreamBuffer],
  ] as const) {
    const inspectOk = await pdfInspectEngine.run(
      [{name: `${fixtureName}.pdf`, mimeType: 'application/pdf', size: buf.byteLength, bytes: buf.slice(0)}],
      {mode: 'inspect'},
      {onProgress: () => {}, signal: new AbortController().signal}
    );
    assert.ok(
      typeof inspectOk.stats.pageCount === 'number' && inspectOk.stats.pageCount >= 1,
      `${fixtureName} inspect failed`
    );

    const mergeOk = await pdfMergeEngine.run(
      [
        {name: `${fixtureName}-1.pdf`, mimeType: 'application/pdf', size: buf.byteLength, bytes: buf.slice(0)},
        {name: `${fixtureName}-2.pdf`, mimeType: 'application/pdf', size: validPdf1.byteLength, bytes: validPdf1.slice(0)},
      ],
      {},
      {onProgress: () => {}, signal: new AbortController().signal}
    );
    assert.equal(mergeOk.outputs.length, 1);

    const splitOk = await pdfSplitEngine.run(
      [{name: `${fixtureName}.pdf`, mimeType: 'application/pdf', size: buf.byteLength, bytes: buf.slice(0)}],
      {mode: 'ranges', rangesText: '1'},
      {onProgress: () => {}, signal: new AbortController().signal}
    );
    assert.equal(splitOk.outputs.length, 1);

    const extractOk = await pdfExtractEngine.run(
      [{name: `${fixtureName}.pdf`, mimeType: 'application/pdf', size: buf.byteLength, bytes: buf.slice(0)}],
      {rangesText: '1'},
      {onProgress: () => {}, signal: new AbortController().signal}
    );
    assert.equal(extractOk.outputs.length, 1);

    if ((inspectOk.stats.pageCount ?? 0) >= 2) {
      const removeOk = await pdfRemoveEngine.run(
        [{name: `${fixtureName}.pdf`, mimeType: 'application/pdf', size: buf.byteLength, bytes: buf.slice(0)}],
        {rangesText: '1'},
        {onProgress: () => {}, signal: new AbortController().signal}
      );
      assert.equal(removeOk.outputs.length, 1);
    }
  }

  // Dangling /Contents ref, non-stream /Contents, and dangling /Resources ref rejected as CORRUPT_PDF
  {
    const docDanglingContents = await PDFDocument.create();
    const p1 = docDanglingContents.addPage([300, 400]);
    p1.node.set(PDFName.of('Contents'), PDFRef.of(999999, 0));
    const danglingBytes = await docDanglingContents.save({useObjectStreams: false});
    await assert.rejects(
      () =>
        pdfExtractEngine.run(
          [{name: 'dangling-contents.pdf', mimeType: 'application/pdf', size: danglingBytes.byteLength, bytes: danglingBytes.slice().buffer}],
          {rangesText: '1'},
          {onProgress: () => {}, signal: new AbortController().signal}
        ),
      (err: {code?: string}) => err?.code === 'CORRUPT_PDF'
    );

    const docNonStreamContents = await PDFDocument.create();
    const p2 = docNonStreamContents.addPage([300, 400]);
    p2.node.set(PDFName.of('Contents'), PDFNumber.of(42));
    const nonStreamBytes = await docNonStreamContents.save({useObjectStreams: false});
    await assert.rejects(
      () =>
        pdfInspectEngine.run(
          [{name: 'non-stream.pdf', mimeType: 'application/pdf', size: nonStreamBytes.byteLength, bytes: nonStreamBytes.slice().buffer}],
          {mode: 'inspect'},
          {onProgress: () => {}, signal: new AbortController().signal}
        ),
      (err: {code?: string}) => err?.code === 'CORRUPT_PDF'
    );

    const docDanglingRes = await PDFDocument.create();
    const p3 = docDanglingRes.addPage([300, 400]);
    p3.node.set(PDFName.of('Resources'), PDFRef.of(888888, 0));
    const danglingResBytes = await docDanglingRes.save({useObjectStreams: false});
    await assert.rejects(
      () =>
        pdfInspectEngine.run(
          [{name: 'dangling-res.pdf', mimeType: 'application/pdf', size: danglingResBytes.byteLength, bytes: danglingResBytes.slice().buffer}],
          {mode: 'inspect'},
          {onProgress: () => {}, signal: new AbortController().signal}
        ),
      (err: {code?: string}) => err?.code === 'CORRUPT_PDF'
    );
  }

  // 10-page PDFs (both default & useObjectStreams:false) truncated at 30%, 60%, 90%, 99% + middle-chunk corrupt
  const tenPageDefaultDoc = await PDFDocument.create();
  const tenPageFont = await tenPageDefaultDoc.embedFont(StandardFonts.Helvetica);
  for (let p = 1; p <= 10; p += 1) {
    const pg = tenPageDefaultDoc.addPage([500, 700]);
    pg.drawText(`Default 10-page document page ${p}`, {x: 32, y: 640, size: 14, font: tenPageFont});
  }
  const tenPageDefaultBytes = await tenPageDefaultDoc.save();

  for (const [variantLabel, sourceBytes] of [
    ['default-obj-streams', tenPageDefaultBytes],
    ['no-obj-streams', noObjStreamBytes],
  ] as const) {
    const middleCorruptBytes = sourceBytes.slice();
    const midStart = Math.floor(middleCorruptBytes.byteLength * 0.4);
    const midEnd = Math.floor(middleCorruptBytes.byteLength * 0.6);
    for (let idx = midStart; idx < midEnd; idx += 1) {
      middleCorruptBytes[idx] = (idx * 73 + 19) & 0xff;
    }

    const corruptionCases: Array<{label: string; bytes: Uint8Array}> = [
      ...[0.3, 0.6, 0.9, 0.99].map((ratio) => ({
        label: `trunc-${Math.round(ratio * 100)}%`,
        bytes: sourceBytes.slice(0, Math.floor(sourceBytes.byteLength * ratio)),
      })),
      {label: 'middle-corrupt', bytes: middleCorruptBytes},
    ];

    for (const c of corruptionCases) {
      const buf = c.bytes.slice().buffer;
      const inputFile = {
        name: `${variantLabel}-${c.label}.pdf`,
        mimeType: 'application/pdf',
        size: buf.byteLength,
        bytes: buf,
      };
      const engineChecks: Array<[string, () => Promise<unknown>]> = [
        ['inspect', () => pdfInspectEngine.run([inputFile], {mode: 'inspect'}, {onProgress: () => {}, signal: new AbortController().signal})],
        [
          'merge',
          () =>
            pdfMergeEngine.run(
              [
                inputFile,
                {name: 'valid.pdf', mimeType: 'application/pdf', size: validPdf1.byteLength, bytes: validPdf1.slice(0)},
              ],
              {},
              {onProgress: () => {}, signal: new AbortController().signal}
            ),
        ],
        ['split', () => pdfSplitEngine.run([inputFile], {mode: 'every-page'}, {onProgress: () => {}, signal: new AbortController().signal})],
        ['extract', () => pdfExtractEngine.run([inputFile], {rangesText: '1'}, {onProgress: () => {}, signal: new AbortController().signal})],
        ['remove', () => pdfRemoveEngine.run([inputFile], {rangesText: '1'}, {onProgress: () => {}, signal: new AbortController().signal})],
      ];

      for (const [engineLabel, runFn] of engineChecks) {
        await assert.rejects(
          runFn,
          (err: {code?: string}) => err?.code === 'CORRUPT_PDF',
          `${variantLabel} ${c.label} must be rejected as CORRUPT_PDF by ${engineLabel}`
        );
      }
    }
  }

  // Output re-verification failure when saved bytes are truncated
  await assert.rejects(
    () =>
      verifySavedPdfOutput(
        tenPageDefaultBytes.slice(0, Math.floor(tenPageDefaultBytes.byteLength * 0.9)),
        10,
        'Truncated saved check',
        new AbortController().signal
      ),
    (err: {code?: string}) => err?.code === 'CORRUPT_PDF'
  );

  // 10,000-page integrity check speed (O(pages))
  {
    const doc10k = await PDFDocument.create();
    for (let i = 0; i < 10000; i += 1) {
      doc10k.addPage([200, 200]);
    }
    const t0 = performance.now();
    verifyPdfPageIntegrity(doc10k, new AbortController().signal, '10k-blank.pdf');
    const integrityMs = performance.now() - t0;
    assert.ok(integrityMs < 1500, `10k page integrity check took ${integrityMs.toFixed(1)}ms`);
  }

  // 11j. FIX 9: Heavy multi-thousand-page PDF merge cancellation & integrity checkpoint cancel
  {
    const heavyDoc = await PDFDocument.create();
    const heavyFont = await heavyDoc.embedFont(StandardFonts.Helvetica);
    for (let i = 0; i < 2000; i += 1) {
      const pg = heavyDoc.addPage([400, 600]);
      pg.drawText(`Heavy page ${i + 1}`, {x: 24, y: 550, size: 10, font: heavyFont});
    }
    const heavyBytes = await heavyDoc.save({useObjectStreams: true});
    assert.ok(
      heavyBytes.byteLength < PROCESSING_LIMITS.maxFileSizeBytes,
      `Generated 2000-page PDF (${heavyBytes.byteLength} bytes) must stay below 25 MB limit`
    );

    const heavyAbort = new AbortController();
    let abortedAtPercent = -1;
    await assert.rejects(
      () =>
        pdfMergeEngine.run(
          [
            {name: 'heavy-a.pdf', mimeType: 'application/pdf', size: heavyBytes.byteLength, bytes: heavyBytes.slice().buffer},
            {name: 'heavy-b.pdf', mimeType: 'application/pdf', size: heavyBytes.byteLength, bytes: heavyBytes.slice().buffer},
          ],
          {},
          {
            onProgress: (p) => {
              if (p.percent >= 10 && !heavyAbort.signal.aborted) {
                abortedAtPercent = p.percent;
                heavyAbort.abort();
              }
            },
            signal: heavyAbort.signal,
          }
        ),
      (err: {code?: string}) => err?.code === 'CANCELLED'
    );
    assert.ok(abortedAtPercent >= 10 && abortedAtPercent < 100);

    // AbortSignal checkpoint during integrity check on pre-aborted signal
    const preAborted = new AbortController();
    preAborted.abort();
    assert.throws(
      () => verifyPdfPageIntegrity(heavyDoc, preAborted.signal, 'heavy-cancel-check.pdf'),
      (err: {code?: string}) => err?.code === 'CANCELLED'
    );
  }

  // 11k. Round 2 real-byte tolerance, incremental update, inherited attrs, /Count mismatch, reason codes & 25 MB benchmark
  {
    const distinctDoc = await PDFDocument.create();
    const distinctFont = await distinctDoc.embedFont(StandardFonts.Helvetica);
    for (let p = 1; p <= 5; p += 1) {
      const pg = distinctDoc.addPage([300 + p, 420]);
      pg.drawText(`Distinct Page ${p}`, {x: 24, y: 380, size: 12, font: distinctFont});
    }
    const distinctBytes = await distinctDoc.save({useObjectStreams: false});

    const runAllToolsAndAssertValid = async (label: string, sourceBytes: Uint8Array, expectWarningSubstr?: string) => {
      const makeInput = (suffix = '') => ({
        name: `${label}${suffix}.pdf`,
        mimeType: 'application/pdf',
        size: sourceBytes.byteLength,
        bytes: sourceBytes.slice().buffer,
      });

      const inspectRes = await pdfInspectEngine.run(
        [makeInput()],
        {mode: 'inspect'},
        {onProgress: () => {}, signal: new AbortController().signal}
      );
      assert.equal(inspectRes.stats.pageCount, 5, `${label} inspect expected 5 pages`);
      if (expectWarningSubstr) {
        assert.ok(
          inspectRes.warnings.some((w) => w.includes(expectWarningSubstr)),
          `${label} inspect missing warning "${expectWarningSubstr}"`
        );
      }

      const mergeOut = await pdfMergeEngine.run(
        [
          makeInput('-a'),
          {name: 'v1.pdf', mimeType: 'application/pdf', size: validPdf1.byteLength, bytes: validPdf1.slice(0)},
        ],
        {},
        {onProgress: () => {}, signal: new AbortController().signal}
      );
      assert.equal(mergeOut.outputs.length, 1);
      const mergedLoaded = await PDFDocument.load(mergeOut.outputs[0].bytes);
      assert.equal(mergedLoaded.getPageCount(), 7, `${label} merge expected 7 pages`);
      assert.deepEqual(
        mergedLoaded.getPages().slice(0, 5).map((p) => Math.round(p.getWidth())),
        [301, 302, 303, 304, 305]
      );

      const splitOut = await pdfSplitEngine.run(
        [makeInput()],
        {mode: 'ranges', rangesText: '1-2, 3-5'},
        {onProgress: () => {}, signal: new AbortController().signal}
      );
      assert.equal(splitOut.outputs.length, 2);
      assert.equal((await PDFDocument.load(splitOut.outputs[0].bytes)).getPageCount(), 2);
      assert.equal((await PDFDocument.load(splitOut.outputs[1].bytes)).getPageCount(), 3);

      const extractOut = await pdfExtractEngine.run(
        [makeInput()],
        {rangesText: '5, 1'},
        {onProgress: () => {}, signal: new AbortController().signal}
      );
      assert.equal(extractOut.outputs.length, 1);
      const extractedLoaded = await PDFDocument.load(extractOut.outputs[0].bytes);
      assert.deepEqual(
        extractedLoaded.getPages().map((p) => Math.round(p.getWidth())),
        [305, 301]
      );

      const removeOut = await pdfRemoveEngine.run(
        [makeInput()],
        {rangesText: '2, 4'},
        {onProgress: () => {}, signal: new AbortController().signal}
      );
      assert.equal(removeOut.outputs.length, 1);
      const removedLoaded = await PDFDocument.load(removeOut.outputs[0].bytes);
      assert.deepEqual(
        removedLoaded.getPages().map((p) => Math.round(p.getWidth())),
        [301, 303, 305]
      );
    };

    // A) Trailing bytes after %%EOF: +2054 zeros, +102406 garbage, +2MB garbage
    const appendBytes = (base: Uint8Array, extraLength: number, fillFn: (idx: number) => number): Uint8Array => {
      const combined = new Uint8Array(base.byteLength + extraLength);
      combined.set(base, 0);
      for (let i = 0; i < extraLength; i += 1) {
        combined[base.byteLength + i] = fillFn(i);
      }
      return combined;
    };

    await runAllToolsAndAssertValid('trailing-2054-zeros', appendBytes(distinctBytes, 2054, () => 0));
    await runAllToolsAndAssertValid(
      'trailing-102406-garbage',
      appendBytes(distinctBytes, 102406, (i) => ((i * 37 + 13) & 0xff) === 0x25 ? 0x20 : (i * 37 + 13) & 0xff)
    );
    await runAllToolsAndAssertValid(
      'trailing-2mb-garbage',
      appendBytes(distinctBytes, 2 * 1024 * 1024, (i) => ((i * 19 + 7) & 0xff) === 0x25 ? 0x20 : (i * 19 + 7) & 0xff)
    );

    // B) Leading bytes before %PDF-: UTF-8 BOM (3 bytes), 100 junk bytes, vs 2000 junk bytes rejected
    const prependBytes = (prefix: Uint8Array, base: Uint8Array): Uint8Array => {
      const combined = new Uint8Array(prefix.byteLength + base.byteLength);
      combined.set(prefix, 0);
      combined.set(base, prefix.byteLength);
      return combined;
    };

    const bomPrefix = new Uint8Array([0xef, 0xbb, 0xbf]);
    const bomPdfBytes = prependBytes(bomPrefix, distinctBytes);
    assert.equal(detectMagicByteKind(bomPdfBytes), 'pdf');
    assert.equal(isPdfSignatureValid(bomPdfBytes), true);
    assert.equal(
      await sniffFileSignature(new File([bomPdfBytes.slice().buffer], 'bom.pdf', {type: 'application/pdf'})),
      'pdf'
    );
    await runAllToolsAndAssertValid('leading-bom', bomPdfBytes, 'Skipped 3 leading byte(s)');

    const junk100 = new Uint8Array(100);
    junk100.fill(0x58); // 'X'
    const junk100PdfBytes = prependBytes(junk100, distinctBytes);
    assert.equal(detectMagicByteKind(junk100PdfBytes), 'pdf');
    assert.equal(
      await sniffFileSignature(new File([junk100PdfBytes.slice().buffer], 'offset100.pdf', {type: 'application/pdf'})),
      'pdf'
    );
    await runAllToolsAndAssertValid('leading-100-junk', junk100PdfBytes, 'Skipped 100 leading byte(s)');

    const junk2000 = new Uint8Array(2000);
    junk2000.fill(0x58);
    const junk2000PdfBytes = prependBytes(junk2000, distinctBytes);
    assert.equal(detectMagicByteKind(junk2000PdfBytes), 'unknown');
    assert.equal(
      await sniffFileSignature(new File([junk2000PdfBytes.slice().buffer], 'offset2000.pdf', {type: 'application/pdf'})),
      'unknown'
    );
    await assert.rejects(
      () =>
        pdfInspectEngine.run(
          [{name: 'offset2000.pdf', mimeType: 'application/pdf', size: junk2000PdfBytes.byteLength, bytes: junk2000PdfBytes.slice().buffer}],
          {mode: 'inspect'},
          {onProgress: () => {}, signal: new AbortController().signal}
        ),
      (err: {code?: string; developerDetail?: string}) =>
        err?.code === 'NOT_A_PDF' && Boolean(err.developerDetail?.includes('[reason:header]'))
    );

    // C) /Count mismatch tolerance (declared /Count 6 and /Count 3 on a 5-page PDF) vs /Count 3 with 0 kids
    const asciiDistinct = new TextDecoder('latin1').decode(distinctBytes);
    for (const fakeCount of [6, 3]) {
      const patchedStr = asciiDistinct.replace('/Count 5', `/Count ${fakeCount}`);
      assert.notEqual(patchedStr, asciiDistinct, `Expected to patch /Count 5 -> ${fakeCount}`);
      const patchedBytes = new Uint8Array(patchedStr.length);
      for (let i = 0; i < patchedStr.length; i += 1) {
        patchedBytes[i] = patchedStr.charCodeAt(i);
      }
      await runAllToolsAndAssertValid(`count-mismatch-${fakeCount}`, patchedBytes, `reported ${fakeCount} page(s), while 5 reachable page(s) were found`);
    }

    const emptyKidsCount3 = [
      '%PDF-1.4\n',
      '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n',
      '2 0 obj << /Type /Pages /Kids [] /Count 3 >> endobj\n',
      'xref\n0 3\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n',
      'trailer << /Size 3 /Root 1 0 R >>\nstartxref\n111\n%%EOF\n',
    ].join('');
    const emptyKidsBytes = new TextEncoder().encode(emptyKidsCount3);
    await assert.rejects(
      () =>
        pdfInspectEngine.run(
          [{name: 'empty-kids-count3.pdf', mimeType: 'application/pdf', size: emptyKidsBytes.byteLength, bytes: emptyKidsBytes.slice().buffer}],
          {mode: 'inspect'},
          {onProgress: () => {}, signal: new AbortController().signal}
        ),
      (err: {code?: string; developerDetail?: string}) =>
        err?.code === 'CORRUPT_PDF' && Boolean(err.developerDetail?.includes('[reason:page-tree]'))
    );

    // D) Hand-written incremental update PDF + inherited /MediaBox and /Resources on parent /Pages
    const rev1Parts = [
      '%PDF-1.4\n',
      '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n',
      '2 0 obj << /Type /Pages /MediaBox [0 0 250 350] /Resources << >> /Kids [3 0 R] /Count 1 >> endobj\n',
      '3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\n',
      '4 0 obj << /Length 0 >> stream\n\nendstream endobj\n',
    ];
    let incOffset = 0;
    const rev1Offsets: number[] = [];
    for (let i = 0; i < rev1Parts.length; i += 1) {
      if (i > 0) rev1Offsets.push(incOffset);
      incOffset += rev1Parts[i].length;
    }
    const rev1XrefStart = incOffset;
    const rev1Trailer = [
      'xref\n0 5\n0000000000 65535 f \n',
      ...rev1Offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`),
      `trailer << /Size 5 /Root 1 0 R >>\nstartxref\n${rev1XrefStart}\n%%EOF\n`,
    ].join('');
    const rev1Str = [...rev1Parts, rev1Trailer].join('');
    const rev2Obj2Off = rev1Str.length;
    const rev2Obj2 = '2 0 obj << /Type /Pages /MediaBox [0 0 250 350] /Resources << >> /Kids [3 0 R 5 0 R] /Count 2 >> endobj\n';
    const rev2Obj5Off = rev2Obj2Off + rev2Obj2.length;
    const rev2Obj5 = '5 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\n';
    const rev2XrefOff = rev2Obj5Off + rev2Obj5.length;
    const rev2Trailer =
      `xref\n2 1\n${String(rev2Obj2Off).padStart(10, '0')} 00000 n \n5 1\n${String(rev2Obj5Off).padStart(10, '0')} 00000 n \n` +
      `trailer << /Size 6 /Root 1 0 R /Prev ${rev1XrefStart} >>\nstartxref\n${rev2XrefOff}\n%%EOF\n`;
    const incrementalBytes = new TextEncoder().encode(rev1Str + rev2Obj2 + rev2Obj5 + rev2Trailer);

    const incInspect = await pdfInspectEngine.run(
      [{name: 'incremental-inherited.pdf', mimeType: 'application/pdf', size: incrementalBytes.byteLength, bytes: incrementalBytes.slice().buffer}],
      {mode: 'inspect'},
      {onProgress: () => {}, signal: new AbortController().signal}
    );
    assert.equal(incInspect.stats.pageCount, 2);
    const incExtract = await pdfExtractEngine.run(
      [{name: 'incremental-inherited.pdf', mimeType: 'application/pdf', size: incrementalBytes.byteLength, bytes: incrementalBytes.slice().buffer}],
      {rangesText: '2, 1'},
      {onProgress: () => {}, signal: new AbortController().signal}
    );
    const incExtractedDoc = await PDFDocument.load(incExtract.outputs[0].bytes);
    assert.equal(incExtractedDoc.getPageCount(), 2);
    assert.equal(Math.round(incExtractedDoc.getPage(0).getWidth()), 250);

    // E) Tail-reason & page-tree cycle / dangling /Kids reason code verification
    const noDigitTailBytes = new TextEncoder().encode(
      `${asciiDistinct.slice(0, asciiDistinct.lastIndexOf('startxref'))}startxref\n%%EOF\n`
    );
    await assert.rejects(
      () =>
        pdfInspectEngine.run(
          [{name: 'missing-startxref-digits.pdf', mimeType: 'application/pdf', size: noDigitTailBytes.byteLength, bytes: noDigitTailBytes.slice().buffer}],
          {mode: 'inspect'},
          {onProgress: () => {}, signal: new AbortController().signal}
        ),
      (err: {code?: string; developerDetail?: string}) =>
        err?.code === 'CORRUPT_PDF' && Boolean(err.developerDetail?.includes('[reason:tail]'))
    );

    const missingEofTailBytes = new TextEncoder().encode(
      `${asciiDistinct.slice(0, asciiDistinct.lastIndexOf('%%EOF'))}`
    );
    await assert.rejects(
      () =>
        pdfInspectEngine.run(
          [{name: 'missing-eof-after-startxref.pdf', mimeType: 'application/pdf', size: missingEofTailBytes.byteLength, bytes: missingEofTailBytes.slice().buffer}],
          {mode: 'inspect'},
          {onProgress: () => {}, signal: new AbortController().signal}
        ),
      (err: {code?: string; developerDetail?: string}) =>
        err?.code === 'CORRUPT_PDF' && Boolean(err.developerDetail?.includes('[reason:tail]'))
    );

    // Cycle in /Pages tree (root -> childPages -> root)
    const cycleDoc = await PDFDocument.create();
    const cycleChildDict = cycleDoc.context.obj({
      Type: 'Pages',
      Kids: [cycleDoc.catalog.get(PDFName.of('Pages'))!],
      Count: 1,
    });
    const cycleChildRef = cycleDoc.context.register(cycleChildDict);
    const cycleRootPages = cycleDoc.catalog.lookup(PDFName.of('Pages')) as unknown as {
      set: (key: PDFName, val: unknown) => void;
    };
    cycleRootPages.set(PDFName.of('Kids'), cycleDoc.context.obj([cycleChildRef]));
    assert.throws(
      () => verifyPdfPageIntegrity(cycleDoc, new AbortController().signal, 'cycle.pdf'),
      (err: {code?: string; developerDetail?: string}) =>
        err?.code === 'CORRUPT_PDF' && Boolean(err.developerDetail?.includes('[reason:page-tree]'))
    );

    // F) 25 MB worst-case whole-buffer tail & header benchmark (zero 25 MB string allocation)
    const benchmark25Mb = new Uint8Array(25 * 1024 * 1024);
    benchmark25Mb.set(distinctBytes, 0);
    // Fill remaining ~25 MB with non-% non-s bytes so backward scan traverses the entire 25 MB
    benchmark25Mb.fill(0x20, distinctBytes.byteLength);
    const benchStart = performance.now();
    const preparedBench = preparePdfBytes(benchmark25Mb, 'benchmark-25mb.pdf');
    checkPdfTailHeuristic(preparedBench.pdfBytes, 'benchmark-25mb.pdf');
    const benchMs = performance.now() - benchStart;
    assert.ok(benchMs < 500, `25 MB header+tail scan took too long: ${benchMs.toFixed(1)}ms`);
    console.log(`25 MB worst-case header+tail scan completed in ${benchMs.toFixed(2)} ms.`);
  }

  // Honest legacy facade check for planned ops
  const plannedPdfResult = await pdfProcessingService.processFiles(
    [new File(['%PDF-1.4'], 'report.pdf', {type: 'application/pdf'})],
    {operation: 'compress'}
  );
  assert.equal(plannedPdfResult.success, false);
  assert.equal(plannedPdfResult.error?.code, 'NOT_IMPLEMENTED');

  // 12. Download manager ObjectURL tracking & revocation test
  const originalCreateObjectUrl = URL.createObjectURL;
  const originalRevokeObjectUrl = URL.revokeObjectURL;
  const originalDocument = (globalThis as {document?: unknown}).document;
  const createdUrls: string[] = [];
  const revokedUrls: string[] = [];
  let urlCounter = 0;

  URL.createObjectURL = () => {
    urlCounter += 1;
    const url = `blob:mock-${urlCounter}`;
    createdUrls.push(url);
    return url;
  };
  URL.revokeObjectURL = (url: string) => {
    revokedUrls.push(url);
  };
  (globalThis as {document: unknown}).document = {
    createElement: () => ({href: '', download: '', rel: '', click: () => {}}),
    body: {appendChild: () => {}, removeChild: () => {}},
  };

  try {
    const tracked = createTrackedObjectUrl(new Blob(['%PDF-1.4'], {type: 'application/pdf'}));
    assert.equal(getTrackedObjectUrlCount(), 1);
    revokeAllTrackedObjectUrls();
    assert.equal(getTrackedObjectUrlCount(), 0);
    assert.ok(revokedUrls.includes(tracked));

    triggerOutputDownload(mergeRes.outputs[0], 0);
    assert.equal(createdUrls.length, 2);
    assert.equal(revokedUrls.length, 2);
    assert.equal(getTrackedObjectUrlCount(), 0);
  } finally {
    URL.createObjectURL = originalCreateObjectUrl;
    URL.revokeObjectURL = originalRevokeObjectUrl;
    if (originalDocument === undefined) {
      delete (globalThis as {document?: unknown}).document;
    } else {
      (globalThis as {document: unknown}).document = originalDocument;
    }
  }

  // 13. SSR markup render checks for UI components + ResultPanel ZIP & interactive note + ErrorPanel
  const mergeToolDef = getToolBySlug('merge-pdf')!;
  const markup = renderToStaticMarkup(
    <LocaleProvider>
      <MemoryRouter>
        <PdfMasterLogo />
        <Button isLoading loadingText="Working">
          Save
        </Button>
        <Badge variant="success">Available</Badge>
        <Alert variant="info" title="Notice">
          Body
        </Alert>
        <ProgressBar value={45} showValue label="Queue" />
        <Spinner />
        <Accordion items={[{id: '1', title: 'Q1', content: 'A1'}]} />
        <Breadcrumbs items={[{label: 'Home', to: '/'}, {label: 'Tools'}]} />
        <EmptyState title="Empty" description="None" />
        <Pagination currentPage={1} totalPages={3} onPageChange={() => {}} />
        <ProcessingPanel
          job={{
            ...createProcessingJob({
              id: 'ssr-job',
              toolId: 'merge-pdf',
              inputFiles: [],
              options: {},
            }),
            status: 'processing',
            progress: {mode: 'determinate', percent: 50, stageLabel: 'Merging'},
          }}
          elapsedMs={1200}
          onCancel={() => {}}
        />
        <ResultPanel result={splitMultiRangesRes} onDiscard={() => {}} />
        <ResultPanel result={mergeRes} onDiscard={() => {}} />
        <ErrorPanel
          error={createProcessingError('NOT_A_PDF', 'RAW_DEV_SECRET_STACK_TRACE')}
          onRetry={() => {}}
        />
        <ToolWorkspace
          tool={mergeToolDef}
          validationRule={{
            allowedExtensions: ['.pdf'],
            allowedMimeTypes: ['application/pdf'],
            maxFileSizeBytes: PROCESSING_LIMITS.maxFileSizeBytes,
            maxFilesCount: PROCESSING_LIMITS.maxFilesCount,
            allowMultiple: true,
          }}
        />
      </MemoryRouter>
    </LocaleProvider>
  );

  assert.ok(markup.includes('PDF Master'));
  assert.ok(markup.includes('Download all as ZIP'));
  assert.ok(markup.includes('merged.pdf'));
  assert.ok(markup.includes(EN_COMMON_DICTIONARY.processing.interactiveFeaturesNote));
  assert.ok(markup.includes(EN_COMMON_DICTIONARY.processing.visualVerificationAdvice));
  assert.equal(markup.includes('RAW_DEV_SECRET_STACK_TRACE'), false);

  const secretReasonErrorMarkup = renderToStaticMarkup(
    <LocaleProvider>
      <ErrorPanel
        error={createProcessingError('CORRUPT_PDF', '[reason:page-tree] INTERNAL_REASON_SHOULD_STAY_HIDDEN')}
        onRetry={() => {}}
      />
    </LocaleProvider>
  );
  assert.ok(secretReasonErrorMarkup.includes(EN_COMMON_DICTIONARY.processingErrors.corruptPdf));
  assert.equal(secretReasonErrorMarkup.includes('[reason:page-tree]'), false);
  assert.equal(secretReasonErrorMarkup.includes('INTERNAL_REASON_SHOULD_STAY_HIDDEN'), false);

  // 14. SSR scan ALL pages & src/locales/en/common.ts for banned claims + live status counts
  const renderPage = (element: React.ReactElement, initialEntry = '/') =>
    renderToStaticMarkup(
      <LocaleProvider>
        <ToastProvider>
          <MemoryRouter initialEntries={[initialEntry]}>{element}</MemoryRouter>
        </ToastProvider>
      </LocaleProvider>
    );

  const homeMarkup = renderPage(<HomePage />, '/');
  assert.equal((homeMarkup.match(/<h1\b/gi) ?? []).length, 1);
  assert.ok(homeMarkup.includes('7 tools planned'));
  assert.ok(homeMarkup.includes('6 live'));
  assert.ok(homeMarkup.includes('Available'));
  assert.ok(homeMarkup.includes('Coming soon'));

  assertNoBannedPhrases(
    'src/locales/en/common.ts',
    JSON.stringify(EN_COMMON_DICTIONARY)
  );

  // 14b. Organize PDF SSR component checks (idle workspace, populated grid, 0-kept error, thumbnail fallback notices)
  {
    const organizeToolDef = getToolBySlug('organize-pdf')!;
    const idleOrgHtml = renderToStaticMarkup(
      <LocaleProvider>
        <MemoryRouter>
          <OrganizerWorkspace
            tool={organizeToolDef}
            validationRule={{
              allowedExtensions: ['.pdf'],
              allowedMimeTypes: ['application/pdf'],
              maxFileSizeBytes: PROCESSING_LIMITS.maxFileSizeBytes,
              maxFilesCount: 1,
              allowMultiple: false,
            }}
          />
        </MemoryRouter>
      </LocaleProvider>
    );
    assert.ok(idleOrgHtml.includes('Select or drag PDF files here'));
    assertNoBannedPhrases('SSR output (OrganizerWorkspace idle)', idleOrgHtml);

    let sampleState = createInitialOrganizeState(3);
    sampleState = organizeReducer(sampleState, {
      type: 'ROTATE_PAGE',
      sourcePageIndex: 1,
      step: 90,
    });
    sampleState = organizeReducer(sampleState, {
      type: 'TOGGLE_SELECT_PAGE',
      sourcePageIndex: 0,
    });
    sampleState = organizeReducer(sampleState, {
      type: 'TOGGLE_DELETE_PAGE',
      sourcePageIndex: 2,
    });

    const populatedGridHtml = renderToStaticMarkup(
      <LocaleProvider>
        <OrganizeGridSection
          state={sampleState}
          thumbnails={{}}
          noticeMode="lazy-large"
          isLibraryLoading={false}
          isRunning={false}
          onDispatch={() => {}}
          onRun={() => {}}
        />
      </LocaleProvider>
    );
    assert.ok(populatedGridHtml.includes('aria-label="Move page 2 earlier"'));
    assert.ok(populatedGridHtml.includes('aria-label="Move page 2 later"'));
    assert.ok(
      populatedGridHtml.includes('aria-label="Rotate page 2 left 90 degrees"')
    );
    assert.ok(
      populatedGridHtml.includes('aria-label="Rotate page 2 right 90 degrees"')
    );
    assert.ok(populatedGridHtml.includes('aria-label="Remove page 2"'));
    assert.ok(populatedGridHtml.includes('aria-label="Restore page 3"'));
    assert.ok(populatedGridHtml.includes('aria-label="Select page 1"'));
    assert.ok(populatedGridHtml.includes('+90°'));
    assert.ok(populatedGridHtml.includes(EN_COMMON_DICTIONARY.workspace.organize.largeDocNotice));
    assertNoBannedPhrases('SSR output (OrganizeGridSection populated)', populatedGridHtml);

    let zeroKeptState = createInitialOrganizeState(2);
    zeroKeptState = organizeReducer(zeroKeptState, {type: 'SELECT_ALL_ACTIVE'});
    zeroKeptState = organizeReducer(zeroKeptState, {type: 'DELETE_SELECTED'});
    const zeroKeptGridHtml = renderToStaticMarkup(
      <LocaleProvider>
        <OrganizeGridSection
          state={zeroKeptState}
          thumbnails={{}}
          noticeMode="hard-cap"
          isLibraryLoading={false}
          isRunning={false}
          onDispatch={() => {}}
          onRun={() => {}}
        />
      </LocaleProvider>
    );
    assert.ok(
      zeroKeptGridHtml.includes(
        EN_COMMON_DICTIONARY.workspace.organize.emptyResultError
      )
    );
    assert.ok(
      zeroKeptGridHtml.includes(
        EN_COMMON_DICTIONARY.workspace.organize.hardCapNotice
      )
    );
    assert.ok(/<button[^>]*disabled[^>]*>[\s\S]*?Save Organized PDF/.test(zeroKeptGridHtml));
    assertNoBannedPhrases('SSR output (OrganizeGridSection zero-kept)', zeroKeptGridHtml);

    const libFailedHtml = renderToStaticMarkup(
      <LocaleProvider>
        <OrganizeGridSection
          state={createInitialOrganizeState(1)}
          thumbnails={{}}
          noticeMode="load-failed"
          isLibraryLoading={false}
          isRunning={false}
          onDispatch={() => {}}
          onRun={() => {}}
        />
      </LocaleProvider>
    );
    assert.ok(
      libFailedHtml.includes(
        EN_COMMON_DICTIONARY.workspace.organize.libraryFailedNotice
      )
    );
    assertNoBannedPhrases('SSR output (OrganizeGridSection load-failed)', libFailedHtml);

    const thumbErrorHtml = renderToStaticMarkup(
      <LocaleProvider>
        <OrganizeGridSection
          state={createInitialOrganizeState(1)}
          thumbnails={{1: {status: 'error'}}}
          noticeMode="none"
          isLibraryLoading={false}
          isRunning={false}
          onDispatch={() => {}}
          onRun={() => {}}
        />
      </LocaleProvider>
    );
    assert.ok(thumbErrorHtml.includes('Page 1'));
    assert.equal(thumbErrorHtml.includes('<img '), false);
    assert.equal(thumbErrorHtml.toLowerCase().includes('exception'), false);
    assertNoBannedPhrases('SSR output (OrganizeGridSection thumb-error)', thumbErrorHtml);

    assert.ok(
      thumbErrorHtml.includes(
        EN_COMMON_DICTIONARY.workspace.organize.previewUnavailableLabel
      )
    );
    assert.ok(
      thumbErrorHtml.includes('Page 1: Preview unavailable'),
      'failed thumbnail placeholder needs an accessible page-specific label'
    );
    assert.ok(thumbErrorHtml.includes('role="status"'));
    assertNoBannedPhrases('SSR output (OrganizeGridSection preview-failed)', thumbErrorHtml);
  }

  // 14c. Compress PDF SSR & banned-phrase checks (COMPRESS_COPY, rich content, CompressWorkspace, ResultPanel smaller & notSmaller)
  {
    assertNoBannedPhrases('COMPRESS_COPY', JSON.stringify(COMPRESS_COPY));
    const compressRich = getToolRichContent('compress-pdf');
    assert.ok(compressRich, 'Expected compress-pdf rich content');
    assertNoBannedPhrases('toolPageContent(compress-pdf)', JSON.stringify(compressRich));
    assert.ok(
      compressRich.limitations.includes(EN_COMMON_DICTIONARY.processing.visualVerificationAdvice)
    );

    const compressToolDef = getToolBySlug('compress-pdf')!;
    const idleCompressHtml = renderToStaticMarkup(
      <LocaleProvider>
        <MemoryRouter>
          <CompressWorkspace
            tool={compressToolDef}
            validationRule={{
              allowedExtensions: ['.pdf'],
              allowedMimeTypes: ['application/pdf'],
              maxFileSizeBytes: PROCESSING_LIMITS.maxFileSizeBytes,
              maxFilesCount: 1,
              allowMultiple: false,
            }}
          />
        </MemoryRouter>
      </LocaleProvider>
    );
    assert.ok(idleCompressHtml.includes('Select or drag PDF files here'));
    assertNoBannedPhrases('SSR output (CompressWorkspace idle)', idleCompressHtml);

    const smallerResultHtml = renderToStaticMarkup(
      <LocaleProvider>
        <ResultPanel
          result={{
            outputs: [
              {
                name: 'sample-compressed.pdf',
                mimeType: 'application/pdf',
                bytes: new Uint8Array(500),
                size: 500,
              },
            ],
            notSmaller: false,
            warnings: [
              'Pages were converted into flat JPEG images: selectable text, search, hyperlinks, bookmarks, and form fields were removed in the output PDF.',
            ],
            stats: {
              durationMs: 120,
              inputFileCount: 1,
              inputTotalBytes: 1000,
              outputFileCount: 1,
              outputTotalBytes: 500,
              pageCount: 2,
              compressionMode: 'pages-as-images',
              notSmaller: false,
              rasterizedTextRemoved: true,
            },
          }}
          onDiscard={() => {}}
        />
      </LocaleProvider>
    );
    assert.ok(smallerResultHtml.includes(COMPRESS_COPY.resultHeading));
    assert.ok(smallerResultHtml.includes(COMPRESS_COPY.mode3ResultWarningTitle));
    assert.ok(smallerResultHtml.includes('-500 B (50%)'));
    assertNoBannedPhrases('SSR output (ResultPanel compress smaller)', smallerResultHtml);

    const notSmallerHtml = renderToStaticMarkup(
      <LocaleProvider>
        <ResultPanel
          result={{
            outputs: [],
            notSmaller: true,
            warnings: [],
            stats: {
              durationMs: 80,
              inputFileCount: 1,
              inputTotalBytes: 1000,
              outputFileCount: 0,
              outputTotalBytes: 1050,
              pageCount: 1,
              compressionMode: 'structure',
              notSmaller: true,
            },
          }}
          onDiscard={() => {}}
          onTryStrongerMode={() => {}}
          tryStrongerModeLabel={COMPRESS_COPY.tryStrongerImagesButton}
          onDownloadLargerAnyway={() => {}}
        />
      </LocaleProvider>
    );
    assert.ok(notSmallerHtml.includes(COMPRESS_COPY.notSmallerHeading));
    assert.ok(notSmallerHtml.includes(COMPRESS_COPY.tryStrongerImagesButton));
    assert.ok(notSmallerHtml.includes(COMPRESS_COPY.downloadAnywayButton));
    assert.equal(
      notSmallerHtml.includes(EN_COMMON_DICTIONARY.processing.noOutputsNotice),
      false
    );
    assertNoBannedPhrases('SSR output (ResultPanel notSmaller)', notSmallerHtml);
  }

  const availableTools = getAllTools().filter((tool) => tool.status === 'available');
  const availableToolSlugs = availableTools.map((tool) => tool.slug);

  const pageSnapshots: Array<{name: string; html: string}> = [
    {name: 'HomePage', html: homeMarkup},
    {name: 'ToolsPage', html: renderPage(<ToolsPage />, '/tools')},
    ...[
      ...new Set([...availableToolSlugs, 'compress-pdf', 'protect-pdf', 'unlock-pdf']),
    ].map((slug) => ({
      name: `ToolLandingPage(${slug})`,
      html: renderToStaticMarkup(
        <LocaleProvider>
          <ToastProvider>
            <MemoryRouter initialEntries={[`/${slug}`]}>
              <Routes>
                <Route path="/:slug" element={<ToolLandingPage />} />
              </Routes>
            </MemoryRouter>
          </ToastProvider>
        </LocaleProvider>
      ),
    })),
    {name: 'AboutPage', html: renderPage(<AboutPage />, '/about')},
    {name: 'ContactPage', html: renderPage(<ContactPage />, '/contact')},
    {name: 'PrivacyPage', html: renderPage(<PrivacyPage />, '/privacy-policy')},
    {name: 'TermsPage', html: renderPage(<TermsPage />, '/terms')},
    {name: 'NotFoundPage', html: renderPage(<NotFoundPage />, '/404')},
    {name: 'DesignSystemPage', html: renderPage(<DesignSystemPage />, '/design-system')},
    {name: 'DevPipelinePage', html: renderPage(<DevPipelinePage />, '/dev/pipeline')},
  ];

  for (const snapshot of pageSnapshots) {
    assertNoBannedPhrases(`SSR output (${snapshot.name})`, snapshot.html);
  }

  // Registry-wide SSR contract for EVERY available tool: one H1, full rich
  // sections, >=3 accordion questions, unique SEO metadata, and >=1500 visible chars.
  const renderedTitles: string[] = [];
  const renderedDescriptions: string[] = [];
  for (const tool of availableTools) {
    const rich = getToolRichContent(tool.id);
    assert.ok(rich, `${tool.slug} must define rich tool content`);
    assert.ok(
      rich.limitations.includes(EN_COMMON_DICTIONARY.processing.visualVerificationAdvice),
      `${tool.slug} rich limitations missing visualVerificationAdvice`
    );
    assert.ok(rich.faqs.length >= 3, `${tool.slug} must define at least 3 FAQs`);

    const faqStructuredData = buildFaqPageStructuredData(rich.faqs);
    assert.ok(faqStructuredData, `${tool.slug} must generate FAQPage JSON-LD`);
    const faqQuestions = faqStructuredData.mainEntity as Array<{
      name: string;
      acceptedAnswer: {text: string};
    }>;
    assert.deepEqual(
      faqQuestions.map((question) => question.name),
      rich.faqs.map((faq) => faq.title),
      `${tool.slug} FAQPage questions must come from the rendered accordion data`
    );

    const snapshot = pageSnapshots.find(
      (s) => s.name === `ToolLandingPage(${tool.slug})`
    )!;
    const html = snapshot.html;
    assert.equal(
      (html.match(/<h1\b/gi) ?? []).length,
      1,
      `${tool.slug} must render exactly one H1`
    );
    assert.equal(
      html.includes(EN_COMMON_DICTIONARY.toolLanding.foundationNoticeTitle),
      false,
      `${tool.slug} should not render planned notice`
    );
    assert.ok(html.includes('About ' + tool.name), `${tool.slug} missing overview section`);
    assert.ok(html.includes('How to use ' + tool.name), `${tool.slug} missing steps section`);
    assert.ok(html.includes('Browser Limits'), `${tool.slug} missing limitations section`);
    assert.ok(html.includes('25.0 MB'), `${tool.slug} missing dynamic limit text`);
    assert.ok(
      html.includes(EN_COMMON_DICTIONARY.processing.visualVerificationAdvice),
      `${tool.slug} missing visual advice limitation`
    );

    const faqButtonCount = (html.match(/<button[^>]*aria-expanded=/gi) ?? []).length;
    assert.ok(
      faqButtonCount >= 3,
      `${tool.slug} rendered only ${faqButtonCount} FAQ questions`
    );
    for (const faq of rich.faqs) {
      assert.ok(html.includes(faq.title), `${tool.slug} missing FAQ title "${faq.title}"`);
    }

    const visibleTextLength = visibleTextFromHtml(html).length;
    assert.ok(
      visibleTextLength >= 1500,
      `${tool.slug} visible SSR text was only ${visibleTextLength} characters`
    );

    const title = extractSeoTitle(html);
    const description = extractMetaDescription(html);
    assert.equal(title, tool.seoTitle, `${tool.slug} title mismatch`);
    assert.equal(description, tool.seoDescription, `${tool.slug} meta description mismatch`);
    renderedTitles.push(title);
    renderedDescriptions.push(description);
  }
  assert.equal(
    new Set(renderedTitles).size,
    renderedTitles.length,
    'available tool titles must be unique'
  );
  assert.equal(
    new Set(renderedDescriptions).size,
    renderedDescriptions.length,
    'available tool meta descriptions must be unique'
  );
  for (const plannedSlug of ['protect-pdf', 'unlock-pdf']) {
    const plannedSnapshot = pageSnapshots.find(
      (s) => s.name === `ToolLandingPage(${plannedSlug})`
    )!;
    assert.ok(
      plannedSnapshot.html.includes(EN_COMMON_DICTIONARY.toolLanding.foundationNoticeTitle),
      `${plannedSlug} must show planned notice`
    );
  }
  assert.ok(homeMarkup.includes('Planned tools for password protection'));
  assert.ok(pageSnapshots.find((s) => s.name === 'ToolsPage')!.html.includes('Planned:'));

  // 15. ToolsPage SSR & Footer checks
  const toolsQueryMarkup = renderPage(<ToolsPage />, '/tools?q=combine');
  assert.ok(toolsQueryMarkup.includes('Merge PDF'));
  const footerMarkup = renderToStaticMarkup(
    <LocaleProvider>
      <MemoryRouter>
        <Footer />
      </MemoryRouter>
    </LocaleProvider>
  );
  assert.ok(footerMarkup.includes('English'));
  assert.equal(footerMarkup.includes('aria-haspopup="listbox"'), false);

  // Confirm FileDropzone validation helper works cleanly
  const validPdf = new File(['%PDF-1.4'], 'report.pdf', {type: 'application/pdf'});
  const invalidExe = new File(['mz'], 'bad.exe', {type: 'application/x-msdownload'});
  const validation = validateSelectedFiles([validPdf, invalidExe], {
    allowedExtensions: ['.pdf'],
    allowedMimeTypes: ['application/pdf'],
    maxFileSizeBytes: PRODUCTION_TOOL_LIMITS.maxFileSizeBytes,
    maxFilesCount: 5,
    allowMultiple: true,
  });
  assert.equal(validation.acceptedFiles.length, 1);
  assert.equal(validation.errors[0].code, 'INVALID_EXTENSION');

  // 15b. Queue-time rejection for test.txt and fake.pdf across all available tools.
  {
    const invalidTextBytes = new TextEncoder().encode('This is not a PDF.');
    const expectedExtensionMessage =
      '"test.txt" has an unsupported file extension. Allowed: .pdf.';
    const expectedHeaderMessage = EN_COMMON_DICTIONARY.processingErrors.notAPdf;
    const enginesByToolId: Record<string, PdfEngine> = {
      'merge-pdf': pdfMergeEngine,
      'split-pdf': pdfSplitEngine,
      'extract-pages': pdfExtractEngine,
      'remove-pages': pdfRemoveEngine,
      'organize-pdf': pdfOrganizeEngine,
      'compress-pdf': pdfCompressEngine,
    };

    for (const tool of availableTools) {
      const rule = {
        allowedExtensions: tool.supportedInputFormats,
        allowedMimeTypes: tool.supportedInputMimeTypes,
        maxFileSizeBytes: tool.maxFileSizeBytes,
        maxFilesCount: tool.maxFilesCount,
        allowMultiple: tool.allowMultipleFiles,
      };
      const textFile = new File([invalidTextBytes], 'test.txt', {type: 'text/plain'});
      const fakePdf = new File([invalidTextBytes], 'fake.pdf', {
        type: 'application/pdf',
      });

      const textResult = await validateSelectedFilesWithPdfSignature(
        [textFile],
        rule
      );
      assert.equal(textResult.acceptedFiles.length, 0, `${tool.slug} accepted test.txt`);
      assert.equal(textResult.errors[0]?.code, 'INVALID_EXTENSION');
      assert.equal(textResult.errors[0]?.message, expectedExtensionMessage);

      const fakeResult = await validateSelectedFilesWithPdfSignature(
        [fakePdf],
        rule
      );
      assert.equal(fakeResult.acceptedFiles.length, 0, `${tool.slug} accepted fake.pdf`);
      assert.equal(fakeResult.errors[0]?.code, 'NOT_A_PDF');
      assert.equal(fakeResult.errors[0]?.message, expectedHeaderMessage);

      assert.equal(await sniffFileSignature(textFile), 'unknown');
      assert.equal(await sniffFileSignature(fakePdf), 'unknown');

      const makeEngineInput = (name: string) => ({
        name,
        mimeType: 'application/pdf',
        size: invalidTextBytes.byteLength,
        bytes: invalidTextBytes.slice().buffer as ArrayBuffer,
      });
      const firstInput = makeEngineInput('fake.pdf');
      const engineInputs =
        tool.id === 'merge-pdf'
          ? [firstInput, makeEngineInput('fake-2.pdf')]
          : [firstInput];
      const engineOptions: Record<string, unknown> =
        tool.id === 'organize-pdf'
          ? {operations: [{sourcePageIndex: 0, rotationDelta: 0}]}
          : tool.id === 'compress-pdf'
            ? {mode: 'structure', stripMetadata: true}
            : {};

      await assert.rejects(
        () =>
          enginesByToolId[tool.id].run(
            engineInputs,
            engineOptions,
            {onProgress: () => {}, signal: new AbortController().signal}
          ),
        (err: {code?: string; messageKey?: string; developerDetail?: string}) =>
          err.code === 'NOT_A_PDF' &&
          err.messageKey === 'notAPdf' &&
          String(err.developerDetail).includes('[reason:header]'),
        `${tool.slug} engine accepted the invalid bytes`
      );

      const dropzoneHtml = renderToStaticMarkup(
        <LocaleProvider>
          <FileDropzone toolName={tool.name} validationRule={rule} />
        </LocaleProvider>
      );
      assert.ok(dropzoneHtml.includes('accept=".pdf,application/pdf"'));
      assert.ok(dropzoneHtml.includes('.PDF'));
    }
  }

  // 16. FIX 4: SSR structural check for >= 44px touch-target utility classes
  const touchTargetHtml = renderToStaticMarkup(
    <LocaleProvider>
      <MemoryRouter>
        <Header />
        <Breadcrumbs items={[{label: 'Home', to: '/'}, {label: 'All PDF Tools', to: '/tools'}]} />
        <Switch checked={false} onCheckedChange={() => {}} label="Every page" />
        <Footer />
      </MemoryRouter>
    </LocaleProvider>
  );
  assert.ok(touchTargetHtml.includes('min-h-[44px]'));
  assert.ok(touchTargetHtml.includes('min-w-[44px]'));

  // 17. FIX 7: VITE_SITE_URL origin resolution & trailing-slash normalization
  {
    const devWarnings: string[] = [];
    assert.equal(
      resolveBaseOrigin({
        envSiteUrl: 'https://YOUR-PROJECT.vercel.app///',
        isDev: true,
        windowOrigin: 'http://localhost:3000',
        onWarn: (msg) => devWarnings.push(msg),
      }),
      'https://your-project.vercel.app'
    );
    assert.equal(devWarnings.length, 0);

    assert.equal(
      buildCanonicalUrl('/merge-pdf/', {
        envSiteUrl: 'https://YOUR-PROJECT.vercel.app/',
        isDev: false,
      }),
      'https://your-project.vercel.app/merge-pdf'
    );

    const customAlternates = buildHreflangAlternates('/split-pdf/', {
      envSiteUrl: 'https://YOUR-PROJECT.vercel.app/',
      isDev: false,
    });
    assert.ok(
      customAlternates.some((alt) => alt.href === 'https://your-project.vercel.app/split-pdf')
    );

    const customSitemap = generateSitemapEntries({
      envSiteUrl: 'https://YOUR-PROJECT.vercel.app/',
      isDev: false,
    });
    assert.ok(
      customSitemap.some((entry) => entry.loc === 'https://your-project.vercel.app/merge-pdf')
    );

    // Unset in dev warns and uses windowOrigin
    const unsetDevOrigin = resolveBaseOrigin({
      envSiteUrl: '',
      isDev: true,
      windowOrigin: 'http://localhost:3000',
      onWarn: (msg) => devWarnings.push(msg),
    });
    assert.equal(unsetDevOrigin, 'http://localhost:3000');
    assert.equal(devWarnings.length, 1);

    // Unset in non-dev does NOT warn
    const prodWarnings: string[] = [];
    const unsetProdOrigin = resolveBaseOrigin({
      envSiteUrl: '',
      isDev: false,
      windowOrigin: 'https://YOUR-PROJECT.vercel.app/',
      onWarn: (msg) => prodWarnings.push(msg),
    });
    assert.equal(unsetProdOrigin, 'https://your-project.vercel.app');
    assert.equal(prodWarnings.length, 0);

    // SSR fallback with no env and no windowOrigin returns empty origin (relative path)
    assert.equal(
      buildCanonicalUrl('/merge-pdf/', {
        envSiteUrl: '',
        isDev: false,
        windowOrigin: '',
      }),
      '/merge-pdf'
    );
  }

  console.log(
    'All Milestone 6A unit, real-PDF engine, compress modes/SSR, organize reducer/SSR, integrity/truncation, ZIP, limit, SEO origin, cancel & SSR render checks passed.'
  );
}

run();
