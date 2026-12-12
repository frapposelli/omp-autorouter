// Text helpers: secret redaction, excerpting, JSON-cost-aware fitting, hashing.

import { createHash } from "node:crypto";

/**
 * The package's single canonical plain-object guard (fields stay `unknown`). A Map or a Set is an object
 * but not a record: its contents are not properties, and reading it as one finds nothing.
 */
export function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Map) && !(v instanceof Set);
}

/** The `code` of a Node system error (ENOENT, EEXIST, …); undefined for anything else. */
export function errorCode(err: unknown): string | undefined {
  return isRecord(err) && typeof err.code === "string" ? err.code : undefined;
}

/** What to show for a caught value: its message when it has one, otherwise the value as text. */
export function errorMessage(err: unknown): string {
  return isRecord(err) && typeof err.message === "string" ? err.message : String(err);
}

/** Credentials recognisable by their own shape, wherever they appear. */
const TOKEN_PATTERNS: Array<[RegExp, string]> = [
  [/\bsk-[A-Za-z0-9_-]{16,}/g, "[redacted:key]"],
  [/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}/g, "[redacted:key]"],
  [/\b(?:rk|pk|proj)-[A-Za-z0-9_-]{16,}/g, "[redacted:key]"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[redacted:aws]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, "[redacted:github]"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "[redacted:github]"],
  [/\bglpat-[A-Za-z0-9_-]{16,}/g, "[redacted:gitlab]"],
  [/\bxox[abeprs]-[A-Za-z0-9-]{10,}/g, "[redacted:slack]"],
  [/\bxapp-[A-Za-z0-9-]{10,}/g, "[redacted:slack]"],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, "[redacted:google]"],
  [/\b(?:hf|npm)_[A-Za-z0-9]{20,}/g, "[redacted:token]"],
  [/\bpypi-[A-Za-z0-9_-]{20,}/g, "[redacted:token]"],
  // JSON Web Tokens: three base64url parts, the first always starting with `{"` (eyJ).
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}/g, "[redacted:jwt]"],
  [/\b(authorization["']?[ \t]*[:=][ \t]*["']?(?:(?:basic|bearer|digest|token)[ \t]+)?)[^\s"',]{6,}/gi, "$1[redacted]"],
  [/\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "bearer [redacted]"],
  // scheme://user:password@host
  [/\b([a-z][a-z0-9+.-]{1,30}:\/\/[^\s/:@]{1,200}):[^\s/@]{1,400}@/gi, "$1:[redacted]@"],
];

/**
 * `name = value` / `"name": "value"` where the name says the value is a credential. The keyword may
 * sit anywhere in the name (DB_PASSWORD, clientSecret, AWS_SECRET_ACCESS_KEY). Groups: keyword,
 * rest of the name, separator, value (quoted, or up to the next whitespace).
 */
