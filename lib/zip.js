/**
 * Zero-dependency Blob-backed PKZIP writer (Method 0 STORE, UTF-8, IEEE CRC-32).
 * Streams Blob inputs chunk-by-chunk for CRC-32 so large files do not require
 * copying into a single monolithic ArrayBuffer.
 */

const textEncoder = new TextEncoder();

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

const WINDOWS_RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const CRC_CHUNK_SIZE = 1024 * 1024; // 1 MiB fallback slice size

/**
 * Update a running CRC-32 accumulator (pass 0xffffffff initially).
 * @param {number} crc
 * @param {Uint8Array} bytes
 * @returns {number}
 */
export function crc32Update(crc, bytes) {
  let c = crc >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return c >>> 0;
}

/**
 * Compute IEEE CRC-32 for a Uint8Array.
 * @param {Uint8Array} bytes
 * @returns {number}
 */
export function crc32Bytes(bytes) {
  return (crc32Update(0xffffffff, bytes) ^ 0xffffffff) >>> 0;
}

/**
 * Compute CRC-32 and byte length over Uint8Array, ArrayBuffer, string, or Blob
 * without materializing a Blob into a single ArrayBuffer.
 * @param {Blob|Uint8Array|ArrayBuffer|string} input
 * @returns {Promise<{ crc32: number, size: number, chunk: Blob|Uint8Array }>}
 */
export async function computeInputMetadata(input) {
  if (typeof input === 'string') {
    const bytes = textEncoder.encode(input);
    return { crc32: crc32Bytes(bytes), size: bytes.byteLength, chunk: bytes };
  }

  if (input instanceof Uint8Array) {
    return { crc32: crc32Bytes(input), size: input.byteLength, chunk: input };
  }

  if (input instanceof ArrayBuffer) {
    const bytes = new Uint8Array(input);
    return { crc32: crc32Bytes(bytes), size: bytes.byteLength, chunk: bytes };
  }

  if (input && typeof Blob !== 'undefined' && input instanceof Blob) {
    let crc = 0xffffffff;
    if (typeof input.stream === 'function') {
      const reader = input.stream().getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            crc = crc32Update(crc, value);
          }
        }
      } finally {
        reader.releaseLock();
      }
    } else {
      for (let offset = 0; offset < input.size; offset += CRC_CHUNK_SIZE) {
        const buf = await input.slice(offset, offset + CRC_CHUNK_SIZE).arrayBuffer();
        crc = crc32Update(crc, new Uint8Array(buf));
      }
    }
    return {
      crc32: (crc ^ 0xffffffff) >>> 0,
      size: input.size,
      chunk: input
    };
  }

  throw new TypeError('Unsupported data type for ZipBuilder.addFile');
}

/**
 * Convert a JS Date into DOS time & date integers.
 * @param {Date} [date]
 * @returns {{ dosTime: number, dosDate: number }}
 */
