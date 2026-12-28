# Rebuild, slice 3: places near the fair point

Status: **proposed, 2026-12-27.** The owner approves this document by merging the pull request that carries it. It implements the plan's Phase 1 item "places of any kind near it as optional suggestions" and his correction of 2026-12-22: the geographic point comes first, and a place can be a café, a bar, a restaurant, a parking lot, a bench, a spot on the beach or anything else. Everything under "Defaults" was chosen to get the slice built and is not his decision. The design-skeptic's five challenges and their resolutions are at the end; the text above them already includes what they changed.

## The answer

Two people see their fair point. Under it is a short list of real places close by: "Café Nahat, no extra time", "Meir Garden, +2 min for Dana", "Parking lot, +1 min for both". They can pick one, or stay with the point. Nothing on the list ever moves the point.

## Scope

1. **The place data**: a build step in `apps/fair-point` that turns the OpenStreetMap extract and Overture Places into one list of places for Israel's map data, duplicates merged.
2. **A second question to the service**, `POST /v1/places`: people and a point in, up to six places out, each with what it costs each person in time.

Not in this slice: asking and showing (the next one, in `apps/session` and `apps/meet`; what it has to do is under "Who asks"); opening hours, ratings and photos (decision 3: an "Open in Google Maps" link stands in); searching for a place by name; learning from what people pick.

## Which places

| Group | Kinds |
| --- | --- |
| Eat and drink | `cafe`, `restaurant`, `bar` |
| Outdoors | `park`, `beach`, `viewpoint`, `square`, `bench` |
| Practical | `parking`, `station`, `mall`, `fuel` |

`parking` and `fuel` are offered only when someone drives. Car parks tagged private, for permits or for customers are left out. Most are not tagged: 82% of those here say nothing about who may use them, so the client can say "Parking lot" and never "public". Small unnamed ones (under 400 m², about fifteen cars) are left out too, and so are unnamed parks under 1,000 m².

**Sources.** Eat and drink, and malls, come from both OpenStreetMap and Overture. The rest comes from OpenStreetMap only: Overture's Israeli parks are mostly businesses filed under "park" (1,408 of them, 29% with a Latin-script name), and it holds 129 car parks where OpenStreetMap holds about 14,900. An Overture place counts only when a street of the extract is close to it (see the next section), so the places cover what the routing covers and nothing here draws a line of its own.

**Which are trusted.** Overture says how likely a place is to exist ("confidence", 0 to 1, by its own account a relative filter and not a probability). A place only Overture knows needs at least 0.7, which keeps 59% of its cafés and 53% of its restaurants. A place OpenStreetMap also has needs nothing more. Places marked closed are left out, which today is almost none: Overture carries no such mark for these places.

## Where a place is, for a trip

A café's own coordinate is a poor target for a route: the nearest road may be the motorway behind it. So the build gives each place a **stop**: the nearest point on a street where people can meet (the same rule as the fair point's candidates) whose straight line to the door crosses no motorway, trunk road or railway at ground level. Trips are timed to the stop, and the walk from the stop to the door is added at 5 km/h, for everyone. A place with no such stop within 150 m (400 m for a beach) is left out.

The answer carries both, because people are sent somewhere too: a car is sent to the stop, and someone on foot or on a bicycle to the door.

A large park or beach has no one place. Its edge is cut into stretches of about 400 m, and each stretch is a place of its own, at the point of the edge closest to a street. The list never shows the same park twice.

## Which are offered

1. The six nearest of each kind within 2 km of the point, in a straight line. At most 72.
2. Everyone's time to each of them **and to the point itself**, in the same table, one request per travel mode. The difference is what the place costs. Taking the point's times from an earlier answer would mix in how far people moved since.
3. A place is dropped when it makes anyone's trip more than 5 minutes longer than the point does. (The first draft said 3. That is 250 m on foot, and left four walking pairs in ten with fewer than three places.)
4. The rest are ordered by the whole minutes they cost the one who pays most. (Until 2026-12-28 steps 3 and 4 went by the longest trip alone. That hides a cost: when one drives 25 minutes and the other walks 5, a café that is far for the walker leaves the longest trip as it was.) A difference under a minute is not one a person sees, or one free-flow times can support. Within a minute: a place with a name first, in any script, then one that both sources know, then the nearest to the point.
5. Six are taken: the best of each group, then down the order, with at most two of a kind, at most one bench, car park or petrol station, and never two of a kind that would read the same: two without a name, or two branches of one chain. They are listed in the order of step 4.

