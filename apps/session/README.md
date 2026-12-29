# Session service

The server side of the rebuild: one object per session that owns who is in it, where each person last was, how they travel and where the group agreed to meet. Phones send it messages and show the snapshot it sends back.

It also finds the meeting point: it asks the fair point service when someone new is placed, moves or changes how they travel, and puts the answer in the snapshot. Its Worker serves the client in `apps/meet`.

Design, protocol and the reasons: [`docs/designs/2026-12-23-rebuild-session-object.md`](../../docs/designs/2026-12-23-rebuild-session-object.md), then [`docs/designs/2026-12-26-two-person-midpoint.md`](../../docs/designs/2026-12-26-two-person-midpoint.md).

Nothing here is deployed, and running it needs no Cloudflare account. The live app is `apps/web` and does not use this.

## The rule

A member is removed by three things only: a `leave` sent on a connection that speaks for that member, an `end` from any member, which ends the session for everyone, and the session's expiry 24 hours after it was created. A dropped socket, a second browser, a lost reply, an evicted or crashed object and any amount of silence remove nobody.

## Where no point may be

No midpoint lies in the areas of one file, `apps/fair-point/fair_point/keep_out.geojson` (Gaza, and the West Bank but for Jerusalem), which the fair point service keeps out of and this service reads when it starts; with a bad file it does not start. The middle by distance is not shown when it falls inside, and neither is an answer from the service that does: the phones say "No midpoint yet" and the session asks again. A place beside the point is left out when its door or the street in front of it falls inside. A stored point or place that a new version of the areas covers is forgotten when the session next wakes, agreed or not, and a new one is asked for. A suggestion that lies inside is refused, whoever thought of it.

Nor does any point or place lie outside `meeting_area.geojson` in the same folder: the land inside the outer borders. The areas above are inside that outline, so both files are always looked at together. Two people in Haifa and Ashdod have their middle by distance at sea, and it is not shown.

No route enters Gaza, and nobody outside `people_area.geojson` (the same outline with its lakes, and 500 m more) gets a point. This service looks at that itself, with `no_routes.geojson`, before it asks for anything: the phones say "Only Israel is covered for now" and whose location it is.

## The link's key

It is in no address, because servers write addresses to their logs. A phone says it first on its WebSocket (`open`), and hears nothing before that. A wrong key, no key and a session that never existed get the same answer.

## Commands

From `apps/session`, with Node 22.19 or later (CI runs Node 24):

```bash
npm ci
npm run dev            # the whole app at http://localhost:8787, once apps/meet is built
npm run tsc            # strict TypeScript over src/ and test/
npm run test:core      # the reducer, in Node: examples, protocol table, model-based test
npm run test:workers   # reconnect scenarios against the real Durable Object, inside workerd
npm test               # both
npm run format:check   # prettier
```

To use a fair point service locally, put `FAIR_POINT_URL` and `FAIR_POINT_TOKEN` in `.dev.vars` (ignored by git). The address has to be https, or http on `localhost`. Check its path too: a 404 to the question about places is taken for a service without places. Without them the session shows the middle by distance, labelled as that.

Compatibility: to add or upgrade a dependency use npm 11 (`npx npm@11 install`). npm 10 fails while resolving this tree (`Cannot read properties of null (reading 'edgesOut')`); `npm ci` works with either.

## Layout

```
src/core/            no I/O, no clock, nothing from Cloudflare
  types.ts           state and wire protocol, version 1; limits and close codes
  protocol.ts        reads a client message; names
  session.ts         the reducer: step(runtime, input, { now }) -> what to store, send and close
  meeting.ts         when a fair point has to be looked for
  places.ts          when places beside it have to be, and whose list it is
  keep-out.ts        where no meeting point may lie, and where nobody gets one
  geo.ts             distance and the middle of some places on the sphere
  allowance.ts       how much may be done, and how soon again
  visitor.ts         whose requests count together
  session-code.ts    six-character codes, ported from apps/web, and the link's key
  result.ts          Result<T, E>
src/session-object.ts  the Durable Object: runs the reducer, stores its record, holds the sockets
src/fair-point.ts      asks the fair point service for a point and for places, by its contracts, version 1
src/worker.ts          POST /api/sessions, GET /api/sessions/{code}/ws, the limits on both, and the page's preview
test/core/           sim.ts drives the reducer as the object does, with a clock stepped by hand
test/workers/        client.ts is a phone: one WebSocket through the Worker
```

## How it is checked

- `test/core/session.model.test.ts` generates sequences of real inputs (500 runs of up to 60, fixed seed) and holds the reducer to a small model after every one. It includes the bad orders: a handshake whose reply is lost and sent again, a message delivered twice, a connection that never reports closing, an eviction, a crash. It fails if the runs never reached the situations it is for.
  A second set of 500 runs starts with two people on the map and is about the point: a search that ends after the session changed, a failed one, a proposal, an agreement.
- `test/workers/meeting.test.ts` runs the point and the link's key through the real Worker and object, with the fair point service faked at `fetch`.
- `test/workers/limits.test.ts` reaches every limit: links started by one visitor, connections that never show the key, a connection that sends without end, searches.
- `test/workers/reconnect.test.ts` runs the same promises through the Worker and the Durable Object in Cloudflare's local runtime, with real WebSockets, a real eviction, real storage and the real alarm.

What neither can show: real phones (a backgrounded page, WhatsApp's in-app browser, airplane mode) and Cloudflare's production network.
