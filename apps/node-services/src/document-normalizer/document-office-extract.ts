import type { SupportedFileType } from "officeparser";
// @ts-expect-error word-extractor does not ship TypeScript declarations.
import WordExtractorModule from "word-extractor";

import { archiveLimits, listSafeZipFiles } from "./document-archive-extract.js";

import { DocumentNormalizationError } from "./document-normalizer.js";

interface WordExtractorInstance {
  extract(input: Buffer): Promise<{ getBody(): string }>;
}

interface WordExtractorConstructor {
  new (): WordExtractorInstance;
}

const WordExtractor = WordExtractorModule as WordExtractorConstructor;

const OLE_SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

export function hasOleSignature(source: Uint8Array): boolean {
  return (
    source.byteLength >= OLE_SIGNATURE.length &&
    OLE_SIGNATURE.every((byte, index) => source[index] === byte)
  );
}

export function hasZipSignature(source: Uint8Array): boolean {
  if (source.byteLength < 4) return false;
  return (
    source[0] === 0x50 &&
    source[1] === 0x4b &&
    ((source[2] === 0x03 && source[3] === 0x04) ||
      (source[2] === 0x05 && source[3] === 0x06) ||
      (source[2] === 0x07 && source[3] === 0x08))
  );
}

export async function extractDocText(source: Uint8Array): Promise<string> {
  if (!hasOleSignature(source)) {
    throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
  }
  try {
    const document = await new WordExtractor().extract(Buffer.from(source));
    return document.getBody();
  } catch (error) {
    if (error instanceof DocumentNormalizationError) throw error;
    throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
  }
}

export function decodeXmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);/gu, (_match, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&#([0-9]+);/gu, (_match, decimal: string) => {
      const code = Number(decimal);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&nbsp;/giu, " ")
    .replace(/&quot;/gu, '"')
    .replace(/&apos;/gu, "'")
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&amp;/gu, "&");
}

export function escapeMarkdownTableCell(value: string): string {
  return value.replace(/\r\n?|\n/gu, " ").replace(/[\\`*_[\]|~]/gu, "\\$&");
}

export async function extractOfficeMarkdown(
  source: Uint8Array,
  kind: SupportedFileType,
): Promise<string> {
  if (kind !== "html") await listSafeZipFiles(source);
  try {
    const { parseOffice } = await import("officeparser");
    const ast = await parseOffice(Buffer.from(source), {
      fileType: kind,
      allowRemoteAssets: false,
      ocr: false,
      extractAttachments: false,
      decompressionLimits: {
        maxUncompressedBytes: archiveLimits.maxUncompressedBytes,
        maxZipEntries: archiveLimits.maxEntries,
        maxTableCells: 100_000,
        maxXmlElements: 200_000,
      },
      onWarning: () => {},
    });
    if (ast.warnings.some((issue) => String(issue.code).includes("LIMIT"))) {
      throw new DocumentNormalizationError("DOCUMENT_SOURCE_TOO_LARGE");
    }
    ast.metadata = {};
    return (
      await ast.to("md", {
        generateIds: kind !== "html",
        includeImages: "none",
        mdConfig: { dialect: "github", fallbackToHtml: false },
      })
    ).value;
  } catch (error) {
    if (error instanceof DocumentNormalizationError) throw error;
    throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
  }
}

export async function extractSpreadsheetMarkdown(
  source: Uint8Array,
): Promise<string> {
  await listSafeZipFiles(source);
  try {
    const XLSX = await import("xlsx");
    const workbook = XLSX.read(source, { type: "array", cellNF: true });
    let totalCells = 0;
    return workbook.SheetNames.map((name) => {
      const sheet = workbook.Sheets[name]!;
      if (!sheet["!ref"]) return "";
      const range = XLSX.utils.decode_range(sheet["!ref"]);
      const sheetCells =
        (range.e.r - range.s.r + 1) * (range.e.c - range.s.c + 1);
      totalCells += sheetCells;
      if (totalCells > 100_000) {
        throw new DocumentNormalizationError("DOCUMENT_SOURCE_TOO_LARGE");
      }
      const rows = XLSX.utils.sheet_to_json<string[]>(sheet, {
        header: 1,
        raw: false,
        defval: "",
        blankrows: false,
      });
      if (!rows.length) return "";
      const width = rows.reduce((max, row) => Math.max(max, row.length), 0);
      const lines = rows.map(
        (row) =>
          `| ${Array.from({ length: width }, (_, i) =>
            escapeMarkdownTableCell(String(row[i] ?? "")),
          ).join(" | ")} |`,
      );
      lines.splice(
        1,
        0,
        `| ${Array.from({ length: width }, () => "---").join(" | ")} |`,
      );
      return `## ${name.replace(/[\r\n]/g, " ")}\n\n${lines.join("\n")}`;
    })
      .filter(Boolean)
      .join("\n\n");
  } catch (error) {
    if (error instanceof DocumentNormalizationError) throw error;
    throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
  }
}
