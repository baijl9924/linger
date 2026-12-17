# Linger Chrome Extension Conventions

## Boundary

- `apps/chrome-extension` owns the Manifest V3 Chrome extension that connects
  the user's everyday Chrome profile to the Local Computer Daemon over Chrome
  Native Messaging and loopback Playwright CDP relay channels.
- It must not import source from other `apps/*` trees or introduce heavy
  runtime frameworks. Keep output as clean, auditable ES modules compiled by
  TypeScript (`tsc -p tsconfig.build.json`) into `dist/`.
- Keep the manifest permissions minimal (`debugger`, `tabs`, `tabGroups`,
  `storage`, `alarms`, `nativeMessaging`). Do not add `<all_urls>` or broad
  host permissions unless a verified browser capability strictly requires them.
- Never persist long-lived bearer secrets in URLs or allow unverified pages to
  display an approval prompt. Every pairing request and session ticket must be
  verified with the Local Computer Daemon through Native Messaging.
- Only the current Native Messaging subscription may forward push events;
  queued events from a disconnected or replaced port have no effect.
- `src/cdp-policy.ts` requires canonical `Domain.command` method names and
  object `params` payloads (when provided), and enforces a CDP denylist
  (blocking browser-wide cookie, cache, DBSC, and cookie-control methods,
  `Network.loadNetworkResource`, `Page.deleteCookie`,
  `Page.setDownloadBehavior`, `Page.setRPHRegistrationMode`,
  `Page.setSPCTransactionMode`, `Autofill.*`, `BackgroundService.*`,
  `BluetoothEmulation.*`, `Cast.*`, `DeviceAccess.*`, `Extensions.*`,
  `FedCm.*`, `Memory.*`, `NativeProfiling.*`, `PWA.*`, `ServiceWorker.*`,
  `SmartCardEmulation.*`, `Storage.*`, `SystemInfo.*`, `Tethering.*`,
  `Tracing.*`, `WebAuthn.*`, and `WindowManager.*`), a fail-closed `Browser.*`
  allowlist (permitting only `Browser.getVersion`), a fail-closed `Target.*`
  allowlist (permitting only `Target.getTargetInfo` without `targetId`,
  `Target.setAutoAttach` with a boolean `autoAttach` and `flatten: true` when
  enabling, and `Target.detachFromTarget`), and an `http:`/`https:`/`about:blank`
  navigation URL allowlist. Review any newly added browser-wide Chrome CDP
  domains against that denylist.

## Verification

- Run `pnpm --filter @linger/chrome-extension check` (or `make check-chrome-extension`).
- For local manual verification before Chrome Web Store publication, load
  `apps/chrome-extension/dist` in `chrome://extensions` with Developer Mode.
