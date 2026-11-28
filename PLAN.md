# Meet Me Halfway — Project Plan

## v1 MVP Status

| Phase | Status | Tests |
|-------|--------|-------|
| P0 — Core Real-time Flow | Done | 89 |
| P1 — Destination Features | Done | 103 |
| P2 — Robustness | Done | 147 |
| P3 — Declared Execution Graph | Done | 344 |

**Deployed:** [meet-me-halfway-4ae79.web.app](https://meet-me-halfway-4ae79.web.app)

## Remaining to Production

- [x] Error tracking (Sentry) — client-side exception capture
- [x] Rate limiting on client API calls — admission control, circuit breakers and
      backoff per node (see `ARCHITECTURE.md`)
- [x] E2E tests with Playwright — smoke coverage in `e2e/`, run in CI
- [x] Performance audit — Lighthouse runs in CI, accessibility gated at 0.9
- [x] Firebase RTDB security rules — published by the `deploy` job in
      `.github/workflows/web.yml`, in the same job as hosting, so the bundle and
      the rules can no longer reach production independently
- [ ] Custom domain + SSL

## v2 Roadmap

- [ ] Meeting point balanced by travel time (Mapbox Matrix, minimax) — built;
      the creator computes it and publishes it in `participants/0`. Next
      release: set `VITE_BALANCED_MEETING=true` in the deploy job, once this
      release's rules are live, and add the Matrix request and the published
      point to `privacy.html` in that commit. Tabs still on a bundle older
      than this release cannot read the point and will show the centroid
      until they reload — leave a full release between the two steps
- [ ] Rank venues by the same matrix (fairness of the trip to each venue,
      not straight-line distance from the meeting point)
- [x] One destination for the whole session once somebody sets off: the
      first Navigate tap stores the point that device shows —
      a venue picked there included — in `sessions/{code}/destination`, and
      every device routes to it (`VITE_STORED_DESTINATION`, on by default)
- [ ] The picked venue before anyone sets off is still per device: it is
      shared only by the Navigate tap that stores it, and the others see the
      point without the venue's name (the rules admit no name field). Once a
      destination is stored there is no venue list to pick from until
      Recalculate
- [ ] WhatsApp bot for session creation and invites
- [ ] Transit/cycling travel profiles
- [ ] Session history and favorite venues
- [ ] Push notifications for partner arrival
- [ ] Shareable session summary (screenshot/link)
