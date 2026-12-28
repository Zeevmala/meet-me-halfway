/**
 * The session service's Worker: two routes in front of the session objects,
 * and the page's preview. Every other path is the built client in apps/meet,
 * served by the platform (`assets` in wrangler.jsonc) without running this.
 * Design: docs/designs/2026-12-26-two-person-midpoint.md and
 * docs/designs/2026-12-27-ready-for-two-phones.md
 *
 *   POST /api/sessions            create a session, answer { code, key }
 *   GET  /api/sessions/{code}/ws  WebSocket upgrade, handed to that session's object
 *   GET  / and /m/{code}          the client's page, its preview made whole
 *
 * The link's key is in no address, because servers write addresses to their
 * logs. It is the first thing said on the WebSocket, and a wrong one gets the
 * answer a session that never existed gets.
 */
import { generateCode, generateKey, isValidCode } from "./core/session-code";
import { visitorOf } from "./core/visitor";
import type { SessionObject } from "./session-object";

export { SessionObject } from "./session-object";

/** Cloudflare's rate limiting binding. The limits are in wrangler.jsonc. */
export interface Limiter {
  limit(options: { readonly key: string }): Promise<{ success: boolean }>;
}

export interface Env {
  readonly SESSION: DurableObjectNamespace<SessionObject>;
  readonly ASSETS: Fetcher;
  readonly CREATE_LIMIT: Limiter;
  readonly CONNECT_LIMIT: Limiter;
}

const SOCKET_PATH = /^\/api\/sessions\/([^/]+)\/ws$/;
const CODE_ATTEMPTS = 3;

function json(body: unknown, status: number, headers?: HeadersInit): Response {
  return Response.json(body, { status, ...(headers ? { headers } : {}) });
}

/** Whether this visitor may do this now. */
async function allows(limiter: Limiter, request: Request): Promise<boolean> {
  const visitor = visitorOf(request.headers.get("CF-Connecting-IP"));
  return visitor === null || (await limiter.limit({ key: visitor })).success;
}

const tooMany = (): Response =>
  json({ error: "too-many-requests" }, 429, { "Retry-After": "60" });

/**
 * The client's page. What WhatsApp shows for a link needs its picture's whole
 * address, and only the request says which host this is. Nothing about the
 * session goes in, or is looked up: every link has the same preview.
 */
async function page(request: Request, env: Env): Promise<Response> {
  const home = new URL("/", request.url);
  const local = ["localhost", "127.0.0.1"].includes(home.hostname);
  const origin = `${local ? "http" : "https"}://${home.host}`;
  const response = await env.ASSETS.fetch(
    new Request(home, { method: request.method, headers: request.headers }),
  );
  return new HTMLRewriter()
    .on('meta[property="og:image"]', {
      element(meta) {
        const path = meta.getAttribute("content") ?? "/";
        meta.setAttribute("content", new URL(path, origin).href);
      },
    })
    .transform(response);
}

async function create(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") {
    return json({ error: "method-not-allowed" }, 405, { Allow: "POST" });
  }
  if (!(await allows(env.CREATE_LIMIT, request))) return tooMany();
  for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt++) {
    const code = generateCode();
    const key = generateKey();
    const session = env.SESSION.get(env.SESSION.idFromName(code));
    if (await session.create(code, key)) return json({ code, key }, 201);
  }
  return json({ error: "no-free-code" }, 503);
}

async function connect(
  request: Request,
  env: Env,
  code: string,
): Promise<Response> {
  if (request.method !== "GET") {
    return json({ error: "method-not-allowed" }, 405, { Allow: "GET" });
  }
  if (!isValidCode(code)) return json({ error: "bad-code" }, 400);
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return json({ error: "upgrade-required" }, 426, { Upgrade: "websocket" });
  }
  if (!(await allows(env.CONNECT_LIMIT, request))) return tooMany();
  return env.SESSION.get(env.SESSION.idFromName(code)).fetch(request);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (!pathname.startsWith("/api/")) return page(request, env);
    if (pathname === "/api/sessions") return create(request, env);
    const code = SOCKET_PATH.exec(pathname)?.[1];
    if (code !== undefined) return connect(request, env, code);
    return json({ error: "not-found" }, 404);
  },
} satisfies ExportedHandler<Env>;
