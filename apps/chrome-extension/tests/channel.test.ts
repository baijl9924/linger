import { describe, expect, it } from "vitest";

import { WebSocketChannel } from "../src/channel.js";

const encoder = new TextEncoder();

interface FakeSocket {
  readyState: number;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  sent: string[];
  closeCalls: Array<{ code?: number; reason?: string }>;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

function createFakeSocket(options?: { throwOnClose?: boolean }): FakeSocket {
  const socket: FakeSocket = {
    readyState: WebSocket.OPEN,
    onmessage: null,
    onclose: null,
    sent: [],
    closeCalls: [],
    send(data: string) {
      socket.sent.push(data);
    },
    close(code?: number, reason?: string) {
      socket.closeCalls.push({ code, reason });
      if (options?.throwOnClose) {
        throw new Error("Socket close failed");
      }
      if (reason !== undefined && encoder.encode(reason).byteLength > 123) {
        throw new DOMException(
          "The close reason must not be greater than 123 UTF-8 bytes.",
          "SyntaxError",
        );
      }
      socket.readyState = WebSocket.CLOSED;
    },
  };
  return socket;
}

describe("WebSocketChannel", () => {
  it("truncates long ASCII and multi-byte UTF-8 close reasons to 123 bytes without splitting code points", () => {
    const asciiSocket = createFakeSocket();
    const asciiChannel = new WebSocketChannel(
      asciiSocket as unknown as WebSocket,
    );
    let asciiClosed = 0;
    asciiChannel.onClose = () => {
      asciiClosed += 1;
    };

    const longUrl = `chrome-extension://abcdefghijklmnop/connect.html?relay=${"a".repeat(200)}`;
    asciiChannel.close(
      `Connect tab did not leave restricted URL (${longUrl}) in time`,
    );

    expect(asciiClosed).toBe(1);
    expect(asciiChannel.closed).toBe(true);
    expect(asciiSocket.closeCalls).toHaveLength(1);
    const asciiReason = asciiSocket.closeCalls[0]?.reason ?? "";
    expect(encoder.encode(asciiReason).byteLength).toBeLessThanOrEqual(123);
    expect(asciiReason.length).toBeGreaterThan(0);

    // 4-byte emoji characters (surrogate pairs in UTF-16): 40 * 4 = 160 bytes.
    // Truncating at 123 bytes must yield 30 complete emoji (120 bytes) with no
    // lone surrogate.
    const emojiSocket = createFakeSocket();
    const emojiChannel = new WebSocketChannel(
      emojiSocket as unknown as WebSocket,
    );
    let emojiClosed = 0;
    emojiChannel.onClose = () => {
      emojiClosed += 1;
    };

    emojiChannel.close("\u{1F680}".repeat(40));

    expect(emojiClosed).toBe(1);
    expect(emojiChannel.closed).toBe(true);
    const emojiReason = emojiSocket.closeCalls[0]?.reason ?? "";
    expect(encoder.encode(emojiReason).byteLength).toBe(120);
    expect(emojiReason).toBe("\u{1F680}".repeat(30));
  });

  it("still finalizes channel close and invokes onClose when ws.close throws", () => {
    const brokenSocket = createFakeSocket({ throwOnClose: true });
    const channel = new WebSocketChannel(brokenSocket as unknown as WebSocket);
    let closedCount = 0;
    channel.onClose = () => {
      closedCount += 1;
    };

    expect(() => channel.close("normal reason")).not.toThrow();
    expect(channel.closed).toBe(true);
    expect(closedCount).toBe(1);
  });
});
