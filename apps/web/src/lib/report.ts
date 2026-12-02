/**
 * Failures the app handles on screen and that nobody else would hear of.
 *
 * A failed sign-in, a full session, a refused presence write, an API key
 * that has been revoked or rate-limited: each has its message for the person
 * looking at it, and none threw, so none reached Sentry. Mapbox could answer
 * 429 to every user and the dashboard would show a quiet evening.
 *
 * One report per kind per page load: these repeat (a refused request is
 * re-offered, a retry fails again), and the first says everything the
 * hundredth does. The report is a fixed name and a few fixed tags, never the
 * error's own text, which can hold a database path or a request URL — it
 * passes through `scrub` regardless, as everything bound for Sentry does.
 */
import * as Sentry from "@sentry/react";
import type { Result } from "../core/dag/result";
import type { ResourceError } from "../core/dag/errors";

type Capture = (name: string, tags: Record<string, string>) => void;

const toSentry: Capture = (name, tags) => {
  Sentry.captureMessage(name, { level: "warning", tags });
};

export interface Reporter {
  /** Report `name` unless this page load already has. */
  readonly once: (name: string, tags?: Record<string, string>) => void;
  /** Wrap a port so the refusals it returns are reported, results untouched. */
  readonly refusals: <A extends unknown[], T>(
    port: string,
    call: (...args: A) => Promise<Result<T, ResourceError>>,
  ) => (...args: A) => Promise<Result<T, ResourceError>>;
}

/**
 * What kind of refusal an error is, or null for a failure that says nothing
 * about our standing with the service: a dropped connection, a timeout, a
 * 5xx, an open breaker.
 */
export function refusalKind(error: ResourceError): string | null {
  switch (error.kind) {
    case "RATE_LIMITED":
      return "rate_limited";
    case "DENIED":
      return "denied";
    case "HTTP":
      return error.status === 401 || error.status === 403
        ? `http_${error.status}`
        : null;
    case "NETWORK":
    case "TIMEOUT":
    case "OPEN_CIRCUIT":
      return null;
  }
}

export function createReporter(capture: Capture = toSentry): Reporter {
  const sent = new Set<string>();
  const once: Reporter["once"] = (name, tags = {}) => {
    if (sent.has(name)) return;
    sent.add(name);
    capture(name, tags);
  };
  return {
    once,
    refusals:
      (port, call) =>
      async (...args) => {
        const result = await call(...args);
        if (!result.ok) {
          const kind = refusalKind(result.error);
          if (kind !== null) once(`${port}_${kind}`, { port, refusal: kind });
        }
        return result;
      },
  };
}

/** The page's reporter, for call sites the composition root does not wire. */
export const reporter: Reporter = createReporter();
