# Meet Me Halfway

**A real-time midpoint PWA for up to 5 participants.** Share a link, stream locations live, find nearby venues, and meet in the middle — all from the browser.

![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-6.0-3178C6?logo=typescript&logoColor=white)
![Vite](https://img.shields.io/badge/Vite-6-646CFF?logo=vite&logoColor=white)
![Mapbox](https://img.shields.io/badge/Mapbox_GL-3.x-000?logo=mapbox&logoColor=white)
![Firebase](https://img.shields.io/badge/Firebase-13-FFCA28?logo=firebase&logoColor=black)
![License](https://img.shields.io/badge/License-MIT-green)

<!-- Screenshot / demo GIF placeholder -->
<!-- ![Meet Me Halfway Screenshot](docs/screenshot.png) -->

> **Zero backend** — fully client-side PWA. Talks directly to Firebase RTDB and Mapbox APIs. Deployable as a static site.

---

## Features

- **Multi-Participant** — Up to 5 participants per session with color-coded markers (green, blue, orange, purple, pink)
- **Live Location Streaming** — All participants stream GPS coords via Firebase RTDB in real-time
- **Geographic Centroid** — Cartesian mean on unit sphere updates live as any participant moves
- **Venue Search** — Google Places API finds nearby restaurants, cafes, and bars ranked by rating, proximity, popularity, and open status
- **N-Participant Routing** — Mapbox Directions API shows driving or walking routes for all participants to the meeting point
- **Dark Map UI** — Mapbox GL JS 3.x dark basemap with glass-morphism cards, accuracy circles, and smooth transitions
- **Navigation Links** — One-tap Waze / Google Maps deep links to the selected venue or midpoint
- **Session Codes** — 6-character codes; invite from the code in the top bar or the waiting card (native share, WhatsApp, copy link)
- **Stale Detection** — Per-participant offline detection (> 30s) triggers dimmed marker + warning banner
- **Error Handling** — GPS denied/unavailable/timeout with retry, offline/reconnect banner, 24h session expiry
- **App Check** — Firebase App Check with reCAPTCHA Enterprise (optional, graceful degradation)
- **PWA** — Installable, offline fallback, service worker caching
- **Declared execution graph** — the derived pipeline runs as a DAG with cycle detection, per-node circuit breakers, retry and last-known-good degradation ([ARCHITECTURE.md](ARCHITECTURE.md))
- **Tested at three levels** — about 690 unit tests (Vitest), security-rules tests against the RTDB emulator, and a two-device Playwright spec that runs the real client against the real rules under production's headers

---

## Live Demo

**[meet-me-halfway-4ae79.web.app](https://meet-me-halfway-4ae79.web.app)**

---

## Architecture

```mermaid
graph TB
    subgraph "Browser 1"
        A[React PWA]
    end
    subgraph "Browser 2..5"
        B[React PWA]
    end
    subgraph "Firebase"
        AUTH[Anonymous Auth]
        AC[App Check]
        RTDB[(Realtime DB)]
    end
    subgraph "APIs"
        MB[Mapbox Directions]
        GP[Google Places]
    end

    A -->|signInAnonymously| AUTH
    B -->|signInAnonymously| AUTH
    A -->|reCAPTCHA| AC
    B -->|reCAPTCHA| AC
    A <-->|location sync| RTDB
    B <-->|location sync| RTDB
    A -->|routes| MB
    B -->|routes| MB
    A -.->|venue search| GP
```

All browsers compute the midpoint client-side using a geographic centroid (Cartesian mean on unit sphere) — no server needed. A meeting point **balanced by travel time** (Mapbox Matrix API: of a dozen candidates between the participants, the one whose longest trip is shortest) is built and off by default — see `ARCHITECTURE.md` for why.

Within each browser the derived work runs as a declared graph:

```mermaid
graph LR
    S[slots] --> C[midpoint]
    C --> M[meeting]
    S --> M
    M --> V[venues]
    M --> D[destination]
    V --> D
    S --> R[routes]
    D --> R
    S --> F[frame]
    M --> F
    V --> F
    D --> F
    R --> F
```

Edges are declared in one place and checked for cycles at load; the effectful
nodes carry retry, circuit breaking and last-known-good degradation. See
[ARCHITECTURE.md](ARCHITECTURE.md).

---

## Tech Stack

| Layer | Tech |
|-------|------|
| UI | React 19 + Vite 6 + Tailwind CSS 4 |
| Maps | Mapbox GL JS 3.x (dark-v11 basemap) |
| Auth | Firebase Anonymous Auth (silent sign-in) |
| Security | Firebase App Check (reCAPTCHA Enterprise) |
| Real-time | Firebase 13 Realtime Database (WebSockets only) |
| Routing | Mapbox Directions API with live traffic (client-side) |
| Venues | Google Places API (New) — optional |
| Midpoint | Geographic centroid (Cartesian mean on unit sphere); balanced by travel time behind a flag |
| i18n | i18next — English UI (an `he` locale file also exists; layout uses CSS logical properties) |
| Pipeline | Declared DAG + resource combinator (retry / breaker / degrade) |
| Tests | Vitest + React Testing Library (about 690 unit tests), rules tests and Playwright e2e under the RTDB emulator |

---

## Quick Start

**Prerequisites**

- **Node 24** — the version CI runs (`.nvmrc`; `nvm use`). `@firebase/rules-unit-testing` requires Node >= 24.12, and `npm ci` can refuse the lockfile on older versions.
- **Java** (CI uses 21) — only for the rules tests and e2e, which run under the Firebase Realtime Database emulator.
- A Mapbox token and a Firebase project (Anonymous Auth + Realtime Database) to run the app itself. Unit tests, typecheck, rules tests and e2e need no credentials.

```bash
# 1. Clone
git clone https://github.com/zeevmala/meet-me-halfway.git
cd meet-me-halfway/apps/web

# 2. Install
npm install

# 3. Configure — Vite reads env files from apps/web/, not the repo root
cp .env.example .env
# fill in the six required values (see below)

# 4. Run
npm run dev              # http://localhost:5173
```

All `npm` commands run from `apps/web/`:

```bash
npm run tsc              # typecheck, two projects (browser + node), tests included
npm test                 # vitest run — about 690 unit tests
npx vitest run src/features/live-midpoint/lib/geo-math.test.ts   # one file
npx eslint . --ext .ts,.tsx,.cjs,.js --max-warnings=0
npm run build            # production build → dist/
```

Rules tests and e2e run under the emulator, **from the repo root** (needs Java):

```bash
# security-rules tests
npx -y firebase-tools@15.29.0 emulators:exec --only database --project demo-meet-me-halfway "npm --prefix apps/web run test:rules"

# e2e: build the e2e bundle (reads the committed apps/web/.env.e2e — fake keys), then run Playwright
npx --prefix apps/web playwright install chromium firefox     # once
npm --prefix apps/web run build:e2e
npx -y firebase-tools@15.29.0 emulators:exec --only database --project demo-meet-me-halfway "npm --prefix apps/web run test:e2e"
```

**[CLAUDE.md](CLAUDE.md) is the full manual** — commands, CI pipeline, database schema and rules, deploy ordering, code conventions. **[ARCHITECTURE.md](ARCHITECTURE.md)** covers the derived pipeline (the DAG, resource policies, resilience). Read both before changing the schema, the rules or the graph.

---

## Environment Variables

Copy `apps/web/.env.example` to `apps/web/.env`. `apps/web/src/lib/config.ts` is the only module that reads them; the app throws at startup naming every missing required variable.

| Variable | Required | Description |
|----------|----------|-------------|
| `VITE_MAPBOX_TOKEN` | Yes | Mapbox public token (`pk.*`) for map rendering + Directions API |
| `VITE_FIREBASE_API_KEY` | Yes | Firebase Web API key |
| `VITE_FIREBASE_AUTH_DOMAIN` | Yes | Firebase Auth domain (`*.firebaseapp.com`) |
| `VITE_FIREBASE_DATABASE_URL` | Yes | Firebase RTDB URL (`https://*.firebaseio.com`) |
| `VITE_FIREBASE_PROJECT_ID` | Yes | Firebase project ID |
| `VITE_RECAPTCHA_SITE_KEY` | Yes | reCAPTCHA Enterprise site key for App Check |
| `VITE_FIREBASE_APP_ID` | For App Check | Web app ID. Attestation posts to `/apps/{appId}/…` and can only 400 without it, so App Check is skipped with a warning when it is unset — the app runs, entirely unattested |
| `VITE_GOOGLE_PLACES_API_KEY` | No | Google Places API key — venue search disabled if not set |
| `VITE_BALANCED_MEETING` | No | `true` turns on the travel-time-balanced meeting point (Mapbox Matrix). Off in production |
| `VITE_SENTRY_DSN` | No | Sentry error reporting — nothing is sent if not set |
| `VITE_RTDB_EMULATOR_HOST` | Test only | `host:port` of the RTDB emulator; set in `.env.e2e`, refused in a production-mode build |

---

## Project Structure

```
meet-me-halfway/
├── apps/web/                      # React PWA
│   ├── src/
│   │   ├── core/dag/                  # execution core: Result, breaker, resource combinator
│   │   ├── features/live-midpoint/    # Core feature
│   │   │   ├── LiveMidpointPage.tsx   # Page orchestrator
│   │   │   ├── components/            # LiveMap, markers, cards
│   │   │   ├── graph/                 # edges, nodes, policies, ports, runtime
│   │   │   ├── hooks/                 # useLiveGeolocation, useLiveSession (source adapters)
│   │   │   ├── lib/                   # geo-math, fair-meeting, venue-ranking, places-api, directions-api, matrix-api
│   │   │   └── styles/               # Dark glass-morphism theme
│   │   ├── hooks/                     # useFirebase, useAuth, useNetworkStatus
│   │   ├── lib/                       # config (the only VITE_* reader), services (composition root)
│   │   ├── i18n/                      # en.json, he.json
│   │   └── main.tsx
│   ├── rules/                         # security-rules tests (RTDB emulator)
│   ├── e2e/                           # Playwright specs (RTDB emulator)
│   ├── public/                        # PWA manifest, service worker, icons, privacy.html
│   ├── .env.example                   # env template — copy to apps/web/.env
│   └── package.json
├── infra/
│   └── database.rules.json            # Firebase RTDB security rules
├── firebase.json                      # Firebase Hosting config + response headers (CSP)
├── CLAUDE.md                          # The full manual: commands, schema, rules, conventions
├── ARCHITECTURE.md                    # Pipeline topology, resilience, Big-O
├── docs/archive/                      # Superseded design documents (historical)
├── .github/workflows/web.yml          # CI: lint, typecheck, rules, test, build, e2e, lighthouse, deploy
├── .nvmrc                             # Node 24
└── LICENSE
```

---

## How It Works

1. **Auth** — Firebase Anonymous Auth signs in silently on app load
2. **Create** — 6-character session code generated and written to the database, then the URL becomes `/?code=XXXXXX`
3. **Join** — Up to 4 others open the shared link; each claims a write-once slot (the database enforces the cap of 5)
4. **Stream** — All locations stream to Firebase RTDB (throttled to 1 write/3s, slot-scoped; readable only by people in the session)
5. **Midpoint** — Client computes geographic centroid in real-time
6. **Routes** — Mapbox Directions API fetches driving/walking routes for all participants
7. **Venues** — Google Places API searches nearby; ranked by rating, proximity, popularity, open status
8. **Navigate** — Tap a venue to pin as meeting point; one-tap Waze/Google Maps navigation

---

## Testing

See [Quick Start](#quick-start) for the commands. CI (`.github/workflows/web.yml`) runs lint (npm audit, eslint, prettier), typecheck, rules tests, unit tests, build, e2e and Lighthouse; all must pass.

---

## Build & Deploy

```bash
cd apps/web
npm run build      # Output in dist/
```

Production deploys from CI on `main`: Firebase Hosting, then the database rules, in one job — the client and `infra/database.rules.json` are one contract and must ship together (see CLAUDE.md, "Rules and client deploy together, or not at all"). `dist/` is a static site and can be served by any static host, but the response headers in `firebase.json` (CSP included) then have to be reproduced there.

---

## App Check Debug Token

In development, App Check uses a debug token. On first run, a debug token is printed to the browser console. Register it in the Firebase Console under **App Check > Apps > Manage debug tokens**.

---

## License

[MIT](LICENSE) — Zeev Mala
