import {
  DocumentNormalizationError,
  MAX_DOCUMENT_MARKDOWN_BYTES,
  MAX_DOCUMENT_SOURCE_BYTES,
  type DocumentNormalizationInput,
} from "./document-normalizer.js";
import {
  archiveEntryHeading,
  inflateGzip,
  listSafeZipFiles,
  stripGzipExtension,
} from "./document-archive-extract.js";
import {
  escapeMarkdownTableCell,
  extractDocText,
  extractOfficeMarkdown,
  extractSpreadsheetMarkdown,
  hasOleSignature,
  hasZipSignature,
} from "./document-office-extract.js";
import {
  codeFenceLanguage,
  isInProcessDocumentSource,
  resolveDocumentSourceKind,
} from "./document-source-kind.js";

export { isInProcessDocumentSource, resolveDocumentSourceKind };

const MAX_ARCHIVE_NESTING = 1;

function nextArchiveDepth(current: number | undefined): number {
  const depth = current ?? 0;
  if (depth >= MAX_ARCHIVE_NESTING) {
    throw new DocumentNormalizationError("DOCUMENT_SOURCE_UNSUPPORTED");
  }
  return depth + 1;
}

export async function normalizeDocumentContent(
  input: DocumentNormalizationInput,
  maxOutputBytes = MAX_DOCUMENT_MARKDOWN_BYTES,
): Promise<Uint8Array> {
  if (input.source.byteLength > MAX_DOCUMENT_SOURCE_BYTES) {
    throw new DocumentNormalizationError("DOCUMENT_SOURCE_TOO_LARGE");
  }
  const kind = resolveDocumentSourceKind(input);
  let markdown: string;
  switch (kind) {
    case "pdf":
      markdown = await (
        await import("./document-pdf-extract.js")
      ).extractPdfMarkdown(input.source);
      break;
    case "doc":
      markdown = hasZipSignature(input.source)
        ? await extractOfficeMarkdown(input.source, "docx")
        : await extractDocText(input.source);
      break;
    case "docx":
      markdown = hasOleSignature(input.source)
        ? await extractDocText(input.source)
        : await extractOfficeMarkdown(input.source, "docx");
      break;
    case "xlsx":
      markdown = await extractSpreadsheetMarkdown(input.source);
      break;
    case "pptx":
    case "odt":
    case "ods":
    case "odp":
    case "epub":
      markdown = await extractOfficeMarkdown(input.source, kind);
      break;
    case "mail":
      markdown = await (
        await import("./document-mail-extract.js")
      ).extractMailMarkdown(input.source);
      break;
    case "zip":
      markdown = await extractZipMarkdown(input, maxOutputBytes);
      break;
    case "gzip":
      markdown = await extractGzipMarkdown(input, maxOutputBytes);
      break;
    case "svg":
      markdown = (await import("./document-svg-extract.js")).svgToMarkdown(
        decodeUtf8Text(input.source),
        input.filename,
      );
      break;
    case "html":
      decodeUtf8Text(input.source);
      markdown = await extractOfficeMarkdown(input.source, "html");
      break;
    case "csv":
      markdown = delimitedToMarkdown(
        decodeUtf8Text(input.source),
        ",",
        maxOutputBytes,
      );
      break;
    case "tsv":
      markdown = delimitedToMarkdown(
        decodeUtf8Text(input.source),
        "\t",
        maxOutputBytes,
      );
      break;
    case "json":
      markdown = jsonToMarkdown(decodeUtf8Text(input.source));
      break;
    case "xml":
      markdown = fencedBlock("xml", decodeUtf8Text(input.source));
      break;
    case "yaml":
      markdown = fencedBlock("yaml", decodeUtf8Text(input.source));
      break;
    case "code":
      markdown = fencedBlock(
        codeFenceLanguage(input.filename),
        decodeUtf8Text(input.source),
      );
      break;
    case "markdown":
    case "plain":
      markdown = decodeUtf8Text(input.source);
      break;
    default:
      throw new DocumentNormalizationError("DOCUMENT_SOURCE_UNSUPPORTED");
  }
  return canonicalizeMarkdown(markdown, maxOutputBytes);
}

