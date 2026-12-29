# Rebuild, slice 2: two people, one link, a fair midpoint

Status: **proposed, 2026-12-26.** The owner approves this document by merging the pull request that carries it. It implements the owner's steer of 2026-12-23 ("two people wanting to meet at a fair midpoint", simple case first) on top of slice 1 (`2026-12-23-rebuild-session-object.md`). Everything under "Defaults" is a default chosen to get the slice built, not the owner's decision.

## The answer

Dana types her name and sends a link on WhatsApp. Noa opens it, types her name, and both see each other on a dark map. A third mark shows the point that is fair by travel time, with each person's minutes to it. One of them taps "Meet here", the other agrees, and the point stops moving. Then each opens it in Waze or Google Maps.

The point is a place on the map, not a venue.

## Scope

1. **The client**, `apps/meet`: React, Vite and MapLibre GL JS. It draws the session's snapshot and decides no shared state.
2. **The session's meeting point**: the session object asks the fair point service when it should, stores the answer and sends it in the snapshot.
3. **The link's secret**: the link carries a 128-bit key, and the WebSocket upgrade is refused without it. `docs/brain/DECISIONS.md` (2026-12-23) makes this a condition of anyone but the owner reaching the service, and a friend's phone is someone else.
4. **One origin**: the Worker serves the built client and the API, so there is no CORS and one thing to deploy.
5. **The checks**: an end-to-end test with two browsers through the real Worker, object and client, and the workflow and gate entries that run it.

Not in this slice: the fair point service itself (a separate pull request, built to the contract below); deployment, accounts and domain; places near the point; typing a starting place; a link preview picture; Hebrew; installing the app and working offline; what happens at the 16-connection cap when a phone's dead sockets linger, which is due before the service is deployed.

## How the point is found

The session object is the only caller of the fair point service, because the call carries a secret.

`POST {FAIR_POINT_URL}/v1/fair-point` with `{ people: [{ id, lat, lng, mode }], current? }` answers `{ v: 1, point, people: [{ id, seconds }], kept, basis: "free-flow", dataDate }`. No name or session code is sent. `FAIR_POINT_URL` has to be https, or http on the same machine: the request carries where people are, and the token. Any other address is treated as no service at all, and the Worker logs why (since 2026-12-28).

**Holding still.** The service remembers nothing, so the object sends the point on the screen as `current`. The service gives it back with fresh times (`kept`) unless another point makes the longest trip at least 60 s and 5% shorter, the plan's own rule for switching. A phone's drifting location then changes the minutes and not the marker. `current` is left out the first time, over the stand-in, and after a mode change, a join or a leave, when the old point was the answer to another question.

**When it asks.** `searchWanted(state, now)` in `src/core/meeting.ts` is a pure function of the stored record and the time. It wants a search when no destination is locked, at least two members have a position, and one of these holds:

- nothing was asked yet, or the set of people or a travel mode changed since the last question;
- the last question failed 30 s ago or longer;
- it did not fail, and someone has moved farther than the threshold since.

The threshold is 10% of the farthest distance between two people, and never under 50 m or over 300 m. Ten metres of GPS noise moves nothing; a person walking one kilometre to a friend is not held to a 300 m step.

**How it asks.** One search at a time per session. While one runs, inputs are applied as usual. When it answers, the answer goes through the reducer as an input (`answer`), like everything else that changes state. The reducer drops it if the people or modes it was asked about are no longer the session's, or if a destination was locked meanwhile. Then `searchWanted` is asked again. After a failure the object also sets its one alarm for the moment the question is due again, so two phones that lie still don't wait for a message to do it (since 2026-12-28). It does so only while someone has the page open. Nothing about a search is stored before its answer, so a crash in the middle loses only the question, and the next input asks it again.

**When the service cannot answer.**

| Answer | What the session shows |
| --- | --- |
| 200 | The point and each person's time |
| 422 `outside-area` | No point. "Only Israel is covered for now", and whose location it is |
| 422 `no-fair-point` | No point. "No place you can both reach" |
| anything else, 5 s without an answer, or no service configured | The travel-time point it already holds for these people and modes. The stand-in only if there is none, and only where a point may be: see "In the session" in [2026-12-27-keep-out-areas.md](2026-12-27-keep-out-areas.md) (since 2026-12-28) |

**The stand-in** is the middle by distance (the spherical midpoint). It carries `basis: "straight-line"` and no times, and the screen says "Halfway by distance, not by travel time". It is there so that two people see something true when routing is down, and so the flow runs before a routing server exists. It can be agreed on like any point, and keeps its label through the question and the agreement. It never replaces a travel-time point.

State gains, all in the one record:

```
meeting: { kind: "point", lat, lng, basis: "free-flow" | "straight-line", times: [{ memberId, mode, seconds }], at }
       | { kind: "none", reason: "outside-area" | "no-fair-point" | "not-yet", memberId: string | null, at }
       | null
asked: { origins: [{ id, lat, lng, mode }], at, failed } | null    // the last question. Not sent to phones
key: string                                                         // the link's secret. Not sent to phones
```

