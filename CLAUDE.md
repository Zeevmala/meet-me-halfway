# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

**Meet Me Halfway** — a client-side PWA that computes a live midpoint between up to 5 participants and shows driving routes to the meeting point. Zero backend. Fully static, deployable to Firebase Hosting / Vercel / Netlify.

## The rebuild (`apps/session`, `apps/meet` and `apps/fair-point`)

The app is being rebuilt around a server that owns each session (`docs/brain/DECISIONS.md`, 2026-12-22). `apps/web` below is the live app and stays as it is until cutover. The rebuild's first slice is `apps/session`: the session reducer, its wire protocol and the Cloudflare Durable Object that runs it. Its design is `docs/designs/2026-12-23-rebuild-session-object.md`, its commands and layout are in `apps/session/README.md`, and nothing in it is deployed. The second slice is the client, `apps/meet` (`docs/designs/2026-12-26-two-person-midpoint.md`, `apps/meet/README.md`): it draws the snapshot the session sends and decides no shared state, and it reads the wire protocol from `apps/session/src/core`. The slice's midpoint search is `apps/fair-point`: a stateless Python service that finds the travel-time-fair point with OSRM, and the build of its Israel routing data. Its design is `docs/designs/2026-12-26-fair-point-service.md`, its commands and HTTP format are in `apps/fair-point/README.md`, and nothing in it is deployed either. Everything from "Dev Commands" to "Environment Variables" in this file describes `apps/web` only.

## Dev Commands

All commands run from `apps/web/`:

```bash
cd apps/web
npm install
npm run dev              # Vite dev server at localhost:5173
npm run build            # Production build → dist/
npm run tsc              # TypeScript check (strict, noUnusedLocals/Parameters)
npm test                 # vitest run (all tests)
npm run test:coverage    # vitest with coverage
npx vitest run src/features/live-midpoint/lib/geo-math.test.ts   # single test file
npx vitest run -t "midpoint"                                      # tests matching name pattern
npm run build:e2e        # the e2e bundle: --mode e2e, reads .env.e2e (fake keys + RTDB emulator host)
# e2e — from the repo root, under the RTDB emulator (needs Java):
npx -y firebase-tools@15.29.0 emulators:exec --only database --project demo-meet-me-halfway "npm --prefix apps/web run test:e2e"
```

**CI pipeline** (`.github/workflows/web.yml`): `lint` (npm audit → eslint → prettier check), `typecheck` and `rules` run in parallel; `test` (vitest) follows `lint` and `typecheck`; `build` and `e2e` follow all four, **in parallel**; `lighthouse` follows `build`; `deploy` (main only) follows everything. All must pass. `e2e` deliberately does not depend on `build`: it builds its own `--mode e2e` dist from `apps/web/.env.e2e` and never consumes the `web-dist` artifact, so that edge carries no data — it would only inherit `build`'s Dependabot skip (secrets are withheld from Dependabot PRs), and dependency bumps would again merge with no e2e and no `vite build`, as they did until `#83`. ESLint runs with `--max-warnings=0`, so `react-hooks/exhaustive-deps` and the custom `no-restricted-syntax` rules (logical properties in inline styles for RTL; every `lazy()` import wrapped in `pendingWhileReloading`) — all `warn` — fail CI.

**E2E runs the real client against the real rules, under production's headers.** `vite preview` serves the `**` header rule read from `firebase.json` (CSP included), adding only the emulator's origin to `connect-src` in e2e mode; Playwright's global setup loads `infra/database.rules.json` into the emulator; Firebase Auth is answered with unsigned tokens the emulator accepts (`e2e/helpers/mock-firebase.ts`). `e2e/live-session.spec.ts` is the two-device spec: create, join, meet — the creator a 390×844 phone, the joiner a wide screen, so both layouts are framed in one run — then assert no CSP violations, Mapbox's stylesheet applied, every marker in sight (its whole box inside the map and clear of `.live-topbar` and `.live-sheet`) and the midpoint marker halfway between the participants. A centre inside the map is not enough: the clipped markers of the old phone layout all had one. It runs on Chromium only (WebGL in headless Firefox on the runner is unverified). Before this, e2e was mocked HTTP under no CSP and asserted only that `.live-page` rendered — which the error boundary's fallback also satisfies.

**Stop hook** (`.claude/hooks/verify-on-stop.mjs`, registered in `.claude/settings.json`). Before a Claude Code turn may end, the hook diffs against the merge-base with `origin/main` — committed, staged, unstaged, deleted and untracked files alike, so committing does not hide code from it — and if anything under `apps/web/` other than Markdown changed, runs CI's two `tsc` projects, `eslint`, `prettier --check` and `vitest` (`related` while only `src/` changed, else the full suite). Rules tests stay with CI's `rules` job; they need Java. A failure blocks the stop with the tool's output tail. It also scans the change set for what turns a suite green without testing anything — `.skip`/`.only`/`.todo`, `@ts-ignore`/`@ts-expect-error`/`@ts-nocheck`, `eslint-disable`, `as any`, a test file losing `expect(` calls, a deleted test file — and blocks once per change set with `file:line`; an intentional hit is explained to the user and the stop repeated. A loosened assertion (`toBe` → `toBeTruthy`) gets past the scan. Results are cached by content digest in `.claude/.verify-cache.json`, so an unchanged change set is not re-verified. Stopping again on an unchanged failing set is allowed with a warning shown to the user: a failure that is red on `main` too must not trap the session, but it is never reported as done in silence. The hook produces its evidence instead of trusting a stamp the agent wrote, yet it is a fast pre-push loop, not a boundary — its cache is writable — and CI remains the gate. Its own tests: `node --test .claude/hooks/verify-on-stop.test.mjs`.