const ASSIGNMENT =
  /(pass(?:word|wd|phrase)|pwd|secret|token|credential|api[_-]?key|apikey|access[_-]?key|private[_-]?key|signing[_-]?key|encryption[_-]?key|auth[_-]?key)([A-Za-z0-9_-]{0,32})(["']?[ \t]*[:=][ \t]*)("(?:[^"\\\n]|\\.){1,400}"|'(?:[^'\\\n]|\\.){1,400}'|[^\s"'`]{1,400})/gi;
const STRONG_NAME = /^(?:pass|pwd|secret)/i;
const NOT_A_SECRET = /^(?:true|false|null|none|nil|undefined|yes|no|on|off)$/i;
const NUMBER = /^\d+(?:\.\d+)?$/;

/** The replacement for one ASSIGNMENT match and its four groups. */
function redactAssignment(
  match: string,
  ...[keyword, rest, separator, value]: [string, string, string, string]
): string {
  // "tokenizer: x", "secretary: y": the keyword is only the start of a longer lowercase word.
  if (/^[a-z]/.test(rest) && !/^s(?:$|[_-])/.test(rest)) return match;
  const quote = value[0] === '"' || value[0] === "'" ? value[0] : "";
  const inner = (quote ? value.slice(1, -1) : value).replace(/[,;)\]}]+$/, "");
  if (NOT_A_SECRET.test(inner)) return match;
  // Names like `token`/`apiKey` also label counts and types (max_tokens=4096, token: string).
  if (!STRONG_NAME.test(keyword) && (NUMBER.test(inner) || inner.length < 8)) return match;
  return `${keyword}${rest}${separator}${quote}[redacted]${quote}`;
}

/** Longest text `redact` scans; longer text is cut to its two ends first. */
export const REDACT_MAX_CHARS = 200_000;

const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;

/** Private key blocks (PEM, OpenSSH, PGP). One pass; a block with no END line is cut to the end of the text. */
function redactPrivateKeys(text: string): string {
  if (!text.includes("PRIVATE KEY")) return text;
  let out = "";
  let pos = 0;
  PEM_BEGIN.lastIndex = 0;
  for (let m = PEM_BEGIN.exec(text); m; m = PEM_BEGIN.exec(text)) {
    out += `${text.slice(pos, m.index)}[redacted:key]`;
    const end = text.indexOf("-----END ", PEM_BEGIN.lastIndex);
    const close = end < 0 ? -1 : text.indexOf("-----", end + 9);
    pos = close < 0 ? text.length : close + 5;
    if (pos >= text.length) break;
    PEM_BEGIN.lastIndex = pos;
  }
  return out + text.slice(pos);
}

/**
 * Best-effort scrub of credential-shaped substrings from text before it leaves the machine: known
 * token formats, private key blocks, URL passwords, and values assigned to credential-like names.
 * It cannot recognise a secret that has no telltale shape or name.
 */
export function redact(text: string): string {
  let out = String(text ?? "");
  // Pasted logs can be megabytes, and everything that leaves the machine is cut to an excerpt anyway:
  // scrub the two ends rather than scan all of it.
  if (out.length > REDACT_MAX_CHARS)
    out = `${out.slice(0, REDACT_MAX_CHARS / 2)}\n…\n${out.slice(-REDACT_MAX_CHARS / 2)}`;
  out = redactPrivateKeys(out);
  for (const [re, rep] of TOKEN_PATTERNS) out = out.replace(re, rep);
  return out.replace(ASSIGNMENT, redactAssignment);
}

/**
 * Control characters: C0 and C1 (ESC starts a terminal escape sequence; CR, LF and TAB end or stretch a
 * row) and the line and paragraph separators. The one definition every sanitiser builds on.
 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

/** Characters that draw nothing but change what is shown: zero-width spaces and joiners, bidirectional marks and overrides. */
const INVISIBLE_CHARS = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g;

/** `text` with every control character replaced: by a space to keep words apart, or by nothing. */
export function replaceControlChars(text: string, replacement: " " | ""): string {
  return text.replace(CONTROL_CHARS, replacement);
}

/**
 * Text from outside the process (a judge's model name, an error message, a child's stderr) made safe
 * to show and log: control characters (ESC, so no terminal escape sequences; CR/LF) and invisible
 * formatting characters (bidi marks) become spaces, runs of whitespace collapse, and the length is capped.
 */
export function cleanText(text: string | null | undefined, max = 200): string {
  const t = replaceControlChars(text ?? "", " ")
    .replace(INVISIBLE_CHARS, " ")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Head+tail excerpt with an omission marker; never exceeds ~maxChars + marker. */
export function excerpt(text: string, maxChars: number): string {
  const t = String(text ?? "");
  const max = Math.max(40, Math.floor(maxChars));
  if (t.length <= max) return t;
  const headChars = Math.ceil(max * 0.6);
  const tailChars = Math.max(0, max - headChars);
  const head = t.slice(0, headChars);
  const tail = tailChars > 0 ? t.slice(t.length - tailChars) : "";
  const omitted = t.length - head.length - tail.length;
  return `${head}\n…[+${omitted} chars]…\n${tail}`;
}

/** JSON string-body cost without the surrounding quotes (what the wire pays). */
export function textCost(text: string): number {
  return JSON.stringify(String(text ?? "")).length - 2;
}

/** Shrink text until its JSON cost fits budgetChars (excerpt is monotone in size). */
export function fitText(text: string, budgetChars: number): string {
  const t = String(text ?? "");
  if (budgetChars <= 0) return "";
  if (textCost(t) <= budgetChars) return t;
  let best = "";
  if (budgetChars >= 64) {
    let lo = 40;
    let hi = t.length;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const candidate = excerpt(t, mid);
      if (textCost(candidate) <= budgetChars) {
        best = candidate;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
  }
  if (best) return best;
  // Tiny budgets: longest prefix + ellipsis whose escaped cost fits.
  let lo = 0;
  let hi = Math.min(t.length, budgetChars);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (textCost(`${t.slice(0, mid)}…`) <= budgetChars) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? `${t.slice(0, lo)}…` : "";
}

export function normalizeForHash(text: string): string {
  return String(text ?? "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

/** Stable 16-hex-char digest of any JSON-serializable value. */
export function hash64(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(value ?? null))
    .digest("hex")
    .slice(0, 16);
}
