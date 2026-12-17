import { constants, createDeflateRaw, deflateRawSync } from "node:zlib";

import { describe, expect, it } from "vitest";

import { listSafeZipFiles } from "../../src/document-normalizer/document-archive-extract.js";
import {
  WorkerDocumentNormalizer,
  ZIP_MEDIA_TYPE,
} from "../../src/document-normalizer/document-normalizer.js";

interface CraftedZipEntry {
  readonly appendDataDescriptor?: boolean;
  readonly cdCompressedBytes?: number;
  readonly cdFlags?: number;
  readonly cdMethod?: number;
  readonly cdName?: string;
  readonly cdUncompressedBytes?: number;
  readonly data: Uint8Array;
  readonly localCompressedBytes?: number;
  readonly localFlags?: number;
  readonly localMethod?: number;
  readonly localName?: string;
  readonly localUncompressedBytes?: number;
  readonly name: string;
}

function buildCraftedZip(entries: readonly CraftedZipEntry[]): Uint8Array {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const cdName = Buffer.from(entry.cdName ?? entry.name, "utf8");
    const localName = Buffer.from(entry.localName ?? entry.name, "utf8");
    const data = Buffer.from(entry.data);
    const cdMethod = entry.cdMethod ?? 8;
    const localMethod = entry.localMethod ?? cdMethod;
    const cdFlags = entry.cdFlags ?? 0;
    const localFlags = entry.localFlags ?? cdFlags;
    const cdCompressed = entry.cdCompressedBytes ?? data.byteLength;
    const cdUncompressed = entry.cdUncompressedBytes ?? data.byteLength;
    const localCompressed = entry.localCompressedBytes ?? cdCompressed;
    const localUncompressed = entry.localUncompressedBytes ?? cdUncompressed;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(localFlags, 6);
    localHeader.writeUInt16LE(localMethod, 8);
    localHeader.writeUInt32LE(localCompressed, 18);
    localHeader.writeUInt32LE(localUncompressed, 22);
    localHeader.writeUInt16LE(localName.byteLength, 26);
    localParts.push(localHeader, localName, data);

    let dataDescriptorBytes = 0;
    if (entry.appendDataDescriptor) {
      const descriptor = Buffer.alloc(16);
      descriptor.writeUInt32LE(0x08074b50, 0);
      descriptor.writeUInt32LE(0, 4);
      descriptor.writeUInt32LE(cdCompressed, 8);
      descriptor.writeUInt32LE(cdUncompressed, 12);
      localParts.push(descriptor);
      dataDescriptorBytes = descriptor.byteLength;
    }

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(cdFlags, 8);
    centralHeader.writeUInt16LE(cdMethod, 10);
    centralHeader.writeUInt32LE(cdCompressed, 20);
    centralHeader.writeUInt32LE(cdUncompressed, 24);
    centralHeader.writeUInt16LE(cdName.byteLength, 28);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, cdName);

    offset +=
      localHeader.byteLength +
      localName.byteLength +
      data.byteLength +
      dataDescriptorBytes;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirectory.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralDirectory, eocd]);
}

// Repeats one Z_SYNC_FLUSH 1 MiB zero block to construct a valid large raw
// deflate stream without allocating the uncompressed payload in test memory.
async function buildZeroDeflateBomb(megabytes: number): Promise<Buffer> {
  const chunk = await new Promise<Buffer>((resolve, reject) => {
    const deflate = createDeflateRaw({ level: 9 });
    const parts: Buffer[] = [];
    deflate.on("data", (part: Buffer) => parts.push(part));
    deflate.on("error", reject);
    deflate.write(Buffer.alloc(1024 * 1024));
    deflate.flush(constants.Z_SYNC_FLUSH, () => {
      deflate.destroy();
      resolve(Buffer.concat(parts));
    });
  });
  return Buffer.concat([
    ...Array.from({ length: megabytes }, () => chunk),
    Buffer.from([0x03, 0x00]),
  ]);
}

