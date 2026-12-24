# Rebuild, slice 1: the session object

Status: **proposed, 2026-12-23.** It implements the first slice of the rebuild plan the owner approved on 2026-12-22 (ten decisions; the ones this slice rests on are recorded in `docs/brain/DECISIONS.md` by the same pull request). The owner approves this document by merging that pull request. Everything under "Defaults" is a default chosen to get the slice built, not a decision. The design-skeptic's five challenges and their resolutions are at the end; the text above them already includes what they changed.

## The answer

One small server-side object owns each session. It holds who is in the session, each person's last known position and travel mode, and the agreed destination. Phones send it messages and render the snapshot it sends back. Nothing on a phone decides shared state.

The rule this slice exists to prove: **a member is removed by exactly two things: a `leave` sent on a connection that speaks for that member, and the session's expiry.** A dropped socket, a second browser, a backgrounded page, a lost reply, an evicted or crashed object and any amount of silence leave the member, their name and their last position where they were.

What the rule does not say: that the connection speaking for a member is that person. See "Who can speak for a member".

This slice ships no user-facing change and deploys nothing. It adds `apps/session` beside `apps/web`, which is untouched and stays live. `docs/designs/drafts/2026-11-26-store-beta.md` is about the live app and is neither changed nor withdrawn here.

## What the current app does, and why it loses people

From the code on `main` at `1516dd3`:

- A person's position record is deleted when their socket drops: `presence-rtdb.ts` arms an `onDisconnect` removal on every connection.
- After 120 s of silence a person no longer counts (`DEPARTED_THRESHOLD_MS`, `graph/nodes.ts`), and under two counted people the midpoint is `null`.
- Identity is an anonymous Firebase UID in browser storage. A new browser context is a new person, and slots are write-once and capped at five (`infra/database.rules.json`).
- Every phone derives shared state itself (`graph/`, about 2,500 lines).

## Scope

In this slice:

1. A pure session reducer (`apps/session/src/core/`): state, inputs, outputs. No I/O, no clock and no randomness of its own.
2. A wire protocol, version 1, JSON over one WebSocket per browser context.
3. A Cloudflare Durable Object that runs the reducer, stores its state and holds the sockets, behind a Worker with two routes.
4. Tests: a model-based test of the reducer with the phone's side of the handshake in it, and reconnect tests against the real object in Cloudflare's local runtime (`workerd`). No Cloudflare account is needed to run either.
5. The checks that run them: a workflow (`.github/workflows/session.yml`), a block in the factory gate (`.factory/check.sh`, with the install in `.factory/setup.sh`) and a Dependabot entry for `apps/session`. These are added from a session the owner started, not from an unattended run.

