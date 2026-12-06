// Lexical identities for recorded (stored) project paths. These rules never
// touch the filesystem: a stored path can come from another operating system.
import path from "node:path";

export function historyProjectIdentity(cwd) {
  // Exported histories can originate on another OS. Keep the two namespaces distinct.
  for (const platform of (process.platform === "win32" ? ["win32", "posix"] : ["posix", "win32"])) {
    const identity = recordedPathIdentity(cwd, platform);
    if (identity) return platform + "\0" + identity;
  }
  return "";
}

export function recordedPathIdentity(value, platform = process.platform) {
  if (typeof value !== "string" || !value) return "";
  if (platform !== "win32") return path.posix.isAbsolute(value) ? trimNonRootTrailingSeparators(path.posix.normalize(value), path.posix) : "";
  let candidate = value.replaceAll("/", "\\");
  const lowerCandidate = candidate.toLowerCase();
  if (lowerCandidate.startsWith("\\\\.\\")) return "";
  if (lowerCandidate.startsWith("\\\\?\\unc\\")) {
    candidate = `\\\\${candidate.slice(8)}`;
  } else if (candidate.startsWith("\\\\?\\") && candidate.length >= 7 && candidate[5] === ":" && candidate[6] === "\\" && isAsciiLetter(candidate[4])) {
    candidate = candidate.slice(4);
  }
  if (!path.win32.isAbsolute(candidate) || !isFullyQualifiedWindowsPath(candidate)) return "";
  return trimNonRootTrailingSeparators(path.win32.normalize(candidate), path.win32).toLowerCase();
}

function isFullyQualifiedWindowsPath(value) {
  const root = path.win32.parse(value).root;
  const driveRoot = root.length === 3 && isAsciiLetter(root[0]) && root[1] === ":" && root[2] === "\\";
  if (driveRoot) return true;
  if (!root.startsWith("\\\\") || root.startsWith("\\\\.\\")) return false;
  const withoutPrefix = root.slice(2).replaceAll("/", "\\");
  const segments = withoutPrefix.split("\\").filter(Boolean);
  return segments.length >= 2;
}

function trimNonRootTrailingSeparators(value, pathApi) {
  const root = pathApi.parse(value).root;
  let end = value.length;
  while (end > root.length && value[end - 1] === pathApi.sep) end -= 1;
  return value.slice(0, end);
}

function isAsciiLetter(value) {
  if (typeof value !== "string" || value.length !== 1) return false;
  const code = value.charCodeAt(0) | 32;
  return code >= 97 && code <= 122;
}

export function sameRecordedPathIdentity(left, right, platform = process.platform) {
  const leftIdentity = recordedPathIdentity(left, platform);
  return Boolean(leftIdentity && leftIdentity === recordedPathIdentity(right, platform));
}
