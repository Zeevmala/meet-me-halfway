# Teams

Who owns what in this repository. Department ids match the check prefixes in `.factory/evals.sh`
and the release gate in the factory's `brain/playbooks/pm.md`.

| Department | Id | Owns | Release gate items | Where it shows |
|---|---|---|---|---|
| **Project management** | `pm` | The milestone, the release gate, the critical path, the owner's questions | All; signs off release | "Road to production" issue (`pm-report`), `.claude/agents/project-manager.md`, `pm.readme` eval |
| Development | `dev` | Code, build, tests, the live-midpoint graph | Gate, CI | `.factory/check.sh`, `dev.*` evals, `.claude/agents/graph-reviewer.md` |
| QA | `qa` | Acceptance criteria, regression tests, the review checklist | Regression evals, review queue | `.factory/review-checklist.md`, `qa.*` evals, `apps/web/e2e/` |
| Data | `data` | Third-party services and what leaves the device, the RTDB rules and schema | Data provenance | `data.*` evals, `apps/web/public/privacy.html`, `infra/database.rules.json`, `.claude/agents/contract-reviewer.md` |
| Spatial | `geo` | Geodesic midpoint and distances, the balanced meeting point, map framing | Spatial | `geo.*` evals, `apps/web/src/features/live-midpoint/lib/geo-math.ts` |
| Design | `design` | The interface and the map: accessibility, phone and desktop layout, English and Hebrew | Design | `design.*` evals and screenshots, `docs/designs/`, `apps/web/src/i18n/` |
| Platform | `site` | Firebase Hosting, HTTPS, headers, size budget, uptime | Live | `site.*` evals, `firebase.json`, `.github/workflows/web.yml`, `.claude/agents/app-health.md` |

The project manager does not build. It reads every department's evidence once a day, keeps the
"Road to production" issue current and asks the owner only what the owner alone can decide.
