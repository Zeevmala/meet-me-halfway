import { describe, expect, it } from "vitest";
import type { LocationState } from "../src/location/locator";
import type { LinkState } from "../src/session/link";
import type {
  Meeting,
  NearbyPlace,
  Snapshot,
  SnapshotMember,
} from "../src/session/protocol";
import { ago, costOf, duration, view, type MeetView } from "../src/view";

const NOW = Date.UTC(2026, 11, 26, 20, 0, 0);
const AT = { lat: 32.44, lng: 34.91 };
/** This phone's own clock. It runs an hour fast, and nothing may depend on that. */
const CLOCK = NOW + 60 * 60 * 1000;

function member(
  id: string,
  name: string,
  change: Partial<SnapshotMember> = {},
): SnapshotMember {
  return {
    id,
    name,
    mode: "driving",
    connected: true,
    joinedAt: NOW,
    rejoinedAt: null,
    rejoinCount: 0,
    position: { lat: 32, lng: 34.8, accuracyM: 10, at: NOW },
    ...change,
  };
}

const POINT: Meeting = {
  kind: "point",
  ...AT,
  basis: "free-flow",
  times: [
    { memberId: "m1", mode: "driving", seconds: 1500 },
    { memberId: "m2", mode: "driving", seconds: 1440 },
  ],
  at: NOW,
};
const STAND_IN: Meeting = {
  kind: "point",
  ...AT,
  basis: "straight-line",
  times: [],
  at: NOW,
};
const ESTIMATE = { basis: POINT.basis, times: POINT.times };

function snapshot(change: Partial<Snapshot> = {}): Snapshot {
  return {
    seq: 9,
    now: NOW,
    code: "ABCDEF",
    expiresAt: NOW + 1,
    members: [member("m1", "Dana"), member("m2", "Noa")],
    meeting: null,
    places: [],
    proposal: null,
    destination: null,
    ...change,
  };
}

function link(change: Partial<LinkState> = {}): LinkState {
  return {
    phase: "in",
    online: true,
    roster: [],
    full: false,
    refusal: null,
    memberId: "m1",
    snapshot: snapshot(),
    snapshotAt: CLOCK,
    knownRejoins: 0,
    ...change,
  };
}

/** What Dana's phone shows, `later` milliseconds after the session last spoke. */
function meet(
  change: Partial<Snapshot>,
  location: LocationState = "on",
  linkChange: Partial<LinkState> = {},
  later = 0,
): MeetView {
  const shown = view(
    link({ snapshot: snapshot(change), ...linkChange }),
    location,
    CLOCK + later,
  );
  if (shown.screen !== "meet") throw new Error(`screen ${shown.screen}`);
  return shown;
}

describe("before the person is in", () => {
  it.each([
    ["connecting", { screen: "connecting" }],
    ["joining", { screen: "connecting" }],
    ["left", { screen: "over", reason: "left" }],
    ["ended", { screen: "over", reason: "ended" }],
    ["not-found", { screen: "over", reason: "not-found" }],
  ] as const)("%s", (phase, expected) => {
    expect(view(link({ phase, snapshot: null }), "off", CLOCK)).toEqual(
      expected,
    );
  });

  it("asks for a name, and says who is waiting", () => {
    const roster = [{ id: "m1", name: "Dana" }];
    expect(
      view(link({ phase: "choosing", roster, snapshot: null }), "off", CLOCK),
    ).toEqual({ screen: "join", roster, full: false, refusal: null });
  });
});

