import {
  PDFArray,
  PDFBool,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  type PDFStream,
} from 'pdf-lib';
import {PROCESSING_LIMITS} from '../../../../config/processingLimits';
import {buildOutputFileName} from '../../../../services/file/downloadManager';
import {EN_COMMON_DICTIONARY} from '../../../../locales/en/common';
import type {CompressionMode} from '../../compress/compressHelpers';
import {
  readJpegDimensions,
  readJpegExifOrientation,
} from '../../utils/jpegInfo';
import {createProcessingError, mapPdfLibError} from '../errorTaxonomy';
import type {
  PdfEngine,
  PdfEngineContext,
  PdfEngineInputFile,
  ProcessingResult,
} from '../types';
import {
  assertExpectedPageCount,
  detectInteractiveFeatures,
  loadUnencryptedPdf,
  throwIfAborted,
  verifySavedPdfOutput,
} from './sharedPdfUtils';

const MAX_FORM_RECURSION_DEPTH = 16;

export interface ImageRecompressRequest {
  bytes: Uint8Array;
  sourceWidth: number;
  sourceHeight: number;
  maxDimension: number;
  quality: number;
  colorSpace: 'DeviceRGB' | 'DeviceGray';
}

export interface ImageRecompressResult {
  bytes: Uint8Array;
  width: number;
  height: number;
}

export interface ImageRecompressor {
  recompress(
    request: ImageRecompressRequest
  ): Promise<ImageRecompressResult | null>;
}

export type ImageRecompressorFactory = () => ImageRecompressor | null;

export type ImageEligibilityReason =
  | 'eligible'
  | 'not-raw-stream'
  | 'not-image'
  | 'has-smask'
  | 'has-mask'
  | 'custom-decode'
  | 'unsupported-filter'
  | 'unsupported-colorspace'
  | 'unsupported-bpc'
  | 'invalid-dimensions'
  | 'empty-stream';

export type ImageXObjectEligibility =
  | {
      eligible: true;
      width: number;
      height: number;
      colorSpace: 'DeviceRGB' | 'DeviceGray';
      rawBytes: Uint8Array;
    }
  | {
      eligible: false;
      reason: ImageEligibilityReason;
    };

export interface RasterizedPageInput {
  jpegBytes: Uint8Array | ArrayBuffer;
  widthPt: number;
  heightPt: number;
  downscaledByPixelCap?: boolean;
}

export interface CompressEngineDeps {
  imageRecompressorFactory?: ImageRecompressorFactory;
}

function resolveObj(doc: PDFDocument, value: unknown): unknown {
  if (value instanceof PDFRef) {
    return doc.context.lookup(value);
  }
  return value;
}

function detectJpegComponentCount(bytes: Uint8Array): number | null {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return null;
  }
  let offset = 2;
  while (offset + 3 < bytes.byteLength) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < bytes.byteLength && bytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= bytes.byteLength) {
      break;
    }
    const marker = bytes[offset];
    offset += 1;

    // Standalone markers (TEM, RST0..RST7, SOI, EOI)
    if (
      marker === 0x00 ||
      marker === 0x01 ||
      (marker >= 0xd0 && marker <= 0xd9)
    ) {
      continue;
    }

    if (offset + 1 >= bytes.byteLength) {
      break;
    }
    const segmentLength = (bytes[offset] << 8) | bytes[offset + 1];
    if (segmentLength < 2 || offset + segmentLength > bytes.byteLength) {
      break;
    }

    // SOF0..SOF3 capture frame component count Nf
    if (marker >= 0xc0 && marker <= 0xc3 && offset + 7 < bytes.byteLength) {
      return bytes[offset + 7];
    }

    offset += segmentLength;
  }
  return null;
}

/**
 * Inspects whether a PDF XObject stream is a safe baseline JPEG candidate for Mode 2
 * recompression (DCTDecode only, DeviceRGB/DeviceGray, 8 bpc, no SMask/Mask/Decode).
 */
