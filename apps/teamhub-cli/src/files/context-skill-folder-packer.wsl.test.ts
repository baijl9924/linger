import type { Dirent, PathLike } from "node:fs";
import * as fs from "node:fs/promises";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { packContextSkillFolder } from "./context-skill-folder-packer.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    lstat: vi.fn(actual.lstat),
    open: vi.fn(actual.open),
    readdir: vi.fn(actual.readdir),
    realpath: vi.fn(actual.realpath),
  };
});

const actualFS =
  await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
const originalPlatform = process.platform;
const temporaryRoots: string[] = [];

const WSL_ROOT = "\\\\wsl.localhost\\Ubuntu\\work";
const WSL_PREFIX =
  /^[\\/]{2}(?:\?[\\/]UNC[\\/])?(?:wsl\.localhost|wsl\$)[\\/]Ubuntu[\\/]work(?:[\\/]|$)/iu;
const SKILL_DIR = "playground/skills/example";
const SKILL_MD = '---\nname: wsl-safe-skill\ndescription: "WSL test"\n---\n';

afterEach(async () => {
  vi.restoreAllMocks();
  Object.defineProperty(process, "platform", { value: originalPlatform });
  vi.mocked(fs.lstat).mockReset().mockImplementation(actualFS.lstat);
  vi.mocked(fs.open).mockReset().mockImplementation(actualFS.open);
  vi.mocked(fs.readdir).mockReset().mockImplementation(actualFS.readdir);
  vi.mocked(fs.realpath).mockReset().mockImplementation(actualFS.realpath);
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map((r) => rm(r, { recursive: true, force: true })),
  );
});

interface WslOptions {
  readonly aliases?: Readonly<Record<string, string>>;
  readonly extraEntries?: Readonly<Record<string, readonly string[]>>;
  readonly onRealpath?: (relative: string) => string | undefined;
}

async function setupWslFixture(
  files: Readonly<Record<string, string>>,
  options: WslOptions = {},
) {
  const backingRoot = await mkdtemp(path.join(os.tmpdir(), "wsl-skill-pack-"));
  temporaryRoots.push(backingRoot);
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(backingRoot, ...rel.split("/"));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }

  const aliases = options.aliases ?? {};
  const toRelative = (raw: string): string | null => {
    const isRel =
      !raw.startsWith("/") && !raw.startsWith("\\") && !/^[a-zA-Z]:/u.test(raw);
    const candidate =
      isRel && WSL_PREFIX.test(process.cwd())
        ? path.win32.resolve(process.cwd(), raw)
        : raw;
    if (!WSL_PREFIX.test(candidate)) return null;
    return candidate
      .replace(WSL_PREFIX, "")
      .split(/[\\/]+/u)
      .filter(Boolean)
      .join("/");
  };
  const resolveAlias = (rel: string): string => {
    if (aliases[rel] !== undefined) return aliases[rel];
    for (const [alias, target] of Object.entries(aliases)) {
      if (rel.startsWith(`${alias}/`))
        return `${target}${rel.slice(alias.length)}`;
    }
    return rel;
  };
  const toBacking = (rel: string) =>
    rel ? path.join(backingRoot, ...rel.split("/")) : backingRoot;
  const toCanonical = (rel: string) =>
    rel ? path.join(WSL_ROOT, ...rel.split("/")) : WSL_ROOT;

  Object.defineProperty(process, "platform", { value: "win32" });
  // Windows 9P lstat follows WSL symlinks (isSymbolicLink() === false) and open ignores O_NOFOLLOW.
  vi.mocked(fs.lstat).mockImplementation((t: PathLike, o?: unknown) => {
    const rel = toRelative(String(t));
    return actualFS.lstat(
      rel === null ? t : toBacking(resolveAlias(rel)),
      o as never,
    );
  });
  vi.mocked(fs.open).mockImplementation(
    (t: PathLike, f?: unknown, m?: unknown) => {
      const rel = toRelative(String(t));
      return actualFS.open(
        rel === null ? t : toBacking(resolveAlias(rel)),
        f as never,
        m as never,
      );
    },
  );
  vi.mocked(fs.realpath).mockImplementation((t: PathLike, o?: unknown) => {
    const rel = toRelative(String(t));
    if (rel === null) return actualFS.realpath(t, o as never);
    return Promise.resolve(
      toCanonical(options.onRealpath?.(rel) ?? resolveAlias(rel)),
    );
  });
  vi.mocked(fs.readdir).mockImplementation((async (
    t: PathLike,
    o?: unknown,
  ) => {
    const rel = toRelative(String(t));
    if (rel === null) return actualFS.readdir(t, o as never);
    const entries = (await actualFS.readdir(
      toBacking(resolveAlias(rel)),
      o as never,
    )) as unknown as Array<Dirent<Buffer>>;
    for (const name of options.extraEntries?.[rel] ?? []) {
      entries.push({ name: Buffer.from(name, "utf8") } as Dirent<Buffer>);
    }
    return entries;
  }) as typeof fs.readdir);
}

