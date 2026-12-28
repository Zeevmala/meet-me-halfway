# Design index

Approved designs for this project. One line per document: what it covers and its status.
Unattended runs read this file to find the design a ticket refers to.

| Document | Covers | Status |
| --- | --- | --- |
| [2026-12-23-rebuild-session-object.md](2026-12-23-rebuild-session-object.md) | Rebuild, slice 1: the server-side session object in `apps/session` (members, positions, destination, reconnect) and its wire protocol, version 1 | Approved 2026-12-24, when its pull request was merged |
| [2026-12-26-two-person-midpoint.md](2026-12-26-two-person-midpoint.md) | Rebuild, slice 2: the client in `apps/meet`, the fair point in the session, the link's secret and the dark basemap | Approved 2026-12-27, when its pull request was merged |
| [2026-12-26-fair-point-service.md](2026-12-26-fair-point-service.md) | Rebuild, slice 2, server side: the stateless fair point service in `apps/fair-point` (OSRM, Israel data build, HTTP format version 1) | Approved 2026-12-27, when its pull request was merged |
| [2026-12-27-ready-for-two-phones.md](2026-12-27-ready-for-two-phones.md) | Rebuild, slice 3: a connection that holds, the link's preview and ending, the plan's gate, and what comes before the public | Proposed 2026-12-27. Approved when its pull request is merged |
| [2026-12-28-places-on-the-phone.md](2026-12-28-places-on-the-phone.md) | Rebuild, slice 4: places near the midpoint in the session and on the phone, and when a neighborhood is named | Proposed 2026-12-28. Approved when its pull request is merged |
| [2026-12-27-keep-out-areas.md](2026-12-27-keep-out-areas.md) | Where a meeting point may never be: the areas file, the check in `apps/fair-point`, and what is still the owner's to decide | Proposed 2026-12-27. Approved when its pull request is merged |
| [2026-12-27-places-near-the-point.md](2026-12-27-places-near-the-point.md) | Rebuild, slice 3: the place data (OpenStreetMap and Overture, merged) and `POST /v1/places` in `apps/fair-point`: optional places near the fair point, with what each costs each person | Proposed 2026-12-27. Approved when its pull request is merged |
