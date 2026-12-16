import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";

import { extractArchiveFallback } from "@linger/local-installation/archive";
import {
  removeRetrying,
  renameRetrying,
} from "@linger/local-installation/fs-retry";
import {
  DENYLIST_SCHEMA,
  parseDenylistState,
  parseLocalReleaseDescriptor,
  parseReleasePointer,
  readJsonIfExists,
  resolveSafeHomePath,
  writeJsonAtomic,
  type BundleModuleId,
  type DenylistEntry,
  type DenylistState,
  type LocalReleaseDescriptor,
  type ReleasePointer,
} from "@linger/local-installation/release-descriptor";

import type { Module, ModuleContext } from "./modules.js";
import { compareVersions } from "./update-manifest.js";
import {
  readJsonFileOrCorrupt,
  type JsonFileReadResult,
} from "./v2-runtime-helpers.js";

export interface BundleStoreOptions {
  readonly home: string | (() => string);
  readonly seedDirectory?: string;
  readonly target?: string;
  /**
   * Optional predicate gating cold-start offline seed import (e.g. skip seed
   * import in Thin Client mode when connected to a remote server).
   */
  readonly shouldImportSeed?: () => Promise<boolean> | boolean;
}

export interface GcOptions {
  readonly nowMs?: number;
  readonly minAgeMs?: number;
}

export interface GcResult {
  readonly removedReleases: readonly string[];
  readonly removedModules: readonly string[];
  readonly removedNodeDeps: readonly string[];
}

export interface ArchiveSeedManifest {
  readonly schema: 1;
  readonly mode?: "archive";
  readonly appVersion: string;
  readonly channel: "stable" | "beta" | "canary";
  readonly target: string;
  readonly compat: LocalReleaseDescriptor["compat"];
  readonly infra: LocalReleaseDescriptor["infra"];
  readonly bundles: Readonly<
    Record<
      BundleModuleId | "node-native-deps",
      {
        readonly artifactId: string;
        readonly file: string;
        readonly sha256: string;
        readonly bytes: number;
        readonly inputHash?: string;
      }
    >
  >;
}

export interface ShellBaselineSeedManifest {
  readonly schema: 1;
  readonly mode: "shell-baseline";
  readonly appVersion: string;
  readonly channel: "stable" | "beta" | "canary";
  readonly compat: LocalReleaseDescriptor["compat"];
  readonly infra: {
    readonly node: string;
    readonly postgres?: string;
    readonly voiceTools?: string;
    readonly nodeDeps: string;
  };
  readonly bundles: Readonly<
    Record<
      BundleModuleId | "node-native-deps",
      {
        readonly artifactId: string;
        readonly inputHash: string;
      }
    >
  >;
}

export type SeedManifest = ArchiveSeedManifest | ShellBaselineSeedManifest;

const VERIFIED_MARKER = "verified.json";
const DEFAULT_GC_MIN_AGE_MS = 24 * 60 * 60_000;

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

async function extractTarZstArchive(
  archivePath: string,
  destinationDir: string,
): Promise<void> {
  await mkdir(destinationDir, { recursive: true, mode: 0o700 });
  await extractArchiveFallback(archivePath, destinationDir, { strip: 0 });
}

/**
 * Owns `<LINGER_HOME>/{infra,store,releases,state,downloads}` for V2 modular
 * releases: immutable content-addressed storage, crash-safe JSON pointers,
 * cold-start seed import, and reference-counted garbage collection.
 */
export class BundleStoreModule implements Module {
  readonly name = "BundleStore";
  readonly dependsOn = ["Config"];
  readonly #options: BundleStoreOptions;
  #ctx: ModuleContext | undefined;

  constructor(options: BundleStoreOptions) {
    this.#options = options;
  }

  get home(): string {
    const raw =
      typeof this.#options.home === "function"
        ? this.#options.home()
        : this.#options.home;
    return path.resolve(raw);
  }

