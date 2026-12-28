# Rebuild, slice 3: ready for two real phones, and then for the public

Status: **proposed, 2026-12-27.** The owner approves this document by merging the pull request that carries it. It implements his go-ahead of 2026-12-27 to build the rest of the approved plan's Phase 1, on top of slices 1 and 2 (`2026-12-23-rebuild-session-object.md`, `2026-12-26-two-person-midpoint.md`). Everything under "Defaults" is a default chosen to get it built, not his decision.

## The answer

Dana and Noa agree on a place, and Noa drives there with Waze open. Her phone's browser is asleep the whole way. Dana sees "Last seen 3 min ago" and the place stays put. When Noa comes back to the page she is herself again within seconds. When they have met, one tap ends the session for both and deletes it.

## Scope, one pull request each

1. **A connection that holds.** This document's first section, and the pull request that carries it.
2. **The link.** Its preview in WhatsApp, the phone's own share sheet, "End for everyone", and the same privacy sentence for the person who starts as for the one who joins.
3. **The plan's gate.** Mobile LCP under 2.5 s, WebKit in the end-to-end runs, zero lost members across the reconnect scenarios.
4. **Before anyone else can reach it.** Request limits, the link's key out of every web address, a privacy policy.

Not in this slice: running on the real map and real travel times, and the map's look on it (its own pull request); places near the point (another design); hosting, accounts and a domain.

## 1. A connection that holds

**Nobody is turned away for want of room.** A phone that lost its network leaves a socket the server may think is open for a long time. The session holds 16 at most and used to refuse the seventeenth, which could be the very person those sockets were from. Now the newcomer gets in and the connection heard from longest ago is closed (`crowdedOut`, 4008). Its member stays, as with any closed connection. An open page pings every 20 s, however much else is said, and the platform keeps the time of the last ping it answered without waking the object, so "heard from longest ago" costs nothing. The error `too-many-connections` is gone from protocol version 1; no client is deployed.

A crowded-out page that is alive comes back like after any drop, and takes the place of the next quietest. That could go round in a circle only with more than 16 live pages in one session of at most five people.

**Coming back takes seconds.** When the page is seen again, or the network changes, the client asks the socket for a sign of life and gives it 3 s, not the 10 s of an ordinary check, and then opens a new one at once. What the person sent or tapped in those seconds is sent again on the new one if nothing came back after it. A tap from before a longer time out of touch is not. What a dead socket had left to say before the page slept is not taken for that sign of life: only the answer to a question asked since is. A message the page can't read is taken for a broken connection, and it opens a new one. When the session can't read who the browser says it is, the browser forgets it and asks for the name, because the same words would be refused on every visit.

**A place is only sent as current when it is.** A page out of sight usually gets no new location, though its timers can run for minutes, so it stops repeating the last one. Where the browser does go on giving it new ones, they are sent as from a page in sight: every 3 s at most on the move, and otherwise every 30 s. When the page is seen again the next fix is sent, whatever the distance. If the phone's location says nothing for 10 s, it is asked afresh, except while the browser's own question is on the screen.

**"Last seen" doesn't trust the socket.** An open page sends its place every 30 s. A person whose place is 75 s old is shown as "Last seen …", connected or not. On the move it sends one every 3 s at most. The time counts on between snapshots: the session's clock when it last spoke, plus how long ago that was on this phone. The two clocks are never compared, so a phone that runs minutes off shows the right thing.

**A rejoin is seen by everyone.** The owner's rule is that whoever holds the link may take up a member by name, and that everyone sees it. The server sent it and no screen showed it. The person's row now says "Rejoined 2 min ago" for an hour. On that person's own older page it says "Also opened in another browser", so someone whose place was taken finds out. A browser remembers how many rejoins it knew of when it came in, so its own doesn't alarm it.

**The other browser is one tap.** WhatsApp's browser and Safari don't share storage, so the same person arrives as a stranger. With two or more people in the session, the join screen offers "I'm Noa" for each of them. With one person in, whoever opens the link is the friend it was sent to, and nothing is offered.

**The screen stays on** while the page is in view and the person is in the session (Screen Wake Lock), as the plan asks. Where a browser lacks it, nothing changes.

## 2. The link

**The preview** is made by the Worker for `/m/*`: the page's own HTML with the address of this host written into `og:image`, which WhatsApp needs in full. It is the same for every session. The Worker is not told the key (it is in the fragment) and looks nothing up, so a preview can't say who is meeting, where, or whether the session exists.

**Sharing** uses the phone's share sheet where there is one (`navigator.share`), with "Copy link" beside it. The WhatsApp button remains where there is none. Through `wa.me` the link passes Meta's servers when the app doesn't catch it.

**`end {}`** is new in protocol version 1. Any member may send it. The object tells every connection `ended {}`, closes them (4002) and deletes everything it stores, alarm included. The link then opens nothing. The button asks once more before it sends. This changes slice 1's rule: a member is removed by their `leave`, by the session's expiry, or by a member ending the session for everyone. Someone whose page was asleep comes back to a session that is gone. Their browser knows it was a member, so it says "This session has ended" and not that the link is wrong.

**The same sentence for both.** The start screen gets the join screen's: everyone with the link sees your location until you leave, or for 24 hours at most.

## 3. The gate

- The end-to-end runs get WebKit beside Chromium. It is the engine of every browser on an iPhone, WhatsApp's included.
- LCP is measured on the production build, on the emulated phone and network Lighthouse uses, for the start page and for a shared link, and held under 2.5 s by a test.
- `apps/meet/e2e/coming-back.spec.ts` holds the plan's reconnect scenarios, and each ends by checking that both people are still there.

