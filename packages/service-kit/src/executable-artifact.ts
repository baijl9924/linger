// Isomorphic executable/script/installer guard shared by Desktop and Web
// so the UI and main-process launch gate enforce identical security rules.

/** Extensions that must never be launched directly via OS default-app handlers. */
export const BLOCKED_EXECUTABLE_EXTENSIONS: ReadonlySet<string> = new Set([
  // macOS scripts, bundles, installers, profiles, disk images, and executables
  ".action",
  ".app",
  ".appex",
  ".applescript",
  ".cdr",
  ".command",
  ".dmg",
  ".fileloc",
  ".img",
  ".inetloc",
  ".kext",
  ".mobileconfig",
  ".mpkg",
  ".osascript",
  ".osx",
  ".pkg",
  ".plugin",
  ".prefpane",
  ".scpt",
  ".scptd",
  ".service",
  ".sparsebundle",
  ".sparseimage",
  ".terminal",
  ".tool",
  ".webloc",
  ".workflow",
  // Shell and runtime scripts
  ".bash",
  ".csh",
  ".fish",
  ".ksh",
  ".pl",
  ".py",
  ".pyc",
  ".pyw",
  ".pyz",
  ".pyzw",
  ".rb",
  ".run",
  ".sh",
  ".zsh",
  // Windows executables, installers, scripts, launchers, disk images, and shortcuts
  ".ade",
  ".adp",
  ".appinstaller",
  ".application",
  ".appref-ms",
  ".appx",
  ".appxbundle",
  ".bat",
  ".chm",
  ".cmd",
  ".com",
  ".cpl",
  ".diagcab",
  ".dll",
  ".exe",
  ".hta",
  ".inf",
  ".ins",
  ".isp",
  ".jar",
  ".jnlp",
  ".jse",
  ".lnk",
  ".msc",
  ".msh",
  ".msh1",
  ".msh2",
  ".mshxml",
  ".msi",
  ".msix",
  ".msixbundle",
  ".msp",
  ".mst",
  ".ocx",
  ".pif",
  ".ps1",
  ".ps1xml",
  ".ps2",
  ".psd1",
  ".psm1",
  ".reg",
  ".scf",
  ".scr",
  ".sct",
  ".settingcontent-ms",
  ".shb",
  ".shs",
  ".url",
  ".vb",
  ".vbe",
  ".vbs",
  ".vhd",
  ".vhdx",
  ".vxd",
  ".ws",
  ".wsc",
  ".wsf",
  ".wsh",
  // Linux packages and launchers
  ".appimage",
  ".bin",
  ".deb",
  ".desktop",
  ".elf",
  ".flatpakref",
  ".rpm",
  ".snap",
  // Disk images
  ".iso",
]);

/** Windows Script Host executes `.js`/`.mjs`/`.cjs` directly via shell open. */
export const WINDOWS_SCRIPT_HOST_EXTENSIONS: ReadonlySet<string> = new Set([
  ".js",
  ".mjs",
  ".cjs",
]);

/** macOS bundle extensions that launch code when opened as a file or package. */
export const MACOS_EXECUTABLE_BUNDLE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".app",
  ".pkg",
  ".mpkg",
  ".prefpane",
  ".action",
  ".workflow",
  ".xpc",
  ".kext",
  ".plugin",
  ".service",
  ".bundle",
  ".sparsebundle",
]);

/** MIME types associated with executable scripts, installers, or disk images. */
export const BLOCKED_EXECUTABLE_MEDIA_TYPES: ReadonlySet<string> = new Set([
  "application/x-apple-aspen-config",
  "application/x-apple-diskimage",
  "application/x-bash",
  "application/x-bat",
  "application/x-csh",
  "application/x-desktop",
  "application/x-dosexec",
  "application/x-elf",
  "application/x-executable",
  "application/x-java-jnlp-file",
  "application/x-mach-binary",
  "application/x-ms-dos-executable",
  "application/x-ms-shortcut",
  "application/x-msdos-program",
  "application/x-msdownload",
  "application/x-msi",
  "application/x-powershell",
  "application/x-python-code",
  "application/x-sh",
  "application/x-sharedlib",
  "application/x-shellscript",
  "application/java-archive",
  "application/vnd.microsoft.portable-executable",
  "text/x-perl",
  "text/x-python",
  "text/x-ruby",
  "text/x-shellscript",
]);

