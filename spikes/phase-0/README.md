# Phase 0 measurements

Two measurements for the Meet Me Halfway rebuild, taken before any product code is written.
They run in CI (`.github/workflows/phase0.yml`) and write their results to the job summary.
Nothing here ships: the live app in `apps/web` is untouched.

## What is measured

**Routing.** Valhalla is built from the Geofabrik Israel and Palestine extract. Seeded
sessions of 2 to 5 people are drawn at mapped places in Gush Dan, Jerusalem, Haifa and
Be'er Sheva, plus sessions split between two of them. Each asks for one travel-time matrix
against the 300 named cafés nearest the group's centroid, for driving, cycling and walking.
The report gives graph build time, graph size, peak memory and matrix latency.

Two configurations are timed. One forces a single Dijkstra search per person
(`timedistancematrix`) for every travel mode, and is the one held against the lines below.
The other leaves the choice to Valhalla, which for driving runs a bidirectional search
from every person and every venue (`costmatrix`). The first run used only that default
and failed the latency and memory lines, which is why both are now reported, along with
how far their driving times differ.

**Venues.** Cafés in Tel Aviv-Yafo, Haifa and Be'er Sheva are counted in OpenStreetMap
(`amenity=cafe`) and in the latest Overture Places release (primary category `cafe` or
`coffee_shop`): how many, how many carry opening hours, a Latin-script name and contact
details, and how many appear in both sources.

## Lines fixed before the first run

| Measurement | Go when |
| --- | --- |
| Matrix latency | Driving, 5 people by 300 venues: p95 at most 1.0 s, with no request refused |
| Graph build | At most 900 s |
| Memory while serving | Peak resident memory at most 2,048 MB |
| Venue coverage | At least 30 named cafés per city across both sources |

## Limits of these numbers

- Latency is timed in process through Valhalla's Python bindings, on a GitHub-hosted
  runner. A server adds HTTP handling and runs on different hardware.
- Travel times are free-flow. Traffic is a separate Phase 0 measurement.
- The venue step counts what the data holds. Whether a listed café exists and is open
  needs a check against reality; the job uploads a sample list for that.
- City boxes are bounding boxes, so they take in sea and strips of neighbouring towns.
- A café counts as present in the other source when a place within 75 m has a name at
  least 0.6 similar. A café named in Hebrew in one source and in English in the other
  fails that test and is reported as "near only" when a place lies within 30 m.

## Run it

```bash
cd spikes/phase-0
python -m pip install -r requirements.txt
python -m pytest
python -m mmh_phase0.osm_pois --pbf israel-and-palestine-latest.osm.pbf --out pois.json
python -m mmh_phase0.routing_bench --pbf israel-and-palestine-latest.osm.pbf --pois pois.json \
  --workdir work --out-json routing.json --out-md routing.md
python -m mmh_phase0.venue_audit --pois pois.json --out-json venues.json --out-md venues.md \
  --sample-csv sample.csv
```

The tests build a small synthetic street grid, so they need no download.