`meeting` is in the snapshot. A time carries the mode it was worked out for, and the screen always shows the two together ("12 min drive"). It is cleared when fewer than two members have a position, which only `leave` and `stopSharing` can cause. A dropped connection changes nothing about it.

Nothing is deployed and no client exists, so protocol version 1 is extended in place.

## Agreeing on it

Slice 1's `propose`, `accept` and `unlock` carry the agreement. Five changes:

- **A proposal carries what was known about its place.** When its coordinates are the current point's, the object copies that point's `basis` and `times` into the proposal, and from there into the destination. A tap made on a point that was replaced a moment earlier becomes a proposal of that older place with no minutes, never the older place beside the newer minutes. The fields are filled by the object, not taken from the phone.
- **A pending proposal is what both screens show** until it is accepted or cleared. The search goes on underneath, so the current point is there when it is.
- **`withdraw { proposalId }`** is new: any member clears the pending proposal. The person who asked sees "Cancel", the other sees "Not here".
- **A travel mode change, or its sender leaving, clears a pending proposal.** The first because the place is no longer what was fair, the second because slice 1 let a proposal name a member who left, and left the question to this slice.
- **Once a place is agreed no suggestion is taken** (since 2026-12-28), until someone taps "Change". Without this a late tap left a question behind the agreement that no screen showed.

Once a place is agreed the screen shows no minutes. They would be the minutes at the moment of agreeing, and Waze and Google Maps show live ones.

## The link

`https://{host}/m/{CODE}#{KEY}`. `POST /api/sessions` answers `{ code, key }`; the key is 16 random bytes, base64url. The socket is `/api/sessions/{code}/ws?k={key}`. A wrong or missing key gets the same 404 as a session that does not exist, so a code can't be probed.

The key sits in the fragment, so browsers don't send it with page requests and WhatsApp's preview fetcher never sees it. Whoever holds the link is in, as the owner decided. The six characters are now only an address: there is no screen for typing a code, so nothing to rate limit there.

## The client

**What it renders.** `view(link, location)` in `src/view.ts` is a pure function from the connection's state and the phone's location state to one of a small set of screens. The components draw that and nothing else.

**The connection**, `src/session/link.ts`, is the only stateful part and takes its socket, timers, clock and randomness as arguments. It keeps slice 1's handshake promise:

- a browser context makes its token before it first speaks, and stores it under the session's code;
- on every `hello` it sends `resume` if it has ever been welcomed, or repeats the `join` or `rejoin` that was never answered;
- after a drop it retries at 0.5, 1, 2, 4 and then every 8 s with jitter, and at once when the page becomes visible or the network returns;
- it sends `ping` every 20 s and treats 10 s without any message as a dead socket. The object answers `pong` through the platform's automatic response, which does not wake it;
- it replaces what it shows with each snapshot and never merges;
- it stops for good only on `left`, `expired`, a session that does not exist, or its member having left (`unknown-token`).

The upgrade's 404 is invisible to a browser (a failed WebSocket has no status), so `GET /api/sessions/{code}?k={key}` answers 204 or 404, and the client asks it after a first connection that failed.

**A name that is already in the session** turns "Join" into "Rejoin as Dana". That is the whole of rejoin on screen.

**The travel mode** is picked on the join screen and can be changed on the person's own row. Everyone's mode shows beside their name.

**Location** is asked for after the person taps Join, never on load. A position is sent when it moved 10 m, or after 30 s. If location is refused, the screen says how to turn it on and the person stays in the session. A position less exact than 1 km (a first fix, or an iPhone with Precise Location off) is shown as "approximate location", because the minutes are only as good as it is.

**The map** fits everyone and the point above the sheet until the person moves it, and a button brings that back. People are coloured discs with their initial, and the point is a white target, as in the live app. Motion respects `prefers-reduced-motion`.

## The basemap

| | |
| --- | --- |
| Tiles | OpenFreeMap's public server, OpenMapTiles schema |
| Style | Ours, `src/map/style.ts`, dark, English labels first (`name:en`, then a `name` written in Latin letters, and otherwise none, since 2026-12-28: `name:latin` is Hebrew spelled out by a machine, without its vowels). Labels are drawn with the phone's own font, so no font files are fetched |
| Licence | Data © OpenStreetMap contributors (ODbL), schema © OpenMapTiles (CC BY). Both are credited on the map |
| Cost | None. No key and no published request limit |
| Risk | Donation-funded, no uptime promise, "may discontinue it at any time without notice" (its terms, read 2026-12-26) |

The approved plan's target is a self-hosted file on Cloudflare R2, and this does not change it. That needs an account that does not exist yet. The style is written against the OpenMapTiles schema, which Planetiler also produces from the same OpenStreetMap extract the routing data is built from, so moving is one address in `src/map/basemap.ts`.

