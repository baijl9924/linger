import type { ChromeApi, ChromeDebuggee, ChromeTab } from "./chrome-types.js";
import { TabOverlay, type OverlayViewportMetrics } from "./tab-overlay.js";

const DEBUGGABLE_PROTOCOLS: ReadonlySet<string> = new Set([
  "http:",
  "https:",
  "data:",
]);
const REANNOUNCE_DELAY_MS = 150;
const REANNOUNCE_COOLDOWN_MS = 3_000;
const SCREENCAST_FALLBACK_TIMEOUT_MS = 450;

interface ScreenshotClip {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly scale: number;
}

interface PendingScreencast {
  readonly target: ChromeDebuggee;
  settled: boolean;
  resolve(data: string | undefined): void;
}

export function isDebuggableUrl(url: string | undefined): boolean {
  if (!url) return true;
  const normalized = url.trim();
  if (normalized === "" || normalized.toLowerCase() === "about:blank") {
    return true;
  }
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return false;
  }
  if (DEBUGGABLE_PROTOCOLS.has(parsed.protocol)) {
    return true;
  }
  if (parsed.protocol === "blob:") {
    const inner = normalized.slice("blob:".length).toLowerCase();
    return inner.startsWith("http://") || inner.startsWith("https://");
  }
  return false;
}

export function isDebuggableTab(tab: ChromeTab): boolean {
  return isDebuggableUrl(tab.url) && isDebuggableUrl(tab.pendingUrl);
}

export interface OwnedTabSession {
  readonly closed: boolean;
  tabClaimed(tab: ChromeTab): void;
  tabReleased(tabId: number): void;
  tabClosed(tabId: number, removeInfo: unknown): void;
  debuggerDetached(tabId: number, reason: string): void;
  cdpEvent(source: ChromeDebuggee, method: string, params: unknown): void;
  userRequestedStop(): void;
}

const OBSERVE_CDP_METHODS = new Set([
  "Accessibility.getFullAXTree",
  "Accessibility.getPartialAXTree",
  "Accessibility.queryAXTree",
  "DOM.getDocument",
  "DOMSnapshot.captureSnapshot",
  "Page.getLayoutMetrics",
  "Runtime.callFunctionOn",
  "Runtime.evaluate",
]);

/**
 * Manages the chrome.debugger lifecycle, in-page Linger control overlay, and
 * tab badge for one tab owned by a connected Agent session.
 */
export class OwnedTab {
  readonly tabId: number;
  readonly session: OwnedTabSession;
  readonly createdByExtension: boolean;
  readonly #api: ChromeApi;
  readonly #overlay: TabOverlay;
  #announced: boolean;
  #debuggerAttached = false;
  #attached = false;
  #disposed = false;
  #dialogOpen = false;
  #mouseButtonDown = false;
  #windowId: number | undefined;
  #active: boolean;
  #windowVisible: boolean;
  #lastReannounceTime = 0;
  #navGeneration = 0;
  #mouseQueue: Promise<void> = Promise.resolve();
  #pendingScreencast: PendingScreencast | undefined;
  readonly #attachPromises = new Set<Promise<void>>();
  #disposePromise: Promise<void> | undefined;

