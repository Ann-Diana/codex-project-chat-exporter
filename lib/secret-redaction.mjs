export const REDACTION_PATTERNS = [
  [/sk-(proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g, "sk-<REDACTED>"],
  [/AIza[0-9A-Za-z_-]{25,}/g, "AIza<REDACTED>"],
  [/gh[pousr]_[A-Za-z0-9_]{30,}/g, "gh<REDACTED>"],
  [/AKIA[0-9A-Z]{16}/g, "AKIA<REDACTED>"],
  [/xox[baprs]-[A-Za-z0-9-]{20,}/g, "xox<REDACTED>"],
  [/npm_[A-Za-z0-9]{30,}/g, "npm_<REDACTED>"],
  [/glpat-[A-Za-z0-9_-]{20,}/g, "glpat-<REDACTED>"],
  [/sk_(live|test)_[A-Za-z0-9]{16,}/g, "sk_$1_<REDACTED>"],
  [/\bBearer\s+[A-Za-z0-9._~+/-]{20,}/gi, "Bearer <REDACTED>"],
  [/(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{48,}={0,2}(?![A-Za-z0-9+/])/g, (match) => /[+/=]/.test(match) ? "<POSSIBLE_BASE64_SECRET_REDACTED>" : match],
];

export function redactSecrets(text) {
  let result = String(text);
  for (const [pattern, replacement] of REDACTION_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  return result;
}
