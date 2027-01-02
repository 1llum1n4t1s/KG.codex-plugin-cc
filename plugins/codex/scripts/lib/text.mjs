export function shorten(text, limit) {
  const normalized = String(text ?? "").trim().replace(/\s+/g, " ");
  if (normalized.length <= limit) {
    return normalized;
  }
  return `${normalized.slice(0, limit - 3).replace(/[\uD800-\uDBFF]$/, "")}...`;
}

export const STOP_REVIEW_TITLE = "Codex Stop Gate Review";

export const STOP_REVIEW_ENV = "CODEX_COMPANION_STOP_REVIEW";

export function plainLine(value) {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(
      /[\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb\u{e0000}-\u{e007f}]/gu,
      (character) => `\\u{${character.codePointAt(0).toString(16)}}`
    );
}