  constructor(
    api: ChromeApi,
    tab: ChromeTab,
    session: OwnedTabSession,
    announce: boolean,
    createdByExtension = true,
    windowVisible = true,
  ) {
    if (tab.id === undefined) {
      throw new Error("Cannot own a tab without an id");
    }
    this.#api = api;
    this.tabId = tab.id;
    this.session = session;
    this.createdByExtension = createdByExtension;
    this.#windowId = tab.windowId;
    this.#active = tab.active === true;
    this.#windowVisible = windowVisible;
    this.#overlay = new TabOverlay(
      api,
      tab.id,
      this.#active && this.#windowVisible,
    );
    this.#announced = !announce;
    this.#announce(tab);
  }

  get windowId(): number | undefined {
    return this.#windowId;
  }

  updateVisibility(update: {
    readonly windowId?: number;
    readonly active?: boolean;
    readonly windowVisible?: boolean;
  }): void {
    if (update.windowId !== undefined) {
      this.#windowId = update.windowId;
    }
    if (update.active !== undefined) {
      this.#active = update.active;
    }
    if (update.windowVisible !== undefined) {
      this.#windowVisible = update.windowVisible;
    }
    this.#overlay.setVisible(this.#active && this.#windowVisible);
  }

  async attach(requiredVersion: string): Promise<void> {
    if (this.#disposed) {
      return;
    }
    const task = this.#attachImpl(requiredVersion);
    this.#attachPromises.add(task);
    try {
      await task;
    } finally {
      this.#attachPromises.delete(task);
    }
  }

  async #attachImpl(requiredVersion: string): Promise<void> {
    const current = await this.#api.tabs.get(this.tabId).catch(() => undefined);
    if (this.#disposed) {
      return;
    }
    if (current && !isDebuggableTab(current)) {
      throw new Error(
        `Refusing to attach debugger to restricted URL: ${current.pendingUrl ?? current.url ?? "unknown"}`,
      );
    }
    await this.#api.debugger.attach({ tabId: this.tabId }, requiredVersion);
    this.#debuggerAttached = true;
    if (this.#disposed) {
      await this.#detachDebugger();
      return;
    }
    const postAttach = await this.#api.tabs
      .get(this.tabId)
      .catch(() => undefined);
    if (this.#disposed) {
      await this.#detachDebugger();
      return;
    }
    if (postAttach && !isDebuggableTab(postAttach)) {
      await this.#detachDebugger();
      throw new Error(
        `Refusing to keep debugger attached to restricted URL: ${postAttach.pendingUrl ?? postAttach.url ?? "unknown"}`,
      );
    }
    if (postAttach) {
      this.updateVisibility({
        windowId: postAttach.windowId,
        active: postAttach.active,
      });
    }
    this.#setAttached(true);
    await this.#overlay.install();
    if (this.#disposed) {
      if (this.#attached) {
        await this.#overlay.uninstall();
        this.#setAttached(false);
      }
      if (this.#debuggerAttached) {
        await this.#detachDebugger();
      }
    }
  }

  async detach(): Promise<void> {
    this.#navGeneration += 1;
    this.#mouseButtonDown = false;
    this.#cancelPendingScreencast();
    if (this.#attached) {
      await this.#overlay.uninstall();
    }
    this.#setDialogOpen(false);
    this.#setAttached(false);
    this.#debuggerAttached = false;
    await this.#api.debugger.detach({ tabId: this.tabId });
  }

  async sendCommand(
    cdpSessionId: string | undefined,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<unknown> {
    const target: ChromeDebuggee = cdpSessionId
      ? { tabId: this.tabId, sessionId: cdpSessionId }
      : { tabId: this.tabId };
    if (method === "Page.captureScreenshot" && this.#attached) {
      return await this.#captureScreenshot(target, params);
    }
    if (this.#attached) {
      if (
        method === "Input.dispatchMouseEvent" &&
        typeof params?.["type"] === "string" &&
        typeof params["x"] === "number" &&
        typeof params["y"] === "number"
      ) {
        const mouseType = params["type"];
        const x = params["x"];
        const y = params["y"];
        const deltaY =
          typeof params["deltaY"] === "number" ? params["deltaY"] : undefined;
        const expectedGen = this.#navGeneration;
        // Playwright pipelines mouseMoved, mousePressed, and mouseReleased in
        // parallel over CDP. Serialize them per tab and guard with the document
        // navigation/detach generation so queued clicks never land on a new page.
        return await this.#enqueueMouse(async () => {
          if (
            !this.#attached ||
            this.#disposed ||
            this.#navGeneration !== expectedGen
          ) {
            throw new Error(
              "Mouse event aborted: tab navigated or debugger detached",
            );
          }
          if (mouseType === "mousePressed") {
            this.#mouseButtonDown = true;
          } else if (mouseType === "mouseReleased") {
            this.#mouseButtonDown = false;
          } else if (
            mouseType === "mouseMoved" &&
            typeof params["buttons"] === "number"
          ) {
            this.#mouseButtonDown = params["buttons"] !== 0;
          }
          if (!this.#dialogOpen) {
            await this.#overlay.handleMouseEvent(mouseType, x, y, {
              deltaY,
              dragging: mouseType === "mouseMoved" && this.#mouseButtonDown,
            });
          }
          if (
            !this.#attached ||
            this.#disposed ||
            this.#navGeneration !== expectedGen
          ) {
            throw new Error(
              "Mouse event aborted: tab navigated or debugger detached",
            );
          }
          return await this.#api.debugger.sendCommand(target, method, params);
        });
      }
      if (!this.#dialogOpen) {
        if (method === "Input.insertText") {
          this.#overlay.setAction("text", 900);
        } else if (method === "Input.dispatchKeyEvent") {
          const keyType = params?.["type"];
          if (
            keyType === "keyDown" ||
            keyType === "rawKeyDown" ||
            keyType === "char"
          ) {
            this.#overlay.setAction("key", 600);
          } else {
            this.#overlay.notifyKeyboardActivity();
          }
        } else if (method === "Page.navigate") {
          this.#overlay.setAction("navigate", 1_000);
        } else if (OBSERVE_CDP_METHODS.has(method)) {
          this.#overlay.notifyObserveActivity();
        }
      }
    }
    return await this.#api.debugger.sendCommand(target, method, params);
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    this.#navGeneration += 1;
    this.#mouseButtonDown = false;
    this.#cancelPendingScreencast();
    this.#disposePromise ??= this.#disposeImpl();
    await this.#disposePromise;
  }

  async #disposeImpl(): Promise<void> {
    if (this.#attachPromises.size > 0) {
      await Promise.allSettled([...this.#attachPromises]);
    }
    if (!this.#attached && !this.#debuggerAttached) {
      this.#setDialogOpen(false);
      return;
    }
    if (this.#attached) {
      await this.#overlay.uninstall();
    }
    this.#setDialogOpen(false);
    this.#setAttached(false);
    if (this.#debuggerAttached) {
      await this.#detachDebugger();
    }
  }

  didNavigate(tab: ChromeTab): void {
    this.#navGeneration += 1;
    this.#mouseButtonDown = false;
    this.#setDialogOpen(false);
    this.updateVisibility({ windowId: tab.windowId, active: tab.active });
    if (this.#attached) {
      showTabBadge(this.#api, this.tabId, true);
      void this.#overlay.ensureMounted();
    }
    this.#announce(tab);
  }

  didCompleteLoad(): void {
    if (this.#attached && !this.#dialogOpen) {
      void this.#overlay.ensureMounted();
    }
  }

  didReceiveDebuggerEvent(
    source: ChromeDebuggee,
    method: string,
    params: unknown,
  ): void {
    if (method === "Page.javascriptDialogOpening") {
      this.#setDialogOpen(true);
    } else if (method === "Page.javascriptDialogClosed") {
      this.#setDialogOpen(false);
    } else if (
      method === "Page.screencastFrame" &&
      this.#handleScreencastFrame(source, params)
    ) {
      return;
    }
    if (this.#overlay.interceptEvent(method, params, source.sessionId)) {
      return;
    }
    if (this.#attached) {
      this.session.cdpEvent(source, method, params);
    }
  }

  didDetachDebugger(reason: string): void {
    this.#navGeneration += 1;
    this.#cancelPendingScreencast();
    this.#setDialogOpen(false);
    this.#overlay.stopHeartbeat();
    this.#debuggerAttached = false;
    this.#setAttached(false);
    this.session.debuggerDetached(this.tabId, reason);
    // Closing the session on Chrome's native Cancel bar immediately dims the
    // tab group from purple to grey.
    if (reason === "canceled_by_user") {
      this.session.userRequestedStop();
      return;
    }
    // Only re-announce after a navigation target swap, never after user cancel.
    if (reason === "target_closed") {
      this.#reannounceLater();
    }
  }

  async #captureScreenshot(
    target: ChromeDebuggee,
    params: Record<string, unknown> | undefined,
  ): Promise<unknown> {
    // Skip overlay Runtime.evaluate and screencast while a JS modal dialog
    // blocks the renderer main thread so captureScreenshot never deadlocks.
    if (this.#dialogOpen) {
      return await this.#api.debugger.sendCommand(
        target,
        "Page.captureScreenshot",
        params,
      );
    }
    const viewport = await this.#overlay.hideForScreenshot();
    try {
      if (!this.#overlay.lastHideTimedOut && canUseScreencastFastPath(params)) {
        const fastFrame = await this.#captureViaScreencast(
          target,
          params,
          viewport,
        );
        if (fastFrame !== undefined) {
          return fastFrame;
        }
      }
      // Chromium's Page.captureScreenshot mutates the live renderer page scale
      // factor for 1-2 frames whenever clip.scale != 1 (such as Playwright's
      // default CSS-pixel scale=0.5 on Retina displays), visibly shrinking and
      // snapping the page back. Avoid passing clip for in-viewport captures
      // and crop/rescale offscreen in the service worker instead.
      const clip = extractViewportRescaleClip(params, viewport);
      if (clip && viewport && canRescaleOffscreen()) {
        const cleanParams: Record<string, unknown> = {};
        if (typeof params?.["format"] === "string") {
          cleanParams["format"] = params["format"];
        }
        if (typeof params?.["quality"] === "number") {
          cleanParams["quality"] = params["quality"];
        }
        if (typeof params?.["optimizeForSpeed"] === "boolean") {
          cleanParams["optimizeForSpeed"] = params["optimizeForSpeed"];
        }
        const raw = await this.#api.debugger.sendCommand(
          target,
          "Page.captureScreenshot",
          cleanParams,
        );
        const rescaled = await rescaleScreenshotResult(
          raw,
          clip,
          viewport,
          cleanParams,
        );
        if (rescaled !== undefined) {
          return rescaled;
        }
        // Offscreen crop/rescale failed; never leak uncropped full-viewport
        // pixels when a sub-clip was requested — fall back to Chrome's native clip.
      }
      return await this.#api.debugger.sendCommand(
        target,
        "Page.captureScreenshot",
        params,
      );
    } finally {
      if (this.#attached && !this.#disposed) {
        this.#overlay.showAfterScreenshot();
      }
    }
  }

  async #captureViaScreencast(
    target: ChromeDebuggee,
    params: Record<string, unknown> | undefined,
    viewport: OverlayViewportMetrics | undefined,
  ): Promise<{ readonly data: string } | undefined> {
    if (this.#pendingScreencast !== undefined) {
      return undefined;
    }
    const quality =
      typeof params?.["quality"] === "number" ? params["quality"] : 80;
    const screencastParams: Record<string, unknown> = {
      format: "jpeg",
      quality,
      everyNthFrame: 1,
    };
    if (viewport) {
      screencastParams["maxWidth"] = Math.max(
        1,
        Math.round(viewport.width * viewport.dpr),
      );
      screencastParams["maxHeight"] = Math.max(
        1,
        Math.round(viewport.height * viewport.dpr),
      );
    }

    let resolveFrame: (data: string | undefined) => void = () => {};
    const framePromise = new Promise<string | undefined>((resolve) => {
      resolveFrame = resolve;
    });
    const pending: PendingScreencast = {
      target,
      settled: false,
      resolve: resolveFrame,
    };
    this.#pendingScreencast = pending;
    const timer = setTimeout(() => {
      if (!pending.settled) {
        pending.settled = true;
        pending.resolve(undefined);
      }
    }, SCREENCAST_FALLBACK_TIMEOUT_MS);

    try {
      await this.#api.debugger.sendCommand(
        target,
        "Page.startScreencast",
        screencastParams,
      );
      const data = await framePromise;
      return data !== undefined ? { data } : undefined;
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
      pending.settled = true;
      if (this.#attached && !this.#disposed) {
        await this.#api.debugger
          .sendCommand(target, "Page.stopScreencast")
          .catch(() => {});
      }
      if (this.#pendingScreencast === pending) {
        this.#pendingScreencast = undefined;
      }
    }
  }

  #handleScreencastFrame(source: ChromeDebuggee, params: unknown): boolean {
    const pending = this.#pendingScreencast;
    if (!pending || pending.target.sessionId !== source.sessionId) {
      return false;
    }
    if (typeof params === "object" && params !== null) {
      const frame = params as { data?: unknown; sessionId?: unknown };
      if (typeof frame.sessionId === "number") {
        void this.#api.debugger
          .sendCommand(pending.target, "Page.screencastFrameAck", {
            sessionId: frame.sessionId,
          })
          .catch(() => {});
      }
      if (!pending.settled && typeof frame.data === "string" && frame.data) {
        pending.settled = true;
        pending.resolve(frame.data);
      }
    }
    return true;
  }

  #cancelPendingScreencast(): void {
    const pending = this.#pendingScreencast;
    if (!pending || pending.settled) return;
    pending.settled = true;
    pending.resolve(undefined);
  }

  #setDialogOpen(open: boolean): void {
    this.#dialogOpen = open;
    this.#overlay.setDialogOpen(open);
    if (open) {
      this.#cancelPendingScreencast();
    }
  }

  async #enqueueMouse<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#mouseQueue.then(fn, fn);
    this.#mouseQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return await run;
  }

  #reannounceLater(): void {
    const now = Date.now();
    if (now - this.#lastReannounceTime < REANNOUNCE_COOLDOWN_MS) return;
    this.#lastReannounceTime = now;
    setTimeout(() => {
      void this.#api.tabs
        .get(this.tabId)
        .then((tab) => {
          if (!this.#disposed) {
            this.#announce(tab);
          }
        })
        .catch(() => {});
    }, REANNOUNCE_DELAY_MS);
  }

  #announce(tab: ChromeTab): void {
    if (this.#announced || !isDebuggableTab(tab)) return;
    this.#announced = true;
    this.session.tabClaimed(tab);
  }

  #setAttached(attached: boolean): void {
    this.#attached = attached;
    if (!attached) {
      this.#announced = false;
    }
    showTabBadge(this.#api, this.tabId, attached);
  }

  async #detachDebugger(): Promise<void> {
    this.#debuggerAttached = false;
    await this.#api.debugger.detach({ tabId: this.tabId }).catch(() => {});
  }
}

