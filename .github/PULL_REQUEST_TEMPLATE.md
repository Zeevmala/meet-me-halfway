## Summary

<!-- What does this PR do? One paragraph max. -->

## Type

- [ ] `feat/` — new feature
- [ ] `fix/` — bug fix
- [ ] `spatial/` — spatial algorithm change
- [ ] `refactor/` — no behavior change
- [ ] `test/` — tests only
- [ ] `chore/` — build, deps, CI

## Checklist

### All PRs
- [ ] `npm run tsc`, `npx eslint . --max-warnings=0` and `npm test` pass in `apps/web`
- [ ] No `.only` / `.skip`, `@ts-ignore` or `eslint-disable` added to get green

### Spatial changes
- [ ] CRS is WGS84 (EPSG:4326); GeoJSON is `[lng, lat]`, internal `LatLng` is `{ lat, lng }`
- [ ] Degenerate inputs considered (antimeridian, coincident or antipodal points)

### Frontend changes
- [ ] RTL layout checked (`he` locale); CSS logical properties only
- [ ] i18n strings added to both `en.json` and `he.json`
- [ ] Anything drawn over the map lives in `.live-topbar` or `.live-sheet`

### Rules and schema changes (`infra/database.rules.json`, `useLiveSession.ts`, `presence-rtdb.ts`)
- [ ] Rules tests pass under the emulator (`npm run test:rules`)
- [ ] A breaking change is shaped expand/contract: rules that accept both shapes ship a release before the client that writes the new one
- [ ] `public/privacy.html` updated in this PR if what leaves the device, who can read it, or how long it is kept changed

### Graph changes (`graph/`, `core/dag/`)
- [ ] New effectful work is a `ResourcePolicy`; paid calls per session considered
- [ ] `staleAfterMs` is longer than the age that admits a refresh

## Testing

<!-- How was this tested? Commands run, environments used. -->

## Related

<!-- Closes #issue, links to spec section -->
