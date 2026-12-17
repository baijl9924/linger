import { gunzipSync, inflateRawSync } from "node:zlib";

import {
  DocumentNormalizationError,
  MAX_DOCUMENT_SOURCE_BYTES,
} from "./document-normalizer.js";
import { hasZipSignature } from "./document-office-extract.js";

export const archiveLimits = {
  maxCompressionRatio: 200,
  maxEntries: 1_024,
  maxSingleEntryBytes: 16 * 1024 * 1024,
  maxUncompressedBytes: 64 * 1024 * 1024,
} as const;

const GZIP_SIGNATURE = [0x1f, 0x8b];

export function hasGzipSignature(source: Uint8Array): boolean {
  return (
    source.byteLength >= GZIP_SIGNATURE.length &&
    GZIP_SIGNATURE.every((byte, index) => source[index] === byte)
  );
}

export function inflateGzip(source: Uint8Array): Uint8Array {
  if (!hasGzipSignature(source)) {
    throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
  }
  try {
    return new Uint8Array(
      gunzipSync(source, { maxOutputLength: MAX_DOCUMENT_SOURCE_BYTES }),
    );
  } catch (error) {
    if (error instanceof RangeError) {
      throw new DocumentNormalizationError("DOCUMENT_SOURCE_TOO_LARGE");
    }
    throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
  }
}

export function stripGzipExtension(
  filename: string | undefined,
): string | undefined {
  if (!filename) return undefined;
  return filename.replace(/\.gz(ip)?$/iu, "");
}

export interface ArchiveFile {
  bytes: Uint8Array;
  filename: string;
}

export async function listSafeZipFiles(
  source: Uint8Array,
): Promise<ArchiveFile[]> {
  if (!hasZipSignature(source)) {
    throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
  }
  const expected = inspectZipEntries(source);
  const files: ArchiveFile[] = [];
  let totalExtractedBytes = 0;

  for (const entry of expected) {
    if (entry.encrypted) continue;
    if (entry.isDirectory && entry.compressedBytes === 0) continue;
    const remainingBudget =
      archiveLimits.maxUncompressedBytes - totalExtractedBytes;
    const maxBytes = Math.min(entry.uncompressedBytes, remainingBudget);
    const bytes = readZipEntryBytes(source, entry, maxBytes);
    if (
      bytes.byteLength !== entry.uncompressedBytes ||
      (entry.compressedBytes > 0 &&
        bytes.byteLength / entry.compressedBytes >
          archiveLimits.maxCompressionRatio)
    ) {
      throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
    }
    totalExtractedBytes += bytes.byteLength;
    if (totalExtractedBytes > archiveLimits.maxUncompressedBytes) {
      throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
    }
    if (entry.include) {
      files.push({ bytes, filename: entry.name });
    }
  }
  return files;
}

export function archiveEntryHeading(filename: string): string {
  return filename
    .replaceAll("\\", "/")
    .split("/")
    .filter((part) => part.length > 0)
    .join("/")
    .replaceAll("\r", " ")
    .replaceAll("\n", " ");
}

interface InspectedZipEntry {
  compressedBytes: number;
  compressionMethod: number;
  dataOffset: number;
  encrypted: boolean;
  include: boolean;
  isDirectory: boolean;
  name: string;
  uncompressedBytes: number;
}

function readZipEntryBytes(
  source: Uint8Array,
  entry: InspectedZipEntry,
  maxBytes: number,
): Uint8Array {
  const payload = source.subarray(
    entry.dataOffset,
    entry.dataOffset + entry.compressedBytes,
  );
  if (entry.compressionMethod === 0) {
    return entry.include ? payload.slice() : payload;
  }
  if (entry.compressedBytes === 0) {
    throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
  }
  // Enforce a native zlib output ceiling before allocation so a forged header
  // cannot inflate an unbounded stream in memory.
  try {
    const inflated = inflateRawSync(payload, {
      maxOutputLength: Math.max(1, maxBytes),
    });
    return new Uint8Array(
      inflated.buffer,
      inflated.byteOffset,
      inflated.byteLength,
    );
  } catch {
    throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
  }
}

