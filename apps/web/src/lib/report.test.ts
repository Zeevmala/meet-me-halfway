import { describe, it, expect, vi } from "vitest";

vi.mock("@sentry/react", () => ({ captureMessage: vi.fn() }));

import { createReporter, refusalKind } from "./report";
import { ok, err } from "../core/dag/result";
import type { Result } from "../core/dag/result";
import type { ResourceError } from "../core/dag/errors";

describe("refusalKind", () => {
  it("names the answers that mean the service turned us away", () => {
    expect(refusalKind({ kind: "RATE_LIMITED", retryAfterMs: 0 })).toBe(
      "rate_limited",
    );
    expect(refusalKind({ kind: "DENIED", detail: "x" })).toBe("denied");
    expect(refusalKind({ kind: "HTTP", status: 401 })).toBe("http_401");
    expect(refusalKind({ kind: "HTTP", status: 403 })).toBe("http_403");
  });

  it("says nothing of a failure that is only the network's", () => {
    expect(refusalKind({ kind: "HTTP", status: 500 })).toBeNull();
    expect(refusalKind({ kind: "HTTP", status: 422 })).toBeNull();
    expect(refusalKind({ kind: "NETWORK", detail: "x" })).toBeNull();
    expect(refusalKind({ kind: "TIMEOUT", afterMs: 1 })).toBeNull();
    expect(refusalKind({ kind: "OPEN_CIRCUIT", retryAtMs: 1 })).toBeNull();
  });
});

describe("createReporter", () => {
  const rateLimited = (): Promise<Result<string, ResourceError>> =>
    Promise.resolve(err({ kind: "RATE_LIMITED", retryAfterMs: 0 }));

  it("reports a refused call once, however often it is refused", async () => {
    const capture = vi.fn();
    const call = createReporter(capture).refusals("directions", rateLimited);

    await call();
    await call();
    await call();

    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith("directions_rate_limited", {
      port: "directions",
      refusal: "rate_limited",
    });
  });

  it("reports each kind and each port separately", async () => {
    const capture = vi.fn();
    const reporter = createReporter(capture);
    await reporter.refusals("directions", rateLimited)();
    await reporter.refusals("places", rateLimited)();
    await reporter.refusals("places", () =>
      Promise.resolve(err({ kind: "HTTP", status: 403 } as ResourceError)),
    )();

    expect(capture.mock.calls.map(([name]) => name as string)).toEqual([
      "directions_rate_limited",
      "places_rate_limited",
      "places_http_403",
    ]);
  });

  it("hands the result back untouched, and passes arguments through", async () => {
    const capture = vi.fn();
    const inner = vi.fn((n: number) =>
      Promise.resolve(ok(n * 2) as Result<number, ResourceError>),
    );
    const call = createReporter(capture).refusals("matrix", inner);

    expect(await call(21)).toEqual(ok(42));
    expect(inner).toHaveBeenCalledWith(21);
    expect(capture).not.toHaveBeenCalled();
  });

  // The promise in privacy.html: no position, no session code. The report is
  // a name and tags built here, never the error's text.
  it("sends nothing from the error itself", async () => {
    const capture = vi.fn();
    const call = createReporter(capture).refusals("presence", () =>
      Promise.resolve(
        err({
          kind: "DENIED",
          detail: "set at /sessions/ABC234/participants/1 32.0853,34.7818",
        } as ResourceError),
      ),
    );

    await call();

    expect(JSON.stringify(capture.mock.calls)).not.toMatch(/ABC234|32\.0853/);
  });

  it("reports a named event once", () => {
    const capture = vi.fn();
    const reporter = createReporter(capture);
    reporter.once("auth_failed", { code: "AUTH_NETWORK" });
    reporter.once("auth_failed", { code: "AUTH_NETWORK" });

    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith("auth_failed", {
      code: "AUTH_NETWORK",
    });
  });
});
