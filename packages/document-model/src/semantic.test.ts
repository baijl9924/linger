import { BlockNoteEditor } from "@blocknote/core";
import type { PartialBlock } from "@blocknote/core";
import { blocksToYXmlFragment } from "@blocknote/core/yjs";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";

import {
  attachRoomDocumentCommentAnchor,
  fingerprintRoomDocumentState,
  inspectRoomDocumentState,
  exportRoomDocumentRevision,
  applyRoomDocumentSemanticMutation,
  readRoomDocumentBlocks,
  RoomDocumentModelError,
} from "./index.js";

describe("Room Document semantic mutation model", () => {
  it("round-trips native HTML with stable blocks and keeps the title", async () => {
    const state = stateWithBlocks([
      { id: "first", type: "heading", content: "Original" },
      { id: "second", type: "paragraph", content: "Retained" },
    ]);
    const exported = await exportRoomDocumentRevision({
      revisionId: "revision_test",
      schemaVersion: 1,
      state: {
        stateBytes: state,
        bytesSha256: stateDigest(state),
        stateVector: Y.encodeStateVectorFromUpdate(state),
        stateHash: stateDigest(state),
        stateHashVersion: 1,
        completeReferences: inspectRoomDocumentState(state).completeReferences,
        warnings: [],
      },
      assetManifest: [],
      format: "html",
    });
    const html = new TextDecoder()
      .decode(exported.bytes)
      .replace("Original", "Edited");
    const input = {
      mutationId: "replacement-1",
      schemaVersion: "blocknote-semantic-v1" as const,
      currentTitle: "Keep title",
      stateBytes: state,
      allowedDocumentAssetIds: [],
      operations: [{ kind: "replace_body_html" as const, html }],
    };
    const result = applyRoomDocumentSemanticMutation(input);
    expect(result.status).toBe("applied");
    if (result.status !== "applied") throw new Error("conflict");
    expect(result.title).toBe("Keep title");
    expect(readRoomDocumentBlocks(result.stateBytes)).toMatchObject([
      { id: "first", type: "heading", content: [{ text: "Edited" }] },
      { id: "second", content: [{ text: "Retained" }] },
    ]);
    expect(applyRoomDocumentSemanticMutation(input)).toEqual(result);
    const invalid = document.createElement("div");
    invalid.innerHTML = html;
    invalid.querySelector("[data-id=second]")!.setAttribute("data-id", "first");
    expect(() =>
      applyRoomDocumentSemanticMutation({
        ...input,
        operations: [{ kind: "replace_body_html", html: invalid.innerHTML }],
      }),
    ).toThrow();
    expect(() =>
      applyRoomDocumentSemanticMutation({
        ...input,
        operations: [{ kind: "replace_body_html", html: "<p>No IDs</p>" }],
      }),
    ).toThrow();
  });
  it("preserves image references and nested lists, rejecting unsupported HTML and comment anchors", async () => {
    const state = stateWithBlocks([
      {
        id: "image",
        type: "image",
        props: { url: "document-asset:asset_image", caption: "Chart" },
      },
      {
        id: "list",
        type: "bulletListItem",
        content: "Parent",
        children: [{ id: "child", type: "bulletListItem", content: "Child" }],
      },
    ]);
    const exported = await exportRoomDocumentRevision({
      revisionId: "revision_image",
      schemaVersion: 1,
      state: {
        stateBytes: state,
        bytesSha256: stateDigest(state),
        stateVector: Y.encodeStateVectorFromUpdate(state),
        stateHash: stateDigest(state),
        stateHashVersion: 1,
        completeReferences: inspectRoomDocumentState(state).completeReferences,
        warnings: [],
      },
      assetManifest: [
        {
          id: "asset_image",
          mediaType: "image/png",
          sizeBytes: 1,
          sha256: "a".repeat(64),
          title: "Chart",
        },
      ],
      format: "html",
    });
    const html = new TextDecoder().decode(exported.bytes);
    const input = {
      mutationId: "replace-image",
      schemaVersion: "blocknote-semantic-v1" as const,
      currentTitle: "Title",
      stateBytes: state,
      allowedDocumentAssetIds: ["asset_image"],
      operations: [
        {
          kind: "replace_body_html" as const,
          html: html.replace("Parent", "Edited parent"),
        },
      ],
    };
    const result = applyRoomDocumentSemanticMutation(input);
    if (result.status !== "applied") throw new Error("conflict");
    expect(result.completeReferences.documentAssetIds).toEqual(["asset_image"]);
    expect(readRoomDocumentBlocks(result.stateBytes)[1]).toMatchObject({
      id: "list",
      content: [{ text: "Edited parent" }],
      children: [{ id: "child", content: [{ text: "Child" }] }],
    });
    expect(() =>
      applyRoomDocumentSemanticMutation({
        ...input,
        allowedDocumentAssetIds: [],
      }),
    ).toThrow();
    expect(() =>
      applyRoomDocumentSemanticMutation({
        ...input,
        operations: [
          { kind: "replace_body_html", html: html + "<p>Untracked text</p>" },
        ],
      }),
    ).toThrow();
    expect(() =>
      applyRoomDocumentSemanticMutation({
        ...input,
        stateBytes: stateWithCommentRanges("Commented", [
          { offset: 0, length: 3, threadId: "thread_existing" },
        ]),
      }),
    ).toThrow(/comment/);
  });

  it("applies stable block operations deterministically and returns the complete result", () => {
    const state = stateWithBlocks([
      { id: "before", type: "paragraph", content: "Before" },
      { id: "target", type: "paragraph", content: "Old" },
      { id: "after", type: "paragraph", content: "After" },
    ]);
    const input: Parameters<typeof applyRoomDocumentSemanticMutation>[0] = {
      mutationId: "document_semantic_mutation_01",
      schemaVersion: "blocknote-semantic-v1" as const,
      currentTitle: "Original title",
      stateBytes: state,
      allowedDocumentAssetIds: [] as string[],
      operations: [
        { kind: "set_title" as const, title: "Agent title" },
        {
          kind: "insert_blocks" as const,
          position: "after" as const,
          stableBlockId: "before",
          blocks: [{ id: "inserted", type: "paragraph", content: "Inserted" }],
        },
        {
          kind: "update_block" as const,
          stableBlockId: "target",
          block: {
            id: "target",
            type: "heading",
            props: { level: 2 as const },
            content: "Updated",
          },
        },
        { kind: "delete_blocks" as const, stableBlockIds: ["after"] },
      ],
    };

    const first = applyRoomDocumentSemanticMutation(input);
    const replayed = applyRoomDocumentSemanticMutation(input);
    expect(first).toEqual(replayed);
    expect(first.status).toBe("applied");
    if (first.status !== "applied")
      throw new Error("expected applied mutation");
    expect(first.title).toBe("Agent title");
    expect(first.updateSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(first.stateBytesSha256).toBe(first.stateHash);
    expect(first.completeReferences).toEqual({
      documentAssetIds: [],
      documentThreadIds: [],
    });

    const applied = new Y.Doc({ gc: true });
    Y.applyUpdate(applied, state);
    Y.applyUpdate(applied, first.update);
    expect(
      readRoomDocumentBlocks(Y.encodeStateAsUpdate(applied)),
    ).toMatchObject([
      { id: "before", content: [{ text: "Before" }] },
      { id: "inserted", content: [{ text: "Inserted" }] },
      { id: "target", type: "heading", content: [{ text: "Updated" }] },
    ]);
    expect(Y.encodeStateVector(applied)).toEqual(first.endStateVector);
  });

  it.each(["update_block", "replace_blocks"] as const)(
    "%s retains the stable IDs and content of the replaced block's descendants",
    (kind) => {
      const state = stateWithBlocks([
        {
          id: "parent",
          type: "paragraph",
          content: "Original parent",
          children: [
            {
              id: "child",
              type: "paragraph",
              content: [
                {
                  type: "text",
                  text: "Retained child",
                  styles: { bold: true },
                },
              ],
              children: [
                {
                  id: "image",
                  type: "image",
                  props: {
                    url: "document-asset:asset_image",
                    caption: "Retained chart",
                  },
                },
              ],
            },
          ],
        },
        { id: "outside", type: "paragraph", content: "Unchanged neighbor" },
      ]);
      const before = readRoomDocumentBlocks(state);
      const parent = before[0]!;
      if (parent.type !== "paragraph") throw new Error("expected paragraph");
      const block = { ...parent, content: "Updated parent" };
      const input: Parameters<typeof applyRoomDocumentSemanticMutation>[0] = {
        mutationId: "replace-retained-descendants",
        schemaVersion: "blocknote-semantic-v1",
        currentTitle: "Title",
        stateBytes: state,
        allowedDocumentAssetIds: ["asset_image"],
        operations:
          kind === "update_block"
            ? [{ kind, stableBlockId: "parent", block }]
            : [{ kind, stableBlockIds: ["parent"], blocks: [block] }],
      };
      const result = applyRoomDocumentSemanticMutation(input);
      expect(result.status).toBe("applied");
      if (result.status !== "applied") throw new Error("conflict");
      const after = readRoomDocumentBlocks(result.stateBytes);
      expect(after[0]).toMatchObject({
        id: "parent",
        content: [{ text: "Updated parent" }],
      });
      expect(after[0]!.children).toEqual(before[0]!.children);
      expect(after[1]).toEqual(before[1]);
      expect(result.completeReferences.documentAssetIds).toEqual([
        "asset_image",
      ]);
      expect(readRoomDocumentBlocks(state)).toEqual(before);
      expect(applyRoomDocumentSemanticMutation(input)).toEqual(result);
      const applied = new Y.Doc();
      try {
        Y.applyUpdate(applied, state);
        Y.applyUpdate(applied, result.update);
        expect(fingerprintRoomDocumentState(applied)).toBe(result.stateHash);
      } finally {
        applied.destroy();
      }
      const colliding = {
        ...block,
        children: [
          { id: "outside", type: "paragraph" as const, content: "Collision" },
        ],
      };
      expect(() =>
        applyRoomDocumentSemanticMutation({
          ...input,
          operations:
            kind === "update_block"
              ? [{ kind, stableBlockId: "parent", block: colliding }]
              : [{ kind, stableBlockIds: ["parent"], blocks: [colliding] }],
        }),
      ).toThrow(/already exist/);
    },
  );

  it("conflicts on missing or structurally ambiguous stable block targets", () => {
    const state = stateWithBlocks([
      { id: "one", type: "paragraph", content: "One" },
      { id: "two", type: "paragraph", content: "Two" },
      { id: "three", type: "paragraph", content: "Three" },
    ]);
    const base = {
      mutationId: "document_semantic_mutation_conflict",
      schemaVersion: "blocknote-semantic-v1" as const,
      currentTitle: "Title",
      stateBytes: state,
      allowedDocumentAssetIds: [] as string[],
    };
    expect(
      applyRoomDocumentSemanticMutation({
        ...base,
        operations: [
          {
            kind: "update_block",
            stableBlockId: "missing",
            block: { id: "missing", type: "paragraph", content: "No" },
          },
        ],
      }),
    ).toEqual({ status: "conflicted", reason: "missing_block" });
    expect(
      applyRoomDocumentSemanticMutation({
        ...base,
        operations: [
          {
            kind: "replace_blocks",
            stableBlockIds: ["one", "three"],
            blocks: [{ id: "replacement", type: "paragraph", content: "No" }],
          },
        ],
      }),
    ).toEqual({ status: "conflicted", reason: "noncontiguous_blocks" });
  });

  it("does not rewrite BlockNote state for a title-only mutation", () => {
    const state = stateWithBlocks([
      { id: "one", type: "paragraph", content: "Body" },
    ]);
    const result = applyRoomDocumentSemanticMutation({
      mutationId: "document_semantic_mutation_title",
      schemaVersion: "blocknote-semantic-v1",
      currentTitle: "Before",
      stateBytes: state,
      allowedDocumentAssetIds: [],
      operations: [{ kind: "set_title", title: "After" }],
    });
    expect(result.status).toBe("applied");
    if (result.status !== "applied") throw new Error("expected title mutation");
    expect(result.title).toBe("After");
    expect(result.update).toHaveLength(0);
    expect(result.stateBytes).toEqual(state);
  });

  it("replaces exactly one attached Comment selection and preserves its mark", () => {
    const state = stateWithCommentRanges("Before old after", [
      { offset: 7, length: 3, threadId: "thread_1" },
    ]);
    const result = applyRoomDocumentSemanticMutation({
      mutationId: "document_comment_replacement_1",
      schemaVersion: "blocknote-semantic-v1",
      currentTitle: "Title",
      stateBytes: state,
      allowedDocumentAssetIds: [],
      operations: [
        {
          kind: "replace_comment_text",
          threadId: "thread_1",
          replacement: "precise text",
        },
      ],
    });

    expect(result.status).toBe("applied");
    if (result.status !== "applied") {
      throw new Error("expected applied Comment replacement");
    }
    expect(result.completeReferences.documentThreadIds).toEqual(["thread_1"]);
    const applied = new Y.Doc({ gc: true });
    Y.applyUpdate(applied, result.stateBytes);
    const text = firstXmlText(applied.getXmlFragment("prosemirror"));
    const delta = text.toDelta() as Array<{
      insert: string;
      attributes?: Record<string, unknown>;
    }>;
    expect(delta.map(({ insert }) => insert).join("")).toBe(
      "Before precise text after",
    );
    expect(delta).toContainEqual({
      insert: "precise text",
      attributes: {
        comment: { orphan: false, threadId: "thread_1" },
      },
    });
  });

  it("conflicts when a Comment selection is missing or ambiguous", () => {
    const base = {
      mutationId: "document_comment_replacement_conflict",
      schemaVersion: "blocknote-semantic-v1" as const,
      currentTitle: "Title",
      allowedDocumentAssetIds: [] as string[],
      operations: [
        {
          kind: "replace_comment_text" as const,
          threadId: "thread_1",
          replacement: "replacement",
        },
      ],
    };
    expect(
      applyRoomDocumentSemanticMutation({
        ...base,
        stateBytes: stateWithBlocks([
          { id: "one", type: "paragraph", content: "No selection" },
        ]),
      }),
    ).toEqual({ status: "conflicted", reason: "missing_comment_selection" });
    expect(
      applyRoomDocumentSemanticMutation({
        ...base,
        stateBytes: stateWithCommentRanges("one gap two", [
          { offset: 0, length: 3, threadId: "thread_1" },
          { offset: 8, length: 3, threadId: "thread_1" },
        ]),
      }),
    ).toEqual({
      status: "conflicted",
      reason: "ambiguous_comment_selection",
    });
  });

  it("conflicts when replacing a Comment selection that partially overlaps another Comment", () => {
    const initial = stateWithBlocks([
      { id: "p1", type: "paragraph", content: "alpha beta gamma" },
    ]);
    const suffixOverlap = attachRoomDocumentCommentAnchor({
      attachmentOperationId: "attach-2",
      threadId: "thread_2",
      stateBytes: attachRoomDocumentCommentAnchor({
        attachmentOperationId: "attach-1",
        threadId: "thread_1",
        stateBytes: initial,
        quotedText: "alpha beta",
        blockId: "p1",
        contextBefore: "",
        contextAfter: " gamma",
      }).stateBytes,
      quotedText: "beta gamma",
      blockId: "p1",
      contextBefore: "alpha ",
      contextAfter: "",
    }).stateBytes;

    expect(
      applyRoomDocumentSemanticMutation({
        mutationId: "comment-replace-suffix-overlap",
        schemaVersion: "blocknote-semantic-v1",
        currentTitle: "Title",
        stateBytes: suffixOverlap,
        allowedDocumentAssetIds: [],
        operations: [
          {
            kind: "replace_comment_text",
            threadId: "thread_1",
            replacement: "replaced",
          },
        ],
      }),
    ).toEqual({
      status: "conflicted",
      reason: "ambiguous_comment_selection",
    });

    const prefixOverlap = attachRoomDocumentCommentAnchor({
      attachmentOperationId: "attach-4",
      threadId: "thread_2",
      stateBytes: attachRoomDocumentCommentAnchor({
        attachmentOperationId: "attach-3",
        threadId: "thread_1",
        stateBytes: initial,
        quotedText: "alpha beta",
        blockId: "p1",
        contextBefore: "",
        contextAfter: " gamma",
      }).stateBytes,
      quotedText: "alpha",
      blockId: "p1",
      contextBefore: "",
      contextAfter: " beta gamma",
    }).stateBytes;

    expect(
      applyRoomDocumentSemanticMutation({
        mutationId: "comment-replace-prefix-overlap",
        schemaVersion: "blocknote-semantic-v1",
        currentTitle: "Title",
        stateBytes: prefixOverlap,
        allowedDocumentAssetIds: [],
        operations: [
          {
            kind: "replace_comment_text",
            threadId: "thread_1",
            replacement: "replaced",
          },
        ],
      }),
    ).toEqual({
      status: "conflicted",
      reason: "ambiguous_comment_selection",
    });

    // A selection fully enclosed by a finite outer Comment preserves both anchors
    // without expanding either mark past its original boundaries.
    const framed = stateWithBlocks([
      { id: "p1", type: "paragraph", content: "start alpha beta gamma end" },
    ]);
    const nestedInsideOuter = attachRoomDocumentCommentAnchor({
      attachmentOperationId: "attach-6",
      threadId: "thread_1",
      stateBytes: attachRoomDocumentCommentAnchor({
        attachmentOperationId: "attach-5",
        threadId: "thread_2",
        stateBytes: framed,
        quotedText: "alpha beta gamma",
        blockId: "p1",
        contextBefore: "start ",
        contextAfter: " end",
      }).stateBytes,
      quotedText: "beta",
      blockId: "p1",
      contextBefore: "start alpha ",
      contextAfter: " gamma end",
    }).stateBytes;

    const nestedResult = applyRoomDocumentSemanticMutation({
      mutationId: "comment-replace-nested-in-outer",
      schemaVersion: "blocknote-semantic-v1",
      currentTitle: "Title",
      stateBytes: nestedInsideOuter,
      allowedDocumentAssetIds: [],
      operations: [
        {
          kind: "replace_comment_text",
          threadId: "thread_1",
          replacement: "BETA",
        },
      ],
    });
    expect(nestedResult.status).toBe("applied");
    if (nestedResult.status !== "applied") {
      throw new Error("expected enclosed Comment replacement to apply");
    }
    expect(nestedResult.completeReferences.documentThreadIds).toEqual([
      "thread_1",
      "thread_2",
    ]);
    const applied = new Y.Doc({ gc: true });
    try {
      Y.applyUpdate(applied, nestedResult.stateBytes);
      const delta = firstXmlText(
        applied.getXmlFragment("prosemirror"),
      ).toDelta() as Array<{
        insert: string;
        attributes?: Record<string, unknown>;
      }>;
      const segmentThreads = delta.map((segment) => ({
        insert: segment.insert,
        threads: Object.values(segment.attributes ?? {})
          .filter(
            (value): value is { threadId: string } =>
              value !== null &&
              typeof value === "object" &&
              "threadId" in value &&
              typeof value.threadId === "string",
          )
          .map((value) => value.threadId)
          .sort(),
      }));
      expect(segmentThreads).toEqual([
        { insert: "start ", threads: [] },
        { insert: "alpha ", threads: ["thread_2"] },
        { insert: "BETA", threads: ["thread_1", "thread_2"] },
        { insert: " gamma", threads: ["thread_2"] },
        { insert: " end", threads: [] },
      ]);
    } finally {
      applied.destroy();
    }

    // Replacing an outer Comment that strictly encloses an inner Comment conflicts
    // instead of dropping the inner anchor.
    expect(
      applyRoomDocumentSemanticMutation({
        mutationId: "comment-replace-outer-over-inner",
        schemaVersion: "blocknote-semantic-v1",
        currentTitle: "Title",
        stateBytes: nestedInsideOuter,
        allowedDocumentAssetIds: [],
        operations: [
          {
            kind: "replace_comment_text",
            threadId: "thread_2",
            replacement: "replaced outer",
          },
        ],
      }),
    ).toEqual({
      status: "conflicted",
      reason: "ambiguous_comment_selection",
    });

    // Inline formatting splits within a single Comment still merge cleanly.
    const styledDoc = new Y.Doc({ gc: true });
    let styledState: Uint8Array;
    try {
      Y.applyUpdate(styledDoc, initial);
      const styledText = firstXmlText(styledDoc.getXmlFragment("prosemirror"));
      styledText.format(6, 4, { bold: true });
      styledState = Y.encodeStateAsUpdate(styledDoc);
    } finally {
      styledDoc.destroy();
    }
    const styledCommented = attachRoomDocumentCommentAnchor({
      attachmentOperationId: "attach-7",
      threadId: "thread_1",
      stateBytes: styledState,
      quotedText: "alpha beta",
      blockId: "p1",
      contextBefore: "",
      contextAfter: " gamma",
    }).stateBytes;
    const styledResult = applyRoomDocumentSemanticMutation({
      mutationId: "comment-replace-styled",
      schemaVersion: "blocknote-semantic-v1",
      currentTitle: "Title",
      stateBytes: styledCommented,
      allowedDocumentAssetIds: [],
      operations: [
        {
          kind: "replace_comment_text",
          threadId: "thread_1",
          replacement: "unified",
        },
      ],
    });
    expect(styledResult.status).toBe("applied");
    if (styledResult.status !== "applied") {
      throw new Error("expected styled Comment replacement to apply");
    }
    const styledApplied = new Y.Doc({ gc: true });
    try {
      Y.applyUpdate(styledApplied, styledResult.stateBytes);
      const styledDelta = firstXmlText(
        styledApplied.getXmlFragment("prosemirror"),
      ).toDelta() as Array<{ insert: string }>;
      expect(styledDelta.map(({ insert }) => insert).join("")).toBe(
        "unified gamma",
      );
    } finally {
      styledApplied.destroy();
    }
  });

  it("rejects unpinned Asset references and oversized operation lists", () => {
    const state = stateWithBlocks([
      { id: "one", type: "paragraph", content: "One" },
    ]);
    expect(() =>
      applyRoomDocumentSemanticMutation({
        mutationId: "document_semantic_mutation_asset",
        schemaVersion: "blocknote-semantic-v1",
        currentTitle: "Title",
        stateBytes: state,
        allowedDocumentAssetIds: [],
        operations: [
          {
            kind: "insert_blocks",
            position: "after",
            stableBlockId: "one",
            blocks: [
              {
                id: "asset",
                type: "image",
                props: { url: "document-asset:not_pinned" },
              },
            ],
          },
        ],
      }),
    ).toThrow(RoomDocumentModelError);
    expect(() =>
      applyRoomDocumentSemanticMutation({
        mutationId: "document_semantic_mutation_limit",
        schemaVersion: "blocknote-semantic-v1",
        currentTitle: "Title",
        stateBytes: state,
        allowedDocumentAssetIds: [],
        operations: Array.from({ length: 65 }, () => ({
          kind: "set_title" as const,
          title: "Title",
        })),
      }),
    ).toThrow(RoomDocumentModelError);
  });
});

function stateWithBlocks(blocks: PartialBlock[]): Uint8Array {
  const document = new Y.Doc({ gc: true });
  const editor = BlockNoteEditor.create({ initialContent: blocks });
  try {
    blocksToYXmlFragment(
      editor,
      editor.document,
      document.getXmlFragment("prosemirror"),
    );
  } finally {
    editor.unmount();
  }
  return Y.encodeStateAsUpdate(document);
}

function stateWithCommentRanges(
  content: string,
  ranges: readonly {
    offset: number;
    length: number;
    threadId: string;
  }[],
): Uint8Array {
  const state = stateWithBlocks([
    { id: "commented", type: "paragraph", content },
  ]);
  const document = new Y.Doc({ gc: true });
  Y.applyUpdate(document, state);
  const text = firstXmlText(document.getXmlFragment("prosemirror"));
  for (const range of ranges) {
    text.format(range.offset, range.length, {
      comment: { orphan: false, threadId: range.threadId },
    });
  }
  return Y.encodeStateAsUpdate(document);
}

function firstXmlText(root: Y.XmlFragment | Y.XmlElement): Y.XmlText {
  const pending = [...root.toArray()];
  while (pending.length > 0) {
    const node = pending.shift();
    if (node instanceof Y.XmlText) return node;
    if (node instanceof Y.XmlElement) pending.push(...node.toArray());
  }
  throw new Error("Expected BlockNote paragraph text");
}

function stateDigest(bytes: Uint8Array) {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, bytes);
  return fingerprintRoomDocumentState(doc);
}