export function inspectImageXObjectEligibility(
  obj: unknown,
  doc: PDFDocument
): ImageXObjectEligibility {
  if (!(obj instanceof PDFRawStream)) {
    return {eligible: false, reason: 'not-raw-stream'};
  }

  const dict = obj.dict;
  const subtype = resolveObj(doc, dict.get(PDFName.of('Subtype')));
  if (subtype !== PDFName.of('Image')) {
    return {eligible: false, reason: 'not-image'};
  }

  // Skip images carrying an /SMask alpha matte so transparency masks remain pixel-aligned.
  if (dict.has(PDFName.of('SMask'))) {
    return {eligible: false, reason: 'has-smask'};
  }

  if (
    dict.has(PDFName.of('Mask')) ||
    resolveObj(doc, dict.get(PDFName.of('ImageMask'))) === PDFBool.True
  ) {
    return {eligible: false, reason: 'has-mask'};
  }

  if (dict.has(PDFName.of('Decode'))) {
    return {eligible: false, reason: 'custom-decode'};
  }

  const filterRaw = resolveObj(doc, dict.get(PDFName.of('Filter')));
  let isDctOnly = false;
  if (filterRaw === PDFName.of('DCTDecode')) {
    isDctOnly = true;
  } else if (filterRaw instanceof PDFArray && filterRaw.size() === 1) {
    const firstFilter = resolveObj(doc, filterRaw.get(0));
    isDctOnly = firstFilter === PDFName.of('DCTDecode');
  }
  if (!isDctOnly) {
    return {eligible: false, reason: 'unsupported-filter'};
  }

  const csRaw = resolveObj(doc, dict.get(PDFName.of('ColorSpace')));
  let resolvedCsName: unknown = csRaw;
  if (csRaw instanceof PDFArray && csRaw.size() === 1) {
    resolvedCsName = resolveObj(doc, csRaw.get(0));
  }
  let colorSpace: 'DeviceRGB' | 'DeviceGray' | null = null;
  if (resolvedCsName === PDFName.of('DeviceRGB')) {
    colorSpace = 'DeviceRGB';
  } else if (resolvedCsName === PDFName.of('DeviceGray')) {
    colorSpace = 'DeviceGray';
  }
  if (!colorSpace) {
    return {eligible: false, reason: 'unsupported-colorspace'};
  }

  const bpcRaw = resolveObj(doc, dict.get(PDFName.of('BitsPerComponent')));
  if (bpcRaw !== undefined) {
    if (!(bpcRaw instanceof PDFNumber) || bpcRaw.asNumber() !== 8) {
      return {eligible: false, reason: 'unsupported-bpc'};
    }
  }

  const widthRaw = resolveObj(doc, dict.get(PDFName.of('Width')));
  const heightRaw = resolveObj(doc, dict.get(PDFName.of('Height')));
  if (
    !(widthRaw instanceof PDFNumber) ||
    !(heightRaw instanceof PDFNumber) ||
    !Number.isInteger(widthRaw.asNumber()) ||
    !Number.isInteger(heightRaw.asNumber()) ||
    widthRaw.asNumber() < 1 ||
    heightRaw.asNumber() < 1
  ) {
    return {eligible: false, reason: 'invalid-dimensions'};
  }

  const rawBytes = obj.getContents();
  if (!rawBytes || rawBytes.byteLength === 0) {
    return {eligible: false, reason: 'empty-stream'};
  }

  return {
    eligible: true,
    width: widthRaw.asNumber(),
    height: heightRaw.asNumber(),
    colorSpace,
    rawBytes,
  };
}

/**
 * Strips document trailer /Info fields and catalog XMP /Metadata.
 */
export function stripPdfMetadata(doc: PDFDocument): boolean {
  let changed = false;
  if (doc.context.trailerInfo.Info !== undefined) {
    delete doc.context.trailerInfo.Info;
    changed = true;
  }
  const metadataKey = PDFName.of('Metadata');
  if (doc.catalog.has(metadataKey)) {
    doc.catalog.delete(metadataKey);
    changed = true;
  }
  return changed;
}

/**
 * Collects /Resources dictionaries from a page node and any inherited /Parent /Pages nodes.
 */
