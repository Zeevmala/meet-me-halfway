# Session service

The server side of the rebuild: one object per session that owns who is in it, where each person last was, how they travel and where the group agreed to meet. Phones send it messages and show the snapshot it sends back.

Design, protocol and the reasons: [`docs/designs/2026-12-23-rebuild-session-object.md`](../../docs/designs/2026-12-23-rebuild-session-object.md).

Nothing here is deployed, and running it needs no Cloudflare account. The live app is `apps/web` and does not use this yet.

## The rule

A member is removed by two things only: a `leave` sent on a connection that speaks for that member, and the session's expiry 24 hours after it was created. A dropped socket, a second browser, a lost reply, an evicted or crashed object and any amount of silence remove nobody.

## Commands

From `apps/session`, with Node 22.19 or later (CI runs Node 24):

```bash
npm ci
npm run tsc            # strict TypeScript over src/ and test/
npm run test:core      # the reducer, in Node: examples, protocol table, model-based test
npm run test:workers   # reconnect scenarios against the real Durable Object, inside workerd
npm test               # both
npm run format:check   # prettier
```

Compatibility: to add or upgrade a dependency use npm 11 (`npx npm@11 install`). npm 10 fails while resolving this tree (`Cannot read properties of null (reading 'edgesOut')`); `npm ci` works with either.

## Layout

```
src/core/            no I/O, no clock, nothing from Cloudflare
  types.ts           state and wire protocol, version 1; limits and close codes
  protocol.ts        reads a client message; names
  session.ts         the reducer: step(runtime, input, { now }) -> what to store, send and close
  session-code.ts    six-character codes, ported from apps/web
  result.ts          Result<T, E>
src/session-object.ts  the Durable Object: runs the reducer, stores its record, holds the sockets
src/worker.ts          POST /api/sessions, GET /api/sessions/{code}/ws
test/core/           sim.ts drives the reducer as the object does, with a clock stepped by hand
test/workers/        client.ts is a phone: one WebSocket through the Worker
```

## How it is checked

- `test/core/session.model.test.ts` generates sequences of real inputs (500 runs of up to 60, fixed seed) and holds the reducer to a small model after every one. It includes the bad orders: a handshake whose reply is lost and sent again, a message delivered twice, a connection that never reports closing, an eviction, a crash. It fails if the runs never reached the situations it is for.
- `test/workers/reconnect.test.ts` runs the same promises through the Worker and the Durable Object in Cloudflare's local runtime, with real WebSockets, a real eviction, real storage and the real alarm.

What neither can show: real phones (a backgrounded page, WhatsApp's in-app browser, airplane mode) and Cloudflare's production network.
