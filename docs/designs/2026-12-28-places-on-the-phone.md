# Rebuild, slice 4: places near the midpoint, on the phone

Status: **proposed, 2026-12-28.** The owner approves this document by merging the pull request that carries it. It shows what `2026-12-27-places-near-the-point.md` (pull request 143) finds, by the owner's correction of 2026-12-22: the geographic point comes first, and the place people then agree on can be anything near it. Everything here was chosen to get it built and is not his decision.

## The answer

Dana and Noa see their midpoint as before. Beside "Meet here" there is now "Places nearby". Dana taps it, sees a café, a bench and a car park with what each adds to whose trip, picks the café and taps "Meet here". Noa reads "Dana suggests meeting here, Café Nahat" with her own minutes to it, and agrees. A car is sent to the street the café is on, and someone on foot to its door.

When there is nothing close by, the button isn't there, and nothing says so. The midpoint stands on its own.

## The session asks

A phone can't: the question carries a secret, and both phones have to see one list.

- `placesWanted(state, now)` in `src/core/places.ts` is a pure function of the record. It wants places once for each travel-time point, after the point is on the screens. Never for the middle by distance, while someone is asked, or once a place is agreed. After a failure it asks again 30 s later, by the object's own alarm while someone has the page open, or with the next message after that. A service that doesn't know the question (404) has no places, which is an answer and not a failure: it isn't asked again for that point.
- The list is stored with the point and the people it is for. When either changes it is gone, in the same step, so a list is never beside another point. A point that was kept keeps its list, so rows don't move under a finger.
- An answer goes through the reducer as an input (`places`). One for an earlier point, or for people as they no longer are, is dropped.
- A session's search never waits for its places, and the point can't fail because of them. The two do share the service's workers: a question about places takes about 0.1 s there (pull request 143), and a session may ask as often as it may search.
- An answer the session can't read counts as a failure. A single place it can't read is left out. An unknown kind is shown as "Place".

Protocol version 1 is extended in place, as before: `snapshot.places`, `propose.placeId`, and `venue` on a proposal and on the agreed place.

## Suggesting a place

The phone sends the place's coordinates and its `id`. The object fills in what it is and what it costs from its own list, and only when both match: the list may have changed under the finger, and then the suggestion is refused. The other person is never asked about a spot without a name, its minutes and its street. The phone shows what is on offer now.

**The minutes are the point's own plus what the place adds.** The point's times are asked for again as people move, and what a place adds is not. So the minutes to a place are exact when the list comes, and drift for someone who has moved far while the point stayed where it was. A new point brings a new list.

## On the screen

- The button is on the midpoint's own screen only, and only when there is something behind it.
- The list replaces the sheet, with the first place picked. "Back to the midpoint" is always there. The map moves in to the midpoint and the places. They are dots, and the picked one is larger. The midpoint's mark never moves to a place that is only picked.
- When the picked place is no longer offered, the list closes. For 0.6 s after that no button takes a tap, because a finger on its way to one would find another there. The same goes for one row of buttons when other buttons take their place: "Agree" when a suggestion comes in where "Meet here" was, "Meet here" when "Places nearby" goes, and the link to Waze or Google Maps when a place is agreed. Only the buttons of that row wait then, and a screen reader is told that they do. The rest counts: the places go exactly when the other person changes how they travel, so a tap on "Cycle" at that moment has to count.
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
- `apps/meet/real/`: pictures on Israel's map, with the service's own places.

## What it needs

- Pull request 143 gives it places. Without it the service answers 404, the session takes that as "no places", and the app is as it was, with no button.
- Pull request 151 (areas no midpoint may be in) reads the points. The service keeps places out of the same areas, by door and by stop, and the session looks at each a second time: one that lies inside is not listed, and a stored one that a new version of the areas covers is forgotten.

## Challenges (design-skeptic, 2026-12-28)

1. **The first place, already picked, can be the worst one for the person with the shorter trip.** The service orders places and limits them to five minutes by how much the longest trip grows (`apps/fair-point/fair_point/places.py`). With a driver at 25 minutes and a walker at 5, a café that costs the walker 16 more came first, on made-up inputs.
   - Resolution: changed, in the service (pull request 143). Places are ordered by what they cost the person who pays most, and none costs anyone more than five minutes.
2. **A suggestion can be agreed inside the areas no point may be in.** A late tap on a point that new areas cover was not checked.
   - Resolution: changed. The session refuses every suggestion there, and forgets a stored one (pull request 151).
3. **A late tap on a café asks the other person to agree to a nameless spot with no minutes.** When the list had changed, the suggestion became a bare point.
   - Resolution: changed. It is refused, and the phone shows the new list or the new point.
4. **Old extras are added to new times.** The point can stay while the person with the shorter trip moves a long way, and the list is asked for once for each point.
   - Resolution: kept, and the sentence that claimed more is corrected. Two people agree before they set out, a point goes once it is no longer fair, and a list that changes under the finger is worse than minutes that drift.
5. **"Meet here" grows into the space where "Places nearby" was.** A tap meant for the list then sends a suggestion.
   - Resolution: changed. The guard of 0.6 s covers it too.
