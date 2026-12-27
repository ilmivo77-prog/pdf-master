export interface JpegDimensions {
  width: number;
  height: number;
}

// Baseline, extended sequential, progressive, and lossless SOF markers.
// DHT (0xC4), JPG (0xC8), and DAC (0xCC) are not SOF markers.
const SOF_MARKERS = new Set([
  0xc0,
  0xc1,
  0xc2,
  0xc3,
  0xc5,
  0xc6,
  0xc7,
  0xc9,
  0xca,
  0xcb,
  0xcd,
  0xce,
  0xcf,
]);

const EXIF_HEADER = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00]; // "Exif\0\0"
const ORIENTATION_TAG = 0x0112;
const TYPE_SHORT = 3;
const TYPE_LONG = 4;

function nextMarker(
  bytes: Uint8Array,
  start: number
): {marker: number; payloadStart: number; nextOffset: number} | null {
  let offset = start;
  while (offset < bytes.length && bytes[offset] === 0xff) {
    offset += 1;
  }
  if (offset >= bytes.length) {
    return null;
  }
  const marker = bytes[offset];
  offset += 1;
  if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
    return {marker, payloadStart: offset, nextOffset: offset};
  }
  if (offset + 2 > bytes.length) {
    return null;
  }
  const segmentLength = (bytes[offset] << 8) | bytes[offset + 1];
  if (segmentLength < 2 || offset + segmentLength > bytes.length) {
    return null;
  }
  const payloadStart = offset + 2;
  return {
    marker,
    payloadStart,
    nextOffset: offset + segmentLength,
  };
}

/**
 * Reads encoded JPEG width/height from the SOF marker without decoding pixels.
 * PDF viewers use these encoded dimensions and ignore EXIF Orientation tags.
 * Returns null for truncated, malformed, or SOF-less input.
 */
export function readJpegDimensions(
  bytes: Uint8Array
): JpegDimensions | null {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return null;
  }
  try {
    let offset = 2;
    while (offset < bytes.byteLength) {
      const segment = nextMarker(bytes, offset);
      if (!segment) {
        return null;
      }
      const {marker, payloadStart, nextOffset} = segment;
      if (marker === 0xd9 || marker === 0xda) {
        return null;
      }
      if (SOF_MARKERS.has(marker)) {
        if (payloadStart + 5 > bytes.byteLength || nextOffset > bytes.byteLength) {
          return null;
        }
        // payload: 1 byte precision, 2 bytes height, 2 bytes width
        const height =
          (bytes[payloadStart + 1] << 8) | bytes[payloadStart + 2];
        const width =
          (bytes[payloadStart + 3] << 8) | bytes[payloadStart + 4];
        if (width < 1 || height < 1) {
          return null;
        }
        return {width, height};
      }
      if (nextOffset <= offset) {
        return null;
      }
      offset = nextOffset;
    }
    return null;
  } catch {
    return null;
  }
}

function readExifOrientationInApp1(
  bytes: Uint8Array,
  payloadStart: number,
  payloadEnd: number
): number | null {
  if (payloadEnd - payloadStart < EXIF_HEADER.length + 8) {
    return null;
  }
  for (let i = 0; i < EXIF_HEADER.length; i += 1) {
    if (bytes[payloadStart + i] !== EXIF_HEADER[i]) {
      return null;
    }
  }

  const tiffStart = payloadStart + EXIF_HEADER.length;
  const byteOrder0 = bytes[tiffStart];
  const byteOrder1 = bytes[tiffStart + 1];
  const littleEndian =
    byteOrder0 === 0x49 && byteOrder1 === 0x49
      ? true
      : byteOrder0 === 0x4d && byteOrder1 === 0x4d
        ? false
        : null;
  if (littleEndian === null) {
    return null;
  }

  const readU16 = (at: number): number | null => {
    if (at < 0 || at + 2 > payloadEnd) {
      return null;
    }
    return littleEndian
      ? bytes[at] | (bytes[at + 1] << 8)
      : (bytes[at] << 8) | bytes[at + 1];
  };
  const readU32 = (at: number): number | null => {
    if (at < 0 || at + 4 > payloadEnd) {
      return null;
    }
    return littleEndian
      ? (bytes[at] |
          (bytes[at + 1] << 8) |
          (bytes[at + 2] << 16) |
          (bytes[at + 3] << 24)) >>>
          0
      : (((bytes[at] << 24) |
          (bytes[at + 1] << 16) |
          (bytes[at + 2] << 8) |
          bytes[at + 3]) >>>
          0);
  };

  if (readU16(tiffStart + 2) !== 0x002a) {
    return null;
  }
  const ifdOffset = readU32(tiffStart + 4);
  if (ifdOffset === null || ifdOffset < 8) {
    return null;
  }
  const ifdStart = tiffStart + ifdOffset;
  const entryCount = readU16(ifdStart);
  if (entryCount === null) {
    return null;
  }
  for (let i = 0; i < entryCount; i += 1) {
    const entry = ifdStart + 2 + i * 12;
    if (entry + 12 > payloadEnd) {
      return null;
    }
    if (readU16(entry) !== ORIENTATION_TAG) {
      continue;
    }
    const valueType = readU16(entry + 2);
    const valueCount = readU32(entry + 4);
    if (valueCount === null || valueCount < 1) {
      return null;
    }
    const value =
      valueType === TYPE_SHORT
        ? readU16(entry + 8)
        : valueType === TYPE_LONG
          ? readU32(entry + 8)
          : null;
    if (value === null || value < 1 || value > 8) {
      return null;
    }
    return value;
  }
  return null;
}

/**
 * Reads the TIFF/EXIF Orientation tag (0x0112) from APP1 Exif segments.
 * Handles both endiannesses and multiple APP markers; truncated or garbage
 * EXIF blocks return null and never throw.
 */
export function readJpegExifOrientation(
  bytes: Uint8Array
): number | null {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return null;
  }
  try {
    let offset = 2;
    while (offset < bytes.byteLength) {
      const segment = nextMarker(bytes, offset);
      if (!segment || segment.nextOffset > bytes.byteLength) {
        return null;
      }
      const {marker, payloadStart, nextOffset} = segment;
      if (marker === 0xd9 || marker === 0xda) {
        return null;
      }
      if (marker === 0xe1) {
        const orientation = readExifOrientationInApp1(
          bytes,
          payloadStart,
          nextOffset
        );
        if (orientation !== null) {
          return orientation;
        }
      }
      if (nextOffset <= offset) {
        return null;
      }
      offset = nextOffset;
    }
    return null;
  } catch {
    return null;
  }
}