export async function detachDebuggersOfPreviousServiceWorker(
  api: ChromeApi,
): Promise<void> {
  const targets = await api.debugger.getTargets();
  await Promise.all(
    targets.map(async ({ tabId, attached }) => {
      if (tabId === undefined || !attached) return;
      await api.debugger
        .detach({ tabId })
        .then(() => showTabBadge(api, tabId, false))
        .catch(() => {});
    }),
  );
}

const ACTIVE_ICON_PATHS: Record<string, string> = {
  "16": "icons/icon-active-16.png",
  "32": "icons/icon-active-32.png",
  "48": "icons/icon-active-48.png",
  "128": "icons/icon-active-128.png",
};

const IDLE_ICON_PATHS: Record<string, string> = {
  "16": "icons/icon-idle-16.png",
  "32": "icons/icon-idle-32.png",
  "48": "icons/icon-idle-48.png",
  "128": "icons/icon-idle-128.png",
};

export function showTabBadge(
  api: ChromeApi,
  tabId: number,
  attached: boolean,
): void {
  const updates = [
    api.action.setBadgeText({ tabId, text: "" }),
    api.action.setIcon({
      tabId,
      path: attached ? ACTIVE_ICON_PATHS : IDLE_ICON_PATHS,
    }),
    api.action.setTitle({
      tabId,
      title: attached ? "Linger \u00b7 Active on this tab" : "Linger",
    }),
  ];
  void Promise.all(updates).catch(() => {});
}

