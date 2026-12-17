import * as XLSX from "xlsx";
import { describe, expect, it } from "vitest";

import { normalizeDocumentContent } from "../../src/document-normalizer/document-normalizer-core.js";
import {
  SVG_MEDIA_TYPE,
  XLSX_MEDIA_TYPE,
} from "../../src/document-normalizer/document-normalizer.js";
import { decodeXmlEntities } from "../../src/document-normalizer/document-office-extract.js";

describe("office and XML entity extraction bounds", () => {
  it("drops out-of-range numeric XML entities instead of throwing RangeError on in-process SVG", async () => {
    expect(decodeXmlEntities("a&#x110000;b&#9999999;c&#65;")).toBe("abcA");

    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><text>hi&#x110000;world&#9999999;</text></svg>',
      "utf8",
    );
    const markdown = new TextDecoder().decode(
      await normalizeDocumentContent({
        filename: "bad-entity.svg",
        mediaType: SVG_MEDIA_TYPE,
        source: svg,
      }),
    );
    expect(markdown).toBe("# bad-entity.svg\n\nhiworld\n");
  });

  it("enforces the spreadsheet cell limit cumulatively across sheets", async () => {
    const workbook = XLSX.utils.book_new();
    for (let sheetIndex = 0; sheetIndex < 3; sheetIndex += 1) {
      const sheet = XLSX.utils.aoa_to_sheet([["a"]]);
      sheet["!ref"] = "A1:CV500";
      sheet["CV500"] = { t: "s", v: "z" };
      XLSX.utils.book_append_sheet(workbook, sheet, `Sheet${sheetIndex + 1}`);
    }
    const source = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });

    await expect(
      normalizeDocumentContent({
        filename: "multi-sheet.xlsx",
        mediaType: XLSX_MEDIA_TYPE,
        source,
      }),
    ).rejects.toMatchObject({
      code: "DOCUMENT_SOURCE_TOO_LARGE",
      disposition: "terminal",
    });
  });

  it("handles a 100,000-row single-column spreadsheet without call-stack overflow", async () => {
    const workbook = XLSX.utils.book_new();
    const rows = Array.from({ length: 100_000 }, (_, index) =>
      index === 0 ? ["col"] : ["v"],
    );
    XLSX.utils.book_append_sheet(
      workbook,
      XLSX.utils.aoa_to_sheet(rows),
      "Tall",
    );
    const source = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });

    const markdown = new TextDecoder().decode(
      await normalizeDocumentContent({
        filename: "tall.xlsx",
        mediaType: XLSX_MEDIA_TYPE,
        source,
      }),
    );
    expect(markdown.startsWith("## Tall\n\n| col |\n| --- |\n| v |\n")).toBe(
      true,
    );
  }, 30_000);
});
