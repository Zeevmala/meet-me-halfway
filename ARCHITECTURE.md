# Architecture

**Meet Me Halfway** is a zero-backend PWA. Every participant's browser runs the
same pipeline: read locations, compute a midpoint, find venues near it, and
route everyone to the meeting point. There is no server to coordinate them.

This document describes how that pipeline is structured and why.

---

## The two layers

```
apps/web/src/core/dag/            framework- and domain-agnostic execution core
apps/web/src/features/live-midpoint/graph/    this app's graph, built on it
```

`core/dag` knows nothing about maps, participants or React. It provides a
`Result` type, a transport error taxonomy, a circuit breaker, and one resource
combinator. `features/live-midpoint/graph` declares the actual nodes, their
edges, and the policies that govern them.

---

## Sources and nodes

The distinction that shapes everything else: **event streams are inputs to the
graph, not nodes in it.**

```
SOURCES (adapters — push into the runtime)   NODES (pure or policy-governed)

  useAuth ───────── uid ─┐
  useLiveSession ────────┼──► liveness ──► slots ──┬──► midpoint ──► meeting ──┬──► venues ─┐
  useLiveGeolocation ────┤   (clock)      (SoA,    │    (centroid)   (by time) │            │
  ui.selectedVenueId ────┤                 stable) │                           └──► destination
  ui.travelProfile ──────┤                         │                        │
  ui.ownName ────────────┴──► presence             └──► phase               │
                             (RTDB write)                                   ▼
                                                              routes ──► frame
```

`useLiveGeolocation`, `useLiveSession`, `useAuth` and `useNetworkStatus` are
unchanged adapters. They own subscriptions and lifecycles; the graph derives
from what they emit and never writes back.

Edges are declared in `graph/edges.ts` and executed in topological order by
`graph/runtime.ts`. The declaration is load-bearing, not documentation: the
runtime walks `TOPO_ORDER`, and `assertAcyclic` runs at module load.

### Why the cycle check earns its place

There is no cycle today. There is one waiting. Re-centring venue search on the
selected venue, or balancing the meeting point from the durations of the routes
drawn to it — both natural next steps — close `meeting → venues → destination →
routes → meeting`. Either would ship as a hang discovered on somebody's phone.
With the edges declared, it is a failing test that names both nodes.

The `meeting` node balances by travel time without closing it, because it does
not read routes: it asks a matrix about candidate points derived from positions
alone (below).

---

## Node contracts

| Node | Kind | Input | Output | On failure |
|---|---|---|---|---|
| `liveness` | pure | participants, server clock | `stale[]` + `departed[]` + `nextFlipAtMs` | — |
| `slots` | pure | sources, `liveness` | `SlotVector` | — |
| `presence` | effectful | session + own position, and on the creator's device the `meeting` point | RTDB write | report failed |
| `midpoint` | pure | `slots` | `LatLng \| null` | — |
| `meeting` | a read of the stored destination when there is one; else effectful on the creator's device, a read of `participants/0` elsewhere | the stored destination (a source), counted `slots`, `midpoint`, profile | the meeting point and its `meetingBasis`: `stored`, `time`, `distance`, or `held` | fall back to `midpoint`, then to the last point shown |
| `phase` | pure | status, `slots`, `liveness` | `SessionPhase` | — |
| `venues` | effectful | `meeting` | raw `PlaceResult[]` | degrade to empty |
| `destination` | pure | `meeting`, `venues`, selection | `LatLng \| null` | — |
| `routes` | effectful | counted `slots`, `destination`, profile | `RouteSet`: slot-keyed routes, tagged with the destination and profile they answer | degrade to last-good |
| `frame` | pure | all of the above | `GraphSnapshot` | — |

### A meeting point that holds

The meeting point used to be a function of the positions in the database and
nothing else. Positions are deleted the moment their connection drops
(`onDisconnect`, which the privacy policy promises), and a phone closes a
page's socket seconds after the page leaves the screen. So the other person
replying in WhatsApp, locking their phone or tapping Navigate — which opens
another app — deleted the meeting point, the routes and the card on this
device, and the page said "Waiting for others to join". It reads as a crash.

`meeting` now resolves the point in this order, and `meetingBasis` in the
snapshot says which one is on screen:

| Basis | Source | Agreed between devices because |
|---|---|---|
| `stored` | `sessions/{code}/destination`, a graph source (`storedDestination`) | it is in the database |
| `time` | the creator's matrix answer, published in `participants/0` | it is in the database |
| `distance` | the centroid of everyone counted | it is a pure function of the database |
| `held` | the last point this device showed | nobody else is present to disagree — see below |

**Stored.** The first Navigate tap writes the destination that device shows
(`LiveMidpointPage` → `useLiveSession.setDestination` →
`lib/destination-rtdb.ts`), because setting off is what stops people
reporting. It is the session's, not a participant's, so no disconnect removes
it; a reload into an empty session still finds it. While one is stored the
matrix is not asked, and neither is Places: a venue pick is per device, and
one made over a stored point routed that phone somewhere the others were not
going. Recalculate clears it. A write or clear is refused while
`.info/connected` is false — RTDB would otherwise queue it and send it when
the socket returned, over whatever the session had agreed in the meantime. The write is a user's tap, not a
derivation, so it is not a `ResourcePolicy` — like `presence.remove`, it lives
in the session adapter and returns a `Result`. A refused listener or write
leaves the session as it was before the field existed and reports to Sentry.

**Held.** With nothing stored and fewer than two people counted, the runtime
keeps the last point it showed rather than dropping to `null`. That is local
history, which a value every device must agree on may not be built from — and
it is not such a value: it is read only by a device that is alone, and the
moment a second person reports, both are back on the centroid of the same
records. It is deliberately not fed by last-known positions of people who
left: those would enter a centroid two present devices compute, and a device
that joined later would not have them.

**Away.** `useLiveSession` remembers who it has seen publish (slot and name,
never position) and reports those missing from the snapshot as `away`. They
keep a row in the card and a greyed pill. Slot claims are not used for this:
they are never released, so every tab that ever reloaded under a new
anonymous id would stand there as another person, away for good, on every
device. Remembering sightings narrows that and does not close it: a device
that saw such a tab publish at its old slot lists the old slot as away, and
the same person as present at the new one, until it reloads. Nothing in a
record says two uids are one person.

**What a held or stored point costs.** Alone used to mean no meeting point,
so no input to `routes` or `venues` and no request. Now the input persists,
and both policies refreshed on age: a tab left open after everyone had gone
paid for a Directions request a minute and a Places search every five, for
as long as it stayed open (measured in review: 52 and 12 in an hour, against
none). Neither refreshes on age while fewer than two people are counted;
moving still does. A peer who drops and returns costs three Directions
requests where it cost none — one for own route alone, two on the return.

The card renders whenever there is a meeting point and an own position, not
only while `phase` is connected.

### The meeting point balanced by travel time — built, and switched off

> **Off in production** (`VITE_BALANCED_MEETING`, on in the e2e build) for one
> more release: the rules that accept the two new fields deploy first.

**One point per session.** The creator's device works it out and publishes it
inside the record it already writes, `participants/0`, as `mlat`/`mlng`.
Everyone else reads it there and never asks the matrix. That reuses everything
the position already has — holders-only read, holder-only write, removal on
disconnect, the one listener — and costs one matrix request per session where
one per device would have been five. With no creator, or nothing published,
every device falls back to the same centroid; the creator's travel mode
decides the point.

It was first built to run on every device, and review measured two phones
4 km apart on identical positions: the answer depends on the device's travel
mode, on the positions it last asked about and on the point it already shows.

`meeting` closes it with one Mapbox Matrix request: from everyone counted, to
about a dozen candidate points — the centroid, and points on the way from it to
each person (`lib/fair-meeting.ts`). It takes the candidate whose **longest trip
is shortest**, the minimax point over travel time, with the mean trip breaking
ties. Minimising the gap between arrivals would be the wrong objective: a point
an hour beyond everyone has a gap of zero.

- **The answer is on a road.** Mapbox snaps each candidate to the network and
  the snapped point is what is published. The centroid was often a field.
- **It holds still.** The point now shown is asked about again as the
  incumbent, and a new one must beat it by a minute and 5%. Admission is
  relative — a fifth of somebody's distance to the centroid, never under 1 km —
  so people driving towards the point do not move it, or pay for the question.
  It is refreshed on age only every ten minutes: the matrix uses typical
  speeds, so the same question has the same answer.
