import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { zstdCompressSync } from "node:zlib";

import { afterEach, describe, expect, it } from "vitest";

import type { LocalReleaseDescriptor } from "@linger/local-installation/release-descriptor";
import { packDeterministicTarZst } from "../../scripts/build-app-bundles.mjs";
import { BundleStoreModule } from "./bundle-store.js";
import { ConfigStore } from "./config.js";
import { EventBus, ModuleHost } from "./modules.js";
import { resolveColdStartDaemonLaunch } from "./v2-runtime-helpers.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const noopLog = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

async function startStore(home: string, seedDirectory?: string) {
  const store = new BundleStoreModule({
    home,
    seedDirectory,
    target: "darwin-arm64",
  });
  const config = new ConfigStore(path.join(home, "desktop-config.json"));
  const host = new ModuleHost(
    [
      {
        name: "Config",
        dependsOn: [],
        start: async () => {},
        stop: async () => {},
      },
      store,
    ],
    { config, log: noopLog, bus: new EventBus() },
  );
  await host.start();
  return { store, host };
}

function makeDescriptor(
  appVersion: string,
  artifactSuffix: string,
  nodeDepsId = "nd-aaaaaaaaaaaaaaaa",
): LocalReleaseDescriptor {
  const mk = (mod: string) => ({
    artifactId: `${mod}-${artifactSuffix}`,
    originAppVersion: appVersion,
    sha256: artifactSuffix.padEnd(64, "0").slice(0, 64),
    path: `store/${mod}/${mod}-${artifactSuffix}`,
  });
  return {
    schema: 1,
    appVersion,
    channel: "stable",
    installedAt: new Date().toISOString(),
    source: "incremental-update",
    compat: {
      minShellVersion: "0.2.0",
      minNativeDepsHash: `sha256:${"a".repeat(64)}`,
      runnerGatewayProtocol: 1,
      dbSchemaEpoch: 892,
      rollbackSafe: true,
    },
    infra: {
      node: "infra/node/v26",
      postgres: "infra/postgres/pg17",
      voiceTools: "infra/voice-tools/lk1",
      nodeDeps: `infra/node-deps/${nodeDepsId}`,
    },
    modules: {
      web: mk("web"),
      backend: mk("backend"),
    },
  };
}

