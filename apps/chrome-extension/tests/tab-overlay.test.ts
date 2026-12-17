import { describe, expect, it } from "vitest";

import type { ChromeApi } from "../src/chrome-types.js";
import { TabOverlay } from "../src/tab-overlay.js";

interface SentEval {
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

function createOverlayApi(
  sendCommand: (
    method: string,
    params?: Record<string, unknown>,
  ) => Promise<unknown>,
): ChromeApi {
  return {
    debugger: {
      sendCommand: async (
        _target: unknown,
        method: string,
        params?: Record<string, unknown>,
      ) => await sendCommand(method, params),
    },
  } as unknown as ChromeApi;
}

describe("TabOverlay", () => {
  it("preserves nested screenshot hide depth and install epoch when #startHeartbeat runs", async () => {
    const sent: SentEval[] = [];
    let releaseConcurrentFrameTree: (() => void) | undefined;
    let frameTreeCount = 0;

    const api = createOverlayApi(async (method, params) => {
      sent.push({ method, params });
      if (method === "Page.addScriptToEvaluateOnNewDocument") {
        return { identifier: "script-1" };
      }
      if (method === "Page.getFrameTree") {
        frameTreeCount += 1;
        return { frameTree: { frame: { id: "main-frame" } } };
      }
      if (method === "Page.createIsolatedWorld") {
        return { executionContextId: 40 + frameTreeCount };
      }
      return { ok: true };
    });

    const overlay = new TabOverlay(api, 10, true);
    try {
      // Initial mount via hideForScreenshot (depth = 1), plus a nested second hide (depth = 2).
      await overlay.hideForScreenshot();
      await overlay.hideForScreenshot();

      // Re-install starts the heartbeat via #startHeartbeat(); it must NOT zero #screenshotHideDepth.
      await overlay.install();

      const evalsBeforeFirstShow = sent.length;
      overlay.showAfterScreenshot();
      // Depth dropped from 2 -> 1; overlay must stay hidden.
      expect(sent.slice(evalsBeforeFirstShow)).toEqual([]);

      const evalsBeforeSecondShow = sent.length;
      overlay.showAfterScreenshot();
      // Depth dropped from 1 -> 0; overlay must now be restored.
      expect(
        sent
          .slice(evalsBeforeSecondShow)
          .some(
            (cmd) =>
              cmd.method === "Runtime.evaluate" &&
              typeof cmd.params?.["expression"] === "string" &&
              cmd.params["expression"].includes('el.style.display = ""'),
          ),
      ).toBe(true);

      // Start an install() that launches a concurrent ensureMounted() while
      // install() is still in progress, then finish install() (which calls
      // #startHeartbeat()). If #startHeartbeat() bumped #installEpoch, the
      // concurrent ensureMounted() would abort before mounting!
      frameTreeCount = 0;
      let concurrentEnsure: Promise<boolean> | undefined;
      const api2 = createOverlayApi(async (method, params) => {
        sent.push({ method, params });
        if (method === "Page.addScriptToEvaluateOnNewDocument") {
          return { identifier: "script-2" };
        }
        if (method === "Page.getFrameTree") {
          frameTreeCount += 1;
          if (frameTreeCount === 2) {
            await new Promise<void>((resolve) => {
              releaseConcurrentFrameTree = resolve;
            });
          }
          return { frameTree: { frame: { id: "main-frame" } } };
        }
        if (method === "Page.createIsolatedWorld") {
          if (frameTreeCount === 1) {
            // Kick off a concurrent ensureMounted() under the active install epoch.
            concurrentEnsure = overlay2.ensureMounted();
          }
          return { executionContextId: 90 + frameTreeCount };
        }
        return { ok: true };
      });
      const overlay2 = new TabOverlay(api2, 11, true);
      try {
        await overlay2.install();
        expect(concurrentEnsure).toBeDefined();
        expect(releaseConcurrentFrameTree).toBeDefined();
        releaseConcurrentFrameTree!();
        const mounted = await concurrentEnsure!;
        expect(mounted).toBe(true);
      } finally {
        overlay2.stopHeartbeat();
      }
    } finally {
      overlay.stopHeartbeat();
    }
  });

  it("scopes executionContextId tracking per CDP session so OOPIF collisions never swallow events or drop the primary overlay", async () => {
    const sent: SentEval[] = [];
    const api = createOverlayApi(async (method, params) => {
      sent.push({ method, params });
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "main-frame" } } };
      }
      if (method === "Page.createIsolatedWorld") {
        return { executionContextId: 2 };
      }
      return { ok: true };
    });

