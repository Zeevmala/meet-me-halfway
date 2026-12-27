/**
 * The session service's Worker: three routes in front of the session objects.
 * Every other path is the built client in apps/meet, served by the platform
 * (`assets` in wrangler.jsonc) without running this.
 * Design: docs/designs/2026-12-26-two-person-midpoint.md
 *
 *   POST /api/sessions                  create a session, answer { code, key }
 *   GET  /api/sessions/{code}?k={key}     204 if this link opens a session, else 404
 *   GET  /api/sessions/{code}/ws?k={key}  WebSocket upgrade, handed to that session's object
 *
 * A wrong key gets the answer a session that never existed gets.
 */
import {
  generateCode,
  generateKey,
  isValidCode,
  isValidKey,
} from "./core/session-code";
import type { SessionObject } from "./session-object";

export { SessionObject } from "./session-object";

export interface Env {
  readonly SESSION: DurableObjectNamespace<SessionObject>;
}

const SESSION_PATH = /^\/api\/sessions\/([^/]+)(\/ws)?$/;
const CODE_ATTEMPTS = 3;

function json(body: unknown, status: number, headers?: HeadersInit): Response {
  return Response.json(body, { status, ...(headers ? { headers } : {}) });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname, searchParams } = new URL(request.url);

    if (pathname === "/api/sessions") {
      if (request.method !== "POST") {
        return json({ error: "method-not-allowed" }, 405, { Allow: "POST" });
      }
      for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt++) {
        const code = generateCode();
        const session = env.SESSION.get(env.SESSION.idFromName(code));
        const key = generateKey();
        if (await session.create(code, key)) return json({ code, key }, 201);
      }
      return json({ error: "no-free-code" }, 503);
    }

    const match = SESSION_PATH.exec(pathname);
    if (match !== null) {
      const [, code = "", socket] = match;
      if (request.method !== "GET") {
        return json({ error: "method-not-allowed" }, 405, { Allow: "GET" });
      }
      if (!isValidCode(code)) return json({ error: "bad-code" }, 400);
      const key = searchParams.get("k") ?? "";
      if (!isValidKey(key)) return json({ error: "not-found" }, 404);
      const session = env.SESSION.get(env.SESSION.idFromName(code));
      if (socket !== undefined) return session.fetch(request);
      if (await session.exists(key)) return new Response(null, { status: 204 });
    }

    return json({ error: "not-found" }, 404);
  },
} satisfies ExportedHandler<Env>;