export function canonicalizeMarkdown(
  markdown: string,
  maxOutputBytes = MAX_DOCUMENT_MARKDOWN_BYTES,
): Uint8Array {
  const normalized = markdown
    .replace(/^\uFEFF/u, "")
    .replace(/\r\n?/gu, "\n")
    .normalize("NFC")
    .replace(/\n+$/u, "");
  if (!normalized.trim()) {
    throw new DocumentNormalizationError("DOCUMENT_SOURCE_EMPTY");
  }
  const encoded = new TextEncoder().encode(`${normalized}\n`);
  if (encoded.byteLength > maxOutputBytes) {
    throw new DocumentNormalizationError("DOCUMENT_MARKDOWN_TOO_LARGE");
  }
  return encoded;
}

async function extractZipMarkdown(
  input: DocumentNormalizationInput,
  maxOutputBytes: number,
): Promise<string> {
  const nestedDepth = nextArchiveDepth(input.archiveDepth);
  const entries = await listSafeZipFiles(input.source);
  const sections: string[] = [];
  let usedBytes = 0;
  for (const entry of entries) {
    const prefix = `## ${archiveEntryHeading(entry.filename)}\n\n`;
    const prefixBytes = utf8NfcByteLength(prefix);
    const joinBytes = sections.length > 0 ? 1 : 0;
    const remainingBytes = Math.max(
      0,
      maxOutputBytes - usedBytes - joinBytes - prefixBytes,
    );
    try {
      const markdown = await normalizeDocumentContent(
        {
          archiveDepth: nestedDepth,
          filename: entry.filename,
          mediaType: "application/octet-stream",
          source: entry.bytes,
        },
        remainingBytes,
      );
      const body = new TextDecoder().decode(markdown).replace(/\n$/u, "");
      if (!body) continue;
      sections.push(`${prefix}${body}`);
      usedBytes += joinBytes + prefixBytes + markdown.byteLength;
    } catch (error) {
      if (!(error instanceof DocumentNormalizationError)) throw error;
      if (
        error.code === "DOCUMENT_SOURCE_TOO_LARGE" ||
        error.code === "DOCUMENT_MARKDOWN_TOO_LARGE"
      ) {
        throw error;
      }
    }
  }
  return sections.join("\n\n");
}

async function extractGzipMarkdown(
  input: DocumentNormalizationInput,
  maxOutputBytes: number,
): Promise<string> {
  const nestedDepth = nextArchiveDepth(input.archiveDepth);
  const inflated = inflateGzip(input.source);
  return new TextDecoder().decode(
    await normalizeDocumentContent(
      {
        archiveDepth: nestedDepth,
        filename: stripGzipExtension(input.filename),
        mediaType: "application/octet-stream",
        source: inflated,
      },
      maxOutputBytes,
    ),
  );
}

function decodeUtf8Text(source: Uint8Array): string {
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(source);
  } catch {
    throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
  }
  if (decoded.includes("\u0000")) {
    throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
  }
  return decoded;
}

interface DelimitedTableDimensions {
  rowCount: number;
  width: number;
}

function utf8NfcByteLength(value: string): number {
  const rawBytes = Buffer.byteLength(value, "utf8");
  return rawBytes === value.length
    ? rawBytes
    : Buffer.byteLength(value.normalize("NFC"), "utf8");
}

function isNonWhitespaceChar(
  text: string,
  index: number,
  code: number,
): boolean {
  if (code > 0x20 && code < 0x7f) return true;
  if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
    return false;
  }
  return text[index]!.trim().length > 0;
}

function delimitedToMarkdown(
  text: string,
  delimiter: string,
  maxOutputBytes: number,
): string {
  const { rowCount, width } = scanDelimitedRows(text, delimiter);
  if (rowCount === 0) {
    throw new DocumentNormalizationError("DOCUMENT_SOURCE_EMPTY");
  }
  // Every data row emits at least "| " + (width - 1) * " | " + " |\n"
  // (3 * width + 2 bytes) and the separator emits 6 * width + 2 bytes.
  const minBytes = rowCount * (3 * width + 2) + (6 * width + 2);
  if (minBytes > maxOutputBytes) {
    throw new DocumentNormalizationError("DOCUMENT_MARKDOWN_TOO_LARGE");
  }
  const separator = `| ${Array.from({ length: width }, () => "---").join(" | ")} |`;
  const lines: string[] = [];
  let totalBytes = separator.length + 1;
  let emittedRows = 0;
  scanDelimitedRows(text, delimiter, width, (row) => {
    for (let col = 0; col < row.length; col += 1) {
      row[col] = escapeMarkdownTableCell(row[col]!);
    }
    while (row.length < width) {
      row.push("");
    }
    const line = `| ${row.join(" | ")} |`;
    totalBytes += utf8NfcByteLength(line) + 1;
    if (totalBytes > maxOutputBytes) {
      throw new DocumentNormalizationError("DOCUMENT_MARKDOWN_TOO_LARGE");
    }
    lines.push(line);
    if (emittedRows === 0) {
      lines.push(separator);
    }
    emittedRows += 1;
  });
  return lines.join("\n");
}