- **It moves once, and together.** The last answer stands through a change of
  roster or travel mode until the matrix answers again, so nobody sees the
  centroid in between and the joiners, who hear of a new point one write
  later, are never on a different one for longer than that write. The
  centroid is the fallback only when there is no answer at all: at first,
  when the matrix cannot answer, or when the creator cannot publish (no fix,
  location denied) — a point it could not write was one nobody else had.
  `meetingBasis` says which is on screen. On the creator the answer lands
  inside the routes' debounce, so they are fetched once; a joiner learns of
  the point about six seconds after joining, and has fetched routes to the
  centroid by then — one extra set per joiner, for one matrix request per
  session instead of one per device.
- **Cost:** people × candidates elements per request — 24 for two people, 60
  for five — and one request per roster or travel-mode change plus the rare
  re-balance.

What it is not: a search. The candidates are sampled along straight lines, so
a fair point far off them (around a bay, across a single bridge) is found only
as well as snapping allows, and a point snapped onto a motorway is fair and
useless — picking a venue is the remedy. Ranking the venues themselves by this
matrix is the natural next step.

### Liveness holds one timer, not an interval

Staleness is `now - lastSeen >= 30s` — a predicate over a clock, exactly like
the breaker's cooldown. `liveness` returns the earliest instant at which some
participant's staleness flips, and the runtime arms a single wake for it.

This replaces a 10s `setInterval` that ran for the life of the session. The
argument is the one made for the breaker below and applies verbatim: mobile
browsers throttle `setInterval` to minutes and freeze it under bfcache, so a
tab resumed after ten minutes reported staleness from before it was
backgrounded. Recomputing from the clock has no such window.

The boundary is inclusive (`>=`) deliberately. With a strict `>`, a
participant was still fresh at the instant the wake fired, the node re-derived
the same target, and the wake re-armed at zero delay — the same livelock the
breaker had at its half-open boundary.

A second threshold rides on the same wake: at `now - lastSeen >= 120s` a
participant has **departed**. They are still drawn, dimmed as stale, but
`slots.counted` leaves them out, and the midpoint, the routes and the
`connected` phase are computed from `counted` alone. Before, a peer whose tab
froze in the background kept pulling the midpoint towards where they were
last seen for as long as their node stayed in the database.

`lastSeen` is the server's timestamp, so `now` is the server's clock:
`ports.now()` plus the `serverTimeOffsetMs` source (`.info/serverTimeOffset`).
Against the device clock alone, a phone running minutes slow saw a fresh peer
as stale, and one running fast saw a departed peer as live.

### The slot is a server-arbitrated resource

A slot is claimed by writing `sessions/{code}/slots/{i}` under a write-once
rule, so the *database* decides who holds it. Exactly five such keys are
declared; anything else has no `.write` rule anywhere up the tree. That makes
the participant cap a property of the schema rather than a check a client can
skip, and it removes the client-side registry entirely — the three historical
slot bugs below become unrepresentable rather than defended against.

Write-once is also the concurrency control: two clients racing for one index
are serialised by the server and the loser gets `permission_denied`, so the
claim loop needs no transaction, only a retry on the next free index.

Claims are not released on disconnect. `onDisconnect` clears
`participants/{slot}`; the claim stays, so a reconnect returns to the same slot
and the same colour. A session that churns five distinct uids is therefore full
permanently — unchanged from the write-once `participantUids` it replaces.

`slots` is a **structure of arrays** indexed by `ParticipantIndex`, length
`MAX_PARTICIPANTS`, with `null` for a vacant slot. Routes, accuracy circles,
marker colours and Mapbox layer ids all key off the same `i`. They previously
did not, which is covered under *Slot identity* below.

---

## Resilience

Every effectful node is one `createResource` instance. The policy record
(`graph/policies.ts`) is the whole configuration surface:

| | debounce | maxWait | admit | timeout | retry | breaker | TTL | degrade |
|---|---|---|---|---|---|---|---|---|
| `venues` | 5 s | 15 s | 100 m | 8 s | 2 | 4 fails / 30 s | 5 min | empty |
| `routes` | 3 s | 9 s | 200 m | 10 s | 2 | 5 fails / 60 s | 60 s | last-good |
| `presence` | 3 s | 3 s | 10 m | 10 s | 3 | 5 fails / 60 s | — | report failed |

