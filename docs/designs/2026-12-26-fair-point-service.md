# Rebuild, slice 2 (server side): the fair point service

Status: **proposed, 2026-12-26.** It implements the fair-point search of the rebuild plan the owner approved on 2026-12-22, on OSRM (his decision 10). The owner approves this document by merging the pull request that adds it. Everything under "Defaults" was chosen to get the slice built and is not his decision. The client half of this slice (link, map, session wiring) is a separate design and pull request. The design-skeptic's five challenges and their resolutions are at the end; the text above them already includes what they changed.

## The answer

A small stateless HTTP service. It takes two people's locations and travel modes and returns one point on a local street that is fair by travel time, with each person's time to it. Behind it is one container image that holds everything it needs: the code, three OSRM datasets (car, bicycle, foot) and the list of street points, all built from one OpenStreetMap extract by one workflow.

The answer is a place on the map, not a venue. People agree on where exactly to meet near it.

## Scope

In this slice:

1. `apps/fair-point`: the search, the HTTP service, the data build and the Dockerfile.
2. A workflow that tests the code, builds the Israel data, builds the image, and holds the image to accuracy and speed lines for two people on real data.
3. A comparison of places to run it. Nothing is deployed and no account is opened.

Not in this slice: traffic, transit, Valhalla (all open in the plan); venues; times to a place people picked themselves; the client's labelled fallback when the service is down; deployment.

## The rule