// Pass 1 omits onRow to validate quotes and measure dimensions without
// allocating cells or rows; pass 2 streams one row at a time within maxColumns.
function scanDelimitedRows(
  text: string,
  delimiter: string,
  maxColumns = 0,
  onRow?: (row: string[]) => void,
): DelimitedTableDimensions {
  const delimiterCode = delimiter.charCodeAt(0);
  let rowCount = 0;
  let width = 0;
  let rowCols = 0;
  let row: string[] = [];
  let field = "";
  let rowHasText = false;
  let discardRow = false;
  let inQuotes = false;
  let segmentStart = 0;

  const flushSegment = (end: number): void => {
    if (end <= segmentStart) return;
    if (!onRow) {
      for (let i = segmentStart; i < end && !rowHasText; i += 1) {
        if (isNonWhitespaceChar(text, i, text.charCodeAt(i))) {
          rowHasText = true;
        }
      }
      return;
    }
    if (discardRow) return;
    const chunk = text.slice(segmentStart, end);
    if (!rowHasText && chunk.trim().length > 0) rowHasText = true;
    field += chunk;
  };

  const finishField = (): void => {
    rowCols += 1;
    if (!onRow) return;
    if (!discardRow) {
      if (row.length < maxColumns) {
        row.push(field);
      } else {
        discardRow = true;
        row = [];
      }
    }
    field = "";
  };

  const finishRow = (): void => {
    finishField();
    if (rowHasText) {
      rowCount += 1;
      if (rowCols > width) width = rowCols;
      if (onRow && !discardRow) onRow(row);
    }
    rowCols = 0;
    row = [];
    rowHasText = false;
    discardRow = false;
  };

  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (inQuotes) {
      if (code === 0x22) {
        flushSegment(index);
        if (text.charCodeAt(index + 1) === 0x22) {
          rowHasText = true;
          if (onRow && !discardRow) field += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
        segmentStart = index + 1;
      }
      continue;
    }
    if (code === 0x22) {
      flushSegment(index);
      inQuotes = true;
      segmentStart = index + 1;
      continue;
    }
    if (code === delimiterCode) {
      flushSegment(index);
      finishField();
      segmentStart = index + 1;
      continue;
    }
    if (code === 0x0a) {
      flushSegment(index);
      finishRow();
      segmentStart = index + 1;
      continue;
    }
    if (code === 0x0d) {
      flushSegment(index);
      segmentStart = index + 1;
    }
  }
  if (inQuotes) {
    throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
  }
  flushSegment(text.length);
  if (rowHasText) {
    finishRow();
  }
  return { rowCount, width };
}

function jsonToMarkdown(text: string): string {
  try {
    // Node 26 provides raw JSON values; the project's ES2022 types omit them.
    const json = JSON as typeof JSON & {
      rawJSON(source: string): unknown;
    };
    const parsed: unknown = JSON.parse(
      text,
      (_key: string, value: unknown, context?: { source?: string }): unknown =>
        typeof value === "number" && context?.source !== undefined
          ? json.rawJSON(context.source)
          : value,
    );
    return fencedBlock("json", JSON.stringify(parsed, null, 2));
  } catch {
    throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
  }
}

function fencedBlock(language: string, body: string): string {
  const normalized = body.replace(/^\uFEFF/u, "").replace(/\n+$/u, "");
  let fenceLength = 3;
  for (const run of normalized.matchAll(/`+/gu)) {
    fenceLength = Math.max(fenceLength, run[0].length + 1);
  }
  const fence = "`".repeat(fenceLength);
  const info = /^[^`\r\n]*$/u.test(language) ? language : "text";
  return `${fence}${info}\n${normalized}\n${fence}`;
}