**How the trade-off shows.** Each place carries, for each person, the seconds to it and the seconds more (or less) than to the point. The client says "no extra time" under half a minute, and otherwise names the person: "+3 min for Dana".

An empty list is a normal answer. The point stands on its own.

## Names

The app is in English only, and most names are not. Of Overture's places here, 52% of cafés and 42% of restaurants have a Latin-script name.

`name` is English, and never made up: a Latin-script name from either source, or the English name of a chain whose Hebrew name the place's own begins with, from a short committed list ("ארומה" is "Aroma"). Otherwise it is null.

`localName` is the name in its own script, as it is on the sign.

When `name` is null the client shows the kind and the sign: "Café · קפה נמרוד". The sign's own name helps someone find the door, and an invented one does not. Both ways of inventing one were tried on OpenStreetMap's own pairs of Hebrew and English names (about 41,000 in Israel). Spelling letter by letter got 17% of unseen words exactly right and wrote "ntnal" for Netanel, because Hebrew leaves out vowels. Translating word by word turned לחם ארז, a bakery, into "bethlehem erez".

## Merging duplicates

The same café is often in both sources, or twice in Overture, once in each script. Two entries are one place when they are in the same group, within 75 m, and their names agree. Names are compared by their consonants, in one alphabet: Hebrew letters and Latin spellings both become a short consonant key ("ארומה" and "Aroma" are both `RM`), with the food words, "branch", and the town's name taken out first, because they are what neighbours share. A key under two letters is too little to agree on, so those need the same written name. Two entries that share a phone number need only one telling word in common. The phone alone is not enough: tried on Overture's own duplicates, it joined places that one owner runs side by side.

Of a merged pair, OpenStreetMap gives the position and Overture the address, and each fills the other's gaps.

## The data folder

Two files beside the street points: `places.npy`, one fixed-size row per place (coordinates, stop, kind, order), and `places.jsonl`, the names. The service maps both and reads the names of the places it weighs and no others. The manifest gains the Overture release, the number of places and a fingerprint of the place rules, and the service refuses a folder built by other rules.

The fingerprint is a digest of the modules that decide what a place is, committed as a constant in `data.py`. A test fails until it matches them. `data.py` is one of the files the workflow keys its kept data on, so a changed rule always builds new data, and no workflow file has to change for this slice.

**This departs from the plan's "static files per H3 cell".** The plan had the session object reading venue files. It cannot say what a place costs anyone without the routing engine, and the engine already sits beside a data folder. Cells exist to avoid downloading a whole country, and here nothing is downloaded: Israel's list is a few megabytes in the image. What the plan wanted from them stays: open data, built ahead, no vendor asked per request, no database. If phones ever browse places on their own, the same list can be cut into cells then.

**Areas no point may be in.** The rule for the point (`2026-12-27-keep-out-areas.md`) holds for places as well, with both the door and the stop. It is applied when the service starts, from the same file, so a change of line needs no new data.

Overture keeps only its latest releases online, so the build takes the newest and records which.

## HTTP

`POST /v1/places`, same token, same strict reading, same privacy as `/v1/fair-point`: `{ people, point }` in, and out (the numbers show the shape):

```json
{
  "v": 1,
  "point": { "lat": 32.0771, "lng": 34.7745 },
  "places": [
    {
      "id": "osm:n123",
      "kind": "cafe",
      "name": "Café Nahat",
      "localName": "קפה נחת",
      "lat": 32.0776,
      "lng": 34.7741,
      "stop": { "lat": 32.0775, "lng": 34.7743 },
      "walkSeconds": 14,
      "mapsQuery": "קפה נחת, דיזנגוף 1, תל אביב",
      "people": [{ "id": "m1", "seconds": 610, "extraSeconds": 45 }]
    }
  ],
  "basis": "free-flow",
  "dataDate": "2026-12-25"
}
```

A second address and not more fields in the first answer: the point must never wait for places or fail because of them, and version 1 of the first answer stays as it is. `point` is the request's, echoed exactly, so that a late list is never shown beside another point. `seconds` includes `walkSeconds`. `mapsQuery` is the text for Google's documented search link (`https://www.google.com/maps/search/?api=1&query=`), name and address when there is a name, coordinates when there is not.

## Who asks

The session object, because the call carries a secret and both phones have to see one list. Its next slice adds this, and until then nothing calls the service:

- It asks once for each new fair point, after the point is on the screens, and never for the stand-in, a pending proposal or an agreed place. A point that was `kept` keeps its list, so rows don't move under a finger.
- It stores the list with the point it was asked for, and drops an answer whose `point` or people are no longer the session's.
- A proposal of a listed place takes its `people` times from the stored list, as a proposal of the point takes the point's. The person asked to agree then sees what it costs them.
- A failed question leaves the list empty and the point as it is.

## Licence

Overture Places is CDLA Permissive 2.0, Apache 2.0 (Foursquare's part) and CC0 (All The Places). Merged with OpenStreetMap the list is a derived database under ODbL. The app shows "© OpenStreetMap contributors, Overture Maps Foundation", and the README and the image name the licences.

## Dependencies

Build only: `pyarrow`, to read Overture's files from its public bucket. The service gains none.

## Checks

- **Unit and property tests**: keys agree across scripts; merging does not depend on the order of the input and never joins two places farther apart than its limit; nothing offered breaks steps 3 and 5; swapping the two people swaps their numbers and nothing else; the point in the request is never changed or returned moved.
- **On the made-up town with real OSRM datasets**: a place's time equals the route to its stop plus the walk.
- **On Israel's data**, for the 92 seeded pairs of the accuracy check. Lines, fixed before the first run on it, with a simulation on Overture alone in hand:

| Measurement | Go when |
| --- | --- |
| One city, both driving, or one driving: pairs with at least three places that have a name | 90% |
| One city, both cycling | 80% |
| One city, both walking | 60% |
| Two cities: pairs with at least three places, named or not | 60% |
| Time to answer, container held to 0.5 CPU | p95 at most 0.25 s |
| Wrongly merged pairs, in a seeded sample of 50 read by hand | at most 2 |
| The same place listed twice, in a seeded sample of 50 lists read by hand | at most 2 lists |

## Results, 2026-12-27

Map data of 2026-12-26 with Overture's release of 2026-12-16. 46,942 places: 47,325 read from OpenStreetMap and 29,413 from Overture, 2,305 of them known to both.

| | Tel Aviv | Jerusalem | Haifa | Be'er Sheva | Elsewhere | English name |
| --- | --- | --- | --- | --- | --- | --- |
| Cafés | 650 | 234 | 190 | 55 | 2,504 | 64% |
| Restaurants | 1,510 | 637 | 550 | 211 | 7,173 | 55% |
| Bars | 450 | 118 | 121 | 68 | 842 | 69% |
| Parks | 597 | 820 | 256 | 547 | 11,894 | 12% |
| Benches | 563 | 177 | 317 | 48 | 3,762 | |

The other seven kinds are in the workflow's log. Each stretch of a large park counts.

| Line | Result | |
| --- | --- | --- |
| Both driving, one city: 90% with three named places | 100% of 20 | holds |
| Driving and cycling: 90% | 92% of 12 | holds |
| Driving and walking: 90% | **75% of 16** | missed |
| Both cycling: 80% | 100% of 16 | holds |
| Both walking: 60% | **56% of 16** | missed by one pair |
| Two cities: 60% with three places | 67% of 12 | holds |
| p95 at most 0.25 s at 0.5 CPU | 0.07 to 0.10 s | holds |
| Wrong merges in 50 read by hand: at most 2 | none sure, one in doubt | holds, after three in the first run |
| Lists with the same place twice: at most 2 in 50 | none in 92 | holds, after two in the first run |

This table was taken on 2026-12-27, with the Green Line as a placeholder and with steps 3 and 4 going by the longest trip. On 2026-12-28, with the owner's municipal line and by what each person pays:

| Three named places | Line | Result |
| --- | --- | --- |
| Both driving, one city | 90% | 100% |
| Driving and cycling | 90% | 92% |
| Driving and walking | 90%, now 68% | 69% |
| Both cycling | 80% | 81% |
| Both walking | 60% | 69% |
| Two cities, three places with or without a name | 60%, now 58% | 58% |

The two-city miss is one pair of twelve, from Haifa and Be'er Sheva. When Kafr Aqab and the Shuafat camp went out, the search settled on another point for it, 33 seconds worse on a trip of 75 minutes, with a car park and a park near it where the earlier point had Shoham's cafés.

The same day the review of this change found that two branches of one chain could both be listed when their names were written differently, and that "café" with its accent counted as a telling word. With both mended there are 46,937 places, nine fewer, because more duplicates now merge. The shares above did not move, and one list of the 92 changed: in Haifa, Santa Maria had been listed twice.

No place in the 92 lists costs anyone more than five minutes. Before the change, the first place on 4 of the lists cost someone over two minutes more than the best one did, and on 2 it cost someone more than five.

**Why two were missed.** The workflow writes down everything it weighed for each short list, and all eleven short lists with a walker were read. In ten, at most one café, restaurant, bar or mall can be reached within the five minutes, and it was offered. The nearest café is 440 m to 2 km away, and seven of the ten are in Be'er Sheva. The eleventh is the Haifa walk that the walking routes themselves broke. So the lists show what there is, and the lines were set too high: the simulation behind them stood people at bus stops, and the check stands them on any street. The owner was given both figures and told that merging lowers the two goals, and answered "Merge all five" (2026-12-28). So the two lines that were missed are now at what was measured: 68% for a driver and a walker, 58% for two cities. A list that gets shorter still turns the check red.

One list was short for another reason. A cyclist in Haifa was sent 20 minutes around for cafés 100 m from the point, because the bicycle data left out the main street between them. "Walking and cycling" in `2026-12-26-fair-point-service.md` has the cause and the fix. With it, driving and cycling is at 100%, two walkers at 62%, which holds, and no list is empty in one city. A driver and a walker are at 69%. That line and the two-city one are the two the owner lowered.

## Defaults

Each is mine and each is one constant: the twelve kinds; confidence 0.7; unnamed car parks from 400 m² and parks from 1,000 m²; 2 km, six per kind; 5 minutes; six places, two of a kind; stop within 150 m, 400 m for a beach; merging within 75 m; stretches of 400 m.

## What this does not show

- Whether a listed place exists, is open, is what its source calls it (a stationery shop in Haifa comes as a bar), or is any good. Overture's café count was never held against the street. The owner gets a sample to judge.
- Whether a street-side stop is a place a car may wait.

## Challenges (design-skeptic, 2026-12-27)

Measured on Overture 2026-12-16.0 (places at confidence 0.7 or more, and its base theme for parks, benches and car parks). OSRM and OpenStreetMap's own cafés were not on the machine, so the numbers about lists come from straight lines, and are estimates.

1. **The time is to the stop, but nothing in the answer says where the stop is.** The design says a café's own coordinate is "a poor target for a route: the nearest road may be the motorway behind it", then returns only that coordinate. The client hands exactly `lat`,`lng` to Waze and Google Maps (`apps/meet/src/directions.ts:19-29`), and a proposal can carry only `lat`, `lng` and a label (`apps/session/src/core/protocol.ts`, `propose`). So people are timed to one place and sent to another. In central and eastern Haifa, 28 of 300 food places and malls have a motorway, trunk or primary road as the nearest car road to the door. The added walk is a straight line too: it crosses a motorway, trunk road or railway at ground level for 8 of those 300, 5 of 114 park stretches and 2 of 8 beach stretches. The check "a place's time equals the route to its stop plus the walk" passes in every one of these cases. This is the response format, so it is dear to change once a client is built to it. Cheapest check: a scenario with a place whose door is nearest to a trunk road and whose stop is on a side street, asserting that the directions link goes to the stop. If right: return `stop: { lat, lng }` and the walk's seconds beside the place, say which of the two a proposal and a directions link use, and refuse a stop when the line from it to the door crosses a railway or a motorway.
   - Resolution: changed. The answer carries `stop` and `walkSeconds`, the design says which of the two each traveller is sent to, and a stop across a motorway, trunk road or railway is refused. The made-up town gets such a place.
2. **No one is named who may ask, and a place loses its cost once it is picked.** "Showing them" is left to "the client's own pull request, built to `/v1/places`", but a phone cannot call it: the service takes a server's bearer token, and `apps/session` decides all shared state. The session's protocol has no message for places, and the design names no change to it. Three things follow. (a) If someone proposes a place, `estimateFor` (`apps/session/src/core/session.ts:345`) keeps minutes only for the current point's exact coordinates, so the person asked to agree gets none, and "+3 min for Dana" is hidden from Dana at the moment she decides. (b) The point is looked for again after a 50 to 300 m move (`meeting.ts`, `searchWanted`), and the answer does not say which point or people its `extraSeconds` were measured against, so a late answer can sit beside a newer point. Slice 2's second challenge was this same fault (it "put the old place beside the new minutes"). (c) The point is held still by `current`, but the list has no such rule, so rows can change under a finger. Cheapest check: extend `apps/session/test/core/session.model.test.ts` with a places answer that arrives after the point, a mode or a member changed, and with a proposal of a listed place. If right: add a section on who asks and when, whether both phones see one list, how an answer is tied to its point (echo it), and how a listed place's times reach the proposal. The session change is then named as part of this slice or the next.
   - Resolution: changed. "Who asks" names the session object, one list for both phones, and how a listed place brings its times to a proposal. The answer echoes its `point`. The session's own change is the next slice, where the model test gets the late answer and the listed proposal.
3. **The lines pool everyone and count anything, so they fail for walkers and pass for poor lists.** Three minutes on foot is 250 m. Over 400 simulated pairs in each group (people at bus stops in the check's four cities, the straight-line middle as the point), by steps 1 to 5:

   | Pairs | At least three places | At least three with a name | Any place to eat or drink | Rows with no name | Lists with two rows that read the same |
   | --- | --- | --- | --- | --- | --- |
   | Walking | 60% | 37% | 64% | 38% | 38% |
   | Cycling | 96% | 88% | 94% | 24% | 36% |
   | Driving, one city | 99% | 97% | 99% | 27% | 22% |
   | Driving, two cities | 75% | 52% | 75% | 41% | 41% |

   16 of the check's 80 pairs in one city are two walkers. At 60% for them the pooled 95% line fails even if every other pair passes (92%), and the tempting repair is to loosen it for everyone. A limit of 5 minutes for walkers gives 81%, and 10 minutes 95%. In the other direction, the two-city line of "at least one" is met by one nameless row: 90% of the parks (17,299 of 19,278) and 96% of the car parks have no name, so the list reads "Park", "Park", "Parking lot". Car parks carry a second risk that no line sees. "Private, permit and customer-only car parks are left out" works only where someone tagged them, and 12,146 of 14,863 (82%) have no access tag. Cheapest check: print the check's table per mode group, with named places counted apart, and look at 30 untagged car parks on aerial photos. If right: a line per mode group, counting places with a name or a sign; a limit for walkers chosen on its own; nameless parks at most once in a list, or only above some size; car parks only where the tags say they are public, or shown as unverified.
   - Resolution: changed. A line for each kind of pair, counting named places. The limit is 5 minutes for everyone, which the simulation puts at 81% of walking pairs with three places. One nameless place of a kind in a list. Car parks are shown as "Parking lot" and nothing more is claimed.
4. **Names put together word by word are invented names, and no line would catch them.** The design rejects spelling by letter because "an invented one does not" help. Rule 2 has the same fault. Learning from 90% of the Hebrew and English pairs and testing on the rest, it gave the mapped English name exactly in 31% of the names it covered, and the same words up to vowels and order in 64%. On Overture's food names it wrote "bethlehem erez" for לחם ארז (Lehem Erez, a bakery chain), "hummus eliyahu zone" for חומוס אליהו אזור (its branch in Azor), "pizza campsite" for פיצה לילה and "restaurant city" for מסעדת העיר. Step 4 then ranks "a place with an English name first", so a wrong name moves up the list. The gain is small: it names 7% of the 7,189 food places that have only a Hebrew name, and 24% with a rough food list of about 60 words added. Cheapest check: add the line "wrong or invented English names, in a seeded sample of 50 made by rule 2 and read by hand: at most 2". If right, the simpler design: `name` is a Latin-script name from a source, or a whole-name match in a committed list of chains. Everything else shows the kind and the sign, which the design already has. It gives up at most those 24% and drops the learned word list.
   - Resolution: changed. No name is put together. `name` comes from a source or from a list of chains, and everything else shows the kind and the sign. The learned word list is gone, and an English name no longer ranks higher than a Hebrew one.
5. **The checks need a workflow the design does not mention, and the workflow as it stands would test old places.** All five lines on Israel's data run in `.github/workflows/fair-point.yml`, and `CLAUDE.md` says never to edit `.github/` from an unattended run. The design's scope names no workflow change. Its kept routing data is keyed by the extract's checksum and seven named source files. A new module for the place rules is not among them, and neither is the Overture release, so a change to merging or confidence could be judged on a data folder built before it, and "the build takes the newest" could mean last week's. The place-rules version in the manifest catches this only when someone remembers to raise it. Cheapest check: change the confidence constant in the new module, run the workflow twice, and compare the number of places in the manifest. If right: name the workflow change in the scope as one that needs the owner's word, put the place modules and the Overture release in the cache key, and keep the place build apart from the twelve-minute OSRM build so that a place rule can change without repeating it.
   - Resolution: changed, without a workflow edit. The place rules' fingerprint sits in `data.py`, which the kept data is keyed on, and a test keeps it true, so data is never older than its rules. The Overture release can be as old as the kept extract, a week, and the manifest shows it. Building places apart from the OSRM data would save about twelve minutes a run and does need a workflow edit, so it is left out.