function inspectZipEntries(source: Uint8Array): InspectedZipEntry[] {
  const view = new DataView(
    source.buffer,
    source.byteOffset,
    source.byteLength,
  );
  const eocdOffset = findEndOfCentralDirectory(view);
  if (eocdOffset < 0) {
    throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
  }

  const diskNumber = view.getUint16(eocdOffset + 4, true);
  const centralDirectoryDisk = view.getUint16(eocdOffset + 6, true);
  const entriesOnDisk = view.getUint16(eocdOffset + 8, true);
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const centralDirectorySize = view.getUint32(eocdOffset + 12, true);
  const centralDirectoryOffset = view.getUint32(eocdOffset + 16, true);

  if (
    diskNumber !== 0 ||
    centralDirectoryDisk !== 0 ||
    entriesOnDisk !== totalEntries ||
    totalEntries === 0xffff ||
    centralDirectorySize === 0xffffffff ||
    centralDirectoryOffset === 0xffffffff ||
    totalEntries > archiveLimits.maxEntries ||
    centralDirectoryOffset + centralDirectorySize > eocdOffset ||
    centralDirectoryOffset > view.byteLength
  ) {
    throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
  }

  let cursor = centralDirectoryOffset;
  let totalUncompressedBytes = 0;
  const names = new Set<string>();
  const entries: InspectedZipEntry[] = [];
  const decoder = new TextDecoder("utf-8", { fatal: false });

  for (let index = 0; index < totalEntries; index += 1) {
    if (
      cursor + 46 > eocdOffset ||
      view.getUint32(cursor, true) !== 0x02014b50
    ) {
      throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
    }
    const flags = view.getUint16(cursor + 8, true);
    const compressionMethod = view.getUint16(cursor + 10, true);
    const compressedBytes = view.getUint32(cursor + 20, true);
    const uncompressedBytes = view.getUint32(cursor + 24, true);
    const filenameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const diskStart = view.getUint16(cursor + 34, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);
    const entryEnd = cursor + 46 + filenameLength + extraLength + commentLength;
    if (
      entryEnd > eocdOffset ||
      diskStart !== 0 ||
      compressedBytes === 0xffffffff ||
      uncompressedBytes === 0xffffffff ||
      localHeaderOffset === 0xffffffff ||
      containsZip64Extra(view, cursor + 46 + filenameLength, extraLength)
    ) {
      throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
    }
    const nameBytes = source.subarray(
      cursor + 46,
      cursor + 46 + filenameLength,
    );
    const name = decoder.decode(nameBytes);
    cursor = entryEnd;

    const isDirectory = name.endsWith("/");
    const encrypted = (flags & 0x1) !== 0;
    const include = !isDirectory && !shouldSkipArchivePath(name) && !encrypted;

    if (isUnsafeZipPath(name) || names.has(name)) {
      throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
    }
    names.add(name);

    if (!encrypted) {
      if (compressionMethod !== 0 && compressionMethod !== 8) {
        throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
      }
      if (compressionMethod === 0 && compressedBytes !== uncompressedBytes) {
        throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
      }
      if (
        compressionMethod === 8 &&
        compressedBytes === 0 &&
        uncompressedBytes > 0
      ) {
        throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
      }
      if (isDirectory && uncompressedBytes !== 0) {
        throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
      }
    }
    if (
      uncompressedBytes > archiveLimits.maxSingleEntryBytes ||
      (compressedBytes > 0 &&
        uncompressedBytes / compressedBytes > archiveLimits.maxCompressionRatio)
    ) {
      throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
    }
    totalUncompressedBytes += uncompressedBytes;
    if (totalUncompressedBytes > archiveLimits.maxUncompressedBytes) {
      throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
    }

    const dataOffset = inspectLocalZipEntry(
      source,
      view,
      localHeaderOffset,
      {
        compressedBytes,
        compressionMethod,
        flags,
        nameBytes,
        uncompressedBytes,
      },
      centralDirectoryOffset,
    );
    entries.push({
      compressedBytes,
      compressionMethod,
      dataOffset,
      encrypted,
      include,
      isDirectory,
      name,
      uncompressedBytes,
    });
  }

  if (cursor !== centralDirectoryOffset + centralDirectorySize) {
    throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
  }

  return entries.sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );
}