export function collectPageResourcesList(
  pageNode: PDFDict,
  doc: PDFDocument
): PDFDict[] {
  const result: PDFDict[] = [];
  const visited = new Set<PDFDict>();
  const resourcesKey = PDFName.of('Resources');
  const parentKey = PDFName.of('Parent');

  let current: PDFDict | undefined = pageNode;
  while (current && !visited.has(current)) {
    visited.add(current);
    const resObj = resolveObj(doc, current.get(resourcesKey));
    if (resObj instanceof PDFDict) {
      result.push(resObj);
    }
    const nextParent = resolveObj(doc, current.get(parentKey));
    current = nextParent instanceof PDFDict ? nextParent : undefined;
  }

  return result;
}

/**
 * Ground-truth check against the encoded JPEG SOF dimensions: allow identical
 * size or an aspect-ratio-preserving downscale, but reject swapped/inconsistent
 * dimensions produced by orientation-aware decoding.
 */
function isAspectPreservingDownscaleOrSame(
  source: {width: number; height: number},
  width: number,
  height: number
): boolean {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1
  ) {
    return false;
  }
  if (width === source.width && height === source.height) {
    return true;
  }
  if (width > source.width || height > source.height) {
    return false;
  }
  const scaleW = width / source.width;
  const scaleH = height / source.height;
  const tolerance = Math.max(
    0.01,
    1 / Math.min(source.width, source.height)
  );
  return Math.abs(scaleW - scaleH) <= tolerance;
}

export function defaultOffscreenImageRecompressorFactory(): ImageRecompressor | null {
  if (
    typeof createImageBitmap !== 'function' ||
    typeof OffscreenCanvas === 'undefined' ||
    typeof OffscreenCanvas.prototype.convertToBlob !== 'function'
  ) {
    return null;
  }

  return {
    async recompress(req: ImageRecompressRequest) {
      // Safest default: never decode/re-encode an image with EXIF Orientation != 1.
      // PDF viewers ignore EXIF Orientation, so browsers that auto-rotate on decode
      // would change how the image appears inside the PDF.
      const sourceOrientation = readJpegExifOrientation(req.bytes);
      if (sourceOrientation !== null && sourceOrientation !== 1) {
        return null;
      }
      const sourceDimensions = readJpegDimensions(req.bytes);
      const byteCopy = new Uint8Array(req.bytes.byteLength);
      byteCopy.set(req.bytes);
      const sourceBlob = new Blob([byteCopy.buffer], {type: 'image/jpeg'});
      // Ask the browser not to apply EXIF orientation during decode.
      // colorSpaceConversion is intentionally left at its browser default.
      // Browser support for imageOrientation: 'none' is not assumed here; the
      // engine's ground-truth SOF dimension check is the backstop.
      const bitmap = await createImageBitmap(sourceBlob, {
        imageOrientation: 'none',
      });
      const canvas = new OffscreenCanvas(1, 1);

      try {
        const srcW = Math.max(1, bitmap.width || req.sourceWidth);
        const srcH = Math.max(1, bitmap.height || req.sourceHeight);
        if (
          sourceDimensions &&
          (srcW !== sourceDimensions.width || srcH !== sourceDimensions.height)
        ) {
          return null;
        }
        const largestDim = Math.max(srcW, srcH);
        const scale =
          largestDim > req.maxDimension ? req.maxDimension / largestDim : 1;
        const targetW = Math.max(1, Math.round(srcW * scale));
        const targetH = Math.max(1, Math.round(srcH * scale));

        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          return null;
        }
        ctx.drawImage(bitmap, 0, 0, targetW, targetH);

        const outBlob = await canvas.convertToBlob({
          type: 'image/jpeg',
          quality: req.quality,
        });
        const outBuffer = await outBlob.arrayBuffer();
        return {
          bytes: new Uint8Array(outBuffer),
          width: targetW,
          height: targetH,
        };
      } finally {
        bitmap.close();
        canvas.width = 0;
        canvas.height = 0;
      }
    },
  };
}

interface DiscoveredImageTarget {
  identity: PDFRef | PDFStream;
  ref?: PDFRef;
  parentDict: PDFDict;
  keyName: PDFName;
  stream: PDFStream;
}

