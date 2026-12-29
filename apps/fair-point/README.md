# Fair point service

Takes two people's locations and travel modes and returns one point on a street that is fair by travel time, with each person's time to it. Stateless: it stores and logs no location. OSRM runs inside it, with one dataset per travel mode, built from OpenStreetMap.

Design and the reasons: [`docs/designs/2026-12-26-fair-point-service.md`](../../docs/designs/2026-12-26-fair-point-service.md). Nothing here is deployed.

## Run it

The image holds the code and the data, so running it is one step on any host that runs containers:

```bash
docker run -p 8080:8080 -e FAIR_POINT_TOKEN=<a secret of 24 characters or more> <image>
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `FAIR_POINT_TOKEN` | none, required | The secret callers send as `Authorization: Bearer` |
| `WEB_CONCURRENCY` | 2 | Worker processes. Each answers one request at a time |
| `PORT` | 8080 | Port to listen on |

To get an image: run the **Fair point CI** workflow by hand on `main` with "publish" ticked. It builds this week's Israel data, holds the image to the design's lines and pushes it to `ghcr.io/zeevmala/meet-me-halfway-fair-point`, tagged with the date of the map data and the commit.

## HTTP format, version 1

`POST /v1/fair-point`

```json
{
  "people": [
    { "id": "m1", "lat": 32.0853, "lng": 34.7818, "mode": "driving" },
    { "id": "m2", "lat": 32.794, "lng": 34.9896, "mode": "walking" }
  ],
  "current": { "lat": 32.4412, "lng": 34.9101 }
}
```

- `people`: 2 to 5, each with an `id` (1 to 64 characters, unique, echoed back), WGS84 degrees and a `mode`: `driving`, `cycling` or `walking`.
- `current`: optional. The point on screen now, as the last answer gave it. It is returned again unless a new point makes the longest trip at least 60 s and 5% shorter.
- Any other field is refused.

```json
{
  "v": 1,
  "point": { "lat": 32.4412, "lng": 34.9101 },
  "people": [
    { "id": "m1", "seconds": 2410 },
    { "id": "m2", "seconds": 2385 }
  ],
  "kept": true,
  "basis": "free-flow",
  "dataDate": "2026-12-25"
}
```

(The numbers show the shape. They are not measured.) `seconds` is one way, from that person to the point, in their mode, without traffic.

| Status | Body | Meaning |
| --- | --- | --- |
| 400 | `{"error": "bad-request"}` | The body does not match this format |
| 401 | `{"error": "unauthorized"}` | Missing or wrong token |
| 422 | `{"error": "outside-area", "id": "m1"}` | That person is outside the covered area, more than 500 m from a road of the map data, or in an area no route may enter (Gaza) |
| 422 | `{"error": "no-fair-point"}` | No street between them that everyone can reach |

`GET /healthz` answers `{"ok": true, "dataDate": "...", "keepOut": "...", "noRoutes": "...", "meetingArea": "..."}` once the data is open. It needs no token. `keepOut`, `noRoutes` and `meetingArea` name the areas in force: where no point may be, where no route may go, and the land where a point has to be.

## Places near the point

`POST /v1/places` with `{ people, point }` answers with up to six places near the point, each with what it costs each person in time. They never move the point. The format, in full, with an example: `docs/designs/2026-12-27-places-near-the-point.md`.

```json
{ "v": 1, "point": { "lat": 32.0771, "lng": 34.7745 }, "places": [], "basis": "free-flow", "dataDate": "2026-12-25" }
```

An empty list is a normal answer. Errors are as above, without `no-fair-point`.

## Where no point may be

The point never lies in the West Bank or Gaza (`docs/designs/2026-12-27-keep-out-areas.md`). `fair_point/keep_out.geojson` holds the areas, and the service does not start without a valid one. To change the line, replace that file and its `tests/fixtures/keep_out_<name>.json`, and start the service again. The routing data does not have to be built again.

The rule is about where the point lies. People inside the areas still get a point, outside them, and a route may pass through.

The point also stays inside the borders and on land: it lies in `fair_point/meeting_area.geojson`. People have to stand in `fair_point/people_area.geojson`, the same outline and 500 m more, or they are refused before any search. The same document says how the two were made ("Inside Israel and on land").

## Work on it

From `apps/fair-point`, with Python 3.13:

```bash
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements-dev.txt
.venv/bin/ruff format --check . && .venv/bin/ruff check .
.venv/bin/mypy
.venv/bin/python -m pytest -q
```

The tests build OSRM datasets for a small made-up town, so they need no download. Compatibility: `osrm-bindings` has wheels for Linux and for Macs with Apple silicon; on Windows run this in WSL.

Build the Israel data and hold a running service to the design's lines:

```bash
python -m fair_point.build_data --pbf israel-and-palestine-latest.osm.pbf --out data
docker build -t fair-point . && FAIR_POINT_TOKEN=<secret> ./run-for-check.sh fair-point
FAIR_POINT_TOKEN=<secret> python -m fair_point.check accuracy --url http://127.0.0.1:8080 --data data --out accuracy
```

On a CI runner `run-for-check.sh` first empties the machine's file cache with `sudo`, so that the container's memory is measured as on a fresh host. Elsewhere it leaves the machine alone, and its memory figures read too low.

## Layout

```
fair_point/
  geo.py            distances and the middle by distance
  keep_out.py       where people may meet and stand, and the ground left
  keep_out.geojson  the areas no point may lie in
  no_routes.geojson the areas no route may enter
  meeting_area.geojson  the land every point lies in
  people_area.geojson   where someone may stand
  candidates.py     the middle zone and thinning to a lattice
  fairness.py       the rule: shortest longest trip, a tolerance, then the lowest average
  engine.py         OSRM tables, with how far OSRM moved each place
  search.py         coarse to fine over the candidates
  contract.py       the HTTP format
  app.py            the WSGI application
  data.py           the data folder and its manifest
  street_points.py  candidates out of an OpenStreetMap extract (build only)
  build_data.py     extract to data folder (build only)
  closed_roads.py   the extract without the roads no route may use (build only)
  walk.lua          how people walk, on top of OSRM's own foot profile (build only)
  cycle.lua         the same for cycling (build only)
  town_streets.lua  which trunk roads both may use (build only)
  places.py         the places a running service can suggest, and which it offers
  build_places.py   two sources to one list of places (build only)
  place_*.py        kinds, names, merging, sources and stops of places (build only, but for kinds)
  check.py          accuracy and speed of a running service on real data, and its places and detours
```

## Data

`build_data` takes the extract from disk and downloads the newest release of Overture Places from its public bucket. A change to the rules for places or roads, `no_routes.geojson` included, changes `BUILD_RULES` in `data.py`: `tests/test_build_rules.py` says to what.

Places © OpenStreetMap contributors, Overture Maps Foundation. Overture's part is under CDLA Permissive 2.0, Apache 2.0 (Foursquare) and CC0 (All The Places); merged with OpenStreetMap the list is under ODbL.

Map data © OpenStreetMap contributors, available under the Open Database License (ODbL) 1.0: https://www.openstreetmap.org/copyright. The extract is Geofabrik's Israel and Palestine. The routing data in the image is a database derived from it and is under the same licence. Whatever shows a point from this service has to show the attribution. `fair_point/keep_out.geojson` is derived from OpenStreetMap by way of Overture Maps, under the same licence; the file names its source.