For each candidate point, take the longer of the two trips. The best candidate has the shortest longest trip. Every candidate within a tolerance of it counts as tied, and the tied one with the lowest average trip wins (the plan's decision 9). The code is written for any group of two or more, and is tested and measured for two.

## How a request is answered

1. **Read and check.** Two to five people, each with an id, `lat`, `lng` and a mode, and optionally the `current` point the group sees now. Unknown fields are refused.
2. **Look at the middle.** Street points within `reach` times the farther person's distance to the centre, of everyone. Same mode: 1.6, which for two people is the lens from 20% to 80% of the way. Mixed modes: 2.0, the whole lens, because a fair point between a driver and a walker lies close to the walker. Thin them to a lattice of at most `candidates_per_pass` points and ask OSRM for everyone's time to each: one table request per travel mode in the group.
3. **Look everywhere a better point can be, then closer.** The best longest trip so far, T, bounds the rest: nobody gets further than their mode's top speed takes them in T, so every better point lies within that distance of everyone. The rest of that area is looked at once, thinned the same way. Then each pass looks closer around the best few candidates of the whole search that have not been looked at closely, until all of them have been looked at on the finest lattice.
4. **Pick** by the rule, over every point evaluated.
5. **Hold still.** When the request carries `current`, it is one more column in the first table. It is returned again, with fresh times, unless the best point makes the longest trip shorter by at least 60 s and 5% (the live app's margin, `fair-meeting.ts`). Otherwise GPS noise alone would move the marker.

**Where OSRM really put a place.** OSRM moves each coordinate to a road its profile may use, however far that is, and times the trip between those places. When the nearest road is an island cut off from the network, it moves further still, and its own "nearest" service does not say so. So every table is read together with the distance each place was actually moved. A person moved more than 500 m gives `outside-area`. A candidate moved more than 100 m, in anyone's mode, counts as out of reach. Without this a person would be shown a time to somewhere else.

The bound in step 3 was added after the first run on Israel's data, which looked at the middle only. In 7 of 92 pairs a point outside the middle was 40 to 281 s better: across a motorway, a river or a mountain, the fair point is at the crossing. The accuracy line caught it because its reference looked wider than the search.

## Candidates

Points on streets where a person can stop: secondary and smaller, no tunnels, bridges or private roads (the rule of `spikes/phase-0/street_points.py`). Each street gets its mapped nodes and a point at least every 50 m between them, because a long straight street has nodes only at its ends. Then one point is kept per 100 m cell.

The spike kept one per 250 m. That is coarse for the simple case: for two people walking who are 800 m apart it leaves about ten candidates, and 125 m is a minute and a half on foot.

## HTTP

`POST /v1/fair-point` and `GET /healthz`. The full format is in `apps/fair-point/README.md`; version 1, JSON, `lat`/`lng` and mode words as in `apps/session`.

- The caller is a server and sends a bearer token. The service refuses to start without one.
- Locations travel in the body, never in a URL, and are never logged or stored. The session's privacy promises then need no new line for this service.
- An error is a code and, for `outside-area`, the id of the person. No street in the zone, or none that everyone can reach, is `no-fair-point`.

## Data build

One command turns a PBF extract into a data folder: three OSRM datasets, `street_points.npy` and `manifest.json` (date of the map data, engine version, counts, the extract's checksum). The service refuses a folder whose engine version is not its own, because OSRM's files are only valid for the version that wrote them.

The extract is Geofabrik's *Israel and Palestine*. About one download in four was refused in the spike's CI runs. The refusal belongs to the runner: trying again from the same one does not help. So three runners try, the file is checked against Geofabrik's published MD5 and kept in the Actions cache for the week, and the newest kept file is used when all three fail. The manifest carries the date of the data that was used, so a fallback is visible.

The data is a database derived from OpenStreetMap, under ODbL. The image and the README carry the attribution, and the app has to show "© OpenStreetMap contributors" on the map.

## Process model

OSRM's Python binding holds Python's interpreter lock while it computes a table (measured 2026-12-26: four threads took four times as long as one). Threads therefore add nothing, and an async server would be blocked by every request. The service is a plain WSGI application under gunicorn with synchronous workers: one process answers one request, the operating system queues the rest. Each worker maps the datasets from disk instead of loading them, so workers share one copy in memory.

## Dependencies

Runtime: `osrm-bindings` (the OSRM project's own Python package, already used by the spike), `numpy`, `gunicorn`. Data build: `osmium`. Development: `pytest`, `hypothesis`, `ruff`, `mypy`. All pinned.

Why Python, when the plan put the search in TypeScript inside the session object: the search makes several table requests of hundreds of points each. Next to the engine they are function calls. From the session object they would be several round trips of tens of kilobytes, and the object would have to hold the street points too. It is also the stack default for a new service. The session object keeps what is stateful: when to ask again and what everyone sees.

## Checks

- **Property tests** (Hypothesis, fixed seed): thinning keeps at most the limit and only input points; the zone holds only points within its radius of everyone; the pick is never worse than the best by more than the tolerance; swapping the two people swaps the times and nothing else.
- **A brute-force oracle** on a small synthetic network with real OSRM datasets: the search equals trying every point.
- **On the real data, in the workflow**, through HTTP against the container, for seeded pairs of people in and between Gush Dan, Jerusalem, Haifa and Be'er Sheva, in every mode and in mixed modes.

Lines, fixed before the first run, for two people:

| Measurement | Go when |
| --- | --- |
| Longest trip, against trying every point that could be better | at most 30 s worse at p95, in every mode group |
| Time to answer, measured by the caller, container held to 0.5 CPU and 4 GB | p95 at most 1.0 s over all pairs. Since 2026-12-27 also for each kind of pair, with 2.0 s for two cities |
| Reported time against OSRM's own route to the returned point | within 2 s for every person |
| How far OSRM moved the returned point, in each person's mode | at most 100 m |
| Errors | none |

## Results, two people, 2026-12-26

Every line holds. Map data of 2026-12-25, 358,209 street points, 92 seeded pairs that were not used to choose the search's numbers, through HTTP against the container on a GitHub runner.

| Pairs | n | Longest trip worse than the best possible, p95 | max | Gap between the two trips, median | Longest trip shorter than at the straight-line middle by, median |
| --- | --- | --- | --- | --- | --- |
| Driving, one city | 20 | 10 s | 10 s | 13 s | 92 s |
| Cycling | 16 | 8 s | 8 s | 42 s | 210 s |
| Walking | 16 | 4 s | 6 s | 41 s | 387 s |
| Driving and walking | 16 | 7 s | 8 s | 35 s | 18 min |
| Driving and cycling | 12 | 9 s | 9 s | 62 s | 332 s |
| Driving, two cities | 12 | 10 s | 22 s | 101 s | 12 min |

The longest trip was shorter than at the straight-line middle in all 92 pairs. Reported times match OSRM's own route within 0.5 s. A gap stays where the road network has no place in between, or where the last 10 s of tolerance buy the other person a shorter trip.

| Container held to | Median | p95 | Pairs in two cities, p95 |
| --- | --- | --- | --- |
| 0.5 CPU, 4 GB (the line) | 0.30 s | 0.71 s, and 0.84 s in a second run | 1.55 s |
| 1 CPU, 2 GB | 0.16 s | 0.49 s | 0.77 s |
| 2 CPU, 4 GB | 0.16 s | 0.50 s | 0.76 s |
| 0.25 CPU, 1 GB | 0.60 s | 1.73 s | 3.15 s |

Looking only at the middle, as the first version did, would have been 82 s worse at p95 and an hour and a half at most.

Pairs in two cities are judged against a thinned reference: their zones hold more than 100,000 street points, so the best of 100,000 spread evenly stands in for the best of all. For them "worse than the best possible" can be understated by what a point between two of those would have saved. Every other group is judged against every point.

One walking pair in 16, 1.9 km apart in Haifa Bay, got a two-hour walk to its fair point. The section on walking and cycling below has the cause.

## Walking and cycling (added 2026-12-27)

**Cause.** The walking pair is 218 minutes apart by OSRM's stock foot profile, 18 km around for 1.9 km. That profile walks on no way tagged `highway=cycleway` or `highway=trunk` unless a mapper added `foot=yes`. The shortest real way crosses the Kishon on shared paths that are mapped as cycleways, or along a main street mapped as a trunk road. With both allowed it is 6.5 km. The rest is a real river.

The stock bicycle profile leaves trunk roads out as well. In Haifa that takes away HaAtzmaut Street: a ride of 1.1 km into downtown takes 22 minutes instead of 8.

**Elsewhere.** Measured on Overture's copy of the OpenStreetMap roads, with a model of each profile. The walking model gives the Haifa pair OSRM's own answer. Walks are 0.4 to 3 km apart, rides 1 to 8 km.

| Trips that get shorter with the ways below | Haifa | Be'er Sheva | Jerusalem | Gush Dan |
| --- | --- | --- | --- | --- |
| Walks, by more than 5 minutes | 2% | 3% | 4% | 1% |
| Rides, by more than 3 minutes | 45% | 8% | 8% | under 1% |
| Rides, if every trunk road were allowed | 50% | 29% | 12% | 5% |

So it is not one odd pair. It probably explains part of the walks on which OSRM and Valhalla disagreed in `spikes/phase-0`; that was not checked.

**Fix.** `walk.lua` and `cycle.lua` are the stock profiles with these ways added.

- On foot: a cycleway, unless it is tagged `foot=no`.
- On foot: a trunk road that is a street. It has a pavement, or nothing says it has none and its limit is at most 70 km/h. Roads between towns have 80 or more.
- By bicycle: a trunk road with a limit of at most 70 km/h.

A fast trunk road, or one of unknown limit, stays closed to both. For Be'er Sheva that has a price: many of its rides would be shorter on trunk roads with a limit of 80 or 90. Suggesting those to people who are only going to meet is a safety choice, and this is the careful side of it. A limit is a stand-in for how a road feels, so a trip can still lead along an unpleasant one. The stock profiles do that already on primary roads of any speed.

**Result on Israel's data.** The Haifa pair is 74 minutes apart instead of 218, and each of the two now walks 38 instead of 87 and 128. The Haifa ride takes 9 minutes. Of the 92 pairs, seven have a longest trip at least a minute shorter, five of them in Haifa.

2,000 trips for each mode and region, as a multiple of what the straight line would take:

| | Walking, median | over 3 times | Cycling, median | over 3 times |
| --- | --- | --- | --- | --- |
| Gush Dan | 1.3 | 2.2% | 1.5 | 1.4% |
| Jerusalem | 1.4 | 1.9% | 1.6 | 1.2% |
| Haifa | 1.4 | 1.8% | 1.9 | 5.2% |
| Be'er Sheva | 1.3 | 2.2% | 1.5 | 2.9% |

What is left over 3 times was not looked into one by one. Motorways, railways and streams with few crossings do that for real.

**Held by.** A small map with one way of each kind, routed by OSRM itself in both modes. On the real data: the Haifa walk at most 100 minutes, the Haifa ride at most 14, and the table above in every run, so that the next gap shows.

## Defaults

Each is mine, not the owner's, and each is one constant.

- Tolerance **10 s**. It was 30 s in the first draft. Measured over 20 pairs of drivers, 30 s widened the gap between the two people's trips from 8 s to 49 s at the median and saved 6 s of average trip. With two people a tolerance buys almost nothing and costs fairness, so only a small one is left.
- Candidate cell **100 m**, moved at most **100 m**; a person moved at most **500 m**. Zone reach **1.6** and **2.0**, at least 300 m wide for people who stand close together.
- Up to **400** candidates a pass, following the best **4**. The workflow reports other numbers beside it.
- Top speeds for the bound: 110, 21 and 5 km/h, above anything the three OSRM profiles use, and the search uses **60%** of them. The full speeds are a proof, and the reference in the workflow uses them. Nobody averages them in a straight line, and at 60% the search took two thirds of the time and lost nothing on the measured pairs.
- A later pass may ask about a point again. Leaving out those already asked was tried on 2026-12-27: it saved 8 ms at the median and put one pair of 92 half a minute further from the best, because the thinning then falls on other points.
- Two worker processes.
- Two to five people accepted, because a session holds five.
- The image is published only when someone runs the workflow by hand on `main` and ticks "publish". A schedule comes with the first deployment; until then nothing would use it.

## Where to run it

What it needs, measured in the workflow with the container held to each size: 1.3 GB of memory at the peak (about 0.1 GB of its own and 1.2 GB of data files that the system can drop and read again), 2 GB of disk, and half a CPU to stay inside the speed line. Prices were read on the hosts' pages on 2026-12-26 and exclude VAT.

| Host | Size | Cost a month | For | Against |
| --- | --- | --- | --- | --- |
| **Cloudflare Containers** | `standard-1`: half a CPU, 4 GiB, 8 GB disk | about $27 if it never sleeps; a few dollars if it sleeps when nobody is searching. On top of the $5 plan the session service needs anyway | The same account and the same deploy as the session service. The service gets no public address, so no domain, certificate or server to patch | The first search after a sleep waits for a start, "often 1 to 3 s" by Cloudflare's own page. Images must be pushed to Cloudflare's registry, and it needs a small Worker in front |
| Hetzner CX23 | 2 shared CPUs, 4 GB, 40 GB disk | €5.99 | Cheapest that is always awake, and fastest of the three | A second account, a server to patch, and a host name with a certificate before a Worker can call it. The page showed all three small plans as unavailable to order that day |
| Fly.io | 2 shared CPUs, 2 GB | $13.39 in its cheapest region (US); the European price did not load | Runs the image as it is, sleeps and wakes | A second account, and 2 GB leaves little room |

**Pick: Cloudflare Containers.** The owner opens that account for the session service in any case, and one account, one deploy and no public address are worth more now than the roughly $20 a month between it and Hetzner at full load. The image has nothing from Cloudflare in it, so moving to Hetzner later is the one `docker run` line in the README. None of the three was tried: that needs an account.

## What this does not show

- Whether OSRM's times are right. They are free-flow and have never been held against real trips. The owner's 30 timed trips are that check.
- The map data covers the West Bank and Gaza as well as Israel, and nothing here keeps a suggested point or a route out of any area. Which areas to leave out is the owner's decision, and `docs/brain/DECISIONS.md` records that the service is not public before it is made.
- Speed on the host that will run it.

## Challenges (design-skeptic, 2026-12-26)

Shortened here; the experiments ran on a synthetic street grid.

1. **The snap checks did not see where OSRM really puts a point.** The draft trusted OSRM's nearest road. On an isolated block 970 m from the network, `Nearest` said 0 m while `Table` and `Route` both timed the trip from 970 m away, so the "same as the route" line passed too.
   - Resolution: changed. The moved distance is read from every table answer, for people and candidates. The test town has a cut-off block, and the workflow has a line for it.
2. **The caller was told to hold the point still with nothing to hold it with.** With 10 m of position noise the point moved in 12% of repeats for two drivers standing still, by up to 274 m at p95, while the old point was still as good.
   - Resolution: changed. `current` in the request, `kept` in the answer. Times to a place people pick themselves are a later slice.
3. **With a driver and a walker, a small tolerance makes the walker walk far to save the driver little.** Each km walked takes 12 minutes and saves the driver about 2.
   - Resolution: kept, and measured. The shortest longest trip is the owner's rule (decision 9), and two people who travel the same way are the simple case. The workflow prints both people's minutes at five tolerances for every kind of pair. For a driver and a walker, the median pair meets after 7.4 and 7.0 minutes at 0 s; at 120 s the driver comes to the walker's door in 8.7.
4. **"One point per 100 m cell" was not what the spike's rule produces.** It used mapped nodes only; an 800 m straight street had two candidates, and two walkers at its ends had none between them. The reference uses the same list, so no line would show it.
   - Resolution: changed. Points every 50 m along each street, with a test of that street. An empty zone is `no-fair-point`.
5. **The test pairs themselves can put a point inside the West Bank, and nothing binding says so.** The straight middle of Jerusalem and Haifa, and of Jerusalem and Be'er Sheva, lies there.
   - Resolution: changed. A dated line in `docs/brain/DECISIONS.md`: not public until the owner decides which areas are left out. Not built, because leaving out points is a filter on a list and keeping routes out changes the OSRM build, and which one is wanted is his to say.