`presence` is a **write**, and still one `createResource`: everything the
combinator provides is what the hand-rolled throttle in `useLiveSession` was
approximating. Its TTL is 0 because a write has no value to serve — there is
nothing to degrade *to*, so a failure is reported and the UI can say so.

A `Retry-After` on a 429 now floors the retry delay, and one too long to sleep
through inside a dispatch (> `retryBaseMs × 8`) becomes the breaker's cooldown
instead: the retry loop owns seconds, the breaker owns the long tail. The
header was previously parsed into the error and read by nobody.

Every attempt runs under its own `AbortController`, chained to the dispatch
signal, so a deadline cancels the request rather than merely stopping waiting
for it. It did not, and the retry went out alongside the request it replaced.

### One bulkhead across all nodes

`core/dag/semaphore.ts` caps total in-flight I/O at 4, applied at the
composition root rather than inside a policy. A breaker is reactive — it only
closes the tap after failures are paid for — and nothing bounded simultaneity:
a route dispatch fans out per occupied slot, against a six-per-host HTTP/1.1
cap the RTDB socket and map tiles also draw on.

### Two predicates, deliberately separate

- **`admits`** is metric and stateful. It compares the new input against the
  last input *actually dispatched*, so its baseline advances with every
  accepted call.
- **`identity`** is pure and depends only on the current input. It exists
  solely to collapse concurrent duplicate requests.

Quantising coordinates into grid cells is fine for `identity` — a collision
merely skips a duplicate. It must never gate admission. A stationary user
whose GPS noise straddles a cell boundary would flip cells at roughly 1 Hz and
pay for one API call per second, indefinitely. A displacement predicate
structurally cannot do that.

### The breaker holds no timer

`core/dag/breaker.ts` compares `openedAt + cooldown` against an injected
clock. Transitions are `closed → open → halfOpen → closed`, with the cooldown
doubling on each failed probe up to a ceiling.

Two reasons it is lazy rather than scheduled. A timer-driven probe reproduces
the exact bug it replaces — the old code doubled a backoff on HTTP 429 but the
movement guard returned before the timer was re-armed, so a stationary user
never recovered. And backgrounded mobile browsers throttle `setTimeout` to
minutes and freeze it entirely under bfcache, silently turning a 60-second
window into an indefinite one. A timestamp comparison is immune to both.

Admission is breaker-aware, so an elapsed cooldown is itself a reason to
dispatch; one backstop wake covers the case where inputs stop arriving.

### Degradation, not rollback

Nothing on the derived layer is compensable — it is all reads and pure
compute. So there is no rollback matrix, only a degradation policy per node.
The one genuinely compensable write path, the RTDB participant entry, already
has `onDisconnect` plus explicit `cleanup` in `useLiveSession`.

A degraded node keeps serving its last good value **only while younger than
its TTL**. Past that the value is dropped rather than served. A stale route is
a confident lie; falling back to nothing lets `MidpointCard` show an honest
straight-line distance instead.

Routes have a second condition: they are published only while they answer the
current destination and profile (`routesAnswer`, within the same 200 m that
decides a refetch), and only for slots still counted. The resource keeps its
last value through any change of input, so a venue picked, or the last peer
leaving, used to leave the previous routes drawn and listed — in the second
case indefinitely, since with no destination nothing would ever refetch.

---

## Atomic state

`graph/runtime.ts` exposes one frozen `GraphSnapshot`, consumed through
`useSyncExternalStore`. That contract requires `getSnapshot` to return a
referentially identical value when nothing changed, so:

- The snapshot is computed on **write**, never on read.
- `SlotVector` is compared element-wise, because RTDB hands over a fresh
  participants array on every heartbeat. Without that, each heartbeat would
  allocate a new vector and invalidate the whole graph.
- `setSources` takes a **patch object** rather than per-key setters, so a
  handler changing two sources produces one tick and one render.

The runtime is created **per mount**. A module singleton would survive
StrictMode's unmount/remount and hand the second mount the first's epoch
counters, breaker state and in-flight aborts; under Vitest it would bleed
state across files. `useGraphRuntime` detects the simulated teardown and
stands up a replacement, so `npm run dev` behaves like production.