interface ExpectedLocalZipEntry {
  compressedBytes: number;
  compressionMethod: number;
  flags: number;
  nameBytes: Uint8Array;
  uncompressedBytes: number;
}

function inspectLocalZipEntry(
  source: Uint8Array,
  view: DataView,
  offset: number,
  expected: ExpectedLocalZipEntry,
  centralDirectoryOffset: number,
): number {
  if (
    offset + 30 > centralDirectoryOffset ||
    view.getUint32(offset, true) !== 0x04034b50
  ) {
    throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
  }
  const localFlags = view.getUint16(offset + 6, true);
  const localCompressionMethod = view.getUint16(offset + 8, true);
  const localCompressedBytes = view.getUint32(offset + 18, true);
  const localUncompressedBytes = view.getUint32(offset + 22, true);
  const filenameLength = view.getUint16(offset + 26, true);
  const extraLength = view.getUint16(offset + 28, true);
  const dataOffset = offset + 30 + filenameLength + extraLength;
  const usesDataDescriptor =
    (expected.flags & 0x8) !== 0 || (localFlags & 0x8) !== 0;
  if (
    dataOffset + expected.compressedBytes > centralDirectoryOffset ||
    (localFlags & 0x1) !== (expected.flags & 0x1) ||
    localCompressionMethod !== expected.compressionMethod ||
    filenameLength !== expected.nameBytes.byteLength ||
    containsZip64Extra(view, offset + 30 + filenameLength, extraLength) ||
    !bytesEqual(
      source.subarray(offset + 30, offset + 30 + filenameLength),
      expected.nameBytes,
    ) ||
    (!usesDataDescriptor &&
      (localCompressedBytes !== expected.compressedBytes ||
        localUncompressedBytes !== expected.uncompressedBytes)) ||
    (usesDataDescriptor &&
      ((localCompressedBytes !== 0 &&
        localCompressedBytes !== expected.compressedBytes) ||
        (localUncompressedBytes !== 0 &&
          localUncompressedBytes !== expected.uncompressedBytes)))
  ) {
    throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
  }
  return dataOffset;
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function containsZip64Extra(
  view: DataView,
  offset: number,
  length: number,
): boolean {
  const end = offset + length;
  if (end > view.byteLength) {
    throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
  }
  let cursor = offset;
  while (cursor < end) {
    if (cursor + 4 > end) {
      throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
    }
    const headerId = view.getUint16(cursor, true);
    const fieldLength = view.getUint16(cursor + 2, true);
    if (cursor + 4 + fieldLength > end) {
      throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
    }
    if (headerId === 0x0001) return true;
    cursor += 4 + fieldLength;
  }
  return false;
}

function findEndOfCentralDirectory(view: DataView): number {
  const minimumOffset = Math.max(0, view.byteLength - 65_557);
  for (
    let offset = view.byteLength - 22;
    offset >= minimumOffset;
    offset -= 1
  ) {
    if (view.getUint32(offset, true) === 0x06054b50) {
      const commentLength = view.getUint16(offset + 20, true);
      if (offset + 22 + commentLength === view.byteLength) return offset;
    }
  }
  return -1;
}

function shouldSkipArchivePath(name: string): boolean {
  const normalized = name.replaceAll("\\", "/");
  const base = normalized.split("/").at(-1) ?? "";
  return (
    normalized === "__MACOSX" ||
    normalized.startsWith("__MACOSX/") ||
    normalized.includes("/__MACOSX/") ||
    base === ".DS_Store" ||
    base === "Thumbs.db" ||
    base.startsWith("._")
  );
}

function isUnsafeZipPath(name: string): boolean {
  const normalized = name.replaceAll("\\", "/");
  return (
    normalized.startsWith("/") ||
    normalized.startsWith("../") ||
    normalized.split("/").includes("..")
  );
}
