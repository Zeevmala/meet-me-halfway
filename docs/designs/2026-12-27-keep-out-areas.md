# Where a meeting point may never be

Status: **proposed, 2026-12-27.** The rule is the owner's (2026-12-27): "the midpoint must never land on the West Bank, Gaza." Which line is meant is his too (2026-12-28): Jerusalem's municipal line, without what lies beyond the separation barrier. He approves how it is kept by merging the pull request that carries this.

## The rule, exactly

Let K be the areas. No point the service returns lies in K: not a new one, and not the one on the screen when it is sent back as `current`. Suggested places, when they come, keep to it with both their door and their stop on the street. The session's fallback, the middle by distance, needs the same check in `apps/session`.

It is about where the point lies. Someone who stands in K still gets a point, outside it, and a route may pass through K. How often that happens is measured below and is a question for the owner.

## How it is kept

- `fair_point/keep_out.geojson` holds K. The service reads it when it starts, and does not start when the file is missing, empty or not clearly areas in degrees.
- Every street point in K is taken out before anything is searched, so no search can return one. The search takes a `Ground`, which can only be had with the areas applied, and not a bare list of points.
- A `current` in K is dropped, and the search answers afresh.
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
4. **Routes through the areas.** Unchanged here. Keeping routes out means building the routing data without those roads.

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

## Checks

- Unit tests on the file, a hole, a shared corner, overlaps, and files that must be refused.
- A property test: with a square kept out of the middle, for any two people, any modes and any `current`, the point is never in the square and is as good as trying every allowed street point.
- On Israel's data, in the workflow: no answer lies in K, for the 92 seeded pairs, for 36 more beside and inside the line, and for 24 within a kilometre of it in Jerusalem and around Latrun. The workflow file is unchanged.