`selectedVenueId` and `travelProfile` live in the runtime, not React state.
Mirroring them would create two sources of truth and the venue list would
highlight a venue the graph had already stopped routing to.

---

## Defects this structure fixed

All were verified in the code before being fixed, and all have regression
tests.

| Defect | Where it lived |
|---|---|
| **Slot identity.** Indices were a dense rank over a mutating set, recomputed per snapshot. A departure renumbered everyone after the leaver; own index was ranked over `participantUids` while others were ranked over `participants`, so two participants could share a slot; and a clamp aliased surplus uids onto the last slot. First fixed by a client-side registry, then made structurally impossible by moving the claim into the database. | `useLiveSession.assignIndex` |
| **Unenforced participant cap.** `MAX_PARTICIPANTS` was a client-side `if` in `joinSession` and nothing more, so any modified client could register unbounded `participantUids`. Honest clients dropped the surplus, which made it a session-integrity problem rather than an availability one — but the limit was not a limit. | rules + `useLiveSession` |
| **Route/colour misalignment.** `LiveMap` resolved accuracy circles by participant index but routes by array position, while painting both into slot `i`'s colour. For *any* joiner the two disagreed, so every route rendered under the wrong participant. `MidpointCard` consumed the same array correctly-by-position, so neither could be fixed alone. | `LiveMap` + `useDirections` |
| **Sticky rate limit.** A 429 doubled the debounce delay, but the movement guard returned before the timer was re-armed. With nobody moving, the failure was permanent. | `useDirections` |
| **Partial-failure wipeout.** `Promise.all` meant one participant's 429 discarded every route, and the state was never updated — leaving stale routes on screen with no indication. | `useDirections` |
| **Debounce starvation.** Both fetch hooks reset their timer on every dependency change, and dependencies changed at GPS rate. While a user walked, the first fetch could be starved indefinitely. | both hooks |
| **Loading flicker.** The success path checked the signal captured for that call, but `catch`/`finally` read whichever controller was current, so an abandoned request cleared `loading` under its replacement. | `useVenueSearch` |
| **Pinned stale selection.** Reconciliation only ran when the venue list was non-empty, so a search returning nothing left a deleted venue pinned as the destination. | `LiveMidpointPage` |
| **Unreachable 429.** `searchNearbyVenues` threw `RATE_LIMITED` and caught it in its own catch block two lines later, returning `[]`. Callers could not tell a rate limit from "no venues here". | `places-api` |
| **Three failure conventions.** Throw, return-empty, and set-a-state-code, in one codebase — plus two magic error strings no consumer read. | throughout |
| **Half-open livelock.** `retryAtMs()` returned `openedAt + openMs` whenever the breaker was not closed — while half-open, an instant already in the past. Admission read it as "cooldown over", `allow()` refused the call, and the backstop wake re-armed at `max(0, past − now)` = 0: an unbounded `setTimeout(…, 0)` chain for the whole life of the probe, on exactly the degraded network that opened the breaker. | `core/dag/breaker` |
| **Denial as a network failure.** A security-rules refusal of the presence write (a session past its 24 hours, say) was classified `NETWORK`: retried three times per write and counted towards opening the breaker on a healthy database. It is `DENIED` now, and neither. | `presence-rtdb` + `core/dag/errors` |
| **Discarded `Retry-After`.** Parsed into `RATE_LIMITED` and read by nobody, so a 429 saying 30 s was retried at 1 s and 2 s and counted twice against the breaker — the same class as the magic strings above. | `core/dag/errors` |
| **Uncancelled timeout.** The per-attempt deadline resolved `TIMEOUT` without aborting, so the retry went out beside the request it replaced: up to `retryAttempts × slots` sockets against a six-per-host cap. | `core/dag/resource` |
| **Stability discarded at the render boundary.** The graph returned stable `slots` and `routes`; the page rebuilt four projections with `.map()` in the render body and `LiveMap` was not memoised, so every GPS fix re-ran `setData` on five route sources — thousands of coordinate pairs per second for geometry that had not changed. | `LiveMidpointPage` + `LiveMap` |
| **Positional fit guard.** `fitBounds` jitter suppression compared a vector mixing participants, midpoint and venue by array index, so a joiner arriving as a venue was deselected made it measure a participant against a venue. Same aliasing class as slot identity. | `LiveMap` |
| **Unhandled join rejection.** `createSession`/`joinSession` threw into an effect with no `.catch()`; every failure raised an unhandled rejection on top of the Sentry event already recorded, and an unmount mid-join left a retry loop running against a dead component. | `useLiveSession` + page |
| **`setPhase` inside a `setParticipants` updater.** React requires updaters to be pure and StrictMode double-invokes them. `phase` was `useState` written from six sites despite being a total function of status, roster and liveness. | `useLiveSession` |
| **Polled staleness.** A 10 s `setInterval` drove a clock predicate, so a backgrounded tab reported staleness from before it was suspended — the failure mode the breaker is explicitly designed against, reproduced one module over. | `useLiveSession` |
| **Config read in eight places.** `ports.ts` claimed to have ended this; the Places key was still read in three modules, so the flag rendering the venue list and the client calling the API were separate reads that could disagree. `validateEnv` checked five of six required variables, omitting the one whose absence silently disables App Check. | throughout |

