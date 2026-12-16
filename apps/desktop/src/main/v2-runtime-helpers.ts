import { existsSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

import {
  parseDenylistState,
  parseLocalReleaseDescriptor,
  parseReleasePointer,
  readJsonIfExists,
  resolveSafeHomePath,
  type BundleModuleId,
  type LocalReleaseDescriptor,
} from "@linger/local-installation/release-descriptor";

import type { HealthProbe } from "./health-watchdog.js";
import { compareVersions } from "./update-manifest.js";

export type JsonFileReadResult<T> =
  | { readonly status: "ok"; readonly value: T }
  | { readonly status: "missing" }
  | { readonly status: "corrupt"; readonly error: unknown };

export async function readJsonFileOrCorrupt<T>(
  filePath: string,
  parse: (raw: unknown) => T,
): Promise<JsonFileReadResult<T>> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { status: "missing" };
    }
    throw error;
  }
  try {
    return { status: "ok", value: parse(JSON.parse(text)) };
  } catch (error) {
    return { status: "corrupt", error };
  }
}

export interface LocalInstancePorts {
  readonly web: number;
  readonly teamhub: number;
  readonly nodeServices: number;
  readonly document?: number;
  readonly postgres?: number;
}

export interface ResolveToolsNodePathOptions {
  readonly home: string;
  readonly releaseInfraNode?: string;
  readonly resourcesPath?: string;
  readonly isPackaged?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly exists?: (filePath: string) => boolean;
  readonly readdir?: (dirPath: string) => string[];
}

/**
 * Resolves an existing bundled Node.js executable for `LINGER_TOOLS_NODE_PATH`
 * when `computer-daemon` is hot-reloaded from a V2 `backend` bundle.
 *
 * Returns `undefined` if no candidate exists on disk so we never inject a
 * nonexistent path that causes `localtools.Installed()` to fail in a crash loop.
 */
export function resolveToolsNodePath(
  options: ResolveToolsNodePathOptions,
): string | undefined {
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  const listDir =
    options.readdir ??
    ((dirPath: string) => {
      try {
        return readdirSync(dirPath);
      } catch {
        return [];
      }
    });
  const env = options.env ?? process.env;
  const nodeExe = platform === "win32" ? "node.exe" : "node";

  const candidates: string[] = [];

  const envOverride = env.LINGER_TOOLS_NODE_PATH?.trim();
  if (envOverride) {
    candidates.push(path.resolve(envOverride));
  }

  if (options.releaseInfraNode) {
    const infraBase = path.join(options.home, options.releaseInfraNode);
    candidates.push(path.join(infraBase, "bin", nodeExe));
    if (platform === "win32") {
      candidates.push(path.join(infraBase, nodeExe));
    }
  }

  if (options.resourcesPath) {
    candidates.push(
      path.join(options.resourcesPath, "runtime", "bin", nodeExe),
    );
    if (platform === "win32") {
      candidates.push(path.join(options.resourcesPath, "runtime", nodeExe));
    }
  }

  const desktopNodeRoot = path.join(options.home, "desktop", "node");
  const installedVersions = [...listDir(desktopNodeRoot)].sort((a, b) =>
    b.localeCompare(a, undefined, { numeric: true }),
  );
  for (const versionDir of installedVersions) {
    candidates.push(path.join(desktopNodeRoot, versionDir, "bin", nodeExe));
    if (platform === "win32") {
      candidates.push(path.join(desktopNodeRoot, versionDir, nodeExe));
    }
  }

  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }
  return undefined;
}

export interface ResolveColdStartDaemonLaunchOptions {
  readonly home: string;
  readonly shellDaemonPath: string;
  readonly shellTeamhubCliDirectory: string;
  /**
   * Running Shell version; when a committed store release is older than this
   * Shell (for example on first launch after a Shell upgrade before
   * `BundleStore.ensureSeeded()` updates `state/current.json`), cold start
   * falls back to the newer Shell-bundled daemon.
   */
  readonly shellVersion?: string;
  readonly resourcesPath?: string;
  readonly isPackaged?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly exists?: (filePath: string) => boolean;
  readonly readdir?: (dirPath: string) => string[];
}

export interface ColdStartDaemonLaunch {
  readonly daemonPath: string;
  readonly teamhubCliDirectory: string;
  readonly toolsNodePath?: string;
  readonly source: "env" | "store" | "shell";
  readonly appVersion?: string;
}

/**
 * Resolves the initial `computer-daemon` binary, `teamhub-cli` directory, and
 * `LINGER_TOOLS_NODE_PATH` on Desktop cold start.
 *
 * When a V2 release is already committed in `<home>/state/current.json` and
 * its extracted `computer-daemon` binary exists under `<home>/store/backend/`,
 * cold start boots directly into the active V2 store copy instead of reverting
 * to the Shell-bundled daemon. Falls back cleanly to the Shell baseline if
 * state is absent, invalid, or incomplete.
 */