function collectImageTargetsInDocument(
  doc: PDFDocument,
  signal: AbortSignal
): {
  targets: DiscoveredImageTarget[];
} {
  const pages = doc.getPages();
  const visitedResourceDicts = new Set<PDFDict>();
  const seenImageIdentities = new Set<PDFRef | PDFStream>();
  const targets: DiscoveredImageTarget[] = [];

  const xObjectKey = PDFName.of('XObject');
  const resourcesKey = PDFName.of('Resources');
  const subtypeKey = PDFName.of('Subtype');
  const formName = PDFName.of('Form');
  const imageName = PDFName.of('Image');

  function visitResourcesDict(resDict: PDFDict, depth: number): void {
    throwIfAborted(signal);
    if (visitedResourceDicts.has(resDict) || depth > MAX_FORM_RECURSION_DEPTH) {
      return;
    }
    visitedResourceDicts.add(resDict);

    const xObjectDict = resolveObj(doc, resDict.get(xObjectKey));
    if (!(xObjectDict instanceof PDFDict)) {
      return;
    }

    for (const [keyName, rawEntry] of xObjectDict.entries()) {
      throwIfAborted(signal);
      const ref = rawEntry instanceof PDFRef ? rawEntry : undefined;
      const resolved = resolveObj(doc, rawEntry);

      if (!resolved || typeof (resolved as PDFStream).dict === 'undefined') {
        continue;
      }

      const streamObj = resolved as PDFStream;
      const subtype = resolveObj(doc, streamObj.dict.get(subtypeKey));

      if (subtype === formName) {
        const formResources = resolveObj(doc, streamObj.dict.get(resourcesKey));
        if (formResources instanceof PDFDict) {
          visitResourcesDict(formResources, depth + 1);
        }
        continue;
      }

      if (subtype === imageName) {
        const identity = ref ?? streamObj;
        if (!seenImageIdentities.has(identity)) {
          seenImageIdentities.add(identity);
          targets.push({
            identity,
            ref,
            parentDict: xObjectDict,
            keyName,
            stream: streamObj,
          });
        }
      }
    }
  }

  for (let i = 0; i < pages.length; i += 1) {
    if (i % 25 === 0) {
      throwIfAborted(signal);
    }
    const resourceDicts = collectPageResourcesList(pages[i].node, doc);
    for (const resDict of resourceDicts) {
      visitResourcesDict(resDict, 0);
    }
  }

  return {targets};
}