  get stateDir(): string {
    return path.join(this.home, "state");
  }

  get releasesDir(): string {
    return path.join(this.home, "releases");
  }

  get storeDir(): string {
    return path.join(this.home, "store");
  }

  get infraDir(): string {
    return path.join(this.home, "infra");
  }

  get downloadsDir(): string {
    return path.join(this.home, "downloads");
  }

  get upgradeWriteFencePath(): string {
    return path.join(this.stateDir, "upgrade-write-fence");
  }

  async enableUpgradeWriteFence(appVersion: string): Promise<string> {
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    await writeJsonAtomic(this.upgradeWriteFencePath, {
      appVersion,
      createdAt: new Date().toISOString(),
    });
    this.#ctx?.log.info("bundle_store.write_fence_enabled", {
      appVersion,
      fenceFile: this.upgradeWriteFencePath,
    });
    return this.upgradeWriteFencePath;
  }

  async clearUpgradeWriteFence(): Promise<void> {
    const existed = existsSync(this.upgradeWriteFencePath);
    await rm(this.upgradeWriteFencePath, { force: true });
    if (existed) {
      this.#ctx?.log.info("bundle_store.write_fence_cleared", {
        fenceFile: this.upgradeWriteFencePath,
      });
    }
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    await mkdir(this.releasesDir, { recursive: true, mode: 0o700 });
    await mkdir(this.storeDir, { recursive: true, mode: 0o700 });
    await mkdir(this.infraDir, { recursive: true, mode: 0o700 });
    await mkdir(this.downloadsDir, { recursive: true, mode: 0o700 });

    // Crash recovery: preserve both `pending.json` and `upgrade-write-fence`
    // whenever a valid `pending.json` exists on startup so ReleaseOrchestrator
    // can stop any fenced process, restore `dbBackupFile` if needed, denylist
    // the interrupted release, and restore `current.json` BEFORE LocalServer
    // resumes. Only discard an orphaned fence (no valid `pending.json`) or a
    // corrupt unreadable `pending.json`.
    let hasInterruptedPending = false;
    try {
      const pending = await this.readPending();
      if (pending) {
        hasInterruptedPending = true;
        ctx.log.warn("bundle_store.interrupted_pending_detected", {
          appVersion: pending.appVersion,
          hasDbBackup: Boolean(pending.dbBackupFile),
          writeFenceActive: existsSync(this.upgradeWriteFencePath),
        });
      }
    } catch (error) {
      ctx.log.warn("bundle_store.discarded_corrupt_pending", {
        error: error instanceof Error ? error.message : String(error),
      });
      await rm(this.#pointerPath("pending"), { force: true });
    }

    if (!hasInterruptedPending && existsSync(this.upgradeWriteFencePath)) {
      ctx.log.warn("bundle_store.discarded_stale_write_fence", {
        fenceFile: this.upgradeWriteFencePath,
      });
      await rm(this.upgradeWriteFencePath, { force: true });
    }

    if (!hasInterruptedPending) {
      const currentRes = await readJsonFileOrCorrupt(
        this.#pointerPath("current"),
        parseReleasePointer,
      );
      if (currentRes.status === "corrupt") {
        ctx.log.warn("bundle_store.discarded_corrupt_current", {
          error:
            currentRes.error instanceof Error
              ? currentRes.error.message
              : String(currentRes.error),
        });
        await this.#reconcileFailedCurrent(undefined);
      } else if (currentRes.status === "ok") {
        const failed = await this.#shouldReconcileCurrent(currentRes.value);
        if (failed) {
          const restored = await this.#reconcileFailedCurrent(
            currentRes.value.appVersion,
          );
          ctx.log.warn("bundle_store.reconciled_denylisted_current", {
            failedVersion: currentRes.value.appVersion,
            restoredVersion: restored?.appVersion ?? null,
          });
        }
      }
      await this.ensureSeeded();
    }
  }

  /**
   * Idempotently ensures the local V2 store has a baseline release seeded from
   * `seedDirectory/seed-manifest.json` when running in local server mode.
   *
   * Imports when no `state/current.json` exists yet OR when the bundled Shell
   * seed version is strictly newer than the currently active release
   * (Shell upgrade). Never overwrites an equal or newer V2 release or a store
   * awaiting interrupted-pending crash recovery.
   */
  async ensureSeeded(): Promise<boolean> {
    if (existsSync(this.#pointerPath("pending"))) return false;
    const allowSeed = this.#options.shouldImportSeed
      ? await this.#options.shouldImportSeed()
      : true;
    if (!allowSeed || !this.#options.seedDirectory) return false;
    const seedManifestPath = path.join(
      this.#options.seedDirectory,
      "seed-manifest.json",
    );
    if (!existsSync(seedManifestPath)) return false;

    const seed = JSON.parse(
      await readFile(seedManifestPath, "utf8"),
    ) as SeedManifest;
    if (await this.isDenylisted(seed.appVersion)) {
      this.#ctx?.log.warn("bundle_store.skipped_denylisted_seed", {
        appVersion: seed.appVersion,
        manifestPath: seedManifestPath,
      });
      return false;
    }
    const current = await this.readCurrent();
    if (current && compareVersions(seed.appVersion, current.appVersion) <= 0) {
      return false;
    }

    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    await mkdir(this.releasesDir, { recursive: true, mode: 0o700 });
    await mkdir(this.storeDir, { recursive: true, mode: 0o700 });
    await mkdir(this.infraDir, { recursive: true, mode: 0o700 });
    await mkdir(this.downloadsDir, { recursive: true, mode: 0o700 });

    await this.importSeed(this.#options.seedDirectory);
    return true;
  }

  async stop(): Promise<void> {}

  #pointerPath(kind: "current" | "pending" | "previous"): string {
    return path.join(this.stateDir, `${kind}.json`);
  }

  #denylistPath(): string {
    return path.join(this.stateDir, "denylist.json");
  }

  moduleDir(moduleId: BundleModuleId, artifactId: string): string {
    return path.join(this.storeDir, moduleId, artifactId);
  }

  moduleRelativePath(moduleId: BundleModuleId, artifactId: string): string {
    return `store/${moduleId}/${artifactId}`;
  }

  nodeDepsDir(shortId: string): string {
    return path.join(this.infraDir, "node-deps", shortId);
  }

  nodeDepsRelativePath(shortId: string): string {
    return `infra/node-deps/${shortId}`;
  }

  async hasVerifiedModule(
    moduleId: BundleModuleId,
    artifactId: string,
    expectedSha256: string,
  ): Promise<boolean> {
    const markerPath = path.join(
      this.moduleDir(moduleId, artifactId),
      VERIFIED_MARKER,
    );
    try {
      const raw = JSON.parse(await readFile(markerPath, "utf8")) as {
        artifactId?: string;
        sha256?: string;
      };
      return raw.artifactId === artifactId && raw.sha256 === expectedSha256;
    } catch {
      return false;
    }
  }

  async hasVerifiedNodeDeps(
    shortId: string,
    expectedSha256?: string,
  ): Promise<boolean> {
    const markerPath = path.join(this.nodeDepsDir(shortId), VERIFIED_MARKER);
    try {
      const raw = JSON.parse(await readFile(markerPath, "utf8")) as {
        shortId?: string;
        sha256?: string;
      };
      if (raw.shortId !== shortId) return false;
      return expectedSha256 ? raw.sha256 === expectedSha256 : true;
    } catch {
      return false;
    }
  }

  async stageModuleArchive(
    moduleId: BundleModuleId,
    artifactId: string,
    archivePath: string,
    expectedSha256: string,
  ): Promise<string> {
    if (await this.hasVerifiedModule(moduleId, artifactId, expectedSha256)) {
      return this.moduleDir(moduleId, artifactId);
    }
    const actualSha = await sha256File(archivePath);
    if (actualSha !== expectedSha256) {
      throw new Error(
        `Archive digest mismatch for ${moduleId}/${artifactId}: expected ${expectedSha256}, got ${actualSha}`,
      );
    }
    const finalDir = this.moduleDir(moduleId, artifactId);
    const stagingDir = `${finalDir}.staging-${process.pid}-${Date.now()}`;
    await mkdir(path.dirname(finalDir), { recursive: true, mode: 0o700 });
    await rm(stagingDir, { recursive: true, force: true });
    try {
      await extractTarZstArchive(archivePath, stagingDir);
      await writeJsonAtomic(path.join(stagingDir, VERIFIED_MARKER), {
        artifactId,
        sha256: expectedSha256,
        verifiedAt: new Date().toISOString(),
      });
      await removeRetrying(finalDir);
      await renameRetrying(stagingDir, finalDir);
      return finalDir;
    } catch (error) {
      await removeRetrying(stagingDir).catch(() => undefined);
      throw error;
    }
  }

  async stageNodeDepsArchive(
    shortId: string,
    archivePath: string,
    expectedSha256: string,
  ): Promise<string> {
    if (await this.hasVerifiedNodeDeps(shortId, expectedSha256)) {
      return this.nodeDepsDir(shortId);
    }
    const actualSha = await sha256File(archivePath);
    if (actualSha !== expectedSha256) {
      throw new Error(
        `node-native-deps digest mismatch for ${shortId}: expected ${expectedSha256}, got ${actualSha}`,
      );
    }
    const finalDir = this.nodeDepsDir(shortId);
    const stagingDir = `${finalDir}.staging-${process.pid}-${Date.now()}`;
    await mkdir(path.dirname(finalDir), { recursive: true, mode: 0o700 });
    await removeRetrying(stagingDir);
    try {
      await extractTarZstArchive(archivePath, stagingDir);
      await writeJsonAtomic(path.join(stagingDir, VERIFIED_MARKER), {
        shortId,
        sha256: expectedSha256,
        verifiedAt: new Date().toISOString(),
      });
      await removeRetrying(finalDir);
      await renameRetrying(stagingDir, finalDir);
      return finalDir;
    } catch (error) {
      await removeRetrying(stagingDir).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Imports a bundled Shell seed into `<LINGER_HOME>` so new or Shell-upgraded
   * installations establish a V2 baseline immediately.
   *
   * Supports both zero-bloat `mode: "shell-baseline"` manifests (writes only
   * `release.json` + `state/current.json` with zero archive extraction) and
   * legacy offline archive seeds (`mode !== "shell-baseline"`).
   */
  async importSeed(seedDir: string): Promise<LocalReleaseDescriptor> {
    const manifestPath = path.join(seedDir, "seed-manifest.json");
    const seed = JSON.parse(
      await readFile(manifestPath, "utf8"),
    ) as SeedManifest;
    const moduleIds: readonly BundleModuleId[] = ["web", "backend"];

    const modules = {} as Record<
      BundleModuleId,
      LocalReleaseDescriptor["modules"][BundleModuleId]
    >;
    let infra: LocalReleaseDescriptor["infra"];

    if (seed.mode === "shell-baseline") {
      infra = {
        node: seed.infra.node,
        postgres: seed.infra.postgres ?? "bundled",
        voiceTools: seed.infra.voiceTools ?? "bundled",
        nodeDeps: seed.infra.nodeDeps,
      };
      for (const mod of moduleIds) {
        const entry = seed.bundles[mod];
        const sentinelSha = createHash("sha256")
          .update(`shell-baseline:${mod}:${entry.inputHash}`)
          .digest("hex");
        modules[mod] = {
          artifactId: entry.artifactId,
          originAppVersion: seed.appVersion,
          sha256: sentinelSha,
          path: `shell/${mod}`,
          inputHash: entry.inputHash,
          source: "shell",
        };
      }
    } else {
      const nodeDepsEntry = seed.bundles["node-native-deps"];
      const nodeDepsShortId = path.basename(seed.infra.nodeDeps);
      await this.stageNodeDepsArchive(
        nodeDepsShortId,
        path.join(seedDir, nodeDepsEntry.file),
        nodeDepsEntry.sha256,
      );
      infra = seed.infra;
      for (const mod of moduleIds) {
        const entry = seed.bundles[mod];
        await this.stageModuleArchive(
          mod,
          entry.artifactId,
          path.join(seedDir, entry.file),
          entry.sha256,
        );
        modules[mod] = {
          artifactId: entry.artifactId,
          originAppVersion: seed.appVersion,
          sha256: entry.sha256,
          path: this.moduleRelativePath(mod, entry.artifactId),
          ...(entry.inputHash ? { inputHash: entry.inputHash } : {}),
          source: "store",
        };
      }
    }

    const descriptor: LocalReleaseDescriptor = {
      schema: 1,
      appVersion: seed.appVersion,
      channel: seed.channel,
      installedAt: new Date().toISOString(),
      source: "shell-seed",
      compat: seed.compat,
      infra,
      modules,
    };
    await this.writeReleaseDescriptor(descriptor);
    const now = new Date().toISOString();
    await writeJsonAtomic(this.#pointerPath("current"), {
      appVersion: seed.appVersion,
      releaseFile: `releases/${seed.appVersion}/release.json`,
      updatedAt: now,
      confirmedAt: now,
    } satisfies ReleasePointer);
    await removeRetrying(this.#pointerPath("previous"));
    this.#ctx?.log.info("bundle_store.seed_imported", {
      appVersion: seed.appVersion,
      mode: seed.mode ?? "archive",
    });
    return descriptor;
  }

  async writeReleaseDescriptor(
    descriptor: LocalReleaseDescriptor,
  ): Promise<string> {
    const validated = parseLocalReleaseDescriptor(descriptor);
    const relFile = `releases/${validated.appVersion}/release.json`;
    const absFile = resolveSafeHomePath(this.home, relFile);
    await writeJsonAtomic(absFile, validated);
    return relFile;
  }

  async readRelease(
    appVersion: string,
  ): Promise<LocalReleaseDescriptor | undefined> {
    const file = path.join(this.releasesDir, appVersion, "release.json");
    return readJsonIfExists(file, parseLocalReleaseDescriptor);
  }

  async readCurrent(): Promise<ReleasePointer | undefined> {
    return readJsonIfExists(this.#pointerPath("current"), parseReleasePointer);
  }

  async readPending(): Promise<ReleasePointer | undefined> {
    return readJsonIfExists(this.#pointerPath("pending"), parseReleasePointer);
  }

  async readPrevious(): Promise<ReleasePointer | undefined> {
    return readJsonIfExists(this.#pointerPath("previous"), parseReleasePointer);
  }

  async currentRelease(): Promise<LocalReleaseDescriptor | undefined> {
    const ptr = await this.readCurrent();
    if (!ptr) return undefined;
    return readJsonIfExists(
      resolveSafeHomePath(this.home, ptr.releaseFile),
      parseLocalReleaseDescriptor,
    );
  }

  /**
   * Returns the `linger-computer-daemon` executable inside the active V2
   * `backend` bundle when present on disk, or `undefined` to fall back to the
   * Shell-bundled daemon binary.
   */
  async currentDaemonExecutable(
    platform: NodeJS.Platform = process.platform,
  ): Promise<string | undefined> {
    const release = await this.currentRelease().catch(() => undefined);
    if (!release || release.modules.backend.source === "shell") {
      return undefined;
    }
    const binaryName =
      platform === "win32"
        ? "linger-computer-daemon.exe"
        : "linger-computer-daemon";
    try {
      const backendDir = resolveSafeHomePath(
        this.home,
        release.modules.backend.path,
      );
      const candidate = path.join(backendDir, "computer-daemon", binaryName);
      return existsSync(candidate) ? candidate : undefined;
    } catch {
      return undefined;
    }
  }

  async beginPending(pointer: ReleasePointer): Promise<void> {
    const validated = parseReleasePointer(pointer);
    await writeJsonAtomic(this.#pointerPath("pending"), validated);
  }

  async clearPending(): Promise<void> {
    await rm(this.#pointerPath("pending"), { force: true });
  }

  /**
   * Crash-safe pointer promotion:
   *   1. Save existing `current.json` to `previous.json`
   *   2. Atomically replace `current.json` with `pending.json` (+ confirmedAt)
   *   3. Remove `pending.json`
   */
  async commitPending(): Promise<ReleasePointer> {
    const pending = await this.readPending();
    if (!pending) {
      throw new Error("No pending release to commit");
    }
    const existingCurrent = await this.readCurrent();
    if (existingCurrent && existingCurrent.appVersion !== pending.appVersion) {
      await writeJsonAtomic(this.#pointerPath("previous"), existingCurrent);
    } else if (!existingCurrent) {
      await removeRetrying(this.#pointerPath("previous"));
    }
    const confirmed: ReleasePointer = {
      ...pending,
      confirmedAt: new Date().toISOString(),
    };
    await writeJsonAtomic(this.#pointerPath("current"), confirmed);
    await removeRetrying(this.#pointerPath("pending"));
    return confirmed;
  }

  async #readDescriptorOrCorrupt(
    pointer: ReleasePointer,
  ): Promise<JsonFileReadResult<LocalReleaseDescriptor>> {
    let absFile: string;
    try {
      absFile = resolveSafeHomePath(this.home, pointer.releaseFile);
    } catch (error) {
      return { status: "corrupt", error };
    }
    return readJsonFileOrCorrupt(absFile, parseLocalReleaseDescriptor);
  }

  async #shouldReconcileCurrent(
    current: ReleasePointer,
    failedVersion?: string,
  ): Promise<boolean> {
    const descRes = await this.#readDescriptorOrCorrupt(current);
    const pointerMatchesFailed =
      failedVersion !== undefined && current.appVersion === failedVersion;
    const descMatchesFailed =
      failedVersion !== undefined &&
      descRes.status === "ok" &&
      descRes.value.appVersion === failedVersion;
    const pointerDenylisted = await this.isDenylisted(current.appVersion);
    const descDenylisted =
      descRes.status === "ok" &&
      (await this.isDenylisted(descRes.value.appVersion));
    if (
      !pointerMatchesFailed &&
      !descMatchesFailed &&
      !pointerDenylisted &&
      !descDenylisted
    ) {
      return false;
    }
    // Preserve post-commit rollbackSafe: false pinning: ReleaseOrchestrator
    // intentionally keeps current.json pinned after a non-rollbackSafe
    // crash-watchdog denylist so pre-migration binaries never run against an
    // irreversibly migrated database.
    if (
      descRes.status === "ok" &&
      descRes.value.compat.rollbackSafe === false &&
      !pointerMatchesFailed &&
      !descMatchesFailed
    ) {
      this.#ctx?.log.warn("bundle_store.skipped_non_rollback_safe_reconcile", {
        appVersion: current.appVersion,
        descriptorVersion: descRes.value.appVersion,
      });
      return false;
    }
    return true;
  }

  /**
   * Reconciles a failed or corrupt `current.json`: promotes a distinct,
   * readable, non-denylisted `previous.json` into `current.json` and clears
   * `previous.json`, or removes both pointers so cold start falls back to the
   * Shell baseline. Genuine filesystem I/O errors propagate without deleting
   * recoverable rollback pointers.
   */
  async #reconcileFailedCurrent(
    failedVersion: string | undefined,
  ): Promise<ReleasePointer | undefined> {
    const prevRes = await readJsonFileOrCorrupt(
      this.#pointerPath("previous"),
      parseReleasePointer,
    );
    if (prevRes.status === "corrupt") {
      this.#ctx?.log.warn("bundle_store.discarded_corrupt_previous", {
        error:
          prevRes.error instanceof Error
            ? prevRes.error.message
            : String(prevRes.error),
      });
    } else if (prevRes.status === "ok") {
      const previous = prevRes.value;
      const prevDistinctAndAllowed =
        previous.appVersion !== failedVersion &&
        !(await this.isDenylisted(previous.appVersion));
      if (prevDistinctAndAllowed) {
        const descRes = await this.#readDescriptorOrCorrupt(previous);
        if (
          descRes.status === "ok" &&
          descRes.value.appVersion === previous.appVersion
        ) {
          await writeJsonAtomic(this.#pointerPath("current"), {
            ...previous,
            updatedAt: new Date().toISOString(),
          } satisfies ReleasePointer);
          await removeRetrying(this.#pointerPath("previous"));
          return previous;
        }
        this.#ctx?.log.warn("bundle_store.discarded_unusable_previous", {
          appVersion: previous.appVersion,
          reason: descRes.status === "ok" ? "version_mismatch" : descRes.status,
        });
      } else {
        this.#ctx?.log.warn("bundle_store.discarded_unusable_previous", {
          appVersion: previous.appVersion,
          reason: "denylisted_or_failed",
        });
      }
    }
    await removeRetrying(this.#pointerPath("current"));
    await removeRetrying(this.#pointerPath("previous"));
    return undefined;
  }

  /**
   * Rolls back a failed release and records it in `denylist.json`.
   * - If `failedVersion` failed BEFORE commit (`current.json` is absent or
   *   points to another non-denylisted release), `current.json` already names
   *   the last healthy target (or Shell baseline when absent); stale
   *   `previous.json` is cleared when `current.json` is absent, and
   *   `pending.json` is removed last.
   * - If `failedVersion` failed AFTER commit (or `current.json` is corrupt /
   *   denylisted), restores a distinct readable non-denylisted `previous.json`
   *   into `current.json` and clears `previous.json`; otherwise removes
   *   `current.json` (and any unusable `previous.json`) so subsequent cold
   *   starts fall back to the Shell baseline instead of relaunching the failed
   *   release.
   */
  async rollbackToPrevious(
    failedVersion: string,
    stage: DenylistEntry["stage"],
    reason: string,
    options: {
      readonly keepPending?: boolean;
      readonly skipDenylist?: boolean;
    } = {},
  ): Promise<ReleasePointer | undefined> {
    if (!options.skipDenylist) {
      await this.addDenylist({
        appVersion: failedVersion,
        failedAt: new Date().toISOString(),
        stage,
        reason,
      });
    }
    const currentRes = await readJsonFileOrCorrupt(
      this.#pointerPath("current"),
      parseReleasePointer,
    );
    let restored: ReleasePointer | undefined;
    if (currentRes.status === "missing") {
      await removeRetrying(this.#pointerPath("previous"));
      restored = undefined;
    } else if (currentRes.status === "corrupt") {
      this.#ctx?.log.warn("bundle_store.discarded_corrupt_current", {
        error:
          currentRes.error instanceof Error
            ? currentRes.error.message
            : String(currentRes.error),
      });
      restored = await this.#reconcileFailedCurrent(failedVersion);
    } else if (
      await this.#shouldReconcileCurrent(currentRes.value, failedVersion)
    ) {
      restored = await this.#reconcileFailedCurrent(failedVersion);
    } else {
      restored = currentRes.value;
    }
    if (!options.keepPending) {
      await removeRetrying(this.#pointerPath("pending"));
    }
    return restored;
  }

  async readDenylist(): Promise<DenylistState> {
    return (
      (await readJsonIfExists(this.#denylistPath(), parseDenylistState)) ?? {
        schema: DENYLIST_SCHEMA,
        entries: [],
      }
    );
  }

  async isDenylisted(appVersion: string): Promise<boolean> {
    const list = await this.readDenylist();
    return list.entries.some((entry) => entry.appVersion === appVersion);
  }

  async addDenylist(entry: DenylistEntry): Promise<void> {
    const existing = await this.readDenylist();
    const filtered = existing.entries.filter(
      (item) => item.appVersion !== entry.appVersion,
    );
    await writeJsonAtomic(this.#denylistPath(), {
      schema: DENYLIST_SCHEMA,
      entries: [...filtered, entry],
    } satisfies DenylistState);
  }

  /**
   * Reference-counted garbage collection: protects `current`, `previous`, and
   * `pending` release descriptors plus their referenced store/infra directories.
   */
  async gc(options: GcOptions = {}): Promise<GcResult> {
    const nowMs = options.nowMs ?? Date.now();
    const minAgeMs = options.minAgeMs ?? DEFAULT_GC_MIN_AGE_MS;

    const pointers = [
      await this.readCurrent(),
      await this.readPrevious(),
      await this.readPending(),
    ].filter((p): p is ReleasePointer => p !== undefined);

    const pinnedReleases = new Set<string>();
    const pinnedModules = new Set<string>();
    const pinnedNodeDeps = new Set<string>();

    for (const ptr of pointers) {
      pinnedReleases.add(ptr.appVersion);
      const desc = await readJsonIfExists(
        resolveSafeHomePath(this.home, ptr.releaseFile),
        parseLocalReleaseDescriptor,
      ).catch(() => undefined);
      if (!desc) continue;
      pinnedNodeDeps.add(path.basename(desc.infra.nodeDeps));
      for (const [modId, mod] of Object.entries(desc.modules)) {
        if (mod.source === "shell") continue;
        pinnedModules.add(`${modId}/${mod.artifactId}`);
      }
    }

    const isOldEnough = async (dirPath: string): Promise<boolean> => {
      try {
        const info = await stat(dirPath);
        return nowMs - info.mtimeMs >= minAgeMs;
      } catch {
        return false;
      }
    };

    const removedReleases: string[] = [];
    for (const version of await readdir(this.releasesDir).catch(() => [])) {
      if (pinnedReleases.has(version)) continue;
      const full = path.join(this.releasesDir, version);
      if (!(await isOldEnough(full))) continue;
      await rm(full, { recursive: true, force: true }).catch(() => undefined);
      removedReleases.push(version);
    }

    const removedModules: string[] = [];
    for (const modId of await readdir(this.storeDir).catch(() => [])) {
      const modRoot = path.join(this.storeDir, modId);
      for (const artifactId of await readdir(modRoot).catch(() => [])) {
        const key = `${modId}/${artifactId}`;
        if (pinnedModules.has(key)) continue;
        const full = path.join(modRoot, artifactId);
        if (!(await isOldEnough(full))) continue;
        await rm(full, { recursive: true, force: true }).catch(() => undefined);
        removedModules.push(key);
      }
    }

    const removedNodeDeps: string[] = [];
    const nodeDepsRoot = path.join(this.infraDir, "node-deps");
    for (const shortId of await readdir(nodeDepsRoot).catch(() => [])) {
      if (pinnedNodeDeps.has(shortId)) continue;
      const full = path.join(nodeDepsRoot, shortId);
      if (!(await isOldEnough(full))) continue;
      await rm(full, { recursive: true, force: true }).catch(() => undefined);
      removedNodeDeps.push(shortId);
    }

    return { removedReleases, removedModules, removedNodeDeps };
  }
}