export async function resolveColdStartDaemonLaunch(
  options: ResolveColdStartDaemonLaunchOptions,
): Promise<ColdStartDaemonLaunch> {
  const env = options.env ?? process.env;
  const envOverride = env.LINGER_COMPUTER_DAEMON?.trim();
  if (envOverride) {
    return {
      daemonPath: path.resolve(envOverride),
      teamhubCliDirectory: options.shellTeamhubCliDirectory,
      source: "env",
    };
  }

  const shellFallback: ColdStartDaemonLaunch = {
    daemonPath: options.shellDaemonPath,
    teamhubCliDirectory: options.shellTeamhubCliDirectory,
    source: "shell",
  };

  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  const daemonName =
    platform === "win32"
      ? "linger-computer-daemon.exe"
      : "linger-computer-daemon";

  try {
    const denylist = await readJsonIfExists(
      path.join(options.home, "state", "denylist.json"),
      parseDenylistState,
    );
    const deniedVersions = new Set(
      (denylist?.entries ?? []).map((entry) => entry.appVersion),
    );

    const resolveUsablePrevious = async (
      ...excludedVersions: readonly string[]
    ): Promise<LocalReleaseDescriptor | undefined> => {
      const prevPointer = await readJsonIfExists(
        path.join(options.home, "state", "previous.json"),
        parseReleasePointer,
      );
      if (
        !prevPointer ||
        excludedVersions.includes(prevPointer.appVersion) ||
        deniedVersions.has(prevPointer.appVersion)
      ) {
        return undefined;
      }
      const prevPath = resolveSafeHomePath(
        options.home,
        prevPointer.releaseFile,
      );
      const prevRelease = await readJsonIfExists(
        prevPath,
        parseLocalReleaseDescriptor,
      );
      if (
        !prevRelease ||
        prevRelease.appVersion !== prevPointer.appVersion ||
        deniedVersions.has(prevRelease.appVersion)
      ) {
        return undefined;
      }
      return prevRelease;
    };

    const currentRes = await readJsonFileOrCorrupt(
      path.join(options.home, "state", "current.json"),
      parseReleasePointer,
    );
    if (currentRes.status === "missing") return shellFallback;

    let release: LocalReleaseDescriptor | undefined;
    if (currentRes.status === "corrupt") {
      // Match BundleStore.start(): a corrupt current.json falls back to a valid
      // non-denylisted previous.json before falling back to Shell.
      release = await resolveUsablePrevious();
      if (!release) return shellFallback;
    } else {
      const pointer = currentRes.value;
      const pointerDenied = deniedVersions.has(pointer.appVersion);
      let releasePath: string | undefined;
      try {
        releasePath = resolveSafeHomePath(options.home, pointer.releaseFile);
      } catch {
        releasePath = undefined;
      }
      const descRes: JsonFileReadResult<LocalReleaseDescriptor> = releasePath
        ? await readJsonFileOrCorrupt(releasePath, parseLocalReleaseDescriptor)
        : { status: "corrupt", error: new Error("invalid release path") };

      if (descRes.status !== "ok") {
        if (!pointerDenied) return shellFallback;
        release = await resolveUsablePrevious(pointer.appVersion);
        if (!release) return shellFallback;
      } else {
        release = descRes.value;
        // Match BundleStore.start() reconciliation before host.start() runs: if
        // current.json names a denylisted release (e.g. crash between addDenylist
        // and current.json removal), honor rollbackSafe: false pinning; otherwise
        // resolve from a valid non-denylisted previous.json or fall back to Shell.
        if (
          (pointerDenied || deniedVersions.has(release.appVersion)) &&
          release.compat.rollbackSafe !== false
        ) {
          release = await resolveUsablePrevious(
            pointer.appVersion,
            release.appVersion,
          );
          if (!release) return shellFallback;
        }
      }
    }

    if (release.modules.backend.source === "shell") return shellFallback;
    if (
      options.shellVersion &&
      compareVersions(release.appVersion, options.shellVersion) < 0
    ) {
      return shellFallback;
    }

    const backendDir = resolveSafeHomePath(
      options.home,
      release.modules.backend.path,
    );
    const daemonDir = path.join(backendDir, "computer-daemon");
    const daemonExe = path.join(daemonDir, daemonName);
    if (!exists(daemonExe)) return shellFallback;

    const storeCliDir = path.join(daemonDir, "teamhub-cli");
    const toolsNodePath = resolveToolsNodePath({
      home: options.home,
      releaseInfraNode: release.infra.node,
      resourcesPath: options.resourcesPath,
      isPackaged: options.isPackaged,
      platform,
      env,
      exists,
      readdir: options.readdir,
    });

    return {
      daemonPath: daemonExe,
      teamhubCliDirectory: exists(storeCliDir)
        ? storeCliDir
        : options.shellTeamhubCliDirectory,
      ...(toolsNodePath ? { toolsNodePath } : {}),
      source: "store",
      appVersion: release.appVersion,
    };
  } catch {
    return shellFallback;
  }
}