describe("what the sheet says", () => {
  const alone = [member("m1", "Dana")];
  const noaUnplaced = [
    member("m1", "Dana"),
    member("m2", "Noa", { position: null }),
  ];
  const danaUnplaced = [
    member("m1", "Dana", { position: null }),
    member("m2", "Noa"),
  ];
  const mine = {
    id: "p7",
    by: "m1",
    at: NOW,
    label: null,
    estimate: ESTIMATE,
    venue: null,
  };

  it.each<
    [string, MeetView["status"]["kind"], Partial<Snapshot>, LocationState]
  >([
    ["alone", "invite", { members: alone }, "on"],
    ["alone and refused", "location-refused", { members: alone }, "denied"],
    [
      "my location was refused",
      "location-refused",
      { members: danaUnplaced },
      "denied",
    ],
    [
      "my location is not there",
      "location-missing",
      { members: danaUnplaced },
      "unavailable",
    ],
    [
      "my location is being asked for",
      "location-asking",
      { members: danaUnplaced },
      "asking",
    ],
    [
      "my location is off after a reload",
      "location-asking",
      { members: danaUnplaced },
      "off",
    ],
    [
      "the friend has no location yet",
      "waiting-for-location",
      { members: noaUnplaced },
      "on",
    ],
    ["both are placed", "finding", {}, "on"],
    ["the point is there", "point", { meeting: POINT }, "on"],
    ["the stand-in is there", "point", { meeting: STAND_IN }, "on"],
    [
      "I asked",
      "asked-by-me",
      { meeting: POINT, proposal: { ...mine, ...AT } },
      "on",
    ],
    [
      "my friend asked",
      "asked-by-other",
      { meeting: POINT, proposal: { ...mine, ...AT, by: "m2" } },
      "on",
    ],
    [
      "we agreed",
      "agreed",
      {
        destination: {
          ...AT,
          label: null,
          proposedBy: "m1",
          acceptedBy: "m2",
          at: NOW,
          estimate: ESTIMATE,
          venue: null,
        },
      },
      "on",
    ],
    [
      "someone is abroad",
      "outside-area",
      {
        meeting: {
          kind: "none",
          reason: "outside-area",
          memberId: "m2",
          at: NOW,
        },
      },
      "on",
    ],
    [
      "no point can be shown until the service answers",
      "not-yet",
      {
        meeting: { kind: "none", reason: "not-yet", memberId: null, at: NOW },
      },
      "on",
    ],
    [
      "there is no shared place",
      "no-fair-point",
      {
        meeting: {
          kind: "none",
          reason: "no-fair-point",
          memberId: null,
          at: NOW,
        },
      },
      "on",
    ],
  ])("%s", (_name, kind, change, location) => {
    expect(meet(change, location).status.kind).toBe(kind);
  });

  it("keeps the agreement on screen when my location stops", () => {
    const destination = {
      ...AT,
      label: null,
      proposedBy: "m1",
      acceptedBy: "m2",
      at: NOW,
      estimate: null,
      venue: null,
    };
    expect(meet({ destination }, "denied").status.kind).toBe("agreed");
  });
});

describe("the point on the map", () => {
  it("is the current one, then the proposed one, then the agreed one", () => {
    expect(meet({}).target).toBeNull();
    expect(meet({ meeting: POINT }).target).toEqual({
      ...AT,
      agreed: false,
      venue: null,
    });
    const proposed = { lat: 32.5, lng: 34.9 };
    const proposal = {
      id: "p7",
      by: "m2",
      at: NOW,
      label: null,
      estimate: null,
      venue: null,
      ...proposed,
    };
    expect(meet({ meeting: POINT, proposal }).target).toEqual({
      ...proposed,
      agreed: false,
      venue: null,
    });
    const agreed = { lat: 32.6, lng: 34.95 };
    const destination = {
      ...agreed,
      label: null,
      proposedBy: "m1",
      acceptedBy: "m2",
      at: NOW,
      estimate: null,
      venue: null,
    };
    expect(meet({ meeting: POINT, destination }).target).toEqual({
      ...agreed,
      agreed: true,
      venue: null,
    });
  });

  it("never passes the stand-in off as fair", () => {
    expect(meet({ meeting: STAND_IN }).basis).toBe("straight-line");
    const standIn = { basis: "straight-line", times: [] } as const;
    const proposal = {
      id: "p7",
      by: "m2",
      at: NOW,
      label: null,
      estimate: standIn,
      venue: null,
      ...AT,
    };
    expect(meet({ meeting: STAND_IN, proposal }).basis).toBe("straight-line");
    const destination = {
      ...AT,
      label: null,
      proposedBy: "m1",
      acceptedBy: "m2",
      at: NOW,
      estimate: standIn,
      venue: null,
    };
    expect(meet({ destination }).basis).toBe("straight-line");
  });
});

