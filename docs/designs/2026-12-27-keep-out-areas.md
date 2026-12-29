# Where a meeting point may never be

Status: **proposed, 2026-12-27.** The rule is the owner's (2026-12-27): "the midpoint must never land on the West Bank, Gaza." Which line is meant is his too (2026-12-28): Jerusalem's municipal line, without what lies beyond the separation barrier. He approves how it is kept by merging the pull request that carries this.

## The rule, exactly

Let K be the areas. No point the service returns lies in K: not a new one, and not the one on the screen when it is sent back as `current`. Suggested places, when they come, keep to it with both their door and their stop on the street. The session's fallback, the middle by distance, needs the same check in `apps/session`.

It is about where the point lies. Someone who stands in the West Bank still gets a point, outside it, and a route may pass through there. The owner settled that on 2026-12-28: "Routes can cross". How often it happens is measured below. Gaza has a stricter rule, next.

## No route enters Gaza (added 2026-12-28)

The owner's answer on routes that cross the areas (2026-12-28): "Never in Gaza." So no route, midpoint or suggested place is there, for any way of travelling.

- **How.** `fair_point/no_routes.geojson` holds Gaza, the same ring as in K with its 50 m margin. The data build takes every road in it out of the map before OSRM reads it (`closed_roads.py`). What is not in the data cannot be routed over, whatever is asked. The other way was to mark those roads and ask OSRM to leave them out on each request, which has to be right in every call.
- **A road that crosses the edge keeps its parts outside.** Leaving such roads out whole would have closed 113 km of road that is not in Gaza, much of it along the fence on the Israeli side. The cut is tested every 10 m along each road, so one that clips a corner between two mapped positions is cut too.
- **Someone who starts in Gaza gets no midpoint.** The service answers `outside-area` with that person's id, as for anyone outside the map, and the app says "Only Israel is covered for now". Without this rule, a person just inside the line would be moved to the nearest road outside and given a route from there.
- **A changed area needs a new build.** The file is part of the build's fingerprint, so the workflow builds anew and the service refuses data built with another one. This is unlike K, which is applied at start.
- **The West Bank is not in this file,** by the owner's choice. Closing it would also close Highway 443, and Highway 1 at Latrun, where 1.7 km of it is on the West Bank side. If that ever changes, its rings go into the same file.

Measured on Israel's data on 2026-12-28 (map data of that week): 16,909 ways reach into Gaza, and 137 parts of them outside it are kept. Of 16,954 places on Gaza's streets, none gets a road there, in any mode. 40 pairs with Gaza between them have a route in every mode, and none of the 120 routes enters. 12 of 12 people inside are refused. No route to any of the 124 points in the point's own check enters.

The rule covers the times and the choice of the point. The way there is shown by the navigation app each person opens, and this service has no say in it.

## Inside Israel and on land (added 2026-12-28)

The first full review found that only the West Bank and Gaza were excluded, so a point could lie abroad or in water. The owner was offered "a rule that keeps midpoints inside Israel and on land" and answered "Prepare the fixes" (2026-12-28). It adds to the rules above and changes none of them.

Let M be the covered land. Every point, every suggested place and its stop lie in M and outside K. A `current` outside M is dropped.

- **`fair_point/meeting_area.geojson` holds M:** the land inside the outer borders and the coast. It includes the West Bank and Gaza, because K takes them away with its own margin, and one line drawn twice is a line that can disagree with itself. So M alone is never enough.
- **`fair_point/people_area.geojson` holds where someone may stand:** the same outline with its lakes filled and 500 m more. Someone outside it gets `outside-area` before anything is searched. Until now someone in another country cost a full first look. The 500 m is the distance to a road that the search already allows, so a phone's error at a beach or beside a border refuses nobody who was served before for standing in Israel.
- **Two files and not one,** because a point has to be on land and a person need not be: at the waterline, or on a boat on the Kinneret.

What the outline had to take a side on. Each is a default and not the owner's word, chosen to take away nothing on land that the rules allowed before:

| | |
| --- | --- |
| The Golan | In, with Ghajar, Majdal Shams and Har Dov, up to the line OpenStreetMap draws for the Golan subdistrict. The strip beyond it with Quneitra is out |
| Latrun's no man's land, East Jerusalem | In, as before |
| The border with Lebanon, Syria, Jordan and Egypt | As OpenStreetMap maps it, with no margin either way. Naharayim is in Jordan, so it is out |
| The coast | OpenStreetMap's coastline, 15 m further out, so quays, marinas and breakwaters are land. Open piers and jetties are not |
| Lakes | The Kinneret, the Dead Sea and its two evaporation ponds are water, starting 30 m from the shore. Smaller reservoirs, the largest 1.4 km², are not cut out |