const WINDOWS_SCRIPT_HOST_MEDIA_TYPES: ReadonlySet<string> = new Set([
  "application/javascript",
  "application/x-javascript",
  "text/javascript",
]);

function extractNormalizedExtension(filename: string): string {
  const slashNormalized = filename
    .trim()
    .replaceAll("\\", "/")
    .replace(/\/+$/, "");
  const lastSlash = slashNormalized.lastIndexOf("/");
  const rawLeaf =
    lastSlash >= 0 ? slashNormalized.slice(lastSlash + 1) : slashNormalized;
  // Strip Windows NTFS Alternate Data Stream suffixes (`file.exe::$DATA`) and
  // trailing dots or whitespace that OS shell handlers ignore on launch.
  const adsIndex = rawLeaf.indexOf(":");
  const leaf = (adsIndex >= 0 ? rawLeaf.slice(0, adsIndex) : rawLeaf)
    .trim()
    .replace(/[.\s]+$/u, "");
  const dot = leaf.lastIndexOf(".");
  if (dot <= 0 || dot >= leaf.length - 1) {
    return "";
  }
  return leaf.slice(dot).toLowerCase();
}

/**
 * Returns `true` when launching the file with the OS default application could
 * execute code, scripts, installers, profiles, or mountable disk images.
 */
export function isBlockedExecutableFile(
  filename: string,
  mediaType?: string,
  platform?: string,
): boolean {
  const ext = extractNormalizedExtension(filename);
  if (ext) {
    if (BLOCKED_EXECUTABLE_EXTENSIONS.has(ext)) {
      return true;
    }
    if (platform === "win32" && WINDOWS_SCRIPT_HOST_EXTENSIONS.has(ext)) {
      return true;
    }
    if (platform === "darwin" && MACOS_EXECUTABLE_BUNDLE_EXTENSIONS.has(ext)) {
      return true;
    }
  }
  const normalizedMime = (mediaType ?? "").split(";")[0]?.trim().toLowerCase();
  if (normalizedMime) {
    if (BLOCKED_EXECUTABLE_MEDIA_TYPES.has(normalizedMime)) {
      return true;
    }
    if (
      platform === "win32" &&
      WINDOWS_SCRIPT_HOST_MEDIA_TYPES.has(normalizedMime)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Extracts a filename parameter from an HTTP `Content-Disposition` header
 * (supporting RFC 5987 `filename*` and standard quoted/unquoted `filename`).
 */
export function parseContentDispositionFilename(
  header: string | null | undefined,
): string | undefined {
  if (!header) return undefined;
  const starMatch =
    /(?:^|;)\s*filename\*\s*=\s*(?:[^';\s]*)'[^';\s]*'([^;]+)/i.exec(header);
  if (starMatch?.[1]) {
    const rawValue = starMatch[1].trim().replace(/^"+|"+$/g, "");
    try {
      const decoded = decodeURIComponent(rawValue).trim();
      if (decoded) return decoded;
    } catch {
      if (rawValue) return rawValue;
    }
  }
  const quotedMatch = /(?:^|;)\s*filename\s*=\s*"((?:\\.|[^"\\])*)"/i.exec(
    header,
  );
  if (quotedMatch?.[1]) {
    const unescaped = quotedMatch[1].replace(/\\(.)/g, "$1").trim();
    if (unescaped) return unescaped;
  }
  const bareMatch = /(?:^|;)\s*filename\s*=\s*([^;\s]+)/i.exec(header);
  if (bareMatch?.[1]) {
    const cleaned = bareMatch[1].replace(/^"+|"+$/g, "").trim();
    if (cleaned) return cleaned;
  }
  return undefined;
}
