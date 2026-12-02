// CI guard for the build job: the Sentry DSN must be set on main, and its
// host must be one the production CSP lets the browser reach. Run from the
// repository root. Prints verdicts only, never the DSN or its host.
import { readFileSync } from "node:fs";

/** Whether `host` matches a CSP host source such as `*.ingest.sentry.io`. */
export function admits(source, host) {
  const pattern = source.replace(/^https:\/\//, "");
  if (pattern.startsWith("*.")) return host.endsWith(pattern.slice(1));
  return host === pattern;
}

/** The `connect-src` sources of the `**` header rule in firebase.json. */
export function connectSources(firebaseJson) {
  const headers = firebaseJson.hosting.headers.flatMap((rule) => rule.headers);
  const csp = headers.find((h) => h.key === "Content-Security-Policy");
  if (csp === undefined) throw new Error("firebase.json has no CSP header");
  const directive = csp.value
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith("connect-src "));
  if (directive === undefined) throw new Error("the CSP has no connect-src");
  return directive.split(/\s+/).slice(1);
}

/** @returns null when fine, otherwise the reason the build must fail. */
export function verdict(dsn, required, sources) {
  if (dsn === "") {
    return required
      ? "VITE_SENTRY_DSN is empty: production would report nothing."
      : null;
  }
  let host;
  try {
    host = new URL(dsn).host;
  } catch {
    return "VITE_SENTRY_DSN is not a URL.";
  }
  return sources.some((source) => admits(source, host))
    ? null
    : "The CSP's connect-src does not admit the Sentry DSN's host: every " +
        "report would be blocked in the browser. Add the DSN's ingest host " +
        "to connect-src in firebase.json.";
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const sources = connectSources(
    JSON.parse(readFileSync("firebase.json", "utf8")),
  );
  const problem = verdict(
    process.env.VITE_SENTRY_DSN ?? "",
    process.env.REQUIRE_DSN === "true",
    sources,
  );
  if (problem !== null) {
    console.error(`::error::${problem}`);
    process.exit(1);
  }
  console.log("Sentry DSN: ok.");
}