---

## Performance

`N` = participants (≤ 5), `V` = venues (≤ 20), `C` = coordinates per route.

| Unit | Time | Space |
|---|---|---|
| graph compile (once) | O(K + E) | O(K + E) |
| scheduler per tick | O(K + E) → constant at K=6, E=11 | O(K) |
| `slots` | O(N) | O(N) |
| `midpoint` | O(N) | O(1) |
| `venues` rank | O(V log V) | O(V) |
| `destination` | O(V) | O(1) |
| `routes` | O(N) requests | **O(N·C)** |
| `frame` | O(N + V) | O(N + V) |

**The binding constraint is route geometry, not compute.** The entire
per-tick arithmetic budget is roughly one `atan2` per participant. Route
geometry is four orders of magnitude larger, and it is uploaded to the Mapbox
worker, not just held.

Two changes act on that, and they compound. Directions now request
`overview=simplified` rather than `full`, cutting roughly 90% of the
1,500–4,000 coordinate pairs a long urban route returns — the difference is not
visible at the zoom `fitBounds` settles on (`maxZoom: 16`, inside the padding
the overlays leave) for a 4 px line. And the page's projections are memoised on the
graph's stable arrays, so `setData` fires when geometry changes rather than on
every GPS fix.

This is why "vectorized execution" here means a structure-of-arrays fold and
not typed arrays or SIMD: at N ≤ 5 a `Float64Array` costs more in allocation
than the arithmetic it saves. The measurable win is in what the graph *avoids
fetching*, not in how it multiplies.

**Scale limits.** `MAX_PARTICIPANTS = 5` is enforced by the database: five
write-once keys under `sessions/{code}/slots`, and nothing else may be created
there. Mapbox at 5 participants × 1 request / 3 s is
~100 req/min against a 300/min free tier; the semaphore caps simultaneity at 4,
which is the browser's per-host budget rather than the API's.

**Heartbeat.** `presence` is offered on every tick, but a tick needs an event,
and a participant standing still produces none: with GPS quiet and nobody
moving, the only writes were the ones peers' liveness wakes happened to
trigger, at the instant a peer had already turned stale — and a participant
alone in the session, waiting, wrote once and was never asked again. The
runtime now arms a `PRESENCE_HEARTBEAT_MS` (10 s) wake while it is publishing,
and cancels it when it stops, so a stationary participant stays fresh for
everyone else — which the 2-minute departure threshold depends on.

---

## Testing

`core/dag` and `graph` take their I/O through injected ports (`graph/ports.ts`),
including `now`, `schedule` and `cancel`. Tests drive a virtual clock and pass
fake fetchers — no fake timers, no global mocks, no module mocking.

Since the composition root landed, that extends to the React tree:
`LiveMidpointPage.test.tsx` passes ports through `ServicesProvider` instead of
`vi.mock`-ing `graph/ports`, and `firebase-factory.test.ts` carries the
persistence-chain and App Check coverage without resetting the module registry
between cases — which the previous suite needed, because construction happened
in module state on first import.

```bash
cd apps/web
npm test                              # 410 tests
npx eslint src/ --max-warnings=0      # exhaustive-deps and the RTL rule are CI-fatal
npm run tsc
```
