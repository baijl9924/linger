import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  assertAllowedCdpMethod,
  assertAllowedNavigationUrl,
  validateLoopbackRelayUrl,
} from "../src/cdp-policy.js";
import { LINGER_DEV_EXTENSION_ID } from "../src/constants.js";
import { isDebuggableUrl } from "../src/owned-tab.js";

describe("cdp-policy", () => {
  it("blocks cross-origin/browser-wide state methods and allows tab commands", () => {
    for (const blocked of [
      "Storage.getCookies",
      "Storage.setCookies",
      "Storage.clearCookies",
      "Storage.clearDataForOrigin",
      "Storage.getUsageAndQuota",
      "Storage.getSharedStorageEntries",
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
      "Browser.close",
      "Browser.crash",
      "Browser.grantPermissions",
      "Browser.resetPermissions",
      "Browser.setPermission",
      "Browser.getBrowserCommandLine",
      "Browser.getHistograms",
      "Browser.getHistogram",
      "Browser.getWindowBounds",
      "Browser.getWindowForTarget",
      "Browser.setDownloadBehavior",
      "Browser.cancelDownload",
      "Browser.setWindowBounds",
      "Browser.setContentsSize",
      "Browser.setDockTile",
      "Browser.addPrivacySandboxCoordinatorKeyConfig",
      "Browser.setGlobalPrivacyControl",
      "Browser.addMockCamera",
      "Browser.futureUnknownMethod",
      "Page.deleteCookie",
      "Page.setDownloadBehavior",
      "Page.setRPHRegistrationMode",
      "Page.setSPCTransactionMode",
      "Target.createTarget",
      "Target.closeTarget",
      "Target.attachToTarget",
      "Target.attachToBrowserTarget",
      "Target.autoAttachRelated",
      "Target.activateTarget",
      "Target.createBrowserContext",
      "Target.disposeBrowserContext",
      "Target.exposeDevToolsProtocol",
      "Target.getBrowserContexts",
      "Target.getDevToolsTarget",
      "Target.getTargets",
      "Target.openDevTools",
      "Target.sendMessageToTarget",
      "Target.setDiscoverTargets",
      "Target.setRemoteLocations",
      "Target.futureUnknownMethod",
      "Autofill.trigger",
      "Autofill.setAddresses",
      "BackgroundService.startObserving",
      "BluetoothEmulation.enable",
      "Cast.startDesktopMirroring",
      "DeviceAccess.selectPrompt",
      "Extensions.loadUnpacked",
      "FedCm.selectAccount",
      "Memory.getBrowserSamplingProfile",
      "Memory.simulatePressureNotification",
      "Memory.setPressureNotificationsSuppressed",
      "NativeProfiling.dumpProfilingDataOfAllProcesses",
      "PWA.install",
      "PWA.launchFilesInApp",
      "ServiceWorker.enable",
      "ServiceWorker.unregister",
      "SmartCardEmulation.enable",
      "SystemInfo.getInfo",
      "Tethering.bind",
      "Tracing.start",
      "Tracing.end",
      "WebAuthn.addVirtualAuthenticator",
      "WebAuthn.getCredentials",
      "WindowManager.getWindowBounds",
    ]) {
      expect(() => assertAllowedCdpMethod(blocked)).toThrow(/not allowed/u);
    }

    for (const malformedParams of [null, [], "url=file:///etc/passwd", 42]) {
      expect(() =>
        assertAllowedCdpMethod(
          "Page.navigate",
          malformedParams as unknown as Record<string, unknown>,
        ),
      ).toThrow(/not allowed/u);
    }

    for (const malformed of [
      "",
      " Browser.getVersion",
      "Browser.getVersion ",
      "Network.loadNetworkResource ",
      "Runtime",
      "Runtime.",
      ".evaluate",
      123 as unknown as string,
    ]) {
      expect(() => assertAllowedCdpMethod(malformed)).toThrow(/not allowed/u);
    }

    expect(() =>
      assertAllowedCdpMethod("Page.setRPHRegistrationMode", {
        mode: "autoAccept",
      }),
    ).toThrow(/not allowed/u);
    expect(() =>
      assertAllowedCdpMethod("Page.setSPCTransactionMode", {
        mode: "autoAccept",
      }),
    ).toThrow(/not allowed/u);
    expect(() =>
      assertAllowedCdpMethod("Network.loadNetworkResource", {
        url: "file:///etc/passwd",
        options: { disableCache: true, includeCredentials: true },
      }),
    ).toThrow(/not allowed/u);
    expect(() =>
      assertAllowedCdpMethod("Network.loadNetworkResource", {
        url: "https://mail.example.com/api/me",
        options: { disableCache: false, includeCredentials: true },
      }),
    ).toThrow(/not allowed/u);

    // Target.getTargetInfo without targetId is used by Playwright on the owned
    // tab, whereas an explicit targetId could inspect other browser targets.
    expect(() => assertAllowedCdpMethod("Target.getTargetInfo")).not.toThrow();
    expect(() =>
      assertAllowedCdpMethod("Target.getTargetInfo", { targetId: "other-tab" }),
    ).toThrow(/not allowed/u);

    // Parameterized cross-target tunneling methods must also be rejected.
    expect(() =>
      assertAllowedCdpMethod("Target.sendMessageToTarget", {
        sessionId: "child-session-1",
        message: JSON.stringify({ id: 1, method: "Network.getAllCookies" }),
      }),
    ).toThrow(/not allowed/u);
    expect(() =>
      assertAllowedCdpMethod("Target.autoAttachRelated", {
        targetId: "other-target-1",
        waitForDebuggerOnStart: false,
      }),
    ).toThrow(/not allowed/u);

    // Target.setAutoAttach requires a boolean autoAttach parameter, and must
    // use flatten: true when enabling so child targets cannot tunnel inner CDP
    // commands past assertAllowedCdpMethod.
    for (const malformedAutoAttach of [
      undefined,
      {},
      { flatten: true },
      { autoAttach: "true", flatten: true },
      { autoAttach: 1, flatten: true },
    ]) {
      expect(() =>
        assertAllowedCdpMethod("Target.setAutoAttach", malformedAutoAttach),
      ).toThrow(/autoAttach/u);
    }
    for (const badAutoAttach of [
      { autoAttach: true, waitForDebuggerOnStart: false },
      { autoAttach: true, waitForDebuggerOnStart: false, flatten: false },
      { autoAttach: true, waitForDebuggerOnStart: false, flatten: "true" },
      { autoAttach: true, waitForDebuggerOnStart: false, flatten: 1 },
      { autoAttach: true, waitForDebuggerOnStart: false, flatten: null },
    ]) {
      expect(() =>
        assertAllowedCdpMethod("Target.setAutoAttach", badAutoAttach),
      ).toThrow(/flatten/u);
    }
    for (const validAutoAttach of [
      { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
      { autoAttach: false, waitForDebuggerOnStart: false },
      { autoAttach: false, waitForDebuggerOnStart: false, flatten: false },
      { autoAttach: false, waitForDebuggerOnStart: false, flatten: true },
    ]) {
      expect(() =>
        assertAllowedCdpMethod("Target.setAutoAttach", validAutoAttach),
      ).not.toThrow();
    }

    for (const allowed of [
      "Browser.getVersion",
      "Target.detachFromTarget",
      "Page.navigate",
      "Page.captureScreenshot",
      "Runtime.evaluate",
      "DOM.setFileInputFiles",
      "Emulation.setFocusEmulationEnabled",
    ]) {
      expect(() => assertAllowedCdpMethod(allowed)).not.toThrow();
    }
  });

  it("allows only web/blank/data/http-blob URLs as debuggable", () => {
    for (const allowed of [
      undefined,
      "",
      "about:blank",
      "https://example.com/app",
      "http://127.0.0.1:3000/",
      "data:text/html,<h1>ok</h1>",
      "blob:https://example.com/550e8400-e29b-41d4-a716-446655440000",
      "blob:http://localhost:8080/id",
    ]) {
      expect(isDebuggableUrl(allowed)).toBe(true);
    }

    for (const blocked of [
      "chrome://settings",
      "chrome-untrusted://terminal",
      "chrome-search://local-ntp/local-ntp.html",
      "chrome-native://bookmarks",
      "chrome-error://chromewebdata/",
      "chrome-extension://dlcekmdooeiimphejbclfcgfcgdamaee/manage.html",
      "blob:chrome-extension://dlcekmdooeiimphejbclfcgfcgdamaee/uuid",
      "blob:file:///etc/passwd",
      "edge://settings",
      "brave://settings",
      "opera://settings",
      "vivaldi://settings",
      "arc://settings",
      "devtools://devtools/bundled/inspector.html",
      "file:///etc/passwd",
      "filesystem:https://example.com/temporary/a.txt",
      "view-source:https://example.com",
      "javascript:alert(1)",
    ]) {
      expect(isDebuggableUrl(blocked)).toBe(false);
    }
  });

  it("blocks restricted navigation schemes on Page.navigate and tabs.create", () => {
    for (const allowed of [
      "https://example.com/path",
      "http://127.0.0.1:8080/",
      "about:blank",
    ]) {
      expect(() => assertAllowedNavigationUrl(allowed)).not.toThrow();
      expect(() =>
        assertAllowedCdpMethod("Page.navigate", { url: allowed }),
      ).not.toThrow();
    }

    for (const blocked of [
      "chrome-extension://dlcekmdooeiimphejbclfcgfcgdamaee/manage.html",
      "chrome://settings",
      "edge://settings",
      "devtools://devtools/bundled/inspector.html",
      "file:///etc/passwd",
      "view-source:https://example.com",
      "javascript:alert(1)",
    ]) {
      expect(() => assertAllowedNavigationUrl(blocked)).toThrow(/not allowed/u);
      expect(() =>
        assertAllowedCdpMethod("Page.navigate", { url: blocked }),
      ).toThrow(/not allowed/u);
    }
  });

  it("allows only loopback WebSocket relay endpoints", () => {
    expect(
      validateLoopbackRelayUrl("ws://127.0.0.1:45123/extension/abc"),
    ).toBeNull();
    expect(
      validateLoopbackRelayUrl("ws://[::1]:45123/extension/abc"),
    ).toBeNull();
    expect(validateLoopbackRelayUrl(null)).toMatch(/Missing/u);
    expect(validateLoopbackRelayUrl("http://127.0.0.1:45123")).toMatch(
      /protocol/u,
    );
    expect(validateLoopbackRelayUrl("ws://example.com:45123/ext")).toMatch(
      /loopback/u,
    );
  });

  it("pins a manifest public key whose deterministic Chrome extension ID matches LINGER_DEV_EXTENSION_ID", () => {
    const manifestPath = path.join(
      fileURLToPath(new URL("../", import.meta.url)),
      "static/manifest.json",
    );
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      key: string;
      permissions: string[];
      host_permissions?: string[];
    };
    const der = Buffer.from(manifest.key, "base64");
    const digest = createHash("sha256").update(der).digest();
    const derived = [...digest.subarray(0, 16)]
      .flatMap((byte) => [byte >> 4, byte & 0x0f])
      .map((nibble) => String.fromCharCode(97 + nibble))
      .join("");
    expect(derived).toBe(LINGER_DEV_EXTENSION_ID);
    expect(manifest.host_permissions).toBeUndefined();
    expect(manifest.permissions).toContain("nativeMessaging");
    expect(manifest.permissions).toContain("debugger");
  });
});