export function showGlobalBadge(api: ChromeApi, activeSessions: number): void {
  const active = activeSessions > 0;
  const label =
    activeSessions === 1
      ? "Linger \u00b7 Running 1 session"
      : `Linger \u00b7 Running ${String(activeSessions)} sessions`;
  const updates = [
    api.action.setBadgeText({ text: "" }),
    api.action.setIcon({
      path: active ? ACTIVE_ICON_PATHS : IDLE_ICON_PATHS,
    }),
    api.action.setTitle({
      title: active ? label : "Linger",
    }),
  ];
  void Promise.all(updates).catch(() => {});
}

function canUseScreencastFastPath(
  params: Record<string, unknown> | undefined,
): boolean {
  return (
    params?.["format"] === "jpeg" &&
    params["clip"] === undefined &&
    params["captureBeyondViewport"] !== true
  );
}

function extractViewportRescaleClip(
  params: Record<string, unknown> | undefined,
  viewport: OverlayViewportMetrics | undefined,
): ScreenshotClip | undefined {
  if (!params || !viewport || params["captureBeyondViewport"] === true) {
    return undefined;
  }
  const rawClip = params["clip"];
  if (typeof rawClip !== "object" || rawClip === null) return undefined;
  const c = rawClip as Record<string, unknown>;
  if (
    typeof c["x"] !== "number" ||
    typeof c["y"] !== "number" ||
    typeof c["width"] !== "number" ||
    typeof c["height"] !== "number" ||
    typeof c["scale"] !== "number" ||
    c["width"] <= 0 ||
    c["height"] <= 0 ||
    c["scale"] <= 0 ||
    c["scale"] >= 1
  ) {
    return undefined;
  }
  // Only intercept clips that lie within the currently visible viewport.
  const margin = 2;
  if (
    c["x"] < viewport.x - margin ||
    c["y"] < viewport.y - margin ||
    c["x"] + c["width"] > viewport.x + viewport.width + margin ||
    c["y"] + c["height"] > viewport.y + viewport.height + margin
  ) {
    return undefined;
  }
  return {
    x: c["x"],
    y: c["y"],
    width: c["width"],
    height: c["height"],
    scale: c["scale"],
  };
}