export interface BuildV2HealthProbesOptions {
  readonly release?: LocalReleaseDescriptor;
  readonly changed: readonly BundleModuleId[];
  readonly localOrigin?: string;
  readonly isPackaged: boolean;
  readonly loadLocalPorts: () => Promise<LocalInstancePorts | undefined>;
  readonly verifyServiceProcess?: (
    service: "teamhub" | "node-services",
    expectedReleaseVersion: string,
  ) => Promise<boolean>;
  readonly verifyLocalIdentity?: () => Promise<boolean>;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetcher?: typeof fetch;
  readonly probeTimeoutMs?: number;
}

/**
 * Builds pre-commit health probes for V2 incremental releases.
 *
 * Backend probes target TeamHub (`127.0.0.1:<ports.teamhub>/healthz`) and
 * Node Services (`127.0.0.1:<ports.nodeServices>/healthz`) directly rather than
 * Web's `static-host.mjs` `/healthz`, preventing false-positive commits when a
 * faulty backend exits immediately while Web remains up. When
 * `verifyServiceProcess` is supplied, each backend probe also verifies that
 * the supervised native process is running the expected target release so a
 * revived previous-version binary on the same port can never satisfy a faulty
 * release's health gate. When `verifyLocalIdentity` is supplied, the TeamHub
 * probe also runs the HMAC-SHA256 `/v0/local/identity` challenge via
 * `LocalServer.verifyLocalIdentity()`.
 */
export function buildV2HealthProbes(
  options: BuildV2HealthProbesOptions,
): HealthProbe[] {
  const fetcher = options.fetcher ?? fetch;
  const timeoutMs = options.probeTimeoutMs ?? 2_500;
  const expectedBackendRelease = options.release
    ? options.release.appVersion
    : "baseline";
  const probes: HealthProbe[] = [];

  if (options.changed.includes("web") && options.localOrigin) {
    const webOrigin = options.localOrigin;
    probes.push({
      name: "web-healthz",
      check: async () => {
        const res = await fetcher(new URL("/healthz", webOrigin), {
          signal: AbortSignal.timeout(timeoutMs),
        }).catch(() => undefined);
        return res?.ok ?? false;
      },
    });
  }

  if (options.changed.includes("backend")) {
    const devTeamhubUrl = !options.isPackaged
      ? (options.env
          ? options.env.LINGER_TEAMHUB_HEALTH_URL
          : process.env.LINGER_TEAMHUB_HEALTH_URL
        )?.trim()
      : undefined;

    probes.push({
      name: "teamhub-healthz",
      check: async () => {
        let teamhubHealthUrl = devTeamhubUrl;
        if (!teamhubHealthUrl) {
          if (options.verifyServiceProcess) {
            const owned = await options
              .verifyServiceProcess("teamhub", expectedBackendRelease)
              .catch(() => false);
            if (!owned) return false;
          }
          const ports = await options.loadLocalPorts().catch(() => undefined);
          if (!ports?.teamhub) return false;
          teamhubHealthUrl = `http://127.0.0.1:${ports.teamhub}/healthz`;
        }
        const res = await fetcher(teamhubHealthUrl, {
          signal: AbortSignal.timeout(timeoutMs),
        }).catch(() => undefined);
        if (!res?.ok) return false;
        if (!devTeamhubUrl && options.verifyLocalIdentity) {
          const verified = await options
            .verifyLocalIdentity()
            .catch(() => false);
          if (!verified) return false;
        }
        return true;
      },
    });

    if (!devTeamhubUrl) {
      probes.push({
        name: "node-services-healthz",
        check: async () => {
          if (options.verifyServiceProcess) {
            const owned = await options
              .verifyServiceProcess("node-services", expectedBackendRelease)
              .catch(() => false);
            if (!owned) return false;
          }
          const ports = await options.loadLocalPorts().catch(() => undefined);
          if (!ports?.nodeServices) return false;
          const res = await fetcher(
            `http://127.0.0.1:${ports.nodeServices}/healthz`,
            { signal: AbortSignal.timeout(timeoutMs) },
          ).catch(() => undefined);
          return res?.ok ?? false;
        },
      });
    }
  }

  return probes;
}