**Session-start hook** (`.claude/hooks/session-start.sh`). In a Claude Code cloud session it installs `apps/web`'s dependencies before the first turn, so the Stop hook's checks have something to run — on a fresh container all of them failed for want of `node_modules`. It runs `npm install --no-save` (the lockfile is read, never rewritten: a modified `package-lock.json` is a change set the Stop hook would then verify), skips when `package.json`, the lockfile and the script itself are unchanged since the last successful install, and does nothing outside cloud sessions. The container's Node can be older than CI's 24; `npm ci` refuses the lockfile there. Its own tests run the real script against a throwaway project with a stub `npm`: `node --test .claude/hooks/session-start.test.mjs`.

**Commands and review agents.** `/verify` runs every CI job locally in CI's order — the Stop hook's fast half plus rules tests, the build and e2e under the emulator — and reports each as passed, failed or blocked; `/health` checks that a checkout can build and test. `.claude/agents/` holds two read-only reviewers for the defects that pass unit tests here: `contract-reviewer` (rules ↔ client schema, deploy window, privacy policy ↔ what leaves the device, CSP) and `graph-reviewer` (request storms, paid calls per session, reference stability, clocks, edges, slot indexing). Run the matching one before a pull request that touches their ground. Neither edits files.

## Architecture

- **Single-page React 19 app** — one route (`/`), one page component (`LiveMidpointPage`), no router
- **Vite 6** with manual chunks: react, firebase, mapbox, i18n
- **Composition root** — `lib/config.ts` is the only module reading `VITE_*` application config; `lib/services.ts` wires Firebase, the API clients and the graph ports once in `main.tsx` and passes them down via `ServicesProvider`. Nothing below that constructs a Firebase handle or reads a credential
- **Firebase Anonymous Auth** — `lib/firebase-factory.ts` builds auth with an explicit persistence fallback chain (IndexedDB → localStorage → in-memory) so strict-privacy browsers still sign in; `signInAnonymously()` on app init, UID as participant key. Failures classify to typed `AuthErrorCode` (network retried 3×, storage-blocked terminal). Tradeoff: under in-memory persistence a reload mints a new anonymous UID, consuming a fresh write-once slot claim
- **Firebase App Check** — reCAPTCHA Enterprise attestation (optional, graceful degradation). Primed at the composition root and exposed as `appCheckReady`, a promise that never rejects. **Anything that can open the RTDB connection awaits it first**: `getDatabase` does not connect, RTDB dials on its first read, write or subscription and attaches the token when it establishes the socket, so a subscription that beats the first token leaves that connection unattested for its lifetime. That race — not a misconfiguration — is what held attestation at 11% verified. `.info/*` paths are not such subscriptions: the SDK answers them from a local tree and opens nothing. The socket opens on the session handshake's first read or write, which awaits `appCheckReady`; `useNetworkStatus`'s `.info/connected` listener waits too, so that its grace period times the connection attempt rather than attestation. The wait is bounded by `APP_CHECK_TIMEOUT_MS` and then proceeds unattested, because degrading beats blocking the app on a blocked reCAPTCHA. The outcome (`token` / `timeout` / `error` / `no-appcheck`, plus token latency) is tagged on Sentry, since the console's verified/unverified split cannot tell those apart
- **Firebase Realtime Database** — peer-to-peer location sync, auth-enforced security rules in `infra/database.rules.json`. **WebSockets only** (`forceWebSockets()` in `createDatabase`). The SDK's other transport, JSONP long-polling, is script our `script-src` refuses, and the SDK starts every connection with it once a WebSocket of that browser has closed before it was proven healthy (`firebase:previous_websocket_failure` in localStorage — iOS sets it routinely, by closing a backgrounded page's sockets) or when localStorage throws. Long-polling upgrades only after it connects, so under the CSP it never upgraded and the flag never cleared: that browser stayed "offline" for good, its joins pending forever and its creator's links naming sessions that were never written. `e2e/live-session.spec.ts` opens its creator with the flag set; the `rtdb_ws_history` Sentry tag counts the devices that carry it
- **Mapbox GL JS 3.x** — dark-v11 basemap, pre-bundled via `optimizeDeps.include`. Its stylesheet is bundled (imported in `LiveMap.tsx`): the production CSP does not admit it from the CDN, and it must not need to. It arrives with the lazily loaded page chunk, after `live-midpoint.css`, so it wins every tie — `.mapboxgl-map { position: relative }` collapsed the full-bleed container until that rule went two classes deep. Data layers go beneath the style's first symbol layer, added in passes — accuracy circles (from z12), every route casing, every route — so labels stay readable over routes and one route's casing never cuts another where they converge. Right-to-left labels need no plugin since 3.33 — Mapbox lazily fetches a WebAssembly shaping module from api.mapbox.com, which `connect-src https://*.mapbox.com` and `script-src 'unsafe-eval'` admit; dropping either breaks Hebrew labels
- **Full-bleed map, measured overlays** — the map fills the page on every viewport; everything drawn over it lives in `.live-topbar` (badge, banners) or `.live-sheet` (every bottom card). `useOverlayInsets` measures both and `lib/camera-insets.ts` turns them into fit padding — each overlay charged to the edge whose padding hides least map (a phone's sheet pads the bottom, the docked desktop card its side, either direction) — clamped so a fit always keeps room. Fit padding used to be a constant sized for an older layout; on a phone it exceeded the map, and mapbox-gl drops such a fit (`warnOnce("Map cannot fit…")`), so no multi-point fit ever ran there. The sheet also lifts Mapbox's bottom corner controls (`--live-lift-left/right`): its terms require the wordmark and attribution to stay visible
- **Map controls and camera** — north stays up (rotation and pitch are off), so there is no compass, and there is no `GeolocateControl`: it ran a second geolocation and drew Mapbox's blue dot beside participant 2's blue marker. The one control on a touch screen is Show everyone (`components/fit-control.ts`), an inline SVG in `currentColor` — Mapbox's icons are dark backgrounds lightened with `filter: invert(1)`, which WebKit painted blank inside a `backdrop-filter` group. Zoom buttons appear only on `(hover: hover) and (pointer: fine)`. The camera follows until the user takes it: a gesture (`movestart` with an `originalEvent` — but not `resize`, which mapbox-gl's window-resize handler passes the same way) stops refits for movement; a membership change (someone joins or leaves, a venue is picked or cleared) or Show everyone hands it back. Camera moves honour `prefers-reduced-motion`
- **Sheet content** — the midpoint card leads with time: one row per person (you first) with the ETA in their colour and the distance beside it, a header with the destination, the arrival spread ("N min apart" — the midpoint is geographic, so halfway in distance is rarely halfway in time) and the travel-mode toggle, then Navigate as the main action. Inviting lives on the session code in the top bar (`.live-badge-share`, while a slot is free): the one control present in every phase with a code, where the bottom card's share button was lost twice to phase gaps. Stale people are tagged on their own row. Distances are wrapped in `<bdi>`: inside a Hebrew row the bidi algorithm laid "40.6 km" out as "km 40.6"
- **Mapbox Directions API** — client-side N-participant routing (all participants to midpoint/venue), 3s debounced. Driving is asked for as `driving-traffic`: the ETA leads the card, and the plain profile gave the same one at rush hour as at night
- **Mapbox Matrix API** — travel times from everyone to a dozen candidate meeting points, one request (`lib/matrix-api.ts`); plain `driving`/`walking`, because `driving-traffic` is capped at 10 coordinates. Billed per person × candidate. Requested only when `VITE_BALANCED_MEETING` is on, which production is not
- **Google Places API (New)** — venue search around midpoint (optional, disabled if `VITE_GOOGLE_PLACES_API_KEY` not set)
- **Midpoint** — the geographic centroid (Cartesian mean on unit sphere, 2–5 points), computed client-side: a pure function of the shared positions, so every device derives the same one. **Balanced by travel time behind `VITE_BALANCED_MEETING`, off in production**: of the candidates (the centroid, and points on the way from it to each person) the `meeting` node takes the one whose longest trip is shortest (`lib/fair-meeting.ts`), as snapped to a road, with the centroid shown at once and as the fallback (`meetingBasis` in the snapshot says which is on screen). **One device works it out**: the creator's (slot 0, which the rules already single out), which publishes it in the record it already writes — `participants/0.mlat/mlng` — so it needs no path, rule on who may read, listener or cleanup of its own, and is deleted with the creator's position on disconnect. Everyone else reads it and never asks the matrix; with no creator, or none published, every device shows the same centroid. The creator's travel mode decides. Worked out on every device it was a different point on each — it depends on that device's travel mode, the positions it last asked about and the point it already shows — and two phones were measured 4 km apart. Still off in production: the rules that accept the two fields have to be deployed before a client writes them (the participant record rejects unknown fields, so against the old rules the creator's whole position write would be refused), which makes this release the expand step and turning the flag on the next one, with the privacy policy
- **Derived pipeline runs as a declared DAG** — `liveness → slots → {presence, midpoint} → meeting → phase/venues → destination → routes → frame`, declared in `features/live-midpoint/graph/edges.ts`, executed in topological order by a per-mount runtime exposed through `useSyncExternalStore`. Effectful nodes are `createResource` instances carrying debounce + maxWait, admission control, retry, timeout, a lazy circuit breaker and last-known-good degradation, under a shared concurrency bulkhead (`core/dag/semaphore.ts`). Own location is published by the `presence` node — a write expressed as the same combinator. See `ARCHITECTURE.md`
- **Participant model** — up to 5 participants per session, indexed 0–4 (creator = 0), each with a distinct color
- **i18next** — en/he with full RTL support via CSS logical properties

No backend, no database server, no Docker, no Python.

## Core Flow

1. App init → `signInAnonymously()` with retry (3 attempts, exponential backoff)
2. **Creator** opens `/` → geolocation prompt → 6-char session code → `created`, `creatorUid` and `slots/0` are written in one atomic update, and only then do the code, its share buttons and the URL (`/?code=XXXXXX`) appear — until the database holds the session the page says "Setting up…" and there is nothing to share, because a link to a session that was never written can only read "Session not found". `created` is write-once, so a refusal means the code is taken (sessions are never deleted) and a fresh one is drawn, up to three
3. **Joiners** (up to 4) open `/?code=XXXXXX` → a code the generator could not have produced fails as `INVALID_CODE` before anything is read → each claims the lowest free `slots/{1..4}` write-once; the database arbitrates, a loser retries the next index, and all five taken means a genuine `SESSION_FULL`
4. All participant locations stream to Firebase RTDB at `/sessions/{code}/participants/{slot}` (throttled 1 write/3s by the `presence` node, and re-sent every 10s while standing still — peers mark anyone silent for 30s as stale, and stop counting them toward the midpoint and routes after 2 minutes)
5. Client computes the geographic centroid of all positions and fetches Mapbox routes for each participant
6. Optional venue search around midpoint (Google Places, ranked by rating/proximity/popularity/open_now)

## Key Source Layout

```
apps/web/src/
├── main.tsx                           # Entry: env validation → Firebase init → React render
├── features/live-midpoint/
│   ├── LiveMidpointPage.tsx           # Page orchestrator (auth gate → inner page)
│   ├── components/                    # LiveMap, SessionBadge, WaitingCard, MidpointCard, VenueListCard, fit-control (Show everyone)
│   ├── graph/                         # the derived pipeline — see ARCHITECTURE.md
│   │   ├── edges.ts                   # EDGES + assertAcyclic (Kahn); TOPO_ORDER drives the runtime
│   │   ├── nodes.ts                   # pure: deriveLiveness, buildSlotVector, deriveMidpoint, derivePhase, deriveDestination
│   │   ├── policies.ts                # venue + route + presence + meeting ResourcePolicy (debounce, admit, identity, breaker)
│   │   ├── ports.ts                   # injected I/O seam (now/schedule/cancel/searchVenues/fetchRoute/fetchMatrix/writePresence)
│   │   ├── runtime.ts                 # per-mount runtime, atomic GraphSnapshot, setSources(patch)
│   │   ├── types.ts                   # SlotVector, GraphSources, RouteInfo, TravelProfile
│   │   └── useGraph.ts                # useSyncExternalStore bindings
│   ├── hooks/                         # source adapters — event streams, not graph nodes
│   │   ├── useLiveGeolocation.ts      # watchPosition wrapper; only PERMISSION_DENIED is terminal, the rest restart with backoff
│   │   ├── useLiveSession.ts          # RTDB create/join/listen; returns Result, takes an AbortSignal
│   │   ├── useOverlayInsets.ts        # measures .live-topbar/.live-sheet → camera insets + corner lifts
│   │   └── useShareLink.ts            # invite link: native share → clipboard → prompt (badge chip, WaitingCard)
│   └── lib/
│       ├── geo-math.ts                # sphericalMidpoint, geographicCentroid, interpolate, haversineDistance, accuracyCircleGeoJSON
│       ├── participant-config.ts      # MAX_PARTICIPANTS, ParticipantIndex type, PARTICIPANT_COLORS (5-color palette)
│       ├── session-code.ts            # 6-char code generation/validation
│       ├── venue-ranking.ts           # Weighted scoring: 0.40 rating + 0.30 proximity + 0.20 popularity + 0.10 open_now
│       ├── places-api.ts              # createPlacesClient(key) → Result<PlaceResult[], ResourceError>
│       ├── directions-api.ts          # createDirectionsClient(token) → Result<RouteInfo | null, ResourceError>
│       ├── matrix-api.ts              # createMatrixClient(token) → Result<MatrixResult, ResourceError>
│       ├── fair-meeting.ts            # candidatePoints, pickFairest: the minimax-by-travel-time meeting point
│       ├── presence-rtdb.ts           # slot-keyed own-location write + onDisconnect arming, behind the port
│       ├── fit-bounds.ts              # identity-keyed fitBounds jitter guard; sameMembers (news vs movement)
│       ├── camera-insets.ts           # overlay boxes → fit padding (clamped), corner-control lifts
│       ├── eta.ts                     # ETA minutes/hours, arrival spread (latest − earliest)
│       └── nav-links.ts              # Waze/Google Maps deep link generators
├── core/dag/                          # framework- and domain-agnostic execution core
│   ├── result.ts                      # Result<T, E> + ok/err
│   ├── errors.ts                      # ResourceError union, isRetryableError, countsAgainstBreaker
│   ├── breaker.ts                     # lazy circuit breaker (no timers — clock-compared)
│   ├── backoff.ts                     # shared exponential backoff, jitter + Retry-After floor
│   ├── semaphore.ts                   # FIFO bulkhead bounding total in-flight I/O
│   └── resource.ts                    # createResource: the one effectful-node combinator
├── components/
│   └── ServicesProvider.tsx           # DI boundary; useServices()
├── hooks/
│   ├── useAuth.ts                     # Anonymous sign-in with retry + typed AuthErrorCode classification
│   ├── useFirebase.ts                 # thin read of useServices().firebase
│   ├── useNetworkStatus.ts            # Connectivity: online / offline (navigator.onLine) / unreachable (.info/connected false past a 6s grace)
│   └── useServerTimeOffset.ts         # .info/serverTimeOffset — liveness runs on server time
├── lib/
│   ├── config.ts                      # the ONLY module reading VITE_* app config; validateAppConfig
│   ├── services.ts                    # composition root: createServices(config)
│   ├── firebase-factory.ts            # createFirebaseServices(config) — no module state
│   └── i18n.ts                        # i18next config
└── i18n/                              # en.json, he.json — namespaces: app, live, common
```

Tests are co-located as `*.test.ts` / `*.test.tsx` next to source files. Test environment: jsdom with vitest globals.

Security-rules tests are the exception: they live in `apps/web/rules/`, run in a node environment against the RTDB emulator via `vitest.rules.config.ts`, and are invoked with `npm run test:rules`.

Tests are typechecked. Vitest strips types without checking them, so `tsc` is the only gate that reads a test's types — excluding test files is what let 33 errors accumulate unseen before `#83`. `npm run tsc` runs two projects: `tsconfig.json` (browser — all of `src/`, tests included, no `@types/node`) and `tsconfig.node.json` (`rules/`, the Playwright suites in `e2e/` and `e2e-live/`, the Vite/Vitest/Playwright configs, the `sw-cache-bust.ts` build plugin, and `src/lib/register-sw.test.ts`, which reads deploy artifacts — `public/sw.js`, `firebase.json`, `index.html` — off disk and drives the build plugin). Node-side files go in the second project's `include`; never add `"node"` to the browser project's `types`, or `process.env` and `Buffer` will typecheck inside a React component.

## Firebase RTDB Schema

```
/sessions/{6charCode}/
  created: number (server timestamp)
  creatorUid: string (write-once, must match auth.uid)
  slots/{0..4}: uid (write-once; exactly five keys may ever exist)
  participants/{slot}: { uid, lat, lng, accuracy, ts, name, mlat?, mlng? }   # ts: server timestamp
                                                 # mlat/mlng: the meeting point, both or neither; slot 0 only
  destination: { lat, lng, ts, by }   # optional. ts: server timestamp; by: the writer's slot key, a string
/probe   (never holds data; readable by anyone signed in, writable by nobody)
```

Security rules enforce: auth required for all reads, write-once session metadata, numeric range validation for lat/lng, no extra fields (`$other: false`), session keys in the code generator's alphabet, no claim or position in a session that was never created or is over 24 hours old (a holder may still clear their own position), `created` and `ts` equal to the server's `now` — and **the participant cap**.

Reads are per field, and there is no read rule on the session node itself, so nobody reads it whole. `created`, `creatorUid` and `slots` are readable by anyone signed in while the session is fresh: the join needs them before it holds a slot, and they carry no position or name. `participants` — the locations — is readable only by a holder of one of the five slots of a fresh session. Someone left out of a full session sees no one's location.

`destination` is the one location in a session that outlives its writer. Every device derived the meeting point from whoever was still reporting, and tapping Navigate backgrounds the page, which stops the reports: two minutes later (`DEPARTED_THRESHOLD_MS`) the person who stayed had a `null` midpoint. Any slot holder of a fresh session may set, replace or clear it; only slot holders may read it; `by` must name a slot the writer holds, which needs no key matching for the reason `participants/{slot}` needs none. **No released client writes it yet.** This is the expand step: the session node rejects unknown fields, so these rules deploy a release before the client that writes the field, which ships behind a flag. The design is `docs/designs/drafts/2026-11-26-store-beta.md`.

A read of a session that does not exist, or is over 24 hours old, is **denied**, not answered empty: that keeps the code space opaque, so nobody signed in can probe codes for live sessions. The same denial greets a device that may read nothing at all (no auth token on its socket, App Check enforcement turning it away), so `joinSession` reads `/probe` before it blames the session. `/probe` names no session and holds nothing, so it answers only for the device: allowed means the session is missing or expired (`SESSION_NOT_FOUND`), denied means the device was refused (`JOIN_PERMISSION_DENIED`, reported to Sentry). It is the same discipline as `claimSlot`'s re-read. The rule is additive, so deploy order only matters for the ~30s between hosting and rules, during which a missing session reads as a permission failure. `e2e/live-session.spec.ts` opens a never-created code under the real rules and expects "Session not found".

The client has the server stamp both timestamps (`serverTimestamp()`), never the device: every peer judges staleness from `ts`, and phones run minutes off. The rules require both to equal their `now`, so no client can backdate `created` to stretch the 24 hours, or game the 2s write throttle with a `ts` it chose. Liveness compares them against `Date.now()` plus `.info/serverTimeOffset` (`useServerTimeOffset` → the graph's `serverTimeOffsetMs` source), never the device clock alone.

The cap is a property of the schema, not a client-side check. Exactly five keys are declared under `slots`, each write-once and each validated to equal the writer's `auth.uid`; any other key has no `.write` rule anywhere up the tree and is rejected. `participants/{slot}` is then writable only by whoever holds `slots/{slot}`, which needs no key-pattern matching: since only 0–4 can exist under `slots`, any other participant key resolves to a null holder and is denied for free. Slot 0 additionally validates against `creatorUid`, making "the creator is green" a server invariant.

Claiming is arbitrated by the database rather than by a client registry: two clients racing for one index are serialised, and the loser's `set` is rejected with `permission_denied`, so `claimSlot` in `useLiveSession` retries the next free index. But a rejection is only evidence of a lost race if the index actually ends up held — a rejection with the index still free means the write was denied structurally (stale rules, a revoked token), not that somebody beat us to it. `claimSlot` re-reads to tell those apart and rethrows the second case, because reporting it as `SESSION_FULL` is a lie about an empty session and it is what made the 2026-09-11 outage read as a capacity problem. `SESSION_FULL` is a fact about the session only because that distinction is drawn. Slot claims are deliberately **not** released on disconnect — `onDisconnect` clears `participants/{slot}` only — so a reconnect returns to the same slot and colour. An `onDisconnect` belongs to the connection that registered it — the server runs it once, when that connection drops, then forgets it — so `presence-rtdb.ts` re-arms every published path each time `.info/connected` comes back; `rules/presence-disconnect.test.ts` proves it against the emulator.

Rules are tested against the RTDB emulator (see `rules/database.rules.test.ts`), wired into CI as its own job. Run locally from the repo root:

```bash
npx -y firebase-tools@15.29.0 emulators:exec --only database --project demo-meet-me-halfway "npm --prefix apps/web run test:rules"
```

`firebase-tools` is deliberately not a devDependency — it is 23 MB and `npm ci` runs in every CI job, so it is invoked pinned at the call sites that need it.

### Rules and client deploy together, or not at all

The `deploy` job publishes hosting **and** `--only database`, in that order. The client's schema and `infra/database.rules.json` are two encodings of one contract; shipping either alone takes production down. That is not hypothetical — on 2026-09-11 the slot-schema client deployed while its rules stayed in the repo, and every slot claim was denied for three days. `infra/**` and `firebase.json` are in the workflow's `paths` filter for the same reason: they are deployable artifacts, and a rules-only change that starts no run can never reach production.

Hosting deploys before rules deliberately. Either order leaves a window during a breaking schema change, but rules-first breaks every already-loaded client the moment the rules land and keeps them broken until they fetch a bundle that has not been published yet; hosting-first only strands clients that load inside the ~30s gap.

Deploys run one at a time (a `concurrency` group on the job), so two quick pushes cannot interleave one's hosting with the other's rules. A deploy reaches open tabs through the service worker: `register-sw.ts` reloads the page when a new worker takes it over (`sw.js` deletes the previous bundle's cache as it does), and checks for one whenever the tab comes back into view, since a single-page tab never navigates. `/` and `/index.html` are served `no-cache`, so the worker's network-first fetch of the page cannot be answered by the HTTP cache. A tab still holding a chunk the deploy removed reloads on `vite:preloadError` (`lib/stale-chunk-reload.ts`), and its lazy import waits for that reload on the loading screen (`pendingWhileReloading`). Cancelling the failure makes Vite resolve the import to `undefined`, and `React.lazy` reading `.default` off it put the error screen up, and sent Sentry a report, in every tab a deploy reloaded. Tabs loaded before this mechanism shipped have none of it; they update when reloaded.

**For the next breaking schema change, use expand/contract instead of relying on that ordering:** publish rules that accept both the old and new shapes, deploy, migrate the client, then drop the old shape in a later release. The window becomes zero. `2daf708` should have been shaped that way.

**How the last one shipped: location reads restricted to slot holders.** The expand step changed the client first: the join read `created` and `creatorUid` field by field instead of the session node, both timestamps were server-stamped, and slot 0's rule moved to reading `creatorUid` from `newData` so the rules would accept an atomic create. The rules of the time accepted all of it, so hosting-first was safe. The contract step followed a day later, once tabs loaded before the expand step had reloaded: it took away the session-node read, opened `participants` to slot holders only, required `created` and `ts` to equal `now`, and made `createSession` atomic. The atomic create could not ship with the rules that first allowed it, since the rules before them read `creatorUid` from `root` (the state before the write) and refused it. The rules keep accepting the expand-step client's three sequential create writes, which tabs still running it send.

## Code Conventions

- TypeScript strict mode (`noUnusedLocals`, `noUnusedParameters`, `noFallthroughCasesInSwitch`)
- Functional components + hooks only
- Tailwind + custom CSS dark glass-morphism theme (`live-midpoint.css`)
- `const` over `let`, never `var`
- CRS: WGS84 (EPSG:4326) everywhere, GeoJSON `[lng, lat]` order
- `LatLng` type uses `{ lat, lng }` (not arrays) for internal representation
- Session error codes use typed union `SessionErrorCode` (not string matching)
- i18n keys mapped via typed records (e.g., `SESSION_ERROR_I18N`)
- Participant indexing via `ParticipantIndex = 0 | 1 | 2 | 3 | 4` (creator = 0). Slots are **claimed from the database** (`sessions/{code}/slots/{i}`, write-once) and are stable for the session — never renumbered when someone leaves. Anything keyed by slot (routes, accuracy circles, colours, Mapbox layer ids, the RTDB participant key) must agree on that one index space
- Enforce invariants where they cannot be bypassed. A limit a client checks is a limit a modified client ignores: if a rule can express it, the rule owns it
- Fallible operations return `Result<T, E>` from `core/dag/result.ts` rather than throwing, returning an empty value, or writing a state code. This includes the session handshake: `createSession`/`joinSession` return `Result` and take an `AbortSignal`
- Derived values are derived, not stored. `SessionPhase` and participant staleness and departure are graph nodes, not `useState` — a predicate over a clock must never be driven by a polling interval (mobile browsers throttle `setInterval` to minutes and freeze it under bfcache)
- Anything the graph publishes is referentially stable; do not rebuild it with `.map()` in a render body. Project it with `useMemo` keyed on the snapshot array, or the map re-uploads every route geometry per frame
- New effectful work belongs in a `ResourcePolicy` (`graph/policies.ts`), not a bespoke hook with its own debounce and abort handling
- A resource keeps its last value through any change of input, and the runtime re-offers the input on every tick. So whatever reads `getState().value` checks that it still answers the current input (`routesAnswer`) or says why it stands regardless (the meeting point, held until its successor arrives so the session moves once and together), and `admits` never reads a field that changes with each answer (the meeting node's `incumbent`). A refusal — a 4xx the breaker does not count — is recorded as that input's answer (it used to be re-sent every debounce window) and closes the breaker, since the dependency answered; so an `admits` with no clause on age never asks a refused question again
- A value every device must agree on is either a pure function of what the database holds, or is in the database. Anything computed from local history — the last input a device asked about, the value it already shows, a per-device setting — diverges between phones, and nothing on either screen says so. The balanced meeting point was that defect and is now the creator's to publish; the picked venue and the travel mode are per device today and still are it
- I/O reaches the graph through `graph/ports.ts` so tests inject fakes and a virtual clock instead of mocking modules, globals or timers. React-tree dependencies arrive through `ServicesProvider` for the same reason
- `import.meta.env.VITE_*` is read in `lib/config.ts` and nowhere else (`DEV`/`PROD`/`MODE` are build flags and stay at their point of use)
- Anything drawn over the map goes in `.live-topbar` or `.live-sheet`, the two containers `useOverlayInsets` measures. An overlay outside them is one the camera cannot see, and it will frame people underneath it
- Never style the element handed to `mapboxgl.Marker`. Mapbox owns it — the `mapboxgl-marker` class positions it absolutely, its `transform` is rewritten every frame, and it can carry an inline `opacity`. Pass `markerRoot(child)` (`components/marker-root.ts`) and put every class on the child; toggle classes, never assign `className`
- 5-color palette: green (#00d4aa), blue (#6c8cff), orange (#ff9f43), purple (#a855f7), pink (#f472b6) — CSS classes `--p0` through `--p4`
- On the map the palette belongs to people. The destination — the midpoint, or the venue picked in its place — is the neutral white target glyph (the favicon's mark), static, because a pulse means someone live; the midpoint mutes while a venue is picked. It used to be a pulsing pink dot, participant 5's pink, and the picked venue was the creator's green. People carry their initial by the badge pill's rule (`participantInitial` in `lib/display-name.ts`), so colour is not the only cue; the own marker gets a white ring instead
- `public/privacy.html` describes the code, not an intention. A change to what leaves the device, who can read it or how long it is kept updates the policy in the same commit — and where the policy makes a promise, a test holds the code to it: no IP address, position or session code in Sentry reports (`lib/sentry.test.ts`; everything bound for Sentry passes through `scrub`), a position deleted on every dropped connection (`rules/presence-disconnect.test.ts`), a denied location permission withdrawing presence (`useLiveGeolocation`, `LiveMidpointPage` tests), and locations readable only by people who joined (`rules/database.rules.test.ts`, "reads — locations for the people in the session only"). Session records are never deleted automatically (no scheduled jobs on the Spark plan); the policy says so

## Environment Variables

Required: `VITE_MAPBOX_TOKEN`, `VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_AUTH_DOMAIN`, `VITE_FIREBASE_DATABASE_URL`, `VITE_FIREBASE_PROJECT_ID`, `VITE_RECAPTCHA_SITE_KEY` — all six enforced by `validateAppConfig`.
Optional: `VITE_GOOGLE_PLACES_API_KEY` (venue search disabled if not set), `VITE_BALANCED_MEETING` (`true` turns on the travel-time-balanced meeting point; off in production — see Midpoint above — and on in `.env.e2e`), `VITE_FIREBASE_APP_ID` (required for App Check — without it the attestation token exchange 400s and App Check init is skipped with a warning).
Test-only: `VITE_RTDB_EMULATOR_HOST` (`host:port`; set in `.env.e2e`). Points the Database handle at the emulator; `validateAppConfig` throws if it is set in a `production`-mode build.

See `.env.example` at project root. `main.tsx` calls `validateAppConfig` before React renders and throws naming every missing variable at once.

<!-- factory:start -->
## Factory

This repo is built by a design-gated factory. Humans approve designs and merge pull requests. Unattended runs build one ticket at a time and give it a first review.

- Approved designs live in `docs/designs/`, indexed by `docs/designs/SITEMAP.md`. A ticket implements one slice of one design and links it.
- EGM artifact directory: docs/designs/drafts
- The gate is `bash .factory/check.sh`.
- Ticket labels: `needs-triage`, `needs-info`, `ready-for-agent`, `agent-in-progress`, `in-review`, `ready-for-human`. Release labels: `pm-report`, `release-ready`, `release-blocked`.

### Brain
Shared context lives in the factory repository's `brain/` (unattended runs get a copy in `.factory-run/brain/`); this project's own is `docs/brain/`.
- Read `brain/FACTS.md`, `brain/PRINCIPLES.md`, `brain/STACK.md` and the playbook for your role before any task, and `docs/brain/DECISIONS.md` and `docs/brain/lessons/` before changing this project. Search the decisions and lessons for the ticket's key terms before you design anything. Unattended runs also get `.factory-run/decisions-current.md` (decisions in force) and `.factory-run/lessons-index.md` (one line per lesson), compiled from these files at the start of the run.
- Never overwrite a brain entry. Add a new dated entry that says what it replaces: `(replaces YYYY-MM-DD)`, plus that entry's opening words when the date has more than one. Replace a shared decision from this project only when the ticket asks for it.
- Always date: entries start with `YYYY-MM-DD`; new lesson files are named `docs/brain/lessons/YYYY-MM-DD-issue-N.md` and start with YAML frontmatter (`date`, `ticket`, `tags`).
- State facts about the owner or the project only if they are in `brain/FACTS.md` or provable from the code. Otherwise leave them out.

### Project manager and evals
- Every factory repo has a project manager (`docs/teams.md`). Once a day it updates the one issue labelled `pm-report`, "Road to production": the next milestone, the release gate from the factory's `brain/playbooks/pm.md` with evidence for each item, the critical path, what is stuck, and at most five questions for the owner. Answer a question in a comment there; the next run reads it. It may file up to three tickets labelled `proposal`; they wait for `ready-for-agent` like any other.
- `.factory/evals.sh` measures what "works" means here (geometry, data, build size, the page at phone and desktop size). Check ids start with a department: `pm`, `dev`, `qa`, `data`, `geo`, `design`, `site`. A `regression` check that fails blocks a release; a `capability` check is a target. When a bug is fixed, add the check that would have caught it. See the factory's `evals/README.md`.
- In a session, the `project-manager` agent in `.claude/agents/` gives the same view on demand.
- Before a design is approved, or a hard-to-reverse decision is made, run the `design-skeptic` agent on it. It appends a "Challenges" section to the design doc; each challenge is resolved there (changed, kept or checked) before approval, and a resolution that sets a rule goes into `docs/brain/DECISIONS.md`.
- Code whose bugs are about order (presence, sync, retries, reconnects, timers) is checked with a model-based test, a manual-clock scenario or a TLA+ spec, picked by the factory's `brain/playbooks/state-machines.md`.
- `.factory/scenarios/` holds scenarios that drive the app (see the factory's `evals/DRIVE.md`). A user-facing change is checked by using the app, not only by unit tests.

### Always
- Write the failing test before the code that makes it pass.
- Run the gate commands and report what they printed before saying anything passes.
- Use the terms in `GLOSSARY.md` for names. Keep changes inside the ticket.

### Ask first
In a session with a person, ask. In an unattended run, write the question to `.factory-run/BLOCKED.md` and stop.
- Adding or upgrading a dependency the design does not name.
- Changing a public interface, a database schema, or a data format.
- Anything the ticket and the design disagree about.

### Never
- Edit `.github/` or `.factory/` from an unattended run.
- Weaken or delete a test, lint rule or type check to get to green.
- Commit credentials, `.env` files, model weights or data files.
- Push to the default branch or merge a pull request.
<!-- factory:end -->