function canRescaleOffscreen(): boolean {
  return (
    typeof OffscreenCanvas === "function" &&
    typeof createImageBitmap === "function"
  );
}

async function rescaleScreenshotResult(
  raw: unknown,
  clip: ScreenshotClip,
  viewport: OverlayViewportMetrics,
  params: Record<string, unknown>,
): Promise<unknown> {
  if (
    typeof raw !== "object" ||
    raw === null ||
    typeof (raw as { data?: unknown }).data !== "string"
  ) {
    return undefined;
  }
  const base64 = (raw as { data: string }).data;
  const format =
    params["format"] === "jpeg"
      ? "image/jpeg"
      : params["format"] === "webp"
        ? "image/webp"
        : "image/png";
  const quality =
    typeof params["quality"] === "number"
      ? Math.max(0, Math.min(1, params["quality"] / 100))
      : undefined;
  try {
    const bytes = decodeBase64(base64);
    const bitmap = await createImageBitmap(new Blob([bytes], { type: format }));
    try {
      const scaleX = bitmap.width / viewport.width;
      const scaleY = bitmap.height / viewport.height;
      const sx = Math.max(0, (clip.x - viewport.x) * scaleX);
      const sy = Math.max(0, (clip.y - viewport.y) * scaleY);
      const sw = Math.min(bitmap.width - sx, clip.width * scaleX);
      const sh = Math.min(bitmap.height - sy, clip.height * scaleY);
      if (sw <= 0 || sh <= 0) return undefined;
      const dw = Math.max(1, Math.round(sw * clip.scale));
      const dh = Math.max(1, Math.round(sh * clip.scale));
      const canvas = new OffscreenCanvas(dw, dh);
      const ctx = canvas.getContext("2d");
      if (!ctx) return undefined;
      ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, dw, dh);
      const blob = await canvas.convertToBlob(
        quality !== undefined ? { type: format, quality } : { type: format },
      );
      const outBytes = new Uint8Array(await blob.arrayBuffer());
      return {
        ...(raw as Record<string, unknown>),
        data: encodeBase64(outBytes),
      };
    } finally {
      bitmap.close();
    }
  } catch {
    return undefined;
  }
}

function decodeBase64(encoded: string): Uint8Array<ArrayBuffer> {
  const binary = atob(encoded);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function encodeBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + step)));
  }
  return btoa(chunks.join(""));
}
