// Recorded values, folder names, arguments and error messages can hold any
// text. Everything this CLI prints for people passes through displayField:
// control characters, terminal escapes, line or direction marks and unpaired
// surrogates become a visible \uXXXX escape, so no value adds lines, controls
// the terminal or loses information when the output is encoded as UTF-8.
// The form stays decodable: a run of backslashes directly before such an
// escape or before a literal "u" is doubled; all other backslashes, as in
// C:\Work\App or \\server\share, are shown as they are. A real line break
// thus shows as \u000A and the literal text \u000A as \\u000A. --json and
// the returned values keep the original text.
const DISPLAY_UNSAFE = /[\p{Cc}\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;
export function unicodeEscape(char) {
  return `\\u${char.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}`;
}

// An unpaired UTF-16 surrogate has no UTF-8 form and would print as U+FFFD,
// like a real replacement character. It is escaped as well; valid pairs are
// one character here and stay as they are.
export function isUnpairedSurrogate(char) {
  const code = char.charCodeAt(0);
  return char.length === 1 && code >= 0xd800 && code <= 0xdfff;
}

// extraEscape(char, index) marks further characters to show as escapes.
export function displayField(value, extraEscape = () => false) {
  let shown = "";
  let backslashes = "";
  let index = 0;
  for (const char of String(value)) {
    if (char === "\\") {
      backslashes += char;
    } else {
      const escaped = DISPLAY_UNSAFE.test(char) || isUnpairedSurrogate(char) || extraEscape(char, index);
      if (escaped || char === "u") shown += backslashes + backslashes + (escaped ? unicodeEscape(char) : char);
      else shown += backslashes + char;
      backslashes = "";
    }
    index += 1;
  }
  return shown + backslashes;
}
