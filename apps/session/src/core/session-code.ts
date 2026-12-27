/**
 * Six-character session codes. Ported from
 * apps/web/src/features/live-midpoint/lib/session-code.ts, so codes read the
 * same in both apps until cutover.
 */

// Excludes ambiguous characters: 0/O, 1/I/L.
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const CODE_LENGTH = 6;
const CODE_RE = new RegExp(`^[${ALPHABET}]{${CODE_LENGTH}}$`);

// Bytes below this map onto the alphabet evenly; the rest are redrawn.
const UNBIASED_LIMIT = 256 - (256 % ALPHABET.length);

/** Generate a cryptographically random session code. */
export function generateCode(): string {
  let code = "";
  const buf = new Uint8Array(CODE_LENGTH * 2);
  while (code.length < CODE_LENGTH) {
    crypto.getRandomValues(buf);
    for (const b of buf) {
      if (b < UNBIASED_LIMIT && code.length < CODE_LENGTH) {
        code += ALPHABET[b % ALPHABET.length];
      }
    }
  }
  return code;
}

/** Whether a string is a code the generator could have produced. */
export function isValidCode(code: string): boolean {
  return CODE_RE.test(code);
}

const KEY_BYTES = 16;
const KEY_RE = /^[A-Za-z0-9_-]{22}$/;

/** The link's secret: 128 random bits, base64url. */
export function generateKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(KEY_BYTES));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

/** Whether a string has the form of a key. */
export function isValidKey(key: string): boolean {
  return KEY_RE.test(key);
}