Tile requests show OpenFreeMap (and Cloudflare in front of it) which part of the map a phone is looking at, with its IP address. The page sends no referrer, so the session is not in them. The privacy policy has to say this before anything is public, or the self-hosted file has to come first.

## How it is checked

- `apps/session/test/core/meeting.test.ts`: when a search is wanted, when an answer is dropped, and property tests of the geometry (the middle is equidistant from both, order does not matter, the antimeridian and the poles hold).
- `apps/session/test/core/session.model.test.ts` gains `answer` and `withdraw`: a locked place never moves; a proposal's minutes belong to its own place; a point is never shown for fewer than two placed members; no key or token reaches a phone.
- `apps/session/test/workers/`: the point through the real object with the service faked at `fetch`: found, service down with and without a point in hand, outside the area, moved while asking, and the link's key.
- `apps/meet/src/**/*.test.ts`: the connection on a hand-stepped clock against **the real reducer** as its server, so client and server cannot drift apart: a drop at every step of the handshake, a lost `welcome`, a dead socket, a reload. The screens as a table.
- `apps/meet/e2e/`: two Chromium contexts, Tel Aviv and Haifa, through `wrangler dev`: create, open the link, join, see each other, get the point, agree, reload and still be there, lose the network and come back. The map's tiles are a small fixture, because the terms of the tile server bar automated collection and a test should not depend on it. Everything on screen is found by its accessible name.

What these cannot show: real phones, WhatsApp's browser, the real tile server under this style, real travel times until the service's pull request is ready, and Cloudflare's network.

## Dependencies this slice adds

`apps/meet`, pinned. Runtime: `react`, `react-dom`, `maplibre-gl` (all three named in the approved plan). Development: `vite`, `vitest`, `typescript`, `prettier`, `@playwright/test`, `@types/react`, `@types/react-dom`, `@types/node`, `@types/geojson`, and `@maplibre/geojson-vt` with `@maplibre/vt-pbf` (both already inside MapLibre), which draw the test's basemap. `apps/session` gains `wrangler`, which runs the Worker locally.

## Defaults

| Default | Value | Why this one |
| --- | --- | --- |
| Folder | `apps/meet` | |
| Mode when joining | Driving | Slice 1's default |
| Asking again after someone moves | 10% of the distance apart, 50 to 300 m | See "When it asks" |
| Trying the service again after a failure | 30 s | |
| Giving up on one request | 5 s | The contract's suggestion |
| Position sent | On 10 m, or every 30 s | "Last seen" stays true, and the stand-in gets replaced |
| Directions | Waze for driving, Google Maps for cycling and walking | Waze routes cars only |
| "Approximate location" | Less exact than 1 km | |
| Tile source | OpenFreeMap | See "The basemap" |
| Font | The phone's own | San Francisco on an iPhone, nothing to load |

## Running it

`npm run build` in `apps/meet`, then `npm run dev` in `apps/session`, serves the whole app at `http://localhost:8787`. With `FAIR_POINT_URL` and `FAIR_POINT_TOKEN` in `apps/session/.dev.vars` (never committed) it asks that service; without them it shows the stand-in. No Cloudflare account is needed.

## Before it works on two real phones

These are the owner's: a Cloudflare account and the first deploy, and a host for the fair point service. Until the second exists the point is the labelled stand-in. Due before that deploy, and not here: lingering sockets at the connection cap, the privacy policy for the new stack.

## Acceptance

- Every check above passes in CI and in the gate.
- In the end-to-end run, both phones show the same point, and it is the one the service answered.
- With no service configured, the same run shows the stand-in with its label and no minutes.
- `apps/web` is unchanged.

## Challenges (design-skeptic, 2026-12-26)

Written against the first version of this document. The text above already includes what they changed.

1. **A brief outage swaps a fair point for an unfair one, and people can lock it.** As first written, any failed re-ask replaced a held travel-time point with the stand-in, and a "Meet here" in that window fixed it for good.
   - Resolution: changed. A failed question keeps the travel-time point held for the same people and modes. The stand-in appears only when there has never been one. Agreeing on a stand-in is allowed, and its label stays through the question and the agreement. Checked in `meeting.test.ts`.
2. **"Meet here" isn't tied to the answer on the screen.** A new answer could be applied just before a tap made on the old one arrived, which put the old place beside the new minutes.
   - Resolution: changed. The object copies the point's basis and times into the proposal only when the coordinates are the same. The model test holds it as an invariant.
3. **The minutes go on showing after they stop being true**, once a place is agreed or a mode changes under a pending question.
   - Resolution: changed. No minutes once a place is agreed. A mode change clears a pending proposal.
4. **The point depends on a travel mode nobody is asked about.** Two people on foot would have got a point that is fair for two cars.
   - Resolution: changed. The mode is on the join screen and on the person's own row, and minutes always carry it.
5. **A rough location is treated as an exact one.**
   - Resolution: changed. Less exact than 1 km says "approximate location". The search itself does not use the accuracy.
