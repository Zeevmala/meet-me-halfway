/**
 * The link two people share: /m/{CODE}#{KEY}. The key is the session's secret
 * and sits in the fragment, which browsers never send to a server.
 */
import {
  isValidCode,
  isValidKey,
} from "../../../session/src/core/session-code";

export interface Address {
  readonly code: string;
  readonly key: string;
}

/** The session a page address points at, or null for the start page. */
export function readAddress(
  location: Pick<Location, "pathname" | "hash">,
): Address | "broken" | null {
  const match = /^\/m\/([^/]*)\/?$/.exec(location.pathname);
  if (match === null) return null;
  const code = (match[1] ?? "").toUpperCase();
  const key = location.hash.slice(1);
  return isValidCode(code) && isValidKey(key) ? { code, key } : "broken";
}

export function pathOf({ code, key }: Address): string {
  return `/m/${code}#${key}`;
}

export const INVITATION =
  "Let's meet halfway. Open this and we'll see the fair point between us:";

/** WhatsApp with the invitation written and nobody chosen yet. */
export function whatsAppUrl(link: string): string {
  const text = `${INVITATION} ${link}`;
  return `https://wa.me/?text=${encodeURIComponent(text)}`;
}
