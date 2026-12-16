const BLOCKED_CDP_METHODS: ReadonlySet<string> = new Set([
  // Browser-wide and cross-origin cookie/cache access or mutation.
  "Network.getCookies",
  "Network.getAllCookies",
  "Network.setCookie",
  "Network.setCookies",
  "Network.deleteCookies",
  "Network.clearBrowserCookies",
  "Network.clearBrowserCache",
  // Browser-wide permissions, downloads, and lifecycle control.
  "Browser.close",
  "Browser.crash",
  "Browser.crashGpuProcess",
  "Browser.executeBrowserCommand",
  "Browser.getBrowserCommandLine",
  "Browser.getWindowBounds",
  "Browser.getWindowForTarget",
  "Browser.grantPermissions",
  "Browser.resetPermissions",
  "Browser.setPermission",
  "Browser.setDownloadBehavior",
  "Browser.cancelDownload",
  "Browser.setWindowBounds",
  "Browser.setDockTile",
  "Browser.addPrivacySandboxEnrollmentOverride",
  // Deprecated Page alias for browser-wide download path redirection.
  "Page.setDownloadBehavior",
]);

const BLOCKED_CDP_DOMAINS: readonly string[] = [
  "Extensions.",
  "Storage.",
  "SystemInfo.",
  "Tracing.",
];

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
  if (
    BLOCKED_CDP_METHODS.has(method) ||
    BLOCKED_CDP_DOMAINS.some((prefix) => method.startsWith(prefix))
  ) {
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
