import { describe, expect, it } from "vitest";

import {
  isBlockedExecutableFile,
  parseContentDispositionFilename,
} from "./executable-artifact.js";

describe("isBlockedExecutableFile", () => {
  it("blocks shell scripts, binaries, disk images, profiles, and OS launchers", () => {
    for (const name of [
      "deploy.command",
      "deploy.command.",
      "deploy.command   ",
      "install.sh",
      "setup.exe",
      "installer.pkg",
      "payload.dmg",
      "disk.sparseimage",
      "disk.sparsebundle",
      "archive.cdr",
      "disk.img",
      "profile.mobileconfig",
      "link.inetloc",
      "link.fileloc",
      "script.applescript",
      "clickonce.application",
      "clickonce.appref-ms",
      "troubleshoot.diagcab",
      "shortcut.settingcontent-ms",
      "disk.vhd",
      "disk.vhdx",
      "runner.pyz",
      "runner.pyzw",
      "bundle.app/",
      "bundle.app///",
      "setup.exe.\t",
      "setup.exe::$DATA",
      "run.bat:stream",
      "C:\\Users\\demo\\setup.exe",
    ]) {
      expect(isBlockedExecutableFile(name), name).toBe(true);
    }
  });

  it("blocks executable MIME types even when filename has no extension", () => {
    expect(isBlockedExecutableFile("run", "application/x-shellscript")).toBe(
      true,
    );
    expect(
      isBlockedExecutableFile("notes", "text/x-python; charset=utf-8"),
    ).toBe(true);
    expect(
      isBlockedExecutableFile("cfg", "application/x-apple-aspen-config"),
    ).toBe(true);
  });

  it("allows safe document and media formats", () => {
    for (const name of [
      "slides.key",
      "report.pdf",
      "budget.xlsx",
      "notes.md",
      "design.fig",
      "photo.png",
      "clip.mp4",
      "archive.zip",
    ]) {
      expect(isBlockedExecutableFile(name), name).toBe(false);
    }
  });
});

describe("parseContentDispositionFilename", () => {
  it("extracts quoted, bare, and RFC 5987 filenames", () => {
    expect(
      parseContentDispositionFilename('attachment; filename="run.sh"'),
    ).toBe("run.sh");
    expect(
      parseContentDispositionFilename("attachment; filename=run.bat"),
    ).toBe("run.bat");
    expect(
      parseContentDispositionFilename(
        "attachment; filename=\"fallback.txt\"; filename*=UTF-8''deploy%20script.command",
      ),
    ).toBe("deploy script.command");
    expect(
      parseContentDispositionFilename(
        "attachment; filename=\"fallback.txt\"; filename*=UTF-8'en'payload%20run.exe",
      ),
    ).toBe("payload run.exe");
    expect(
      parseContentDispositionFilename(
        'attachment; x-filename="harmless.txt"; filename="payload.sh"',
      ),
    ).toBe("payload.sh");
    expect(
      parseContentDispositionFilename(
        "attachment; x-filename*=UTF-8''harmless.txt; filename*=UTF-8'en-US'run.command",
      ),
    ).toBe("run.command");
    expect(parseContentDispositionFilename(null)).toBeUndefined();
  });
});