describe("safe ZIP archive extraction", () => {
  it("rejects a forged-header deflate bomb as terminal invalid without exhausting the worker heap", async () => {
    const bombPayload = await buildZeroDeflateBomb(512);
    const archive = buildCraftedZip([
      {
        cdMethod: 8,
        cdUncompressedBytes: 100,
        data: bombPayload,
        name: "notes.txt",
      },
    ]);

    const normalizer = new WorkerDocumentNormalizer({ timeoutMs: 30_000 });
    await expect(
      normalizer.normalizeDocument({
        filename: "bomb.zip",
        mediaType: ZIP_MEDIA_TYPE,
        source: archive,
      }),
    ).rejects.toMatchObject({
      code: "DOCUMENT_SOURCE_INVALID",
      disposition: "terminal",
      status: 422,
    });
  });

  it("rejects entries whose inflated length disagrees with declared uncompressed bytes", async () => {
    const oneByteDeflated = deflateRawSync(Buffer.from("x"));
    const forgedZero = buildCraftedZip([
      {
        cdMethod: 8,
        cdUncompressedBytes: 0,
        data: oneByteDeflated,
        name: "notes.txt",
      },
    ]);
    await expect(listSafeZipFiles(forgedZero)).rejects.toMatchObject({
      code: "DOCUMENT_SOURCE_INVALID",
    });

    const forgedOverstated = buildCraftedZip([
      {
        cdMethod: 8,
        cdUncompressedBytes: 100,
        data: deflateRawSync(Buffer.from("short")),
        name: "notes.txt",
      },
    ]);
    await expect(listSafeZipFiles(forgedOverstated)).rejects.toMatchObject({
      code: "DOCUMENT_SOURCE_INVALID",
    });
  });

  it("rejects oversized or bomb payloads hidden inside skipped metadata or directory entries", async () => {
    const largePayload = await buildZeroDeflateBomb(20);
    const validText = Buffer.from("hello", "utf8");
    const validDeflated = deflateRawSync(validText);

    const skippedMetadataBomb = buildCraftedZip([
      {
        cdMethod: 8,
        cdUncompressedBytes: 100,
        data: largePayload,
        name: ".DS_Store",
      },
      {
        cdMethod: 8,
        cdUncompressedBytes: validText.byteLength,
        data: validDeflated,
        name: "notes.txt",
      },
    ]);
    await expect(listSafeZipFiles(skippedMetadataBomb)).rejects.toMatchObject({
      code: "DOCUMENT_SOURCE_INVALID",
    });

    const directoryBomb = buildCraftedZip([
      {
        cdMethod: 8,
        cdUncompressedBytes: 0,
        data: largePayload,
        name: "folder/",
      },
      {
        cdMethod: 8,
        cdUncompressedBytes: validText.byteLength,
        data: validDeflated,
        name: "notes.txt",
      },
    ]);
    await expect(listSafeZipFiles(directoryBomb)).rejects.toMatchObject({
      code: "DOCUMENT_SOURCE_INVALID",
    });
  });

  it("rejects local-header spoofing that disagrees with the central directory", async () => {
    const okBytes = Buffer.from("ok", "utf8");

    const spoofedMethod = buildCraftedZip([
      {
        cdMethod: 0,
        cdUncompressedBytes: okBytes.byteLength,
        data: okBytes,
        localMethod: 8,
        name: "notes.txt",
      },
    ]);
    await expect(listSafeZipFiles(spoofedMethod)).rejects.toMatchObject({
      code: "DOCUMENT_SOURCE_INVALID",
    });

    const spoofedEncryption = buildCraftedZip([
      {
        cdFlags: 0x1,
        cdMethod: 8,
        cdUncompressedBytes: okBytes.byteLength,
        data: deflateRawSync(okBytes),
        localFlags: 0x0,
        name: "secret.txt",
      },
      {
        cdMethod: 0,
        cdUncompressedBytes: okBytes.byteLength,
        data: okBytes,
        name: "notes.txt",
      },
    ]);
    await expect(listSafeZipFiles(spoofedEncryption)).rejects.toMatchObject({
      code: "DOCUMENT_SOURCE_INVALID",
    });

    const spoofedName = buildCraftedZip([
      {
        cdMethod: 0,
        cdName: ".DS_Store",
        cdUncompressedBytes: okBytes.byteLength,
        data: okBytes,
        localName: "notes.txt",
        name: "notes.txt",
      },
    ]);
    await expect(listSafeZipFiles(spoofedName)).rejects.toMatchObject({
      code: "DOCUMENT_SOURCE_INVALID",
    });

    const spoofedLocalSize = buildCraftedZip([
      {
        cdMethod: 0,
        cdUncompressedBytes: okBytes.byteLength,
        data: okBytes,
        localUncompressedBytes: okBytes.byteLength + 10,
        name: "notes.txt",
      },
    ]);
    await expect(listSafeZipFiles(spoofedLocalSize)).rejects.toMatchObject({
      code: "DOCUMENT_SOURCE_INVALID",
    });
  });

  it("accepts valid streaming data-descriptor entries, empty deflated files, directories, and genuinely encrypted members", async () => {
    const body = Buffer.from("streaming content", "utf8");
    const bodyDeflated = deflateRawSync(body);
    const emptyDeflated = deflateRawSync(Buffer.alloc(0));
    const junk = Buffer.from("mac-meta", "utf8");

    const archive = buildCraftedZip([
      {
        cdMethod: 0,
        cdUncompressedBytes: 0,
        data: Buffer.alloc(0),
        name: "docs/",
      },
      {
        appendDataDescriptor: true,
        cdFlags: 0x8,
        cdMethod: 8,
        cdUncompressedBytes: body.byteLength,
        data: bodyDeflated,
        localCompressedBytes: 0,
        localFlags: 0x8,
        localUncompressedBytes: 0,
        name: "docs/notes.txt",
      },
      {
        cdMethod: 8,
        cdUncompressedBytes: 0,
        data: emptyDeflated,
        name: "docs/empty.txt",
      },
      {
        cdMethod: 0,
        cdUncompressedBytes: junk.byteLength,
        data: junk,
        name: "__MACOSX/._notes.txt",
      },
      {
        cdFlags: 0x1,
        cdMethod: 99,
        cdUncompressedBytes: 16,
        data: Buffer.alloc(16),
        localFlags: 0x1,
        name: "docs/locked.txt",
      },
    ]);

    const files = await listSafeZipFiles(archive);
    expect(
      files.map((file) => ({
        filename: file.filename,
        text: new TextDecoder().decode(file.bytes),
      })),
    ).toEqual([
      { filename: "docs/empty.txt", text: "" },
      { filename: "docs/notes.txt", text: "streaming content" },
    ]);
  });
});
