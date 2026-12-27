# Halfway client

What two people see: they open one link, see each other on a dark map, and get the point that is fair by travel time. It draws the snapshot the session service (`apps/session`) sends and decides no shared state.

Design and the reasons: [`docs/designs/2026-12-26-two-person-midpoint.md`](../../docs/designs/2026-12-26-two-person-midpoint.md). Nothing here is deployed. The live app is `apps/web`.

## Commands

With Node 22.19 or later (CI runs Node 24), after `npm ci` here and in `apps/session`:

```bash
npm run build                    # into dist/, which the session's Worker serves
npm --prefix ../session run dev  # the whole app at http://localhost:8787
npm run dev                      # or: this client with hot reload, using that Worker for /api
npm run tsc
npm test                         # the connection, the location and the screens, in Node
npm run test:e2e                 # two browsers through the real Worker; needs a build first
npm run format:check
```

A browser only gives its location on `localhost` or over https. Set `HALFWAY_CHROMIUM` to a Chromium of your own if Playwright can't download one.

## Layout

```
src/view.ts             what is on screen, as a pure function of the snapshot and the location
src/session/link.ts     the connection: gets in, stays in, comes back
src/session/protocol.ts the wire protocol, imported from apps/session
src/session/address.ts  the shared link
src/session/open.ts     the two above on a real browser
src/location/locator.ts where this phone is, and when that is worth sending
src/map/basemap.ts      where the tiles come from: one address
src/map/style.ts        the dark style, OpenMapTiles schema
src/map/scene.ts        people, point and camera
src/map/nearby.ts       what a place is near, from the same tiles
src/ui/                 the screens
test/server.ts          the session's real reducer as the tests' server, on a manual clock
e2e/                    two phones; a hand-drawn basemap; a stand-in for the fair point service
real/                   the same on Israel's real map and travel times, with a picture of every screen
```

## Rules

- Whatever the two phones must agree on comes from the session. Nothing shared is worked out here.
- A point that is not fair by travel time says so, in words, and shows no minutes.
- MapLibre owns the element it is given for a marker. Looks go on its child.