    const overlay = new TabOverlay(api, 20, true);
    try {
      await overlay.ensureMounted();

      // An OOPIF target destroys its own Playwright main-world context whose
      // numeric ID collides with the primary tab's overlay context (2).
      expect(
        overlay.interceptEvent(
          "Runtime.executionContextDestroyed",
          { executionContextId: 2 },
          "oopif-session-1",
        ),
      ).toBe(false);

      // The primary tab's overlay context must stay active (no remount needed).
      const beforeAction = sent.length;
      overlay.setAction("click");
      expect(sent.slice(beforeAction)).toEqual([
        expect.objectContaining({
          method: "Runtime.evaluate",
          params: expect.objectContaining({ contextId: 2 }),
        }),
      ]);

      // An OOPIF creates its own isolated overlay world with ID 3; destroying
      // the primary tab's Playwright main-world context 3 must NOT be swallowed.
      expect(
        overlay.interceptEvent(
          "Runtime.executionContextCreated",
          {
            context: {
              id: 3,
              name: "linger-control-overlay",
              auxData: { frameId: "oopif-frame" },
            },
          },
          "oopif-session-1",
        ),
      ).toBe(true);
      expect(
        overlay.interceptEvent(
          "Runtime.executionContextDestroyed",
          { executionContextId: 3 },
          undefined,
        ),
      ).toBe(false);

      // Destroying the OOPIF's own overlay context 3 IS swallowed, while
      // leaving the primary tab's active context (2) intact.
      expect(
        overlay.interceptEvent(
          "Runtime.executionContextDestroyed",
          { executionContextId: 3 },
          "oopif-session-1",
        ),
      ).toBe(true);
      const afterOopifDestroy = sent.length;
      overlay.setAction("observe");
      expect(sent.slice(afterOopifDestroy)).toEqual([
        expect.objectContaining({
          method: "Runtime.evaluate",
          params: expect.objectContaining({ contextId: 2 }),
        }),
      ]);
    } finally {
      overlay.stopHeartbeat();
    }
  });

  it("clears per-session overlay contexts on Runtime.executionContextsCleared and Target.detachedFromTarget without swallowing either event", async () => {
    const sent: SentEval[] = [];
    let worldCounter = 0;
    const api = createOverlayApi(async (method, params) => {
      sent.push({ method, params });
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "main-frame" } } };
      }
      if (method === "Page.createIsolatedWorld") {
        worldCounter += 1;
        return { executionContextId: 10 + worldCounter };
      }
      return { ok: true };
    });

    const overlay = new TabOverlay(api, 21, true);
    try {
      await overlay.ensureMounted(); // contextId = 11 on primary session

      // Register an OOPIF overlay context (id = 5) on a child session.
      expect(
        overlay.interceptEvent(
          "Runtime.executionContextCreated",
          {
            context: {
              id: 5,
              name: "linger-control-overlay",
              auxData: { frameId: "oopif-frame" },
            },
          },
          "oopif-session-a",
        ),
      ).toBe(true);

      // Clearing contexts on the OOPIF session must forward the event to
      // Playwright, clear only that session's tracked IDs, and keep the primary
      // overlay context (11) active.
      expect(
        overlay.interceptEvent(
          "Runtime.executionContextsCleared",
          {},
          "oopif-session-a",
        ),
      ).toBe(false);
      expect(
        overlay.interceptEvent(
          "Runtime.executionContextDestroyed",
          { executionContextId: 5 },
          "oopif-session-a",
        ),
      ).toBe(false);
      const beforePrimaryEval = sent.length;
      overlay.setAction("key");
      expect(sent.slice(beforePrimaryEval)).toEqual([
        expect.objectContaining({
          method: "Runtime.evaluate",
          params: expect.objectContaining({ contextId: 11 }),
        }),
      ]);

      // Clearing contexts on the primary session must forward the event,
      // invalidate the stale active context (triggering remount on next use),
      // and stop swallowing future Playwright contexts that reuse ID 11.
      expect(
        overlay.interceptEvent(
          "Runtime.executionContextsCleared",
          {},
          undefined,
        ),
      ).toBe(false);
      expect(
        overlay.interceptEvent(
          "Runtime.executionContextDestroyed",
          { executionContextId: 11 },
          undefined,
        ),
      ).toBe(false);
      const beforeRemount = sent.length;
      await overlay.handleMouseEvent("mouseMoved", 40, 50);
      expect(
        sent
          .slice(beforeRemount)
          .some((cmd) => cmd.method === "Page.createIsolatedWorld"),
      ).toBe(true);

      // Detaching an OOPIF target clears its tracked overlay contexts without
      // swallowing Target.detachedFromTarget.
      expect(
        overlay.interceptEvent(
          "Runtime.executionContextCreated",
          {
            context: {
              id: 7,
              name: "linger-control-overlay",
              auxData: { frameId: "oopif-frame-b" },
            },
          },
          "oopif-session-b",
        ),
      ).toBe(true);
      expect(
        overlay.interceptEvent(
          "Target.detachedFromTarget",
          { sessionId: "oopif-session-b" },
          undefined,
        ),
      ).toBe(false);
      expect(
        overlay.interceptEvent(
          "Runtime.executionContextDestroyed",
          { executionContextId: 7 },
          "oopif-session-b",
        ),
      ).toBe(false);

      // Stopping the heartbeat on debugger detach clears tracked context IDs
      // so a later re-attach never collides with the previous target's IDs,
      // while uninstall() still unmounts the active overlay context.
      expect(
        overlay.interceptEvent(
          "Runtime.executionContextCreated",
          {
            context: {
              id: 8,
              name: "linger-control-overlay",
              auxData: { frameId: "oopif-frame-c" },
            },
          },
          "oopif-session-c",
        ),
      ).toBe(true);
      const beforeUninstall = sent.length;
      await overlay.uninstall();
      expect(
        sent
          .slice(beforeUninstall)
          .some(
            (cmd) =>
              cmd.method === "Runtime.evaluate" &&
              cmd.params?.["contextId"] === 12,
          ),
      ).toBe(true);
      expect(
        overlay.interceptEvent(
          "Runtime.executionContextDestroyed",
          { executionContextId: 8 },
          "oopif-session-c",
        ),
      ).toBe(false);
    } finally {
      overlay.stopHeartbeat();
    }
  });
});
