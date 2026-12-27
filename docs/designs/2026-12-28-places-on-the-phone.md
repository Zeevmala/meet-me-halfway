# Rebuild, slice 4: places near the midpoint, on the phone

Status: **proposed, 2026-12-28.** The owner approves this document by merging the pull request that carries it. It shows what `2026-12-27-places-near-the-point.md` (pull request 143) finds, by the owner's correction of 2026-12-22: the geographic point comes first, and the place people then agree on can be anything near it. Everything here was chosen to get it built and is not his decision.

## The answer

Dana and Noa see their midpoint as before. Beside "Meet here" there is now "Places nearby". Dana taps it, sees a café, a bench and a car park with what each adds to whose trip, picks the café and taps "Meet here". Noa reads "Dana suggests meeting here, Café Nahat" with her own minutes to it, and agrees. A car is sent to the street the café is on, and someone on foot to its door.

When there is nothing close by, the button isn't there, and nothing says so. The midpoint stands on its own.

## The session asks

A phone can't: the question carries a secret, and both phones have to see one list.

- `placesWanted(state, now)` in `src/core/places.ts` is a pure function of the record. It wants places once for each travel-time point, after the point is on the screens. Never for the middle by distance, while someone is asked, or once a place is agreed. After a failure it asks again when the next message comes 30 s later or more.
- The list is stored with the point and the people it is for. When either changes it is gone, in the same step, so a list is never beside another point. A point that was kept keeps its list, so rows don't move under a finger.
- An answer goes through the reducer as an input (`places`). One for an earlier point, or for people as they no longer are, is dropped.
- A session's search never waits for its places, and the point can't fail because of them. The two do share the service's workers: a question about places takes about 0.1 s there (pull request 143), and a session may ask as often as it may search.
- An answer the session can't read counts as a failure. A single place it can't read is left out. An unknown kind is shown as "Place".

Protocol version 1 is extended in place, as before: `snapshot.places`, `propose.placeId`, and `venue` on a proposal and on the agreed place.

## Suggesting a place

The phone sends the place's coordinates and its `id`. The object fills in what it is and what it costs from its own list, and only when both match: the list may have changed under the finger, and then the suggestion is a bare point on the map, never another place's name.

**The minutes are the point's own plus what the place adds.** The point's times are asked for again as people move, and the list's are not. So Noa sees her time from where she is now.

## On the screen

- The button is on the midpoint's own screen only, and only when there is something behind it.
- The list replaces the sheet, with the first place picked. "Back to the midpoint" is always there. The map moves in to the midpoint and the places. They are dots, and the picked one is larger. The midpoint's mark never moves to a place that is only picked.
- When the picked place is no longer offered, the list closes. For 0.6 s after that no button takes a tap, because a finger on its way to one would find another there.
- A place is called by its English name. Without one it is what it is and what the sign says ("Café · קפה נחת"), or else only what it is ("Bench").
- "No extra time" is under half a minute for everyone. Otherwise it says who pays: "+3 min for Noa". A shorter trip for one person isn't mentioned.
- "Look it up" opens Google Maps, which has the opening hours, the photos and the opinions this app doesn't.
- The credit for the places is on the list.

## A neighborhood's name

The midpoint's "Near Sarona Gardens" used to take the nearest name, however far. A part of a city is now named only within 800 m, ten minutes on foot. Beyond that it is the name of the city that part is in. Where two cities touch and the map doesn't say which, the part's own name stays.

## How it is checked

- `apps/session/test/core/places.test.ts`, and the model test: a list is never beside another point, other people or an agreed place; a late one is dropped; a suggested place carries its own name and times and no other's; nothing about places changes the point.
- `apps/session/test/core/fair-point.test.ts`: the request and the answer, by the contract in pull request 143.
- `apps/session/test/workers/meeting.test.ts`: the point reaches the phones while places are still being asked for, and stays when the service doesn't know the question.
- `apps/meet/e2e/two-people.spec.ts`: two browsers pick, suggest and agree on a place.
- `apps/meet/real/`: pictures on Israel's map. **The places in them are made up** until pull request 143 is in, by `places-stand-in.mjs`, which passes the real answer on as soon as there is one.

## What it needs

- Pull request 143 gives it places. Without it the service answers 404, and the app is as it was, with no button.
- Pull request 151 (areas no midpoint may be in) reads the points. The service keeps places out of the same areas. The session's own second check has to cover the list too, in whichever of the two goes in last.