describe("places beside the point", () => {
  const place = (extraMe: number, extraOther: number): NearbyPlace => ({
    id: "osm:n1",
    kind: "cafe",
    name: null,
    localName: "קפה נחת",
    lat: 32.441,
    lng: 34.911,
    stop: { lat: 32.4412, lng: 34.9111 },
    mapsQuery: "קפה נחת, חדרה",
    costs: [
      { memberId: "m1", extraSeconds: extraMe },
      { memberId: "m2", extraSeconds: extraOther },
    ],
  });
  const NOA = "\u2068Noa\u2069";

  it.each([
    [29, -600, "No extra time"],
    [30, 0, "+1 min for you"],
    [0, 170, `+3 min for ${NOA}`],
    [65, 80, "+1 min for both"],
    [65, 180, `+1 min for you, +3 min for ${NOA}`],
  ])("say who they take longer: %i s and %i s", (mine, theirs, words) => {
    const { people } = meet({ meeting: POINT });
    expect(costOf(place(mine, theirs), people)).toBe(words);
  });

  it("are offered with the point, and not once someone is asked or a place agreed", () => {
    const places = [place(0, 170)];
    expect(meet({ meeting: POINT, places }).offers).toEqual([
      { place: places[0], cost: `+3 min for ${NOA}` },
    ]);
    const proposal = {
      id: "p7",
      by: "m2",
      at: NOW,
      label: null,
      ...AT,
      estimate: null,
      venue: null,
    };
    expect(meet({ meeting: POINT, places, proposal }).offers).toEqual([]);
    expect(meet({ meeting: POINT }).offers).toEqual([]);
  });

  it("are named on the map once they are suggested", () => {
    const { id: _id, costs: _costs, lat, lng, ...venue } = place(0, 0);
    const proposal = {
      id: "p7",
      by: "m2",
      at: NOW,
      label: null,
      lat,
      lng,
      estimate: null,
      venue,
    };
    expect(meet({ meeting: POINT, proposal }).target).toEqual({
      lat,
      lng,
      agreed: false,
      venue,
    });
  });
});

