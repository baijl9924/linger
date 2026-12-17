import {
  HocuspocusProvider,
  HocuspocusProviderWebsocket,
} from "@hocuspocus/provider";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

import {
  connectRealtimeClient,
  memoryBodies,
  signConnectionToken,
  startRealtimeServer,
  wsUrl,
} from "./realtime-test-support.js";

describe("Document realtime session expiry", () => {
  // The short lifetime leaves the handshake time to finish before expiry.
  it.each([2_000, 30 * 24 * 60 * 60_000])(
    "honors the connection token expiry without overflowing a %i ms lifetime",
    async (expiresInMs) => {
      const { bodies } = await memoryBodies();
      const realtime = await startRealtimeServer(bodies);
      let closeConnection!: (event: { code: number; reason: string }) => void;
      const closed = new Promise<{ code: number; reason: string }>(
        (resolve) => {
          closeConnection = resolve;
        },
      );
      const onClose = vi.fn(closeConnection);
      const client = await connectRealtimeClient({
        token: "expiring",
        expiresInMs,
        url: wsUrl(realtime.address),
        onClose,
      });

      try {
        if (expiresInMs > 2_000) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          expect(onClose).not.toHaveBeenCalled();
          return;
        }
        await expect(closed).resolves.toMatchObject({
          code: 1000,
          reason: "Document session expired",
        });
      } finally {
        client.provider.destroy();
        await realtime.destroy();
      }
    },
    15_000,
  );

  it("keeps per-document expiry timers isolated on a multiplexed WebSocket", async () => {
    const { bodies, initial } = await memoryBodies();
    const longDocId = "document_realtime_mux_long";
    const expiringDocId = "document_realtime_mux_expiring";
    bodies.put(initial, { documentId: longDocId });
    bodies.put(initial, { documentId: expiringDocId });
    const realtime = await startRealtimeServer(bodies);
    const socket = new HocuspocusProviderWebsocket({
      url: wsUrl(realtime.address),
    });

    let resolveLongSynced!: () => void;
    let rejectLongSynced!: (error: Error) => void;
    const longSynced = new Promise<void>((resolve, reject) => {
      resolveLongSynced = resolve;
      rejectLongSynced = reject;
    });
    let resolveExpiringSynced!: () => void;
    let rejectExpiringSynced!: (error: Error) => void;
    const expiringSynced = new Promise<void>((resolve, reject) => {
      resolveExpiringSynced = resolve;
      rejectExpiringSynced = reject;
    });
    let resolveExpiringClosed!: (event: {
      code: number;
      reason: string;
    }) => void;
    const expiringClosed = new Promise<{ code: number; reason: string }>(
      (resolve) => {
        resolveExpiringClosed = resolve;
      },
    );

    const longProvider = new HocuspocusProvider({
      document: new Y.Doc({ gc: true }),
      name: longDocId,
      token: signConnectionToken({
        actorKey: "mux_long",
        documentName: longDocId,
        expiresInMs: 60_000,
      }),
      websocketProvider: socket,
      onAuthenticationFailed: ({ reason }) =>
        rejectLongSynced(new Error(`Authentication failed: ${reason}`)),
      onSynced: () => resolveLongSynced(),
    });
    let expiringProvider: HocuspocusProvider | undefined;
    try {
      longProvider.attach();
      await longSynced;

      let expiringSyncedDone = false;
      expiringProvider = new HocuspocusProvider({
        document: new Y.Doc({ gc: true }),
        name: expiringDocId,
        token: signConnectionToken({
          actorKey: "mux_expiring",
          documentName: expiringDocId,
          expiresInMs: 1_500,
        }),
        websocketProvider: socket,
        onAuthenticationFailed: ({ reason }) =>
          rejectExpiringSynced(new Error(`Authentication failed: ${reason}`)),
        onSynced: () => {
          expiringSyncedDone = true;
          resolveExpiringSynced();
        },
        onClose: ({ event }) => {
          if (!expiringSyncedDone) {
            rejectExpiringSynced(
              new Error(`Closed before initial sync: ${event.reason}`),
            );
          }
          resolveExpiringClosed(event);
        },
      });
      expiringProvider.attach();
      await expiringSynced;

      // Disconnecting the first document on the shared socket must not cancel
      // the second document's expiry timer.
      longProvider.destroy();

      let raceTimeout: ReturnType<typeof setTimeout> | undefined;
      const expiryOutcome = await Promise.race([
        expiringClosed,
        new Promise<"timed_out">((resolve) => {
          raceTimeout = setTimeout(() => resolve("timed_out"), 4_000);
          raceTimeout.unref();
        }),
      ]);
      clearTimeout(raceTimeout);
      expect(expiryOutcome).toMatchObject({
        code: 1000,
        reason: "Document session expired",
      });
    } finally {
      longProvider.destroy();
      expiringProvider?.destroy();
      socket.destroy();
      await realtime.destroy();
    }
  }, 15_000);
});