export function toDosDateTime(date = new Date()) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const year = Math.min(2107, Math.max(1980, d.getFullYear()));
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hours = d.getHours();
  const minutes = d.getMinutes();
  const seconds = d.getSeconds();

  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | ((seconds >> 1) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

/**
 * Sanitize a single path segment (folder or file name) for Windows & ZIP compatibility.
 * @param {string} segment
 * @param {string} [fallback='item']
 * @param {number} [maxLen=140]
 * @returns {string}
 */
export function sanitizeSegment(segment, fallback = 'item', maxLen = 140) {
  let clean = String(segment ?? '')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')
    .replace(/^[. ]+/g, '');

  if (!clean || clean === '.' || clean === '..') {
    clean = fallback;
  }

  const dotIdx = clean.lastIndexOf('.');
  const stemCheck = dotIdx > 0 ? clean.slice(0, dotIdx) : clean;
  if (WINDOWS_RESERVED_NAMES.test(stemCheck)) {
    clean = `_${clean}`;
  }

  if (clean.length > maxLen) {
    if (dotIdx > 0 && clean.length - dotIdx <= 16) {
      const ext = clean.slice(dotIdx);
      const maxStem = Math.max(8, maxLen - ext.length);
      clean = clean.slice(0, maxStem).replace(/[. ]+$/g, '') + ext;
    } else {
      clean = clean.slice(0, maxLen).replace(/[. ]+$/g, '');
    }
  }

  return clean || fallback;
}

/**
 * Sanitize a relative ZIP path (forward slashes, sanitized segments).
 * @param {string} rawPath
 * @returns {string}
 */
export function sanitizePath(rawPath) {
  const parts = String(rawPath ?? '')
    .split(/[\\/]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && part !== '.' && part !== '..')
    .map((part, idx, arr) => sanitizeSegment(part, idx === arr.length - 1 ? 'file' : 'folder'));

  return parts.length > 0 ? parts.join('/') : 'file';
}

/**
 * Case-insensitive path deduplicator appending " (1)", " (2)", etc. before file extension.
 */
export class PathDeduplicator {
  constructor() {
    /** @type {Set<string>} */
    this.usedLower = new Set();
  }

  /**
   * @param {string} rawPath
   * @returns {string}
   */
  claim(rawPath) {
    const cleanPath = sanitizePath(rawPath);
    const lower = cleanPath.toLowerCase();
    if (!this.usedLower.has(lower)) {
      this.usedLower.add(lower);
      return cleanPath;
    }

    const slashIdx = cleanPath.lastIndexOf('/');
    const dir = slashIdx >= 0 ? cleanPath.slice(0, slashIdx + 1) : '';
    const filename = slashIdx >= 0 ? cleanPath.slice(slashIdx + 1) : cleanPath;

    const dotIdx = filename.lastIndexOf('.');
    const hasExt = dotIdx > 0 && dotIdx < filename.length - 1;
    const stem = hasExt ? filename.slice(0, dotIdx) : filename;
    const ext = hasExt ? filename.slice(dotIdx) : '';

    let counter = 1;
    while (true) {
      const candidate = `${dir}${stem} (${counter})${ext}`;
      const candidateLower = candidate.toLowerCase();
      if (!this.usedLower.has(candidateLower)) {
        this.usedLower.add(candidateLower);
        return candidate;
      }
      counter++;
    }
  }
}

/**
 * Blob-backed PKZIP archive builder (Method 0 STORE).
 */
export class ZipBuilder {
  constructor() {
    /** @type {Array<Uint8Array|Blob>} */
    this.parts = [];
    /** @type {Array<object>} */
    this.entries = [];
    this.offset = 0;
    this.deduper = new PathDeduplicator();
    this.built = false;
  }

  /**
   * Add a file to the ZIP archive. Safe to call concurrently from async workers.
   * @param {string} rawPath
   * @param {Blob|Uint8Array|ArrayBuffer|string} data
   * @param {Date} [mtime]
   * @returns {Promise<{ path: string, size: number, crc32: number }>}
   */
  async addFile(rawPath, data, mtime = new Date()) {
    if (this.built) {
      throw new Error('Cannot add files after ZipBuilder.build() has been called');
    }

    const { crc32, size, chunk } = await computeInputMetadata(data);
    const finalPath = this.deduper.claim(rawPath);
    const nameBytes = textEncoder.encode(finalPath);
    const { dosTime, dosDate } = toDosDateTime(mtime);

    const isZip64Entry = size > 0xffffffff || this.offset > 0xffffffff;
    const extraLen = isZip64Entry ? 20 : 0; // 4-byte header + 8-byte uncomp + 8-byte comp (or offset in CD)

    // Local File Header (30 bytes + filename + optional ZIP64 extra)
    const lfh = new Uint8Array(30 + nameBytes.length + extraLen);
    const view = new DataView(lfh.buffer);

    view.setUint32(0, 0x04034b50, true);
    view.setUint16(4, isZip64Entry ? 45 : 20, true);
    view.setUint16(6, 0x0800, true); // UTF-8 filename flag
    view.setUint16(8, 0, true); // Method 0: STORE
    view.setUint16(10, dosTime, true);
    view.setUint16(12, dosDate, true);
    view.setUint32(14, crc32 >>> 0, true);
    view.setUint32(18, size > 0xffffffff ? 0xffffffff : size >>> 0, true);
    view.setUint32(22, size > 0xffffffff ? 0xffffffff : size >>> 0, true);
    view.setUint16(26, nameBytes.length, true);
    view.setUint16(28, extraLen, true);
    lfh.set(nameBytes, 30);

    if (isZip64Entry) {
      const exOff = 30 + nameBytes.length;
      view.setUint16(exOff, 0x0001, true);
      view.setUint16(exOff + 2, 16, true);
      view.setBigUint64(exOff + 4, BigInt(size), true);
      view.setBigUint64(exOff + 12, BigInt(size), true);
    }

    const localHeaderOffset = this.offset;
    this.parts.push(lfh);
    if (size > 0) {
      this.parts.push(chunk);
    }
    this.offset += lfh.byteLength + size;

    this.entries.push({
      nameBytes,
      dosTime,
      dosDate,
      crc32: crc32 >>> 0,
      size,
      localHeaderOffset
    });

    return { path: finalPath, size, crc32: crc32 >>> 0 };
  }

  /**
   * Finalize Central Directory and return the ZIP Blob.
   * @returns {Blob}
   */
  build() {
    if (this.built) {
      return new Blob(this.parts, { type: 'application/zip' });
    }
    this.built = true;

    const cdStartOffset = this.offset;
    const cdChunks = [];
    let cdByteSize = 0;
    let needsZip64 = this.entries.length >= 0xffff || cdStartOffset > 0xffffffff;

    for (const entry of this.entries) {
      const needEntryZip64 =
        entry.size > 0xffffffff || entry.localHeaderOffset > 0xffffffff;
      if (needEntryZip64) needsZip64 = true;

      // ZIP64 extended info in CD: 4-byte tag/size + up to 24 bytes (uncomp, comp, offset)
      const cdExtraLen = needEntryZip64 ? 28 : 0;
      const cd = new Uint8Array(46 + entry.nameBytes.length + cdExtraLen);
      const view = new DataView(cd.buffer);

      view.setUint32(0, 0x02014b50, true);
      view.setUint16(4, needEntryZip64 ? 45 : 20, true);
      view.setUint16(6, needEntryZip64 ? 45 : 20, true);
      view.setUint16(8, 0x0800, true); // UTF-8 flag
      view.setUint16(10, 0, true); // STORE
      view.setUint16(12, entry.dosTime, true);
      view.setUint16(14, entry.dosDate, true);
      view.setUint32(16, entry.crc32, true);
      view.setUint32(20, entry.size > 0xffffffff ? 0xffffffff : entry.size >>> 0, true);
      view.setUint32(24, entry.size > 0xffffffff ? 0xffffffff : entry.size >>> 0, true);
      view.setUint16(28, entry.nameBytes.length, true);
      view.setUint16(30, cdExtraLen, true);
      view.setUint16(32, 0, true); // comment len
      view.setUint16(34, 0, true); // disk start
      view.setUint16(36, 0, true); // internal attrs
      view.setUint32(38, 0, true); // external attrs
      view.setUint32(
        42,
        entry.localHeaderOffset > 0xffffffff ? 0xffffffff : entry.localHeaderOffset >>> 0,
        true
      );
      cd.set(entry.nameBytes, 46);

      if (needEntryZip64) {
        const exOff = 46 + entry.nameBytes.length;
        view.setUint16(exOff, 0x0001, true);
        view.setUint16(exOff + 2, 24, true);
        view.setBigUint64(exOff + 4, BigInt(entry.size), true);
        view.setBigUint64(exOff + 12, BigInt(entry.size), true);
        view.setBigUint64(exOff + 20, BigInt(entry.localHeaderOffset), true);
      }

      cdChunks.push(cd);
      cdByteSize += cd.byteLength;
    }

    for (const chunk of cdChunks) {
      this.parts.push(chunk);
    }

    if (needsZip64 || cdByteSize > 0xffffffff) {
      const zip64EocdOffset = cdStartOffset + cdByteSize;
      const z64 = new Uint8Array(56);
      const z64v = new DataView(z64.buffer);
      z64v.setUint32(0, 0x06064b50, true);
      z64v.setBigUint64(4, 44n, true);
      z64v.setUint16(12, 45, true);
      z64v.setUint16(14, 45, true);
      z64v.setUint32(16, 0, true);
      z64v.setUint32(20, 0, true);
      z64v.setBigUint64(24, BigInt(this.entries.length), true);
      z64v.setBigUint64(32, BigInt(this.entries.length), true);
      z64v.setBigUint64(40, BigInt(cdByteSize), true);
      z64v.setBigUint64(48, BigInt(cdStartOffset), true);
      this.parts.push(z64);

      const loc = new Uint8Array(20);
      const locv = new DataView(loc.buffer);
      locv.setUint32(0, 0x07064b50, true);
      locv.setUint32(4, 0, true);
      locv.setBigUint64(8, BigInt(zip64EocdOffset), true);
      locv.setUint32(16, 1, true);
      this.parts.push(loc);
    }

    // End of Central Directory Record (22 bytes)
    const eocd = new Uint8Array(22);
    const eocdv = new DataView(eocd.buffer);
    eocdv.setUint32(0, 0x06054b50, true);
    eocdv.setUint16(4, 0, true);
    eocdv.setUint16(6, 0, true);
    eocdv.setUint16(8, Math.min(0xffff, this.entries.length), true);
    eocdv.setUint16(10, Math.min(0xffff, this.entries.length), true);
    eocdv.setUint32(12, cdByteSize > 0xffffffff ? 0xffffffff : cdByteSize >>> 0, true);
    eocdv.setUint32(16, cdStartOffset > 0xffffffff ? 0xffffffff : cdStartOffset >>> 0, true);
    eocdv.setUint16(20, 0, true);
    this.parts.push(eocd);

    return new Blob(this.parts, { type: 'application/zip' });
  }
}