describe("the people", () => {
  it("puts me first and gives each their minutes with the mode they are for", () => {
    const people = meet({ meeting: POINT }, "on", { memberId: "m2" }).people;
    expect(
      people.map(({ name, isMe, travel }) => ({ name, isMe, travel })),
    ).toEqual([
      { name: "Noa", isMe: true, travel: "24 min drive" },
      { name: "Dana", isMe: false, travel: "25 min drive" },
    ]);
  });

  it("shows no minutes for the stand-in, or once a place is agreed", () => {
    const destination = {
      ...AT,
      label: null,
      proposedBy: "m1",
      acceptedBy: "m2",
      at: NOW,
      estimate: ESTIMATE,
      venue: null,
    };
    for (const change of [
      { meeting: STAND_IN },
      { meeting: POINT, destination },
    ]) {
      expect(meet(change).people.map(({ travel }) => travel)).toEqual([
        null,
        null,
      ]);
    }
  });

  it("shows a proposal's own minutes, and none when it has none", () => {
    const proposal = {
      id: "p7",
      by: "m2",
      at: NOW,
      label: null,
      venue: null,
      lat: 32.5,
      lng: 34.9,
    };
    const times = [{ memberId: "m1", mode: "driving", seconds: 600 }] as const;
    const own = { basis: "free-flow", times } as const;
    expect(
      meet({ meeting: POINT, proposal: { ...proposal, estimate: own } })
        .people[0]?.travel,
    ).toBe("10 min drive");
    expect(
      meet({ meeting: POINT, proposal: { ...proposal, estimate: null } })
        .people[0]?.travel,
    ).toBeNull();
  });

  it("keeps each person's colour when another leaves", () => {
    const both = meet({}).people.map(({ id, colour }) => [id, colour]);
    const later = meet(
      { members: [member("m2", "Noa"), member("m3", "Omer")] },
      "on",
      { memberId: "m2" },
    );
    expect(both).toContainEqual(["m2", 1]);
    expect(later.people[0]).toMatchObject({ id: "m2", colour: 1 });
  });

  it.each<[string, string | null, Partial<SnapshotMember>]>([
    ["is here", null, {}],
    ["has no location yet", "No location yet", { position: null }],
    [
      "dropped a while ago",
      "Last seen 3 min ago",
      {
        connected: false,
        position: { lat: 1, lng: 1, accuracyM: 5, at: NOW - 190_000 },
      },
    ],
    ["dropped just now", "Last seen just now", { connected: false }],
    [
      "is only roughly placed",
      "Approximate location",
      { position: { lat: 1, lng: 1, accuracyM: 3000, at: NOW } },
    ],
  ])("says when a friend %s", (_name, note, change) => {
    const members = [member("m1", "Dana"), member("m2", "Noa", change)];
    expect(meet({ members }).people[1]?.note).toBe(note);
  });

  it("counts on from what the session last said, on this phone's own clock", () => {
    const members = [
      member("m1", "Dana"),
      member("m2", "Noa", { connected: false }),
    ];
    const noteAfter = (later: number) =>
      meet({ members }, "on", {}, later).people[1]?.note;
    expect(noteAfter(0)).toBe("Last seen just now");
    expect(noteAfter(5 * 60_000)).toBe("Last seen 5 min ago");
    // A clock that was set back must not give a time in the future.
    expect(noteAfter(-60_000)).toBe("Last seen just now");
  });

  it("doesn't believe a connection that has sent no place for a while", () => {
    const at = (ms: number) => ({
      position: { lat: 32, lng: 34.8, accuracyM: 10, at: NOW - ms },
    });
    const [me, noa] = meet({
      members: [
        member("m1", "Dana", at(130_000)),
        member("m2", "Noa", at(130_000)),
      ],
    }).people;
    expect(noa).toMatchObject({ note: "Last seen 2 min ago", away: true });
    // Nobody is away from their own screen.
    expect(me).toMatchObject({ note: null, away: false });
    expect(
      meet({ members: [member("m1", "Dana"), member("m2", "Noa", at(40_000))] })
        .people[1],
    ).toMatchObject({ note: null, away: false });
  });

  it("shows everyone when a person was taken up from another browser", () => {
    const back = { rejoinedAt: NOW - 130_000, rejoinCount: 1 };
    const members = [member("m1", "Dana", back), member("m2", "Noa", back)];
    const [me, noa] = meet({ members }).people;
    expect(noa?.rejoined).toBe("Rejoined 2 min ago");
    expect(me?.rejoined).toBe("Also opened in another browser 2 min ago");
    expect(
      meet({ members }, "on", { knownRejoins: 1 }).people[0]?.rejoined,
      "the browser that did it",
    ).toBeNull();
    expect(
      meet({ members }, "on", {}, 60 * 60_000).people[1]?.rejoined,
      "an hour later",
    ).toBeNull();
  });
});

describe("durations", () => {
  it.each([
    [0, "1 min"],
    [89, "1 min"],
    [1500, "25 min"],
    [3570, "1 h"],
    [3600, "1 h"],
    [5400, "1 h 30 min"],
  ])("%d s is %s", (seconds, text) => {
    expect(duration(seconds)).toBe(text);
  });

  it.each([
    [0, "just now"],
    [59_000, "just now"],
    [60_000, "1 min ago"],
    [7_200_000, "2 h ago"],
    [-5000, "just now"],
  ])("%d ms is %s", (ms, text) => {
    expect(ago(ms)).toBe(text);
  });
});