const pack = (
  playgroundRootPath = path.join(WSL_ROOT, "playground"),
  folderPath = "skills/example",
) =>
  packContextSkillFolder({
    playgroundRootPath,
    folderPath,
    signal: new AbortController().signal,
  });

interface AliasCase {
  readonly label: string;
  readonly extra?: Readonly<Record<string, string>>;
  readonly aliases: Readonly<Record<string, string>>;
  readonly extraEntries?: Readonly<Record<string, readonly string[]>>;
  readonly rootPath?: string;
  readonly folderPath?: string;
  readonly cwd?: string;
  readonly code: string;
}

describe("Context Skill folder packer WSL UNC symlink protection", () => {
  it.each([
    "\\\\wsl$\\Ubuntu\\work\\playground",
    "\\\\wsl$\\Ubuntu\\work\\playground\\",
    "//wsl.localhost/Ubuntu/work/playground/",
  ])("packs an ordinary WSL UNC skill folder (%s)", async (rootPath) => {
    await setupWslFixture({
      [`${SKILL_DIR}/SKILL.md`]: SKILL_MD,
      [`${SKILL_DIR}/notes.md`]: "hello\n",
    });
    const packed = await pack(rootPath);
    expect(packed.packageName).toBe("wsl-safe-skill");
    expect(packed.fileCount).toBe(2);
  });

  it.each<AliasCase>([
    {
      label: "file symlink to excluded .env",
      extra: { [`${SKILL_DIR}/.env`]: "SECRET=1\n" },
      aliases: { [`${SKILL_DIR}/leak.txt`]: `${SKILL_DIR}/.env` },
      extraEntries: { [SKILL_DIR]: ["leak.txt"] },
      code: "unsupported_entry_type",
    },
    {
      label: "directory symlink to excluded .git",
      extra: { [`${SKILL_DIR}/.git/config`]: "[core]\n" },
      aliases: { [`${SKILL_DIR}/linked`]: `${SKILL_DIR}/.git` },
      extraEntries: { [SKILL_DIR]: ["linked"] },
      code: "unsupported_entry_type",
    },
    {
      label: "skill folder path symlink",
      aliases: { "playground/skills/link-skill": SKILL_DIR },
      folderPath: "skills/link-skill",
      code: "unsupported_entry_type",
    },
    {
      label: "canonical workspace root symlink",
      aliases: { "link-root": "playground" },
      rootPath: `${WSL_ROOT}\\link-root`,
      code: "unavailable",
    },
    {
      label: "forward-slash WSL UNC root symlink",
      aliases: { "link-root": "playground" },
      rootPath: "//wsl.localhost/Ubuntu/work/link-root",
      code: "unavailable",
    },
    {
      label: "extended-length UNC root symlink with trailing slash",
      aliases: { "link-root": "playground" },
      rootPath: "\\\\?\\UNC\\wsl.localhost\\Ubuntu\\work\\link-root\\",
      code: "unavailable",
    },
    {
      label: "relative root symlink when cwd is on a WSL UNC share",
      aliases: { "link-root": "playground" },
      rootPath: "link-root",
      cwd: WSL_ROOT,
      code: "unavailable",
    },
  ])("rejects $label", async (tc) => {
    await setupWslFixture(
      { [`${SKILL_DIR}/SKILL.md`]: SKILL_MD, ...tc.extra },
      { aliases: tc.aliases, extraEntries: tc.extraEntries },
    );
    if (tc.cwd !== undefined) vi.spyOn(process, "cwd").mockReturnValue(tc.cwd);
    await expect(pack(tc.rootPath, tc.folderPath)).rejects.toMatchObject({
      code: tc.code,
    });
  });

  it.each([
    [
      "during snapshotFile",
      undefined,
      `${SKILL_DIR}/notes.md`,
      2,
      `${SKILL_DIR}/.env`,
    ],
    [
      "before verifySnapshot",
      undefined,
      `${SKILL_DIR}/notes.md`,
      4,
      `${SKILL_DIR}/.env`,
    ],
    [
      "on forward-slash root before verifySnapshot",
      "//wsl.localhost/Ubuntu/work/playground/",
      "playground",
      2,
      "other-playground",
    ],
  ] as const)(
    "rejects TOCTOU swap %s",
    async (_label, rootPath, target, swapOnCall, aliasTarget) => {
      let calls = 0;
      await setupWslFixture(
        {
          [`${SKILL_DIR}/SKILL.md`]: SKILL_MD,
          [`${SKILL_DIR}/notes.md`]: "hello\n",
          [`${SKILL_DIR}/.env`]: "SECRET=1\n",
        },
        {
          onRealpath: (rel) => {
            if (rel === target && ++calls >= swapOnCall) return aliasTarget;
            return undefined;
          },
        },
      );
      await expect(pack(rootPath)).rejects.toMatchObject({ code: "changed" });
      expect(calls).toBe(swapOnCall);
    },
  );
});
