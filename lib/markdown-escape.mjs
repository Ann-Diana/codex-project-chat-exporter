// Escapes untrusted text for Markdown index cells and metadata lines.
export function mdCell(value, linkLabel = false, heading = false) {
  const text = String(value ?? "").replaceAll("\r\n", " ").replaceAll("\r", " ").replaceAll("\n", " ");
  // Encode Markdown delimiters and GFM autolink punctuation as literal text.
  const delimiters = "&<>[]()!*/_~\\|`@:";
  const chars = Array.from(text);
  return chars.map((ch, index) => {
    const domainDot = !linkLabel && ch === "." && Boolean(chars[index + 1]?.trim());
    return delimiters.includes(ch) || domainDot || (heading && ch === "#") ? "&#" + ch.codePointAt(0) + ";" : ch;
  }).join("");
}
export function markdownMetadata(value) {
  return mdCell(value, false, true);
}
