const BLOCKED_CDP_METHODS: ReadonlySet<string> = new Set([
  // Browser-wide and cross-origin cookie/cache access, DBSC session state,
  // browser-process fetch, or download/handler redirection outside the owned tab.
  "Network.getCookies",
  "Network.getAllCookies",
  "Network.setCookie",
  "Network.setCookies",
  "Network.deleteCookie",
  "Network.deleteCookies",
  "Network.clearBrowserCookies",
  "Network.clearBrowserCache",
  "Network.enableDeviceBoundSessions",
  "Network.deleteDeviceBoundSession",
  "Network.setCookieControls",
  "Network.loadNetworkResource",
  // Page methods that mutate browser-wide cookies, download, protocol-handler,
  // or payment-confirmation settings.
  "Page.deleteCookie",
  "Page.setDownloadBehavior",
  "Page.setRPHRegistrationMode",
  "Page.setSPCTransactionMode",
]);

const BLOCKED_CDP_DOMAINS: readonly string[] = [
  "Autofill.",
  "BackgroundService.",
  "BluetoothEmulation.",
  "Cast.",
  "DeviceAccess.",
  "Extensions.",
  "FedCm.",
  "Memory.",
  "NativeProfiling.",
  "PWA.",
  "ServiceWorker.",
  "SmartCardEmulation.",
  "Storage.",
  "SystemInfo.",
  "Tethering.",
  "Tracing.",
  "WebAuthn.",
  "WindowManager.",
];

const CANONICAL_CDP_METHOD_RE = /^[A-Za-z0-9_]+\.[A-Za-z0-9_]+$/u;

const ALLOWED_NAVIGATION_PROTOCOLS: ReadonlySet<string> = new Set([
  "http:",
  "https:",
]);

/**
 * Validates that a tab navigation or tab-creation URL targets a normal web
 * page (`http:`, `https:`, or `about:blank`) and never navigates into
 * privileged browser, extension, or local `file:` URLs.
 */
export function assertAllowedNavigationUrl(rawUrl: unknown): void {
  if (rawUrl === undefined || rawUrl === "") return;
  if (typeof rawUrl !== "string") {
    throw new Error("Navigation URL must be a string");
  }
  const trimmed = rawUrl.trim();
  if (trimmed === "" || trimmed === "about:blank") {
    return;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Navigation to invalid URL is not allowed: ${trimmed}`);
  }
  if (!ALLOWED_NAVIGATION_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(
      `Navigation to ${parsed.protocol} URLs is not allowed inside an Agent tab`,
    );
  }
}

/**
 * Refuses browser-wide CDP methods that read or mutate global browser state
 * (cookies, permissions, targets, extensions) and validates navigation URLs.
 */
export function assertAllowedCdpMethod(
  method: string,
  params?: Record<string, unknown>,
): void {
  if (typeof method !== "string" || !CANONICAL_CDP_METHOD_RE.test(method)) {
    throw new Error(
      `${String(method)} is not allowed: CDP method must be a canonical Domain.command string`,
    );
  }
  if (
    params !== undefined &&
    (params === null || typeof params !== "object" || Array.isArray(params))
  ) {
    throw new Error(
      `${method} is not allowed: CDP command params must be an object`,
    );
  }
  if (
    BLOCKED_CDP_METHODS.has(method) ||
    BLOCKED_CDP_DOMAINS.some((prefix) => method.startsWith(prefix))
  ) {
    throw new Error(
      `${method} is not allowed: it changes or reads browser-wide state outside the owned tab`,
    );
  }
  // Browser.* uses a fail-closed allowlist: only Browser.getVersion is
  // permitted so other existing and future browser-wide commands default to
  // blocked.
  if (method.startsWith("Browser.")) {
    if (method === "Browser.getVersion") {
      return;
    }
    throw new Error(
      `${method} is not allowed: it changes or reads browser-wide state outside the owned tab`,
    );
  }
  // Target.* uses a fail-closed allowlist: only the three owned-tab commands
  // below are permitted so other existing and future Target.* methods default
  // to blocked.
  if (method.startsWith("Target.")) {
    if (method === "Target.getTargetInfo") {
      if (params?.["targetId"] !== undefined) {
        throw new Error(
          "Target.getTargetInfo with an explicit targetId is not allowed outside the owned tab",
        );
      }
      return;
    }
    if (method === "Target.setAutoAttach") {
      const autoAttach = params?.["autoAttach"];
      if (typeof autoAttach !== "boolean") {
        throw new Error(
          "Target.setAutoAttach requires a boolean autoAttach parameter",
        );
      }
      if (autoAttach && params?.["flatten"] !== true) {
        throw new Error(
          "Target.setAutoAttach requires flatten: true so child targets remain subject to CDP policy",
        );
      }
      return;
    }
    if (method === "Target.detachFromTarget") {
      return;
    }
    throw new Error(
      `${method} is not allowed: it changes or reads browser-wide state outside the owned tab`,
    );
  }
  if (method === "Page.navigate") {
    assertAllowedNavigationUrl(params?.["url"]);
  }
}

/**
 * Validates that a Playwright MCP relay URL targets a local loopback WebSocket
 * endpoint and never dials an external host.
 */
export function validateLoopbackRelayUrl(
  relayUrl: string | null,
): string | null {
  if (!relayUrl) {
    return "Missing mcpRelayUrl parameter.";
  }
  try {
    const parsed = new URL(relayUrl);
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
      return `Unsupported relay protocol: ${parsed.protocol}`;
    }
    if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "[::1]") {
      return `Only loopback relay connections are allowed (received ${parsed.hostname}).`;
    }
    return null;
  } catch (error) {
    return `Invalid mcpRelayUrl: ${String(error)}`;
  }
}