describe("BundleStoreModule", () => {
  it("stages .tar.zst archives with SHA-256 verification and supports atomic pointer promotion + rollback", async () => {
    const home = await makeTempDir("linger-store-home-");
    const src = await makeTempDir("linger-store-src-");
    const out = await makeTempDir("linger-store-out-");

    await writeFile(path.join(src, "index.html"), "<h1>Linger V2</h1>", "utf8");
    const packed = await packDeterministicTarZst(src, out, "web");

    const { store } = await startStore(home);
    const extracted = await store.stageModuleArchive(
      "web",
      packed.artifactId,
      packed.filePath,
      packed.sha256,
    );
    expect(await readFile(path.join(extracted, "index.html"), "utf8")).toBe(
      "<h1>Linger V2</h1>",
    );
    expect(
      await store.hasVerifiedModule("web", packed.artifactId, packed.sha256),
    ).toBe(true);

    // Rejects wrong sha256
    await expect(
      store.stageModuleArchive(
        "web",
        "web-bad",
        packed.filePath,
        "f".repeat(64),
      ),
    ).rejects.toThrow("digest mismatch");

    // Promote 0.2.14 -> 0.2.15 -> rollback to 0.2.14 + denylist 0.2.15
    await store.writeReleaseDescriptor(
      makeDescriptor("0.2.14", "111111111111"),
    );
    await store.beginPending({
      appVersion: "0.2.14",
      releaseFile: "releases/0.2.14/release.json",
      updatedAt: new Date().toISOString(),
    });
    await store.commitPending();
    expect((await store.readCurrent())?.appVersion).toBe("0.2.14");

    await store.writeReleaseDescriptor(
      makeDescriptor("0.2.15", "222222222222"),
    );
    await store.beginPending({
      appVersion: "0.2.15",
      releaseFile: "releases/0.2.15/release.json",
      updatedAt: new Date().toISOString(),
    });
    await store.commitPending();
    expect((await store.readCurrent())?.appVersion).toBe("0.2.15");
    expect((await store.readPrevious())?.appVersion).toBe("0.2.14");

    const restored = await store.rollbackToPrevious(
      "0.2.15",
      "crash-watchdog",
      "crashed twice",
    );
    expect(restored?.appVersion).toBe("0.2.14");
    expect((await store.readCurrent())?.appVersion).toBe("0.2.14");
    expect(await store.isDenylisted("0.2.15")).toBe(true);

    // Pre-commit failure of 0.2.16 must keep current at 0.2.14 (never double-downgrade to previous)
    await store.writeReleaseDescriptor(
      makeDescriptor("0.2.16", "333333333333"),
    );
    await store.beginPending({
      appVersion: "0.2.16",
      releaseFile: "releases/0.2.16/release.json",
      updatedAt: new Date().toISOString(),
    });
    const preCommitRolled = await store.rollbackToPrevious(
      "0.2.16",
      "healthcheck",
      "probe failed before commit",
    );
    expect(preCommitRolled?.appVersion).toBe("0.2.14");
    expect((await store.readCurrent())?.appVersion).toBe("0.2.14");
    expect(await store.readPending()).toBeUndefined();
    expect(await store.isDenylisted("0.2.16")).toBe(true);
  });

  it("imports offline seed on cold start and prunes unreferenced old modules in GC while protecting current + previous", async () => {
    const home = await makeTempDir("linger-seed-home-");
    const seedDir = await makeTempDir("linger-seed-dir-");
    const payloadDir = await makeTempDir("linger-seed-payload-");
    await writeFile(path.join(payloadDir, "hello.txt"), "seed-ok", "utf8");

    const bundleNames = ["web", "backend", "node-native-deps"] as const;
    const bundles: Record<string, unknown> = {};
    for (const name of bundleNames) {
      const packed = await packDeterministicTarZst(payloadDir, seedDir, name);
      bundles[name] = {
        artifactId: packed.artifactId,
        file: packed.fileName,
        sha256: packed.sha256,
        bytes: packed.size,
      };
    }
    await writeFile(
      path.join(seedDir, "seed-manifest.json"),
      JSON.stringify({
        schema: 1,
        appVersion: "0.2.0",
        channel: "stable",
        target: "darwin-arm64",
        compat: {
          minShellVersion: "0.2.0",
          minNativeDepsHash: `sha256:${"a".repeat(64)}`,
          runnerGatewayProtocol: 1,
          dbSchemaEpoch: 892,
          rollbackSafe: true,
        },
        infra: {
          node: "infra/node/v26",
          postgres: "infra/postgres/pg17",
          voiceTools: "infra/voice-tools/lk1",
          nodeDeps: "infra/node-deps/nd-aaaaaaaaaaaaaaaa",
        },
        bundles,
      }),
    );

    const { store } = await startStore(home, seedDir);
    expect((await store.readCurrent())?.appVersion).toBe("0.2.0");
    expect(
      existsSync(
        path.join(home, "infra/node-deps/nd-aaaaaaaaaaaaaaaa/verified.json"),
      ),
    ).toBe(true);

    // Create an unreferenced old release + old store module + old node-deps
    const staleRelDir = path.join(home, "releases/0.1.9");
    const staleModDir = path.join(home, "store/web/web-deadbeef0000");
    const staleDepsDir = path.join(home, "infra/node-deps/nd-deadbeef00000000");
    await mkdir(staleRelDir, { recursive: true });
    await mkdir(staleModDir, { recursive: true });
    await mkdir(staleDepsDir, { recursive: true });
    const oldTime = new Date(Date.now() - 48 * 60 * 60_000);
    await utimes(staleRelDir, oldTime, oldTime);
    await utimes(staleModDir, oldTime, oldTime);
    await utimes(staleDepsDir, oldTime, oldTime);

    const gc = await store.gc();
    expect(gc.removedReleases).toContain("0.1.9");
    expect(gc.removedModules).toContain("web/web-deadbeef0000");
    expect(gc.removedNodeDeps).toContain("nd-deadbeef00000000");
    // Current release 0.2.0 remains intact!
    expect(existsSync(path.join(home, "releases/0.2.0/release.json"))).toBe(
      true,
    );
  });

  it("cleans up corrupted pending.json on startup and rejects tar.zst path traversal entries", async () => {
    const home = await makeTempDir("linger-corrupt-home-");
    await mkdir(path.join(home, "state"), { recursive: true });
    await writeFile(
      path.join(home, "state/pending.json"),
      "{truncated-corrupt-json",
      "utf8",
    );

    const { store } = await startStore(home);
    expect(existsSync(path.join(home, "state/pending.json"))).toBe(false);

    // Build a minimal POSIX ustar archive containing a `../escape.txt` entry
    const header = Buffer.alloc(512, 0);
    const name = "../escape.txt";
    header.write(name, 0, "utf8");
    header.write("0000644\0", 100, "utf8");
    header.write("0000000\0", 108, "utf8");
    header.write("0000000\0", 116, "utf8");
    header.write("00000000005\0", 124, "utf8");
    header.write("00000000000\0", 136, "utf8");
    header.fill(0x20, 148, 156);
    header.write("0", 156, "utf8");
    header.write("ustar\0", 257, "utf8");
    header.write("00", 263, "utf8");
    let checksum = 0;
    for (let i = 0; i < 512; i++) checksum += header[i]!;
    header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, "utf8");
    const body = Buffer.alloc(512, 0);
    body.write("pwned", 0, "utf8");
    const trailer = Buffer.alloc(1024, 0);
    const rawTar = Buffer.concat([header, body, trailer]);
    const zstBytes = zstdCompressSync(rawTar);
    const archivePath = path.join(home, "evil.tar.zst");
    await writeFile(archivePath, zstBytes);
    const sha = createHash("sha256").update(zstBytes).digest("hex");

    await expect(
      store.stageModuleArchive("web", "web-evil00000000", archivePath, sha),
    ).rejects.toThrow("Unsafe tar archive entry rejected");

    // Also reject a tar.zst containing a symlink escaping the extraction root.
    const linkHeader = Buffer.alloc(512, 0);
    linkHeader.write("escape-link", 0, "utf8");
    linkHeader.write("0000777\0", 100, "utf8");
    linkHeader.write("0000000\0", 108, "utf8");
    linkHeader.write("0000000\0", 116, "utf8");
    linkHeader.write("00000000000\0", 124, "utf8");
    linkHeader.write("00000000000\0", 136, "utf8");
    linkHeader.fill(0x20, 148, 156);
    linkHeader.write("2", 156, "utf8"); // SYMTYPE
    linkHeader.write("../../etc/passwd", 157, "utf8");
    linkHeader.write("ustar\0", 257, "utf8");
    linkHeader.write("00", 263, "utf8");
    let linkSum = 0;
    for (let i = 0; i < 512; i++) linkSum += linkHeader[i]!;
    linkHeader.write(linkSum.toString(8).padStart(6, "0") + "\0 ", 148, "utf8");
    const rawLinkTar = Buffer.concat([linkHeader, Buffer.alloc(1024, 0)]);
    const linkZst = zstdCompressSync(rawLinkTar);
    const linkArchive = path.join(home, "evil-symlink.tar.zst");
    await writeFile(linkArchive, linkZst);
    const linkSha = createHash("sha256").update(linkZst).digest("hex");
    await expect(
      store.stageModuleArchive("web", "web-evillink0000", linkArchive, linkSha),
    ).rejects.toThrow("Unsafe tar link target escapes destination");
  });

  it("resolves the active V2 backend daemon binary when present and tracks release transitions", async () => {
    const home = await makeTempDir("linger-daemon-home-");
    const { store } = await startStore(home);

    // No active V2 release yet -> fall back to Shell-bundled daemon.
    expect(await store.currentDaemonExecutable("darwin")).toBeUndefined();

    // Active release without a computer-daemon binary -> still falls back.
    const v1 = makeDescriptor("0.2.14", "111111111111");
    await store.writeReleaseDescriptor(v1);
    await store.beginPending({
      appVersion: v1.appVersion,
      releaseFile: `releases/${v1.appVersion}/release.json`,
      updatedAt: new Date().toISOString(),
    });
    await store.commitPending();
    expect(await store.currentDaemonExecutable("darwin")).toBeUndefined();

    // Once the backend bundle carries computer-daemon/linger-computer-daemon, it wins.
    const v1Daemon = path.join(
      home,
      v1.modules.backend.path,
      "computer-daemon",
      "linger-computer-daemon",
    );
    await mkdir(path.dirname(v1Daemon), { recursive: true });
    await writeFile(v1Daemon, "#!/bin/sh\n", "utf8");
    expect(await store.currentDaemonExecutable("darwin")).toBe(v1Daemon);
    expect(await store.currentDaemonExecutable("win32")).toBeUndefined();

    // Upgrading to v2 immediately points probes to the v2 backend daemon.
    const v2 = makeDescriptor("0.2.15", "222222222222");
    const v2DaemonWin = path.join(
      home,
      v2.modules.backend.path,
      "computer-daemon",
      "linger-computer-daemon.exe",
    );
    await mkdir(path.dirname(v2DaemonWin), { recursive: true });
    await writeFile(v2DaemonWin, "MZ", "utf8");
    await store.writeReleaseDescriptor(v2);
    await store.beginPending({
      appVersion: v2.appVersion,
      releaseFile: `releases/${v2.appVersion}/release.json`,
      updatedAt: new Date().toISOString(),
    });
    await store.commitPending();
    expect(await store.currentDaemonExecutable("win32")).toBe(v2DaemonWin);
    expect(await store.currentDaemonExecutable("darwin")).toBeUndefined();

    // Rolling back restores v1's daemon path.
    await store.rollbackToPrevious("0.2.15", "healthcheck", "failed");
    expect(await store.currentDaemonExecutable("darwin")).toBe(v1Daemon);
  });

  it("preserves upgrade-write-fence when pending.json exists and clears only orphaned fences on startup", async () => {
    const home = await makeTempDir("linger-fence-home-");
    const { store, host } = await startStore(home);
    try {
      expect(existsSync(store.upgradeWriteFencePath)).toBe(false);
      const fencePath = await store.enableUpgradeWriteFence("0.1.11-v2test.4");
      expect(fencePath).toBe(path.join(home, "state", "upgrade-write-fence"));
      expect(existsSync(fencePath)).toBe(true);
      await store.clearUpgradeWriteFence();
      expect(existsSync(fencePath)).toBe(false);

      // 1. Orphaned fence WITHOUT pending.json is discarded on startup.
      await store.enableUpgradeWriteFence("0.1.11-v2test.4");
      expect(existsSync(fencePath)).toBe(true);
    } finally {
      await host.stop("quit");
    }

    const restarted1 = await startStore(home);
    try {
      expect(existsSync(restarted1.store.upgradeWriteFencePath)).toBe(false);

      // 2. Fence + valid pending.json MUST BOTH survive BundleStore.start() so
      // ReleaseOrchestrator can recover and pg_restore before unfencing.
      await restarted1.store.enableUpgradeWriteFence("0.1.11-v2test.5");
      await restarted1.store.beginPending({
        appVersion: "0.1.11-v2test.5",
        releaseFile: "releases/0.1.11-v2test.5/release.json",
        updatedAt: new Date().toISOString(),
        dbBackupFile: "instances/desktop/backups/pre-0.1.11-v2test.5.dump",
      });
    } finally {
      await restarted1.host.stop("quit");
    }

    const restarted2 = await startStore(home);
    try {
      expect(existsSync(restarted2.store.upgradeWriteFencePath)).toBe(true);
      const pending = await restarted2.store.readPending();
      expect(pending?.appVersion).toBe("0.1.11-v2test.5");
      expect(pending?.dbBackupFile).toBe(
        "instances/desktop/backups/pre-0.1.11-v2test.5.dump",
      );
    } finally {
      await restarted2.host.stop("quit");
    }
  });

  it("removes current.json when rolling back a first V2 release with no previous release", async () => {
    const home = await makeTempDir("linger-rollback-baseline-");
    const { store, host } = await startStore(home);
    try {
      const desc = makeDescriptor("0.2.15", "aaaa11111111");
      await store.writeReleaseDescriptor(desc);
      const daemonBin = path.join(
        home,
        desc.modules.backend.path,
        "computer-daemon",
        "linger-computer-daemon",
      );
      await mkdir(path.dirname(daemonBin), { recursive: true });
      await writeFile(daemonBin, "broken-daemon", "utf8");

      await store.beginPending({
        appVersion: "0.2.15",
        releaseFile: "releases/0.2.15/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();
      expect((await store.readCurrent())?.appVersion).toBe("0.2.15");
      expect(await store.readPrevious()).toBeUndefined();

      const restored = await store.rollbackToPrevious(
        "0.2.15",
        "crash-watchdog",
        "crashed twice",
      );
      expect(restored).toBeUndefined();
      expect(await store.isDenylisted("0.2.15")).toBe(true);
      expect(await store.readCurrent()).toBeUndefined();
      expect(existsSync(path.join(home, "state", "current.json"))).toBe(false);

      const coldStart = await resolveColdStartDaemonLaunch({
        home,
        shellVersion: "0.2.14",
        shellDaemonPath: "/shell/linger-computer-daemon",
        shellTeamhubCliDirectory: "/shell/teamhub-cli",
        resourcesPath: "/shell/resources",
        isPackaged: true,
        platform: "linux",
      });
      expect(coldStart.source).toBe("shell");
      expect(coldStart.daemonPath).toBe("/shell/linger-computer-daemon");
    } finally {
      await host.stop("quit");
    }
  });

  it("never restores failedVersion or a denylisted previous release on rollback", async () => {
    const home = await makeTempDir("linger-rollback-repeat-");
    const { store, host } = await startStore(home);
    try {
      for (const [ver, suffix] of [
        ["0.2.14", "111111111111"],
        ["0.2.15", "222222222222"],
      ] as const) {
        await store.writeReleaseDescriptor(makeDescriptor(ver, suffix));
        await store.beginPending({
          appVersion: ver,
          releaseFile: `releases/${ver}/release.json`,
          updatedAt: new Date().toISOString(),
        });
        await store.commitPending();
      }

      const firstRestored = await store.rollbackToPrevious(
        "0.2.15",
        "crash-watchdog",
        "v2 failed",
      );
      expect(firstRestored?.appVersion).toBe("0.2.14");
      expect((await store.readCurrent())?.appVersion).toBe("0.2.14");
      expect(await store.readPrevious()).toBeUndefined();

      // A subsequent rollback of 0.2.14 must clear current.json back to Shell baseline.
      const secondRestored = await store.rollbackToPrevious(
        "0.2.14",
        "crash-watchdog",
        "v1 also failed",
      );
      expect(secondRestored).toBeUndefined();
      expect(await store.readCurrent()).toBeUndefined();
      expect(await store.readPrevious()).toBeUndefined();
      expect(await store.isDenylisted("0.2.14")).toBe(true);
    } finally {
      await host.stop("quit");
    }
  });

  it("clears stale previous.json on no-current pre-commit failure and commitPending, and ignores denylisted previous", async () => {
    const home = await makeTempDir("linger-rollback-stale-prev-");
    const { store, host } = await startStore(home);
    try {
      await store.writeReleaseDescriptor(
        makeDescriptor("0.2.14", "111111111111"),
      );
      await store.writeReleaseDescriptor(
        makeDescriptor("0.2.15", "222222222222"),
      );
      await store.writeReleaseDescriptor(
        makeDescriptor("0.2.16", "333333333333"),
      );
      // Case 1: current.json absent (Shell baseline), valid non-denylisted stale
      // previous.json exists, 0.2.15 fails pre-commit. Stale previous.json must
      // be removed so a follow-on commit + post-commit rollback stays on Shell.
      const stalePrev = JSON.stringify({
        schema: 1,
        appVersion: "0.2.14",
        releaseFile: "releases/0.2.14/release.json",
        updatedAt: new Date().toISOString(),
      });
      await writeFile(
        path.join(home, "state", "previous.json"),
        stalePrev,
        "utf8",
      );
      await store.beginPending({
        appVersion: "0.2.15",
        releaseFile: "releases/0.2.15/release.json",
        updatedAt: new Date().toISOString(),
      });
      const preCommit = await store.rollbackToPrevious(
        "0.2.15",
        "healthcheck",
        "failed before commit",
      );
      expect(preCommit).toBeUndefined();
      expect(await store.readCurrent()).toBeUndefined();
      expect(await store.readPrevious()).toBeUndefined();

      await store.beginPending({
        appVersion: "0.2.16",
        releaseFile: "releases/0.2.16/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();
      const followOnRollback = await store.rollbackToPrevious(
        "0.2.16",
        "crash-watchdog",
        "0.2.16 crashed",
      );
      expect(followOnRollback).toBeUndefined();
      expect(await store.readCurrent()).toBeUndefined();
      expect(await store.readPrevious()).toBeUndefined();

      // Case 2: commitPending from Shell baseline clears any stale previous.json
      // left on disk after promoting current.json.
      await store.writeReleaseDescriptor(
        makeDescriptor("0.2.18", "555555555555"),
      );
      await writeFile(
        path.join(home, "state", "previous.json"),
        stalePrev,
        "utf8",
      );
      await store.beginPending({
        appVersion: "0.2.18",
        releaseFile: "releases/0.2.18/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();
      expect(await store.readPrevious()).toBeUndefined();
      await store.rollbackToPrevious(
        "0.2.18",
        "crash-watchdog",
        "0.2.18 crashed",
      );
      expect(await store.readCurrent()).toBeUndefined();

      // Case 3: current is 0.2.17 with a denylisted previous.json (0.2.14).
      await store.writeReleaseDescriptor(
        makeDescriptor("0.2.17", "444444444444"),
      );
      await store.addDenylist({
        appVersion: "0.2.14",
        failedAt: new Date().toISOString(),
        stage: "crash-watchdog",
        reason: "known bad",
      });
      await store.beginPending({
        appVersion: "0.2.17",
        releaseFile: "releases/0.2.17/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();
      await writeFile(
        path.join(home, "state", "previous.json"),
        stalePrev,
        "utf8",
      );
      const postCommit = await store.rollbackToPrevious(
        "0.2.17",
        "crash-watchdog",
        "0.2.17 crashed",
      );
      expect(postCommit).toBeUndefined();
      expect(await store.readCurrent()).toBeUndefined();
      expect(await store.readPrevious()).toBeUndefined();
    } finally {
      await host.stop("quit");
    }
  });

  it("discards corrupt or schema-invalid previous.json during rollback and honors keepPending", async () => {
    for (const badContent of ["{not-json", JSON.stringify({ schema: 999 })]) {
      const home = await makeTempDir("linger-rollback-corrupt-prev-");
      const { store, host } = await startStore(home);
      try {
        await store.writeReleaseDescriptor(
          makeDescriptor("0.2.15", "222222222222"),
        );
        await store.beginPending({
          appVersion: "0.2.15",
          releaseFile: "releases/0.2.15/release.json",
          updatedAt: new Date().toISOString(),
        });
        await store.commitPending();
        await writeFile(
          path.join(home, "state", "previous.json"),
          badContent,
          "utf8",
        );
        await store.beginPending({
          appVersion: "0.2.15",
          releaseFile: "releases/0.2.15/release.json",
          updatedAt: new Date().toISOString(),
        });
        const restored = await store.rollbackToPrevious(
          "0.2.15",
          "crash-watchdog",
          "corrupt previous test",
          { keepPending: true },
        );
        expect(restored).toBeUndefined();
        expect(await store.readCurrent()).toBeUndefined();
        expect(existsSync(path.join(home, "state", "current.json"))).toBe(
          false,
        );
        expect(existsSync(path.join(home, "state", "previous.json"))).toBe(
          false,
        );
        expect((await store.readPending())?.appVersion).toBe("0.2.15");
      } finally {
        await host.stop("quit");
      }
    }
  });

  it("reconciles a denylisted current.json on startup, refuses a denylisted seed, and clears stale previous on valid seed import", async () => {
    const makeShellSeed = (appVersion: string) =>
      JSON.stringify({
        schema: 1,
        mode: "shell-baseline",
        appVersion,
        channel: "stable",
        compat: {
          minShellVersion: "0.2.14",
          minNativeDepsHash: `sha256:${"a".repeat(64)}`,
          runnerGatewayProtocol: 1,
          dbSchemaEpoch: 892,
          rollbackSafe: true,
        },
        infra: {
          node: "infra/node/v26",
          nodeDeps: "infra/node-deps/nd-abc123456789",
        },
        bundles: {
          web: { artifactId: "web-1", inputHash: "a".repeat(64) },
          backend: { artifactId: "backend-1", inputHash: "b".repeat(64) },
          "node-native-deps": {
            artifactId: "deps-1",
            inputHash: "c".repeat(64),
          },
        },
      });

    // Positive control: a non-denylisted seed imports cleanly and clears any stale previous.json.
    const positiveHome = await makeTempDir("linger-seed-positive-");
    const positiveSeedDir = await makeTempDir("linger-seed-positive-dir-");
    await writeFile(
      path.join(positiveSeedDir, "seed-manifest.json"),
      makeShellSeed("0.2.15"),
      "utf8",
    );
    await mkdir(path.join(positiveHome, "state"), { recursive: true });
    await writeFile(
      path.join(positiveHome, "state", "previous.json"),
      JSON.stringify({
        schema: 1,
        appVersion: "0.2.14",
        releaseFile: "releases/0.2.14/release.json",
        updatedAt: new Date().toISOString(),
      }),
      "utf8",
    );
    const { store: posStore, host: posHost } = await startStore(
      positiveHome,
      positiveSeedDir,
    );
    try {
      expect((await posStore.readCurrent())?.appVersion).toBe("0.2.15");
      expect(await posStore.readPrevious()).toBeUndefined();
    } finally {
      await posHost.stop("quit");
    }

    // Denylisted startup reconciliation + denied seed refusal.
    const home = await makeTempDir("linger-rollback-restart-");
    const seedDir = await makeTempDir("linger-rollback-seed-");
    await writeFile(
      path.join(seedDir, "seed-manifest.json"),
      makeShellSeed("0.2.15"),
      "utf8",
    );

    const { store, host } = await startStore(home);
    try {
      const desc = makeDescriptor("0.2.15", "222222222222");
      await store.writeReleaseDescriptor(desc);
      const daemonBin = path.join(
        home,
        desc.modules.backend.path,
        "computer-daemon",
        "linger-computer-daemon",
      );
      await mkdir(path.dirname(daemonBin), { recursive: true });
      await writeFile(daemonBin, "broken-daemon", "utf8");
      await store.beginPending({
        appVersion: "0.2.15",
        releaseFile: "releases/0.2.15/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();
      // Also test that a schema-valid previous.json pointing to a missing descriptor
      // is NOT promoted when reconciling a denylisted current.json.
      await writeFile(
        path.join(home, "state", "previous.json"),
        JSON.stringify({
          schema: 1,
          appVersion: "0.2.14",
          releaseFile: "releases/0.2.14/release.json",
          updatedAt: new Date().toISOString(),
        }),
        "utf8",
      );
      // Simulate crash after addDenylist before current.json removal, with no pending.json.
      await store.addDenylist({
        appVersion: "0.2.15",
        failedAt: new Date().toISOString(),
        stage: "crash-watchdog",
        reason: "crashed mid-rollback",
      });
    } finally {
      await host.stop("quit");
    }

    // Real index.ts boot order: resolveColdStartDaemonLaunch() runs BEFORE
    // host.start() invokes BundleStore.start(). Even before BundleStore.start()
    // removes current.json, cold start must fall back to Shell rather than
    // booting the denylisted V2 daemon.
    const coldStartBeforeHost = await resolveColdStartDaemonLaunch({
      home,
      shellVersion: "0.2.14",
      shellDaemonPath: "/shell/linger-computer-daemon",
      shellTeamhubCliDirectory: "/shell/teamhub-cli",
      resourcesPath: "/shell/resources",
      isPackaged: true,
      platform: "linux",
    });
    expect(coldStartBeforeHost.source).toBe("shell");
    expect(coldStartBeforeHost.daemonPath).toBe(
      "/shell/linger-computer-daemon",
    );

    // Restart with a seed pointing at the denylisted version: start() must
    // clear current.json + unusable previous.json and ensureSeeded() must not
    // re-import 0.2.15.
    const { store: store2, host: host2 } = await startStore(home, seedDir);
    try {
      expect(await store2.readCurrent()).toBeUndefined();
      expect(await store2.readPrevious()).toBeUndefined();
      expect(existsSync(path.join(home, "state", "current.json"))).toBe(false);
    } finally {
      await host2.stop("quit");
    }

    // Startup reconciliation promotes a readable, non-denylisted previous.json
    // and clears previous.json; resolveColdStartDaemonLaunch() before
    // host.start() resolves that same previous daemon. Also reconciles when
    // current pointer's label differs from a denylisted referenced descriptor.
    const promoHome = await makeTempDir("linger-rollback-startup-promote-");
    const prevDesc = makeDescriptor("0.2.14", "111111111111");
    const currDesc = makeDescriptor("0.2.15", "222222222222");
    const prevDaemonBin = path.join(
      promoHome,
      prevDesc.modules.backend.path,
      "computer-daemon",
      "linger-computer-daemon",
    );
    const currDaemonBin = path.join(
      promoHome,
      currDesc.modules.backend.path,
      "computer-daemon",
      "linger-computer-daemon",
    );
    const { store: pStore, host: pHost } = await startStore(promoHome);
    try {
      await pStore.writeReleaseDescriptor(prevDesc);
      await pStore.writeReleaseDescriptor(currDesc);
      await mkdir(path.dirname(prevDaemonBin), { recursive: true });
      await writeFile(prevDaemonBin, "good-v1-daemon", "utf8");
      await mkdir(path.dirname(currDaemonBin), { recursive: true });
      await writeFile(currDaemonBin, "bad-v2-daemon", "utf8");
      for (const ver of ["0.2.14", "0.2.15"]) {
        await pStore.beginPending({
          appVersion: ver,
          releaseFile: `releases/${ver}/release.json`,
          updatedAt: new Date().toISOString(),
        });
        await pStore.commitPending();
      }
      // Point current.json label at 0.2.99 while its releaseFile points to denylisted 0.2.15.
      await writeFile(
        path.join(promoHome, "state", "current.json"),
        JSON.stringify({
          schema: 1,
          appVersion: "0.2.99",
          releaseFile: "releases/0.2.15/release.json",
          updatedAt: new Date().toISOString(),
        }),
        "utf8",
      );
      await pStore.addDenylist({
        appVersion: "0.2.15",
        failedAt: new Date().toISOString(),
        stage: "crash-watchdog",
        reason: "descriptor version denied",
      });
    } finally {
      await pHost.stop("quit");
    }
    const promoColdStart = await resolveColdStartDaemonLaunch({
      home: promoHome,
      shellVersion: "0.2.13",
      shellDaemonPath: "/shell/linger-computer-daemon",
      shellTeamhubCliDirectory: "/shell/teamhub-cli",
      resourcesPath: "/shell/resources",
      isPackaged: true,
      platform: "linux",
    });
    expect(promoColdStart.source).toBe("store");
    expect(promoColdStart.appVersion).toBe("0.2.14");
    expect(promoColdStart.daemonPath).toBe(prevDaemonBin);

    const { store: pStore2, host: pHost2 } = await startStore(promoHome);
    try {
      expect((await pStore2.readCurrent())?.appVersion).toBe("0.2.14");
      expect(await pStore2.readPrevious()).toBeUndefined();
    } finally {
      await pHost2.stop("quit");
    }

    // Post-commit rollbackSafe: false invariant: ReleaseOrchestrator keeps
    // current.json pinned after adding a non-rollbackSafe release to denylist
    // so pre-migration binaries never run against the migrated DB. Neither
    // cold-start resolution, startup reconciliation, nor a later pre-commit
    // failure may downgrade or delete that pinned release.
    const pinnedHome = await makeTempDir("linger-rollback-unsafe-pin-");
    const oldSafeDesc = makeDescriptor("0.2.14", "111111111111");
    const nonRollbackDesc: LocalReleaseDescriptor = {
      ...makeDescriptor("0.2.15", "222222222222"),
      compat: {
        ...makeDescriptor("0.2.15", "222222222222").compat,
        rollbackSafe: false,
      },
    };
    const pinnedDaemonBin = path.join(
      pinnedHome,
      nonRollbackDesc.modules.backend.path,
      "computer-daemon",
      "linger-computer-daemon",
    );
    const { store: pinStore, host: pinHost } = await startStore(pinnedHome);
    try {
      await pinStore.writeReleaseDescriptor(oldSafeDesc);
      await pinStore.writeReleaseDescriptor(nonRollbackDesc);
      await mkdir(path.dirname(pinnedDaemonBin), { recursive: true });
      await writeFile(pinnedDaemonBin, "migrated-v2-daemon", "utf8");
      for (const ver of ["0.2.14", "0.2.15"]) {
        await pinStore.beginPending({
          appVersion: ver,
          releaseFile: `releases/${ver}/release.json`,
          updatedAt: new Date().toISOString(),
        });
        await pinStore.commitPending();
      }
      await pinStore.addDenylist({
        appVersion: "0.2.15",
        failedAt: new Date().toISOString(),
        stage: "crash-watchdog",
        reason: "non-rollbackSafe post-commit crash",
      });
    } finally {
      await pinHost.stop("quit");
    }

    const pinnedColdStart = await resolveColdStartDaemonLaunch({
      home: pinnedHome,
      shellVersion: "0.2.13",
      shellDaemonPath: "/shell/linger-computer-daemon",
      shellTeamhubCliDirectory: "/shell/teamhub-cli",
      resourcesPath: "/shell/resources",
      isPackaged: true,
      platform: "linux",
    });
    expect(pinnedColdStart.source).toBe("store");
    expect(pinnedColdStart.appVersion).toBe("0.2.15");
    expect(pinnedColdStart.daemonPath).toBe(pinnedDaemonBin);

    const { store: pinStore2, host: pinHost2 } = await startStore(pinnedHome);
    try {
      expect((await pinStore2.readCurrent())?.appVersion).toBe("0.2.15");
      expect((await pinStore2.readPrevious())?.appVersion).toBe("0.2.14");

      // A later pre-commit failure of 0.2.16 must also keep pinned 0.2.15 intact.
      await pinStore2.writeReleaseDescriptor(
        makeDescriptor("0.2.16", "333333333333"),
      );
      await pinStore2.beginPending({
        appVersion: "0.2.16",
        releaseFile: "releases/0.2.16/release.json",
        updatedAt: new Date().toISOString(),
      });
      const preCommit = await pinStore2.rollbackToPrevious(
        "0.2.16",
        "healthcheck",
        "0.2.16 probe failed",
      );
      expect(preCommit?.appVersion).toBe("0.2.15");
      expect((await pinStore2.readCurrent())?.appVersion).toBe("0.2.15");
      expect((await pinStore2.readPrevious())?.appVersion).toBe("0.2.14");
    } finally {
      await pinHost2.stop("quit");
    }

    // Genuine filesystem I/O errors (such as EISDIR) on previous.json or its
    // descriptor propagate without deleting recoverable rollback pointers.
    const ioHome = await makeTempDir("linger-rollback-io-err-");
    const { store: ioStore, host: ioHost } = await startStore(ioHome);
    try {
      await ioStore.writeReleaseDescriptor(
        makeDescriptor("0.2.15", "222222222222"),
      );
      await ioStore.beginPending({
        appVersion: "0.2.15",
        releaseFile: "releases/0.2.15/release.json",
        updatedAt: new Date().toISOString(),
      });
      await ioStore.commitPending();
      await ioStore.beginPending({
        appVersion: "0.2.15",
        releaseFile: "releases/0.2.15/release.json",
        updatedAt: new Date().toISOString(),
      });
      await mkdir(path.join(ioHome, "state", "previous.json"), {
        recursive: true,
      });
      await expect(
        ioStore.rollbackToPrevious("0.2.15", "crash-watchdog", "io error test"),
      ).rejects.toThrow(/EISDIR/u);
      expect(existsSync(path.join(ioHome, "state", "current.json"))).toBe(true);
      expect(existsSync(path.join(ioHome, "state", "previous.json"))).toBe(
        true,
      );
      expect(existsSync(path.join(ioHome, "state", "pending.json"))).toBe(true);

      // Descriptor read EISDIR must also propagate without deleting pointers.
      await rm(path.join(ioHome, "state", "previous.json"), {
        recursive: true,
        force: true,
      });
      await mkdir(path.join(ioHome, "releases", "0.2.14", "release.json"), {
        recursive: true,
      });
      await writeFile(
        path.join(ioHome, "state", "previous.json"),
        JSON.stringify({
          schema: 1,
          appVersion: "0.2.14",
          releaseFile: "releases/0.2.14/release.json",
          updatedAt: new Date().toISOString(),
        }),
        "utf8",
      );
      await expect(
        ioStore.rollbackToPrevious(
          "0.2.15",
          "crash-watchdog",
          "descriptor io error test",
        ),
      ).rejects.toThrow(/EISDIR/u);
      expect(existsSync(path.join(ioHome, "state", "current.json"))).toBe(true);
      expect(existsSync(path.join(ioHome, "state", "previous.json"))).toBe(
        true,
      );
      expect(existsSync(path.join(ioHome, "state", "pending.json"))).toBe(true);
    } finally {
      await ioHost.stop("quit");
    }
  });

  it("promotes valid previous.json on cold start when current.json is corrupt or its denylisted descriptor is missing/corrupt", async () => {
    const setupWithPrev = async (prefix: string) => {
      const home = await makeTempDir(prefix);
      const prevDesc = makeDescriptor("0.2.14", "111111111111");
      const currDesc = makeDescriptor("0.2.15", "222222222222");
      const prevDaemonBin = path.join(
        home,
        prevDesc.modules.backend.path,
        "computer-daemon",
        "linger-computer-daemon",
      );
      const { store, host } = await startStore(home);
      try {
        await store.writeReleaseDescriptor(prevDesc);
        await store.writeReleaseDescriptor(currDesc);
        await mkdir(path.dirname(prevDaemonBin), { recursive: true });
        await writeFile(prevDaemonBin, "good-v1-daemon", "utf8");
        for (const ver of ["0.2.14", "0.2.15"]) {
          await store.beginPending({
            appVersion: ver,
            releaseFile: `releases/${ver}/release.json`,
            updatedAt: new Date().toISOString(),
          });
          await store.commitPending();
        }
      } finally {
        await host.stop("quit");
      }
      return { home, prevDaemonBin };
    };

    const resolveColdStart = (home: string) =>
      resolveColdStartDaemonLaunch({
        home,
        shellVersion: "0.2.13",
        shellDaemonPath: "/shell/linger-computer-daemon",
        shellTeamhubCliDirectory: "/shell/teamhub-cli",
        resourcesPath: "/shell/resources",
        isPackaged: true,
        platform: "linux",
      });

    // Case 1: corrupt current.json falls back to valid previous.json before host.start().
    for (const badCurrent of ["{not-json", JSON.stringify({ schema: 999 })]) {
      const { home, prevDaemonBin } = await setupWithPrev(
        "linger-coldstart-corrupt-curr-",
      );
      await writeFile(
        path.join(home, "state", "current.json"),
        badCurrent,
        "utf8",
      );
      const coldStart = await resolveColdStart(home);
      expect(coldStart.source).toBe("store");
      expect(coldStart.appVersion).toBe("0.2.14");
      expect(coldStart.daemonPath).toBe(prevDaemonBin);

      const { store, host } = await startStore(home);
      try {
        expect((await store.readCurrent())?.appVersion).toBe("0.2.14");
        expect(await store.readPrevious()).toBeUndefined();
      } finally {
        await host.stop("quit");
      }
    }

    // Case 2: denylisted current.json with missing or corrupt release.json promotes previous.json.
    for (const mode of ["missing", "corrupt"] as const) {
      const { home, prevDaemonBin } = await setupWithPrev(
        `linger-coldstart-denied-${mode}-desc-`,
      );
      const { store: denyStore, host: denyHost } = await startStore(home);
      try {
        await denyStore.addDenylist({
          appVersion: "0.2.15",
          failedAt: new Date().toISOString(),
          stage: "crash-watchdog",
          reason: "denied with unreadable descriptor",
        });
      } finally {
        await denyHost.stop("quit");
      }
      const descPath = path.join(home, "releases", "0.2.15", "release.json");
      if (mode === "missing") {
        await rm(descPath, { force: true });
      } else {
        await writeFile(descPath, "{bad-descriptor", "utf8");
      }
      const coldStart = await resolveColdStart(home);
      expect(coldStart.source).toBe("store");
      expect(coldStart.appVersion).toBe("0.2.14");
      expect(coldStart.daemonPath).toBe(prevDaemonBin);

      const { store, host } = await startStore(home);
      try {
        expect((await store.readCurrent())?.appVersion).toBe("0.2.14");
        expect(await store.readPrevious()).toBeUndefined();
      } finally {
        await host.stop("quit");
      }
    }

    // Negative controls: absent current.json, non-denylisted missing descriptor,
    // or filesystem I/O error on current.json must stay on Shell fallback.
    const { home: missingCurrHome } = await setupWithPrev(
      "linger-coldstart-missing-curr-",
    );
    await rm(path.join(missingCurrHome, "state", "current.json"), {
      force: true,
    });
    expect((await resolveColdStart(missingCurrHome)).source).toBe("shell");

    const { home: missingDescHome } = await setupWithPrev(
      "linger-coldstart-nondenied-missing-desc-",
    );
    await rm(path.join(missingDescHome, "releases", "0.2.15", "release.json"), {
      force: true,
    });
    expect((await resolveColdStart(missingDescHome)).source).toBe("shell");

    const { home: ioErrHome } = await setupWithPrev(
      "linger-coldstart-ioerr-curr-",
    );
    await rm(path.join(ioErrHome, "state", "current.json"), { force: true });
    await mkdir(path.join(ioErrHome, "state", "current.json"), {
      recursive: true,
    });
    expect((await resolveColdStart(ioErrHome)).source).toBe("shell");
  });
});
