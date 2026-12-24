/**
 * A phone, as far as the session object can tell: one WebSocket through the
 * Worker, and the messages that came back on it.
 */
import { exports } from "cloudflare:workers";
import { expect } from "vitest";
import type {
  ClientMessage,
  ServerMessage,
  Snapshot,
} from "../../src/core/types";

const ORIGIN = "https://session.test";
const WAIT_MS = 2000;

type Of<T extends ServerMessage["t"]> = Extract<ServerMessage, { t: T }>;

/** A well-formed member token for browser context `n`. */
export function token(n: number): string {
  return `ctx${n}`.padEnd(43, "A");
}

export function request(path: string, init?: RequestInit): Promise<Response> {
  return exports.default.fetch(new Request(`${ORIGIN}${path}`, init));
}

export async function createSession(): Promise<string> {
  const response = await request("/api/sessions", { method: "POST" });
  expect(response.status).toBe(201);
  const body = await response.json<{ code: string }>();
  return body.code;
}

export class Client {
  readonly messages: ServerMessage[] = [];
  closeCode: number | null = null;
  private read = 0;
  private wake: (() => void) | null = null;

  constructor(private readonly ws: WebSocket) {
    ws.accept();
    ws.addEventListener("message", (event) => {
      this.messages.push(JSON.parse(event.data as string) as ServerMessage);
      this.wake?.();
    });
    ws.addEventListener("close", (event) => {
      this.closeCode = event.code;
      this.wake?.();
    });
  }

  send(message: ClientMessage): void {
    this.ws.send(JSON.stringify(message));
  }

  sendRaw(data: string | ArrayBuffer): void {
    this.ws.send(data);
  }

  /** The phone drops its side. */
  drop(): void {
    this.ws.close(1000, "dropped");
  }

  private async arrival(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await new Promise<void>((resolve, reject) => {
      this.wake = resolve;
      timer = setTimeout(
        () => reject(new Error(`nothing arrived in ${WAIT_MS} ms`)),
        WAIT_MS,
      );
    });
    clearTimeout(timer);
    this.wake = null;
  }

  /** The next message of this type that has not been taken yet. Earlier messages are skipped. */
  async take<T extends ServerMessage["t"]>(t: T): Promise<Of<T>> {
    for (;;) {
      for (let i = this.read; i < this.messages.length; i++) {
        const message = this.messages[i];
        if (message?.t === t) {
          this.read = i + 1;
          return message as Of<T>;
        }
      }
      if (this.closeCode !== null) {
        throw new Error(`closed (${this.closeCode}) before a ${t} arrived`);
      }
      await this.arrival();
    }
  }

  async snapshot(): Promise<Snapshot> {
    const { t: _t, ...snapshot } = await this.take("snapshot");
    return snapshot;
  }

  /** Read snapshots until one satisfies `done`. */
  async until(done: (snapshot: Snapshot) => boolean): Promise<Snapshot> {
    for (;;) {
      const snapshot = await this.snapshot();
      if (done(snapshot)) return snapshot;
    }
  }

  async closed(): Promise<number> {
    while (this.closeCode === null) await this.arrival();
    return this.closeCode;
  }
}

/** Open a connection and read its hello. */
export async function connect(
  code: string,
): Promise<{ client: Client; hello: Of<"hello"> }> {
  const response = await request(`/api/sessions/${code}/ws`, {
    headers: { Upgrade: "websocket" },
  });
  expect(response.status).toBe(101);
  const ws = response.webSocket;
  if (ws === null) throw new Error("no WebSocket on a 101 response");
  const client = new Client(ws);
  return { client, hello: await client.take("hello") };
}

/** Open a connection and join as a new member. */
export async function join(
  code: string,
  ctx: number,
  name: string,
): Promise<{ client: Client; memberId: string; snapshot: Snapshot }> {
  const { client } = await connect(code);
  client.send({ t: "join", token: token(ctx), name });
  const welcome = await client.take("welcome");
  return { client, memberId: welcome.memberId, snapshot: welcome.snapshot };
}

/** Open a connection and resume with a context's token. */
export async function resume(
  code: string,
  ctx: number,
  lastSeq?: number,
): Promise<{ client: Client; welcome: Of<"welcome"> }> {
  const { client } = await connect(code);
  client.send({
    t: "resume",
    token: token(ctx),
    ...(lastSeq === undefined ? {} : { lastSeq }),
  });
  return { client, welcome: await client.take("welcome") };
}