| The files | |
| --- | --- |
| Source | OpenStreetMap relations 1473946 (Israel), 11585174 (Golan), 12331025 (West Bank), 1473938 (Gaza) and 13950791 (no man's land), its coastline and four lakes, by way of Overture Maps divisions and base, release 2026-12-16.0 |
| Licence and CRS | As for K |
| Simplified | M by at most 5 m, the people's outline by at most 50 m |
| Size | 10,500 positions and 208 kB, and 901 positions and 17 kB |

Against the road network of the same release: of 5.6 million positions of roads on this side of the borders, 62 lie outside M, nearly all on piers and jetties. Of 2.58 million positions of roads across the borders, none lies in M.

Measured on Israel's map on 2026-12-29, through HTTP against the container:

- The extract does reach across the borders. 18,451 of its 358,224 places on streets lie outside M, 13,912 of them by more than 500 m.
- Seven pairs of towns whose middle on the map is abroad or in water, and 40 seeded pairs beside the outer line, all get a point, and every one lies in M. Haifa and Ashdod meet north of Tel Aviv (54 and 52 minutes), Metula and Shlomi on the road between them (39 each), Tiberias and Ein Gev at the south of the Kinneret (14 each).
- The same 47 pairs were searched without the outline too. None of them would have got a point beyond it, because hardly any road joins across a border. So for travel times the outline is a guarantee and seldom a change. The middle by distance is where it matters.
- People in Bint Jbeil, Irbid, Aqaba, Dahab and Damascus and at sea off Netanya are all refused.
- Of the 92 seeded pairs in and between four cities, one point moved: a pair from Haifa and Be'er Sheva, where many points are as good as one another. Its list of places changed with it, and no other list did.

**Not covered by this:** a route may still run over a road abroad where the map data joins one at both ends, as at the Naharayim, Sheikh Hussein, Allenby and Eilat crossings. It happened for 1 of the 47 pairs: from the southern Golan and the Yarmouk valley, 47 minutes each. The rule is about where the point lies. Taking those roads out of the data, as is done for Gaza, would settle it, and it is a rule about routes that the owner has not been asked about.

## How it is kept

- `fair_point/keep_out.geojson` holds K. The service reads it and the three other files when it starts, and does not start when one is missing, empty or not clearly areas in degrees.
- Every street point in K or outside M is taken out before anything is searched, so no search can return one. The search takes a `Ground`, which can only be had with the areas applied, and not a bare list of points.
- A `current` in K or outside M is dropped, and the search answers afresh.
- When every street in the middle is in K, the first look widens, doubling up to six times, until it finds an allowed street. The best trip found then bounds the second look, as always, so the answer is the best allowed point and not merely the first one.
- The areas are applied at start and not when the data is built. A new line needs a new file and a restart, and the kept routing data stays good.
- `/healthz` names the areas in force, so what a running service keeps out of can be checked from outside.

The test is even-odd ray casting over all street points at once (358,000 points in 0.07 s). It agreed with Shapely on every one of 360,000 random points.

## The file

| | |
| --- | --- |
| Source | OpenStreetMap relations 12331025 (West Bank) and 1473938 (Gaza), without 1381350 (Jerusalem) up to the separation barrier as OpenStreetMap maps it, by way of Overture Maps divisions and base, release 2026-12-16.0 |
| Date | West Bank as of 2026-11-02, Jerusalem 2026-11-03, Gaza 2026-10-10 |
| Licence | ODbL 1.0, © OpenStreetMap contributors, Overture Maps Foundation |
| CRS | WGS84 (EPSG:4326), longitude first. Merged, widened and simplified in Israeli TM (EPSG:2039), where a metre is a metre |
| Margin | Widened by 50 m, then simplified by at most 10 m. The result contains the source everywhere, with 40 m to spare at the least |
| Size | 2,700 positions, 59 kB, small enough for the session's Worker to carry too |

The margin has two jobs. It makes simplifying safe, because the simplified line can only err outwards. And it covers a line whose own position on the ground is not certain to the metre. The tests hold it: 120 places on the source's own line are inside, and 120 places 5 m beyond the file's line (42 to 60 m beyond the source's) are outside.

## Which line

Settled by the owner on 2026-12-28: "Municipal line", and for Kafr Aqab and the Shuafat camp, which are in the municipal area but beyond the separation barrier, "Keep them out". The file is `municipal-line-to-the-barrier`: the West Bank without the part of Jerusalem's municipal area on the city's side of the barrier, and Gaza.

1. **East Jerusalem** (70 km²) is allowed, and people there get points near home. Kafr Aqab (1.9 km²) and the Shuafat camp (1.1 km²) are out, because one of the two people could face a checkpoint. For the same reason so are the strips between the barrier and the city line, 1.8 km² in all and nearly empty: that part is a default and not the owner's word. The Mount Scopus enclave, a gap in the Green Line, is simply part of the city.
2. **The no man's land around Latrun** (50 km²) is allowed. This is a default and not the owner's word. It belongs to neither side of the 1949 line, and Shilat, Lapid, Kfar Ruth, Neve Shalom and part of Maccabim-Re'ut stand in it. The West Bank side of Latrun, with the monastery and Canada Park, stays out.
3. **When no allowed point is good,** the best allowed point is shown like any other, with each person's trip beside it, and nothing more is said. The numbers below are why. It is far only for people who are themselves inside the areas, and their own trip time already tells them so. When no allowed point can be reached at all, the service answers `no-fair-point` and the app says that it found none.
4. **Routes through the areas.** Settled on 2026-12-28: never in Gaza, and through the West Bank they may go. See "No route enters Gaza".

South of the city, two slivers of the West Bank (1.5 hectares together) lie between the municipal line and the 1949 line, near Ramat Rachel. They are kept out like the rest.

## What it costs, measured

Map data of this week, the municipal line up to the barrier, through HTTP against the container, on 2026-12-28. 92 seeded pairs in and between four cities, 36 pairs of drivers drawn beside and inside the line, and 24 pairs of drivers within a kilometre of it on the allowed side, in Jerusalem and around Latrun. **No point lay inside.** "The rule adds" is the longest trip to the point against the best one if every street were allowed. "Crosses" counts pairs in which someone who starts outside is routed through the West Bank.

| Pairs | Who starts inside | n | The rule adds, median | max | Crosses |
| --- | --- | --- | --- | --- | --- |
| Seeded | nobody | 91 | 0 min | 0.6 min | 7 |
| Seeded | one person | 1 | 0.2 min | 0.2 min | |
| Drivers near the line | nobody | 7 | 0 min | 0.2 min | 1 |
| Drivers near the line | one person | 12 | 2.0 min | 4.6 min | 6 |
| Drivers near the line | both | 12 | 14 min | 26 min | |
| Close to it, Jerusalem | nobody | 12 | 0.1 min | 1.5 min | 9 |
| Close to it, Latrun | nobody | 12 | 0 min | 3.2 min | 3 |

- For two people who start outside, the rule costs at most 0.6 minutes in 91 seeded pairs, and at most 3.2 right beside the line. The 0.6 is a pair from Haifa and Be'er Sheva, 75 minutes each, where many points are as good as one another and the search settled on another one.
- The line is used and not only drawn: 9 of the 12 pairs close to it in Jerusalem meet in East Jerusalem, and 9 of the 12 around Latrun meet in the no man's land. The Green Line kept both out.
- Choosing the municipal line took the worst case of the seeded pairs from 24 minutes to 0.2. That was a walk from the north of East Jerusalem.
- All seven seeded crossings have someone in Jerusalem.
- Five of the 36 pairs near the line got no point. In four, someone stood across the Jordan river, where the map holds loose ends of Jordan's roads, and in one on open ground near Lahav: more than 500 m from a road a car may use, so the app says that only Israel is covered.

## In the session (added 2026-12-28)

`apps/session` reads the files as they are when it starts, and does not start with a bad one. So there is one line and not two. The two files of the covered area count too (since the review of 2026-12-28): what lies outside `meeting_area.geojson` counts as K for every point and place, and someone outside `people_area.geojson` counts as standing where no route may go. This is where it uses them:

| When | What the session does |
| --- | --- |
| The service can't answer, and the middle by distance lies in K | No point: `{ kind: "none", reason: "not-yet" }`. The phones say "No midpoint yet", and the service is asked again after 30 s, as after any failure. The middle is never moved to the edge of K: without routing nobody can say that such a place can be reached |
| The service answers with a point in K | The same as no answer. The service keeps to K itself, so this is a second look |
| Someone stands where no route may go, or outside the covered area | No point: `outside-area` with that person's id. The service would say the same, so it isn't asked, and where that person is goes nowhere. This goes before a travel-time point held from earlier. It is looked at again when they have moved |
| A stored session is read back after a new line came into force | A midpoint, a suggestion or an agreed place that K now covers is forgotten, and the service is asked afresh |

`not-yet` is a new reason in the snapshot. Nothing is deployed, so protocol version 1 is extended in place, as before. Two people with no middle at all, on opposite sides of the globe, still get `no-fair-point`.

**Nobody can suggest a place in K,** by a late tap on a point that is gone or by naming a place of their own. The session refuses it, the phone shows what is on offer now, and nobody else sees it. Today's screens only offer the midpoint, so this takes nothing away.

## Checks

- Unit tests on the file, a hole, a shared corner, overlaps, and files that must be refused.
- A property test: with a square kept out of the middle, for any two people, any modes and any `current`, the point is never in the square and is as good as trying every allowed street point.
- On Israel's data, in the workflow: no answer lies in K, for the 92 seeded pairs, for 36 more beside and inside the line, and for 24 within a kilometre of it in Jerusalem and around Latrun. The workflow file is unchanged.
- For the outline: named places on both sides of every border, on the coast and in the lakes, 240 samples 25 m from the source's own line, the two middles of the review, and a test that nobody abroad starts a search. On Israel's data, in the workflow, the pairs under "Inside Israel and on land". Each of its lines is also shown to fail, on a made-up outline.
- For Gaza, unit tests on the cut and a small map routed by OSRM in all three modes: the way through is taken before the cut and never after it. On Israel's data, in the workflow: every street point in Gaza is given to OSRM, and none may get a road that is in Gaza; 40 pairs with Gaza between them are routed in each mode, and no route may enter; 12 people in Gaza are all refused; and no route of the 152 pairs may enter.
