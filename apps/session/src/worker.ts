/**
 * The session service's Worker: two routes in front of the session objects.
 * Design: docs/designs/2026-12-23-rebuild-session-object.md
 *
 *   POST /api/sessions            create a session, answer { code }
 *   GET  /api/sessions/{code}/ws  WebSocket upgrade, handed to that session's object
 */
import { generateCode, isValidCode } from "./core/session-code";
import type { SessionObject } from "./session-object";

export { SessionObject } from "./session-object";

export interface Env {
  readonly SESSION: DurableObjectNamespace<SessionObject>;
}

const SOCKET_PATH = /^\/api\/sessions\/([^/]+)\/ws$/;
const CODE_ATTEMPTS = 3;

function json(body: unknown, status: number, headers?: HeadersInit): Response {
  return Response.json(body, { status, ...(headers ? { headers } : {}) });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === "/api/sessions") {
      if (request.method !== "POST") {
        return json({ error: "method-not-allowed" }, 405, { Allow: "POST" });
      }
      for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt++) {
        const code = generateCode();
        const session = env.SESSION.get(env.SESSION.idFromName(code));
        if (await session.create(code)) return json({ code }, 201);
      }
      return json({ error: "no-free-code" }, 503);
    }

    const code = SOCKET_PATH.exec(pathname)?.[1];
    if (code !== undefined) {
      if (request.method !== "GET") {
        return json({ error: "method-not-allowed" }, 405, { Allow: "GET" });
      }
      if (!isValidCode(code)) return json({ error: "bad-code" }, 400);
      return env.SESSION.get(env.SESSION.idFromName(code)).fetch(request);
    }

    return json({ error: "not-found" }, 404);
  },
} satisfies ExportedHandler<Env>;