function validateAndParseOptions(options: Record<string, unknown>): {
  mode: CompressionMode;
  stripMetadata: boolean;
  imageQuality: number;
  maxImageDimension: number;
  allowLargerOutput: boolean;
  rasterizedPages?: Array<{
    jpegBytes: Uint8Array;
    widthPt: number;
    heightPt: number;
    downscaledByPixelCap: boolean;
  }>;
} {
  const mode = options.mode;
  if (
    mode !== 'structure' &&
    mode !== 'images' &&
    mode !== 'pages-as-images'
  ) {
    throw createProcessingError(
      'INVALID_OPTIONS',
      `Invalid compression mode "${String(mode)}".`
    );
  }

  if (
    options.stripMetadata !== undefined &&
    typeof options.stripMetadata !== 'boolean'
  ) {
    throw createProcessingError(
      'INVALID_OPTIONS',
      'stripMetadata option must be a boolean.'
    );
  }
  const stripMetadata =
    options.stripMetadata !== undefined ? options.stripMetadata : true;

  if (
    options.allowLargerOutput !== undefined &&
    typeof options.allowLargerOutput !== 'boolean'
  ) {
    throw createProcessingError(
      'INVALID_OPTIONS',
      'allowLargerOutput option must be a boolean.'
    );
  }
  const allowLargerOutput = Boolean(options.allowLargerOutput);

  const imageQuality =
    options.imageQuality !== undefined ? options.imageQuality : 0.72;
  if (
    typeof imageQuality !== 'number' ||
    !Number.isFinite(imageQuality) ||
    imageQuality < PROCESSING_LIMITS.compressImageQualityMin ||
    imageQuality > PROCESSING_LIMITS.compressImageQualityMax
  ) {
    throw createProcessingError(
      'INVALID_OPTIONS',
      `imageQuality (${String(imageQuality)}) must be between ${PROCESSING_LIMITS.compressImageQualityMin} and ${PROCESSING_LIMITS.compressImageQualityMax}.`
    );
  }

  const maxImageDimension =
    options.maxImageDimension !== undefined ? options.maxImageDimension : 1500;
  if (
    typeof maxImageDimension !== 'number' ||
    !Number.isInteger(maxImageDimension) ||
    maxImageDimension < PROCESSING_LIMITS.compressMaxImageDimensionMin ||
    maxImageDimension > PROCESSING_LIMITS.compressMaxImageDimensionMax
  ) {
    throw createProcessingError(
      'INVALID_OPTIONS',
      `maxImageDimension (${String(maxImageDimension)}) must be an integer between ${PROCESSING_LIMITS.compressMaxImageDimensionMin} and ${PROCESSING_LIMITS.compressMaxImageDimensionMax}.`
    );
  }

  let rasterizedPages:
    | Array<{
        jpegBytes: Uint8Array;
        widthPt: number;
        heightPt: number;
        downscaledByPixelCap: boolean;
      }>
    | undefined;

  if (mode === 'pages-as-images') {
    const rawPages = options.rasterizedPages;
    if (
      !Array.isArray(rawPages) ||
      rawPages.length === 0 ||
      rawPages.length > PROCESSING_LIMITS.compressMode3MaxPages
    ) {
      throw createProcessingError(
        'INVALID_OPTIONS',
        `Mode 3 requires 1..${PROCESSING_LIMITS.compressMode3MaxPages} rasterizedPages.`
      );
    }

    rasterizedPages = rawPages.map((entry, idx) => {
      if (!entry || typeof entry !== 'object') {
        throw createProcessingError(
          'INVALID_OPTIONS',
          `Invalid rasterizedPages[${idx}] entry.`
        );
      }
      const candidate = entry as RasterizedPageInput;
      const bytes =
        candidate.jpegBytes instanceof Uint8Array
          ? candidate.jpegBytes
          : candidate.jpegBytes instanceof ArrayBuffer
            ? new Uint8Array(candidate.jpegBytes)
            : null;
      if (
        !bytes ||
        bytes.byteLength < 4 ||
        bytes[0] !== 0xff ||
        bytes[1] !== 0xd8
      ) {
        throw createProcessingError(
          'INVALID_OPTIONS',
          `rasterizedPages[${idx}] must contain valid JPEG bytes.`
        );
      }
      if (
        typeof candidate.widthPt !== 'number' ||
        !Number.isFinite(candidate.widthPt) ||
        candidate.widthPt <= 0 ||
        typeof candidate.heightPt !== 'number' ||
        !Number.isFinite(candidate.heightPt) ||
        candidate.heightPt <= 0
      ) {
        throw createProcessingError(
          'INVALID_OPTIONS',
          `rasterizedPages[${idx}] dimensions must be positive finite numbers.`
        );
      }
      return {
        jpegBytes: bytes,
        widthPt: candidate.widthPt,
        heightPt: candidate.heightPt,
        downscaledByPixelCap: Boolean(candidate.downscaledByPixelCap),
      };
    });
  }

  return {
    mode,
    stripMetadata,
    imageQuality,
    maxImageDimension,
    allowLargerOutput,
    rasterizedPages,
  };
}