Not in this slice, each a later slice of the same plan: the client and map; the fair meeting point (OSRM) and its labelled fallback; places near the point; the long secret in the share link and rate limits on typed codes; origin checks and abuse limits beyond the caps below; what happens at the connection cap when sockets linger (unbound ones that never speak, and a phone's old sockets after it changed network), which is first measured on real phones; deployment, domain and observability; the privacy policy for the new stack.

**Before the Worker is reachable by anyone but the owner**, two of those are due, and `docs/brain/DECISIONS.md` records it: the link secret has to gate the WebSocket upgrade (so the roster, and with it `rejoin`, is open only to holders of the link, and an expired code that is drawn again does not open an old link), and the privacy policy has to state what this design keeps.

## Terms

There is no `GLOSSARY.md` in this repository. These names are used in code and tests.

- **Session**: one meetup. Addressed by a six-character code from the existing generator's alphabet.
- **Member**: a person in a session. Has a stable id (`m1`, `m2`, …, never reused), a name, a travel mode and at most one last known position.
- **Member token**: a random secret that a browser context makes for itself and keeps. Once the object has tied it to a member, presenting it is what "speaks for" that member. A member can have several, one per browser context.
- **Connection**: one WebSocket. It is either unbound (just opened) or bound to one member. A member can have several connections or none.
- **Connected**: a member with at least one bound connection. Liveness only. It is never an input to membership.
- **Snapshot**: the whole shared state, as sent to every bound connection. It carries `seq`.
- **seq**: a counter that grows by one in every step that sends a snapshot. One `seq`, one snapshot, ever.
- **Proposal / destination**: a place one member proposed, and the place the group locked.

## State

Durable, stored by the object as one record:

```
SessionState {
  v: 1
  code, createdAt, expiresAt        // ms since epoch, the object's clock. expiresAt = createdAt + 24 h
  seq
  nextMemberNo
  members: Member[]                 // at most 5, in join order
  proposal: Proposal | null
  destination: Destination | null   // the locked place
}
Member {
  id, name, mode                    // mode: driving | cycling | walking
  joinedAt, rejoinedAt, rejoinCount
  position: { lat, lng, accuracyM, at } | null
  tokens: string[]                  // the join token first, then at most 3 from rejoins. Never sent to anyone
}
```

Coordinates are WGS84 (EPSG:4326) decimal degrees, as named fields `lat` and `lng`, on the wire and in state. `lat` is within [-90, 90] and `lng` within [-180, 180]; anything else, and any non-finite number, is refused. `accuracyM` is metres, zero or more. The reducer does no geometry in this slice: it stores positions and never measures between them, so there is no antimeridian or pole case here. The meeting-point slice brings them, with property tests.

Not durable: which connection is bound to which member. After an eviction the object rebuilds that from the sockets the platform kept (each socket carries its connection id and member id as an attachment). After a crash there are no sockets, so every member is simply not connected.

**Every step that changes the record is written before anything is sent**, `seq` included. A bound connection opening or closing changes `seq`, so it is a write too: one small record rewritten per connect, per close and per message that changes something. That is the price of a `seq` that never repeats and never goes back across an eviction or a crash. The object relies on the platform holding outgoing messages until pending writes are confirmed, which Cloudflare documents for Durable Objects and which the local runtime cannot prove for production.

## Protocol, version 1

A browser context opens `GET /api/sessions/{code}/ws`. A code the generator could not produce is refused with 400, a session that was never created or has expired with 404, before any socket exists.

Server to client:

- `hello { v, roster: [{ id, name }], full }` on open. Names only, no positions. This is what lets a context that never joined offer "Rejoin as Dana?".
- `welcome { memberId, serverBehind, snapshot }` in answer to a handshake.
- `snapshot { seq, now, code, expiresAt, members, proposal, destination }` to every bound connection after each change. A member in a snapshot is `{ id, name, mode, connected, joinedAt, rejoinedAt, rejoinCount, position }`. `now` is the object's clock, so a client shows "last seen 3 min ago" from `now - position.at` without trusting its own clock.
- `error { code }` for a refused message. A refused message changes nothing.
- `left {}` then close, to the connections of a member who left. A client reports "you left" only on this.
- `expired {}` then close, when the session ends.

The handshake. A browser context makes its token (32 random bytes, base64url) before it first speaks and sends it in every handshake. **A token the object already knows always answers as that token's member**, whatever else the message says. So every handshake can be sent again after a lost reply and means the same thing. That holds on a connection that is already bound too: after a handshake with another member's token, the connection speaks for that member.

- `join { token, name, mode? }`: a new member, tied to this token. Refused with `session-full` at five members and `name-taken` when the name matches a member's (compared after trimming, collapsing spaces, NFKC and lower-casing). A phone whose `welcome` was lost retries the same `join` and is welcomed as the member it already became.
- `resume { token, lastSeq? }`: the same member as before. This is the whole reconnect: one message in, one `welcome` with a full snapshot out. The client replaces its state with it and has no merge logic. `unknown-token` if the token speaks for nobody, which is also how a context learns that its member left. `serverBehind` is true when `lastSeq` is greater than the object's `seq`, which can only mean the object lost state; it is there to be logged.
- `rejoin { token, memberId }`: a context that never joined takes up an existing member, and its token is added to that member's. The member's `rejoinedAt` and `rejoinCount` change, so everyone sees that Dana rejoined from a new device. Earlier tokens keep working, because the same person moves between WhatsApp's browser, Safari and the installed app. The token the member joined with is never dropped; of tokens added by rejoins the newest three are kept.

Then, on a bound connection: `position { lat, lng, accuracyM }`, `stopSharing {}`, `mode { mode }`, `propose { lat, lng, label? }`, `accept { proposalId }`, `unlock {}`, `leave {}`.

Destination rules:

- A new proposal replaces the pending one. It does not touch a locked destination.
- `accept` names the proposal it accepts. An accept for a proposal that has been replaced is refused (`stale-proposal`), so a late accept can never lock a place its sender did not see.
- A member cannot accept a proposal made under their own member id (`own-proposal`), unless they are the only member.
- A locked destination holds until an accepted new proposal replaces it or a member sends `unlock`. Nobody's disconnect, leave or silence changes it.

## Rules that make the connection stable

1. Leaving is explicit. `leave` removes the member, their tokens and their position, closes their connections and frees their seat.
2. Closing a connection only changes `connected`.
3. The last known position is kept with its time, and stays in every snapshot, until its member sends `stopSharing` or `leave` or the session expires. `stopSharing` clears the position and keeps the member.
4. Reconnect is one message, answered by a full snapshot. Every handshake is safe to repeat.
5. A session ends 24 hours after it was created: the object's alarm deletes its storage and closes its sockets. Until then no timer removes anything.

Rule 3 reverses a promise the live app makes and tests: `apps/web/public/privacy.html` says a location is deleted when the page closes or the connection drops. Keeping it is the point of the rebuild (the plan's "the point freezes, it never vanishes" and "sessions and positions deleted after 24 hours"). It is recorded in `docs/brain/DECISIONS.md`, and the new stack's privacy policy has to say it before anything is public.

## Who can speak for a member

A token speaks for a member. A token gets tied to a member by `join`, or by `rejoin`, and **`rejoin` asks for no proof**: any connection that can open the session's socket can read the roster and take up any member. It then sees every position, can accept as that member and can send `leave` for them.

This is the plan's rule ("Rejoin as Dana?", every rejoin announced) and its accepted risk ("lets someone in the room impersonate another member; acceptable for five people who know each other"). This design widens "someone in the room" to "anyone who can open the socket", which is anyone holding the code until the link secret gates the upgrade, and anyone holding the link after. It also drops two things the current rules hold: positions readable only by one of five slot holders, and a code space nobody can probe. Hence the condition under Scope.

What limits it here: every rejoin is visible to everyone (`rejoinedAt`, `rejoinCount`); a rejoin can never push out the token a member joined with, so the real person's first browser always gets back in; a person removed by someone else's `leave` can join again under their name in one message.

The stronger alternatives, and what they cost: a yes from a member who is connected (nobody is connected in the case that matters most, everyone backgrounded in Waze), or a secret per person (something to type or carry between browser contexts on one phone).

**The owner's answer, 2026-12-23: keep the plan's rule.** The link is the gate: it goes only to the people who are meant to meet. The first version is for the simple case, two people who want to meet at a fair midpoint, and edge cases come after that works. Neither alternative is built.

## Ordering, and how it is checked

Every input for one session reaches one single-threaded object, in an order it alone decides, and each input is applied whole before the next. Clients do not write shared state and do not merge: they replace what they show with the last snapshot they received, and on one connection snapshots arrive in `seq` order. So for shared state the questions the factory's `brain/playbooks/state-machines.md` asks are answered by the reducer alone.

The handshake is different: it is two actors over a socket that drops. Its answer is that every handshake carries an identity the client made beforehand, so a message applied with its reply lost is repaired by sending it again. The model test plays the phone's side to check exactly that.

- `apps/session/test/core/session.model.test.ts`: fast-check `fc.commands` with a fixed seed against a small model: who is a member, under which name, with which position; which browser context's token speaks for whom; the locked destination; `seq`. Commands are the real inputs, including the bad orders: a `join` or `rejoin` whose reply never arrives and is sent again, the same message delivered twice, a `resume` with a dead token, an `accept` for a replaced proposal, a rejoin by a context that never joined followed by its `leave`, garbage, the clock moving, a connection that closes and one that never reports closing, the object evicted with its sockets kept, and the object crashed with every socket gone. After every command: the member set matches the model; no position was lost; every context that joined or rejoined still speaks for its member; no `seq` was ever sent with two different snapshots or went back; every bound connection was sent the same snapshot; the durable record alone rebuilds the same state.
- `apps/session/test/workers/`: the same promises through the real Worker and Durable Object in `workerd`, with real WebSockets: drop and resume, a lost `welcome`, a second browser context, a half-open socket, eviction while hibernating, a crash, expiry by alarm.

No TLA+ spec is proposed: with one writer and repeatable handshakes there is no interleaving of several writers to enumerate. If the client later queues writes while offline, that client protocol gets its own check.

What these tests cannot show: behaviour on real phones (a backgrounded page, WhatsApp's in-app browser, airplane mode), and Cloudflare's production network. Both are in the plan's Phase 0 list and need the owner's devices and account.

## Where it runs

- `apps/session/src/worker.ts`: `POST /api/sessions` creates a session and answers `{ code }`; `GET /api/sessions/{code}/ws` hands the upgrade to the session's object. Anything else is 404.
- `apps/session/src/session-object.ts`: the Durable Object. SQLite-backed (`new_sqlite_classes`), using the WebSocket Hibernation API, so an idle session holds its sockets without holding memory.
- Session logic stays a plain module behind the reducer's interface, with nothing from Cloudflare in `src/core/`, so it can move to an ordinary WebSocket server (the plan's answer to lock-in).

## Dependencies this slice adds

All development-only, in `apps/session/package.json`, pinned: `typescript`, `vitest`, `fast-check` (the stack's choice for model-based tests), `prettier`, `@cloudflare/vitest-plugin` (runs tests inside `workerd`) and `@cloudflare/workers-types`. No runtime dependency. `wrangler` is not added until the deploy slice.

## Defaults

Chosen to build the slice. Each is one constant or one rule, cheap to change before a client depends on it.

| Default | Value | Why this one |
| --- | --- | --- |
| Members per session | 5 | The plan's first slice is two to five people |
| Tokens kept per member | The join token, plus the newest 3 from rejoins | Three more browser contexts on one phone |
| Who sees the roster before joining | Anyone who can open the socket: names only | Needed for "Rejoin as Dana?" |
| Who may accept a proposal | Any member but the one who proposed it | One other person saying yes is agreement for two; larger groups may want more. With two members and one silent, nothing locks |
| Who may unlock | Any member | "Until someone changes it on purpose" |
| Travel mode at join | driving | The current app's default |
| Name length | 1 to 24 characters after trimming | |
| Place label | Up to 80 characters | |
| Message size | 2,048 bytes | Largest valid message is a proposal with a label |
| Connections per session | 16 | Five people, three contexts each, plus one |
| An old position | Stays until `stopSharing`, `leave` or expiry | The plan's "last seen 3 min ago". Dropping it at some age is one rule if wanted |
| After expiry | Everything deleted, the code can be drawn again | Nothing is kept. The link secret is what makes an old link dead |
| Position rate limit | None yet | Belongs with the abuse limits, before anything is public |

## Acceptance

- The model-based test passes with its fixed seed, 500 runs of up to 60 commands, and fails if the runs never reached one of the situations it is for (a full session, a handshake repeated after a lost reply, a bound connection moved to another member, an older rejoin token dropped, a resume while the old connection is thought open, a replaced proposal refused, a locked destination, a leave, a duplicate, an eviction with bound connections, a crash with positions).
- Every scenario in `test/workers/` passes in `workerd`.
- `tsc` strict passes over source and tests. Prettier passes.
- The `Session CI` workflow runs all of that on the pull request, and `.factory/check.sh` runs it in the gate. Breaking a reducer rule on purpose turns the model test red.
- `apps/web` is unchanged and its checks are unaffected.

## Challenges (design-skeptic, 2026-12-23)

Line numbers without a file name are lines of this document as it stood when the challenges were written; the text above has changed since, so they no longer match.

1. **Anyone holding the code can become any member.** `rejoin { memberId }` asks for no proof (line 88), and `hello` hands the ids and names to every socket that opens on a live code (line 78). So a browser that was never in the session can take up Dana, read every position, accept a proposal as her, and send `leave`, which removes her, her tokens and her position (line 101). The rule this slice exists to prove says a member is removed only by "their own explicit leave" (line 9); the protocol cannot tell whose leave it is. The five-member cap no longer bounds who reads positions either (16 connections, line 144). Today `participants` is readable only by a slot holder, so "someone left out of a full session sees no one's location" (`CLAUDE.md:147`, `infra/database.rules.json:44`), and a missing session is denied rather than answered so that "nobody signed in can probe codes" (`CLAUDE.md:151`), where line 74 answers 404 or an upgrade to anyone. The link secret is a later slice (line 31), but it is the same for the whole group, so it does not stop one member acting as another, and four rejoins push out the real person's first token (line 64). Cheapest check: one command in the model, written before the reducer: a connection that never held a token sends `rejoin m1`, then `leave`. Write down what the model expects, and ask the owner whether that outcome is acceptable in version 1 of the wire protocol. If right: `rejoin` needs something the code alone does not give (a yes from a connection already bound to a member, or a secret per member), or it stays open and line 9 and the privacy text say so plainly: anyone with the link can act as, and remove, anyone in the session.
   - Resolution: kept, with three changes; the stronger options are the owner's call. Kept: `rejoin` without proof is the approved plan's rule and its accepted risk. Changed: (a) the rule in "The answer" no longer says "their own" leave, and the new section "Who can speak for a member" states the exposure plainly, including the two protections of the current rules it drops; (b) a rejoin can no longer push out the token a member joined with; (c) `docs/brain/DECISIONS.md` records that the Worker is not reachable by anyone but the owner before the link secret gates the WebSocket upgrade. The check proposed here is in the model test: a context that never joined rejoins a member and leaves, and the model expects the member to be gone, as the design now says. Put to the owner on the pull request: keep the plan's rule, or require a yes from a connected member or a per-person secret. Owner's answer, 2026-12-23: keep the plan's rule; the link is the gate.

2. **A last position is kept for up to 24 hours, and version 1 has no way to stop sharing.** Rules 2, 3 and 5 (lines 102 to 105) keep a member's last position in every snapshot through any disconnect, until expiry. The live app promises the opposite and tests hold it to that: "Your location is deleted when you stop sharing: when you close the page, when your connection drops, or when you turn off location permission" (`apps/web/public/privacy.html:97`); "a position deleted on every dropped connection ... a denied location permission withdrawing presence" (`CLAUDE.md:203`); the removal is armed in `presence-rtdb.ts:76`. Reversing the drop is the point of the rebuild. But the message list (line 90) has `position` and `leave` and nothing between, so a person who turns location off, or goes home, can hide where they last were only by giving up their seat. The privacy policy is put off to a later slice (line 31), while the wire format that decides what it can promise is fixed here. Cheapest check: a question to the owner: after I close the page, who may see where I last was, and for how long? Then one model command, "stop sharing", with the snapshot it expects. If right: version 1 gains an input that clears a member's position without removing the member, the design says whether an old position stays in snapshots until expiry or drops out at some age (membership untouched, so line 9 holds), and the reversal of the privacy promise goes into `docs/brain/DECISIONS.md` as a dated line.
   - Resolution: changed and kept. Changed: version 1 gains `stopSharing {}`, which clears a member's position and keeps the member; it is a model command. Kept: a last position stays until `stopSharing`, `leave` or expiry, because the plan says so ("last seen 3 min ago", "the point freezes", "sessions and positions deleted after 24 hours"); dropping it at an age is listed as a default. The reversal of the live app's promise is a dated line in `docs/brain/DECISIONS.md`, and the new privacy policy is a condition of going public.

3. **`join` cannot be retried, and no check has a client in it.** The design declines the playbook's third row because one actor writes (line 114). That holds for shared state. It does not hold for the handshake, which is two actors over a socket that drops: the row covers "a socket that drops, writes that can be reordered, lost or replayed" (`brain/playbooks/state-machines.md:11`), and line 34 of that file names this session as "the factory's one protocol worth a spec". The trace: a phone sends `join`, the object creates `m3` and a token, the socket drops before `welcome` arrives. The phone holds no token; its retry gets `name-taken` (line 86) and an offer to rejoin a member it was never told it became. That recovers only because `rejoin` needs no proof. Resolve challenge 1 with proof and the same trace leaves a seat nobody can speak for, one of five, for 24 hours, since no timer removes anything (line 105). Today's claim survives a lost reply because the client holds its identity before it asks (`useLiveSession.ts:270` and `:288`, "write landed, ack lost"). The model's commands (line 111) include a message delivered twice, but not a message applied with its reply lost, because nothing in the model plays the phone. A `leave` lost as the page closes has the same shape: the person believes they left and stays listed with a position. Cheapest check: add a client to `fc.commands` (it holds a token or not; "reply lost" is a command) with the invariant that every member has a context that can speak for it, or a stated way back. About an hour, and no TLA+ spec is needed if it holds. If right: `join` carries a key the client made, so a retry is the same join, and the client reports "left" only after the object has answered.
   - Resolution: changed: the browser context makes its token before it speaks and sends it in every handshake; a token the object already knows always answers as that member. A `join` or `rejoin` whose reply was lost is repaired by sending it again, with or without proof on `rejoin`. `left {}` is sent before the close, and a later `resume` answers `unknown-token`, so a client can tell it left. The model now plays the phone: contexts hold tokens, "reply lost" is part of the join and rejoin commands, and the invariant is that every context that joined or rejoined still speaks for its member.

4. **`seq` goes backwards unless every connect and close is written to storage.** `seq` grows on a change of who is connected (line 43) and sits in the durable record (line 54). Which connection is bound to which member is not durable (line 70), and the object writes only on changes "the reducer marks durable" (line 121). If a connect or a close is not one of those, the stored `seq` trails the one clients have seen, and after an eviction, which is the normal life of a hibernating object (line 121), the next snapshot carries a `seq` already used. Then "on one connection snapshots arrive in `seq` order" (line 109) is false, `serverBehind` fires with nothing lost (line 87 says it "can only mean the object lost state"), and two of the model's own invariants, "`seq` grew on every snapshot" and "the durable record alone rebuilds the same state" (line 111), cannot both hold across the eviction command. If a connect or a close is durable, every socket flap on a phone rewrites the whole record (line 145), and the design should say so. Cheapest check: write the eviction and crash commands of the model test first, with `seq` in the model, and see which invariant fails. If right: the State section says which it is: every step of `seq` is durable; or a connection change does not move `seq`; or `seq` carries an epoch that changes on each cold start, so a value never repeats.
   - Resolution: changed: the State section now says it. Every step that sends a snapshot moves `seq`, handshakes included, and every such step is written before anything is sent, so a connect or a close of a bound connection is one write of the record. Checked: the model carries `seq`; across the eviction and crash commands no `seq` is ever sent with two different snapshots and the durable record alone rebuilds the state.

5. **No gate runs the tests this slice is accepted on.** Acceptance (lines 150 to 153) is the model test and the `workerd` scenarios. The gate enters `apps/web` only (`.factory/check.sh:9-16`, `.factory/setup.sh:4`), no workflow in `.github/workflows/` names `apps/session` (`web.yml:10-14` filters pushes to `apps/web/**`, `infra/**` and `firebase.json`), and Dependabot watches `/apps/web` alone (`.github/dependabot.yml:13`), so the six pinned packages (line 126) never move. Scope names no workflow or gate change, and an unattended run may not add one (`CLAUDE.md:250`). After the merge, the proof that a member is never lost can break with every check green. Cheapest check: on the pull request, break one reducer rule on purpose and see whether any check goes red. If right: Scope gains a workflow, or a block in `check.sh`, that runs `npm run tsc`, `npm test` and `npm run format:check` in `apps/session` on a pinned Node, added from the owner's session, with a Dependabot entry for the folder, and Acceptance names that job.
   - Resolution: changed: Scope item 5 adds `.github/workflows/session.yml`, a block in `.factory/check.sh` with the install in `.factory/setup.sh`, and a Dependabot entry for `apps/session`; Acceptance names them. Checked locally on 2026-12-23: eight reducer rules broken one at a time (a close removes the member, a rejoin pushes out the join token, a change is not stored, a repeated join is refused, a replaced proposal locks, a crash forgets positions, a last close does not move `seq`, a leave keeps the member) each turn the model test red, and four broken in the object (a write skipped, bindings not rebuilt after eviction, the alarm expiring early, attachments not updated) each turn a `workerd` scenario red.