Two of these need lines in `.github/workflows/`, which wait for the owner's word.

## 4. Before anyone else can reach it

**Limits.** Each with a test that reaches it.

| What                                                            | Limit                                                                                                                                            | What happens past it                                                                                                                                          |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| New sessions from one visitor (an IPv4 address, or an IPv6 /64) | 30 a minute, by Cloudflare's rate limiting binding. A phone carrier puts many people behind one address                                          | 429, and the start page says to wait a minute                                                                                                                 |
| Connections from one visitor                                    | 300 a minute, by the same                                                                                                                        | 429. The page tries again later and later, as after any failed connection                                                                                     |
| Messages on one connection                                      | A bucket of 30 that refills one a second                                                                                                         | The message is dropped with `error slow-down`, said once. A connection that goes on for 100 more is closed; its member stays. A page of ours never gets there |
| Searches for a point in one session                             | One at a time, from a bucket of 5 that refills one every 5 s. The first places of two phones improve quickly, and those searches should not wait | The search waits, and then runs for how things stand by then                                                                                                  |

A dropped position is made up by the next one, which an open page sends within 30 s.

**The key** is the first thing a phone says on its socket, `open { key }`, and is in no address and no header. Servers write addresses to their logs, and a browser can set no header on a WebSocket but the subprotocol, which Cloudflare's logs don't hide. The object says `hello` only after the right key. A wrong key, anything else said first, and a session that doesn't exist all get the same `session-not-found` and the same close, so slice 2's rule that a code can't be probed stands. Sockets that have not shown a key are counted apart, at most 8, and never crowd out a member's. One that says nothing for 10 s, or is one too many, is closed without a word, whether or not there is a session: it can be a member's phone that fell asleep just then, and it tries again. The separate question over HTTP whether a link opens something goes away, because the socket now says so itself.

**The privacy policy** is a page of the app. It is a draft until the owner approves its words. It says what the code does: what is stored, who sees it, for how long, that a place is kept after the page closes, and which part of the map the tile server sees.

## Defaults

| Default                                         | Value                          | Why this one                                                                        |
| ----------------------------------------------- | ------------------------------ | ----------------------------------------------------------------------------------- |
| Which connection makes way                      | The one heard from longest ago | A live page is heard every 20 s                                                     |
| Wait for a sign of life after the page was away | 3 s                            | Several round trips on a slow phone network                                         |
| "Last seen" from                                | 75 s                           | Two sends missed                                                                    |
| A rejoin is shown for                           | 1 hour                         | Long enough to be noticed on the way, and gone by the end of the evening            |
| Who may end for everyone                        | Any member                     | Two people. Leaving is already anyone's                                             |
| Limits                                          | The table above                | Far over what two people do, far under what a script did in the check of 2026-12-27 |

## How it is checked

- `apps/session/test/core/session.model.test.ts`: a third set of runs starts with 15 connections open. Whoever is crowded out is still a member, still placed, and gets back in.
- `apps/session/test/workers/reconnect.test.ts`: past 16 sockets nobody closed, the silent phone gets back in and the live one is not touched.
- `apps/meet/test/`: the wake over a dead, a live and a hung socket, what is said in the seconds before a dead one is replaced, the location of a page out of sight and after it, "last seen" on a wrong clock, a rejoin on both screens.
- `apps/meet/e2e/coming-back.spec.ts`: the drive with Waze in front, the other browser, a taken place.
- With their own pull requests: `end` joins the model test as the only new way a member may vanish, and an end-to-end run ends a session while the other phone sleeps; the preview is read as WhatsApp's fetcher reads it; every limit has a test that reaches it.

What these cannot show: real phones, and how long a real iPhone keeps a socket behind Waze. That is the owner's two-phone test.

## Challenges (design-skeptic, 2026-12-27)

Written against the first version of this document and of section 1's code. The text above already includes what they changed.

1. **What is sent in the first 3 seconds back is lost, and the test can't see it.** The client doubted the socket but went on writing to it, so the first place after the drive, or a tap on "Agree", went to a dead socket and was not repeated. The end-to-end test passed because any new snapshot cleared "Last seen".
   - Resolution: changed. What had no answer is sent again on the new socket. Places go out every 3 s at most, so the limit in section 4 never has to drop a tap. Checked in `link.test.ts`, and the end-to-end test now looks for the new place itself.
2. **"I'm Noa" is missing in the case it was built for.** It was offered only for people who aren't connected, and someone who goes from WhatsApp's browser to Safari still counts as connected.
   - Resolution: changed. Every name is offered once two are in. `roster[].connected` was never needed and is gone.
3. **A hidden page that still runs reports the old place as live.** Its timers go on for a minute or more on Android with no new location.
   - Resolution: changed. A page out of sight doesn't repeat its place. How long real phones run on is for the two-phone test.
4. **`end` breaks slice 1's rule without saying so, and misses the person who is asleep.**
   - Resolution: changed. The rule is restated here and goes into `docs/brain/DECISIONS.md` with the change, the sleeper is told the session has ended, and the checks are listed.
5. **The key in a WebSocket subprotocol may be more exposed than in the address.** Cloudflare's documentation says long identifiers in addresses are redacted in its log events, and that header is not on its list of hidden ones.
   - Resolution: changed. The key goes in the first message.