export function createPdfCompressEngine(
  deps: CompressEngineDeps = {}
): PdfEngine {
  const getRecompressor =
    deps.imageRecompressorFactory ?? defaultOffscreenImageRecompressorFactory;

  return {
    id: 'pdf-compress',
    supportedToolIds: ['compress-pdf'],
    async run(
      input: PdfEngineInputFile[],
      options: Record<string, unknown>,
      ctx: PdfEngineContext
    ): Promise<ProcessingResult> {
      const startedAt = Date.now();
      throwIfAborted(ctx.signal);

      if (input.length !== 1) {
        throw createProcessingError(
          'INVALID_FILE',
          `pdf-compress requires exactly 1 input PDF; received ${input.length}.`
        );
      }

      const file = input[0];
      const parsedOptions = validateAndParseOptions(options);

      ctx.onProgress({
        mode: 'determinate',
        percent: 5,
        stageLabel: 'Validating PDF structure',
      });

      const {doc, pageCount, warnings} = await loadUnencryptedPdf(
        file,
        ctx.signal
      );

      const originalSizeBytes = file.bytes.byteLength;
      const interactiveFeaturesDetected =
        parsedOptions.mode === 'pages-as-images'
          ? false
          : detectInteractiveFeatures(doc);

      let outBytes: Uint8Array;
      let recompressedImagesCount = 0;
      let skippedImagesCount = 0;
      let appearanceSkippedCount = 0;
      let strippedMetadataApplied = false;

      if (parsedOptions.mode === 'structure') {
        ctx.onProgress({
          mode: 'determinate',
          percent: 35,
          stageLabel: 'Cleaning structure and object streams',
        });

        if (parsedOptions.stripMetadata) {
          strippedMetadataApplied = stripPdfMetadata(doc);
        }

        throwIfAborted(ctx.signal);
        assertExpectedPageCount(doc, pageCount, 'Compress PDF');

        ctx.onProgress({
          mode: 'determinate',
          percent: 75,
          stageLabel: 'Saving compressed PDF',
        });

        try {
          outBytes = await doc.save({useObjectStreams: true});
        } catch (err) {
          throw mapPdfLibError(err);
        }
      } else if (parsedOptions.mode === 'images') {
        const recompressor = getRecompressor();
        if (!recompressor) {
          throw createProcessingError(
            'FEATURE_UNSUPPORTED',
            'OffscreenCanvas / createImageBitmap JPEG recompression is unavailable in this environment.'
          );
        }

        ctx.onProgress({
          mode: 'determinate',
          percent: 15,
          stageLabel: 'Scanning embedded JPEG images',
        });

        const {targets} = collectImageTargetsInDocument(doc, ctx.signal);
        const totalTargets = targets.length;

        for (let i = 0; i < totalTargets; i += 1) {
          throwIfAborted(ctx.signal);
          const target = targets[i];

          ctx.onProgress({
            mode: 'determinate',
            percent: 20 + Math.round(((i + 1) / Math.max(1, totalTargets)) * 55),
            stageLabel: `Recompressing image ${i + 1} of ${totalTargets}`,
          });

          const eligibility = inspectImageXObjectEligibility(target.stream, doc);
          if (!eligibility.eligible) {
            skippedImagesCount += 1;
            appearanceSkippedCount += 1;
            continue;
          }

          // Safest policy: skip images with a non-default EXIF Orientation tag,
          // and skip images whose encoded SOF dimensions cannot be read. PDF
          // viewers ignore EXIF Orientation, so a browser that rotates on decode
          // would otherwise change the image inside the PDF.
          const sourceDimensions = readJpegDimensions(eligibility.rawBytes);
          const sourceOrientation = readJpegExifOrientation(
            eligibility.rawBytes
          );
          if (
            !sourceDimensions ||
            (sourceOrientation !== null && sourceOrientation !== 1)
          ) {
            skippedImagesCount += 1;
            appearanceSkippedCount += 1;
            continue;
          }

          let recompressed: ImageRecompressResult | null = null;
          try {
            recompressed = await recompressor.recompress({
              bytes: eligibility.rawBytes,
              sourceWidth: eligibility.width,
              sourceHeight: eligibility.height,
              maxDimension: parsedOptions.maxImageDimension,
              quality: parsedOptions.imageQuality,
              colorSpace: eligibility.colorSpace,
            });
          } catch (err) {
            throwIfAborted(ctx.signal);
            skippedImagesCount += 1;
            warnings.push(
              `Skipped image #${i + 1} because recompression failed: ${
                err instanceof Error ? err.message : String(err)
              }`
            );
            continue;
          }

          throwIfAborted(ctx.signal);
          if (!recompressed || recompressed.bytes.byteLength === 0) {
            skippedImagesCount += 1;
            appearanceSkippedCount += 1;
            continue;
          }

          // Ground-truth check: re-encoded dimensions must match the output JPEG
          // SOF and stay consistent with the original SOF dimensions (allowing an
          // aspect-ratio-preserving downscale, never a rotation). The re-encoded
          // JPEG must not carry an EXIF orientation that disagrees with its pixels.
          const reencodedDimensions = readJpegDimensions(recompressed.bytes);
          const reencodedOrientation = readJpegExifOrientation(
            recompressed.bytes
          );
          if (
            !reencodedDimensions ||
            reencodedDimensions.width !== recompressed.width ||
            reencodedDimensions.height !== recompressed.height ||
            !isAspectPreservingDownscaleOrSame(
              sourceDimensions,
              recompressed.width,
              recompressed.height
            ) ||
            (reencodedOrientation !== null && reencodedOrientation !== 1)
          ) {
            skippedImagesCount += 1;
            appearanceSkippedCount += 1;
            continue;
          }

          const savingsRatio =
            (eligibility.rawBytes.byteLength - recompressed.bytes.byteLength) /
            eligibility.rawBytes.byteLength;
          if (
            savingsRatio < PROCESSING_LIMITS.compressImageRecompressMinSavingsRatio
          ) {
            skippedImagesCount += 1;
            continue;
          }

          const componentCount = detectJpegComponentCount(recompressed.bytes);
          let nextColorSpace: 'DeviceRGB' | 'DeviceGray' | null =
            eligibility.colorSpace;
          if (componentCount === 3) {
            nextColorSpace = 'DeviceRGB';
          } else if (componentCount === 1) {
            nextColorSpace = 'DeviceGray';
          } else if (componentCount !== null) {
            nextColorSpace = null;
          }
          if (!nextColorSpace) {
            skippedImagesCount += 1;
            appearanceSkippedCount += 1;
            continue;
          }

          const nextDict = target.stream.dict.clone(doc.context);
          nextDict.set(PDFName.of('Type'), PDFName.of('XObject'));
          nextDict.set(PDFName.of('Subtype'), PDFName.of('Image'));
          nextDict.set(PDFName.of('Width'), PDFNumber.of(recompressed.width));
          nextDict.set(PDFName.of('Height'), PDFNumber.of(recompressed.height));
          nextDict.set(PDFName.of('ColorSpace'), PDFName.of(nextColorSpace));
          nextDict.set(PDFName.of('BitsPerComponent'), PDFNumber.of(8));
          nextDict.set(PDFName.of('Filter'), PDFName.of('DCTDecode'));
          nextDict.delete(PDFName.of('DecodeParms'));
          nextDict.set(
            PDFName.of('Length'),
            PDFNumber.of(recompressed.bytes.byteLength)
          );

          const replacementStream = PDFRawStream.of(
            nextDict,
            recompressed.bytes
          );
          if (target.ref) {
            doc.context.assign(target.ref, replacementStream);
          } else {
            target.parentDict.set(target.keyName, replacementStream);
          }

          recompressedImagesCount += 1;
        }

        if (appearanceSkippedCount > 0 && skippedImagesCount > 0) {
          warnings.push(
            EN_COMMON_DICTIONARY.processing.compressImagesLeftUnchangedNotice.replace(
              '{count}',
              String(skippedImagesCount)
            )
          );
        }

        if (parsedOptions.stripMetadata) {
          strippedMetadataApplied = stripPdfMetadata(doc);
        }

        throwIfAborted(ctx.signal);
        assertExpectedPageCount(doc, pageCount, 'Compress PDF (Images)');

        ctx.onProgress({
          mode: 'determinate',
          percent: 82,
          stageLabel: 'Saving compressed PDF',
        });

        try {
          outBytes = await doc.save({useObjectStreams: true});
        } catch (err) {
          throw mapPdfLibError(err);
        }
      } else {
        // Mode 3: Re-render pages as compressed JPEG images (text/links/forms flattened)
        const rasterPages = parsedOptions.rasterizedPages!;
        if (rasterPages.length !== pageCount) {
          throw createProcessingError(
            'INVALID_OPTIONS',
            `Mode 3 rasterizedPages count (${rasterPages.length}) does not match PDF page count (${pageCount}).`
          );
        }

        let outDoc: PDFDocument;
        try {
          outDoc = await PDFDocument.create();
          for (let i = 0; i < rasterPages.length; i += 1) {
            throwIfAborted(ctx.signal);
            const rPage = rasterPages[i];
            const embeddedJpg = await outDoc.embedJpg(rPage.jpegBytes);
            const addedPage = outDoc.addPage([rPage.widthPt, rPage.heightPt]);
            addedPage.drawImage(embeddedJpg, {
              x: 0,
              y: 0,
              width: rPage.widthPt,
              height: rPage.heightPt,
            });
            ctx.onProgress({
              mode: 'determinate',
              percent: 30 + Math.round(((i + 1) / rasterPages.length) * 50),
              stageLabel: `Assembling page ${i + 1} of ${rasterPages.length}`,
            });
          }
        } catch (err) {
          throw mapPdfLibError(err);
        }

        if (parsedOptions.stripMetadata) {
          strippedMetadataApplied = stripPdfMetadata(outDoc);
        } else {
          const title = doc.getTitle();
          if (title) {
            outDoc.setTitle(title);
          }
        }

        assertExpectedPageCount(outDoc, pageCount, 'Compress PDF (Rasterized)');
        ctx.onProgress({
          mode: 'determinate',
          percent: 88,
          stageLabel: 'Saving rasterized PDF',
        });

        try {
          outBytes = await outDoc.save({useObjectStreams: true});
        } catch (err) {
          throw mapPdfLibError(err);
        }
      }

      throwIfAborted(ctx.signal);
      ctx.onProgress({
        mode: 'determinate',
        percent: 94,
        stageLabel: 'Verifying output PDF',
      });

      await verifySavedPdfOutput(
        outBytes,
        pageCount,
        'Compress PDF',
        ctx.signal
      );

      const notSmaller = outBytes.byteLength >= originalSizeBytes;
      const shouldWithholdOutput =
        notSmaller && !parsedOptions.allowLargerOutput;

      if (parsedOptions.mode === 'pages-as-images') {
        warnings.push(
          'Pages were converted into flat JPEG images: selectable text, search, hyperlinks, bookmarks, and form fields were removed in the output PDF.'
        );
        if (
          parsedOptions.rasterizedPages?.some((page) => page.downscaledByPixelCap)
        ) {
          warnings.push(
            EN_COMMON_DICTIONARY.processing.compressMode3PixelCapNotice
          );
        }
      }

      ctx.onProgress({
        mode: 'determinate',
        percent: 100,
        stageLabel: 'Completed',
      });

      const outputName = buildOutputFileName(file.name, 'compressed', '.pdf');
      const outputs = shouldWithholdOutput
        ? []
        : [
            {
              name: outputName,
              mimeType: 'application/pdf',
              bytes: outBytes,
              size: outBytes.byteLength,
            },
          ];

      return {
        outputs,
        notSmaller,
        warnings,
        stats: {
          durationMs: Math.max(1, Date.now() - startedAt),
          inputFileCount: 1,
          inputTotalBytes: originalSizeBytes,
          outputFileCount: outputs.length,
          outputTotalBytes: outBytes.byteLength,
          pageCount,
          isEncrypted: false,
          interactiveFeaturesDetected,
          compressionMode: parsedOptions.mode,
          notSmaller,
          strippedMetadata: strippedMetadataApplied,
          recompressedImagesCount:
            parsedOptions.mode === 'images' ? recompressedImagesCount : undefined,
          skippedImagesCount:
            parsedOptions.mode === 'images' ? skippedImagesCount : undefined,
          rasterizedTextRemoved: parsedOptions.mode === 'pages-as-images',
        },
      };
    },
  };
}

export const pdfCompressEngine = createPdfCompressEngine();
