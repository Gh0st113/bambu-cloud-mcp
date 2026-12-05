import { inflateRawSync } from "node:zlib";

export interface ZipEntry {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;
const MAX_ENTRY_BYTES = 64 * 1024 * 1024;

function findEocdOffset(buf: Buffer): number {
  if (buf.length < 22) {
    throw new Error("Invalid ZIP archive: file too small.");
  }
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) {
        return i;
      }
    }
  }
  throw new Error("Invalid ZIP archive: end of central directory not found.");
}

/**
 * Parse central directory entries from a ZIP buffer (zero external deps, cross-platform).
 */
export function parseZipEntries(buf: Buffer): ZipEntry[] {
  const eocd = findEocdOffset(buf);
  const totalEntries = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);

  if (
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new Error("ZIP64 archives are not supported.");
  }
  if (cdOffset + cdSize > buf.length) {
    throw new Error("Invalid ZIP archive: central directory out of bounds.");
  }

  const entries: ZipEntry[] = [];
  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;

  for (let i = 0; i < totalEntries && pos + 46 <= cdEnd; i++) {
    if (buf.readUInt32LE(pos) !== CD_SIG) {
      throw new Error("Invalid ZIP archive: corrupt central directory header.");
    }
    const compressionMethod = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);

    const nameEnd = pos + 46 + nameLen;
    if (nameEnd > cdEnd) {
      throw new Error("Invalid ZIP archive: entry name out of bounds.");
    }
    const name = buf.subarray(pos + 46, nameEnd).toString("utf-8");

    entries.push({
      name,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });

    pos = nameEnd + extraLen + commentLen;
  }

  if (entries.length !== totalEntries || pos !== cdEnd) {
    throw new Error("Invalid ZIP archive: truncated central directory.");
  }

  return entries;
}

/**
 * Decompress and return a specific entry from a ZIP buffer, or undefined if missing.
 */
export function readZipEntry(buf: Buffer, entryName: string): Buffer | undefined {
  const entries = parseZipEntries(buf);
  const target = entries.find((e) => e.name === entryName);
  if (!target) return undefined;

  if (target.uncompressedSize > MAX_ENTRY_BYTES || target.compressedSize > MAX_ENTRY_BYTES) {
    throw new Error(`ZIP entry '${entryName}' exceeds maximum allowed size.`);
  }
  if (target.compressionMethod === 0 && target.compressedSize !== target.uncompressedSize) {
    throw new Error(`Invalid ZIP stored entry '${entryName}': size mismatch.`);
  }

  const off = target.localHeaderOffset;
  if (off + 30 > buf.length || buf.readUInt32LE(off) !== LOCAL_SIG) {
    throw new Error(`Invalid ZIP local header for '${entryName}'.`);
  }

  const nameLen = buf.readUInt16LE(off + 26);
  const extraLen = buf.readUInt16LE(off + 28);
  const dataStart = off + 30 + nameLen + extraLen;
  const dataEnd = dataStart + target.compressedSize;

  if (dataEnd > buf.length) {
    throw new Error(`ZIP entry '${entryName}' data extends past end of file.`);
  }

  const compressed = buf.subarray(dataStart, dataEnd);
  if (target.compressionMethod === 0) {
    return Buffer.from(compressed);
  }
  if (target.compressionMethod === 8) {
    return inflateRawSync(compressed, { maxOutputLength: MAX_ENTRY_BYTES });
  }
  throw new Error(
    `Unsupported ZIP compression method ${target.compressionMethod} for '${entryName}'.`,
  );
}
