# Phase 0 measurements

Two measurements for the Meet Me Halfway rebuild, taken before any product code is written.
They run in CI (`.github/workflows/phase0.yml`) and write their results to the job summary.
Nothing here ships: the live app in `apps/web` is untouched.

## What is measured

**Time to a fair meeting point.** The product's core is a point on the map that is fair
in travel time; where exactly people meet near it is theirs to agree. Valhalla is built
from the Geofabrik Israel and Palestine extract. Candidate points are places on local
streets (secondary and smaller, no tunnels, bridges or private roads), one per 250 m
lattice cell. Seeded sessions of 2 to 5 people are drawn at mapped places in Gush Dan,
Jerusalem, Haifa and Be'er Sheva, plus sessions split between two of them.

For each session the search takes the street points in the middle of the group and runs
coarse to fine: at most 300 candidates over the whole zone, then finer lattices around
the candidate with the shortest longest trip, down to 250 m. The fairness rule (shortest
longest trip within a tolerance, then lowest average) is applied once, over every
candidate evaluated. Three ways of asking are timed: one request per person sent to a
pool of workers at once, one request for the whole group, and a single request over up
to 2,000 candidates, which is the reference for accuracy.

The first run of this search showed that a request's time barely grows with its
candidates, so each extra pass repeats the whole search. A fourth way was added for
that reason: one pass over up to 2,400 candidates, one request per person in parallel.
It is held against the same lines, with coarse to fine as its accuracy reference.

**Venues.** Cafés in Tel Aviv-Yafo, Haifa and Be'er Sheva are counted in OpenStreetMap
(`amenity=cafe`) and in the latest Overture Places release (primary category `cafe` or
`coffee_shop`): how many, how many carry opening hours, a Latin-script name and contact
details, and how many appear in both sources. Venues are a feature beside the meeting
point, so this no longer decides whether the core works.

## Lines fixed before the first run

| Measurement | Go when |
| --- | --- |
| Time to a fair point | Driving, 5 people, one request per person in parallel: p95 at most 1.0 s, with no request refused |
| Memory while serving | Workers' peak resident memory, summed, at most 2,048 MB |
| Accuracy of the search | Its best longest trip is within 60 s of the exhaustive search's at p95 |
| Venue coverage | At least 30 named cafés per city across both sources |

## Earlier runs

The first routing measurement (`mmh_phase0.routing_bench`, no longer run in CI) timed
five people against the 300 cafés nearest the centroid. With Valhalla's default
algorithm for driving it took 5.4 to 8.2 s at p95 and over 3 GB. Forcing one search per
person (`timedistancematrix`) brought that to 2.6 s and 452 MB, still over the 1.0 s
line, with graph build at 24 s against a line of 900 s. Those results, and the owner's
correction that the meeting point and not a venue is the core, led to the point search
above.

## Limits of these numbers

- Latency is timed through Valhalla's Python bindings, on a GitHub-hosted runner with
  one worker process per CPU. A server adds HTTP handling and runs on different hardware.
- Each worker loads the routing graph itself, so the summed memory overstates a server
  that maps one shared graph file.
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
python -m mmh_phase0.street_points --pbf israel-and-palestine-latest.osm.pbf --out streets.json
python -m mmh_phase0.point_bench --pbf israel-and-palestine-latest.osm.pbf --pois pois.json \
  --street-points streets.json --workdir work --out-json point-search.json --out-md point-search.md
python -m mmh_phase0.venue_audit --pois pois.json --out-json venues.json --out-md venues.md \
  --sample-csv sample.csv
```

The tests build a small synthetic street grid, so they need no download.
