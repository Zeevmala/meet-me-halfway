/**
 * Session state and wire protocol, version 1.
 * Design: docs/designs/2026-12-23-rebuild-session-object.md
 *
 * CRS: every `lat`/`lng` pair is WGS84 (EPSG:4326) decimal degrees.
 * Every time is milliseconds since the epoch on the session object's clock.
 */

export const PROTOCOL_VERSION = 1;

export const LIMITS = {
  members: 5,
  rejoinTokens: 3,
  nameLength: 24,
  labelLength: 80,
  messageBytes: 2048,
  connections: 16,
  lifetimeMs: 24 * 60 * 60 * 1000,
} as const;

/** WebSocket close codes the session object uses. */
export const CLOSE = {
  left: 4000,
  expired: 4001,
  notFound: 4004,
  tooManyConnections: 4008,
} as const;

export const TRAVEL_MODES = ["driving", "cycling", "walking"] as const;
export type TravelMode = (typeof TRAVEL_MODES)[number];

/** A last known position. `accuracyM` is metres; `at` is when the object received it. */
export interface Position {
  readonly lat: number;
  readonly lng: number;
  readonly accuracyM: number;
  readonly at: number;
}

export interface Place {
  readonly lat: number;
  readonly lng: number;
  readonly label: string | null;
}

export interface Proposal extends Place {
  readonly id: string;
  readonly by: string;
  readonly at: number;
}

export interface Destination extends Place {
  readonly proposedBy: string;
  readonly acceptedBy: string;
  readonly at: number;
}

export interface Member {
  readonly id: string;
  readonly name: string;
  readonly mode: TravelMode;
  readonly joinedAt: number;
  readonly rejoinedAt: number | null;
  readonly rejoinCount: number;
  readonly position: Position | null;
  /** The join token first, then at most `LIMITS.rejoinTokens` from rejoins. Never sent to anyone. */
  readonly tokens: readonly string[];
}

/** The durable record: everything the object stores for one session. */
export interface SessionState {
  readonly v: 1;
  readonly code: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly seq: number;
  readonly nextMemberNo: number;
  readonly members: readonly Member[];
  readonly proposal: Proposal | null;
  readonly destination: Destination | null;
}

export type ErrorCode =
  | "bad-message"
  | "too-large"
  | "not-joined"
  | "session-full"
  | "name-taken"
  | "unknown-token"
  | "unknown-member"
  | "stale-proposal"
  | "own-proposal"
  | "too-many-connections"
  | "session-not-found";

export type ClientMessage =
  | {
      readonly t: "join";
      readonly token: string;
      readonly name: string;
      readonly mode?: TravelMode;
    }
  | { readonly t: "resume"; readonly token: string; readonly lastSeq?: number }
  | { readonly t: "rejoin"; readonly token: string; readonly memberId: string }
  | {
      readonly t: "position";
      readonly lat: number;
      readonly lng: number;
      readonly accuracyM: number;
    }
  | { readonly t: "stopSharing" }
  | { readonly t: "mode"; readonly mode: TravelMode }
  | {
      readonly t: "propose";
      readonly lat: number;
      readonly lng: number;
      readonly label?: string;
    }
  | { readonly t: "accept"; readonly proposalId: string }
  | { readonly t: "unlock" }
  | { readonly t: "leave" };

export interface SnapshotMember {
  readonly id: string;
  readonly name: string;
  readonly mode: TravelMode;
  readonly connected: boolean;
  readonly joinedAt: number;
  readonly rejoinedAt: number | null;
  readonly rejoinCount: number;
  readonly position: Position | null;
}

export interface Snapshot {
  readonly seq: number;
  readonly now: number;
  readonly code: string;
  readonly expiresAt: number;
  readonly members: readonly SnapshotMember[];
  readonly proposal: Proposal | null;
  readonly destination: Destination | null;
}

export type ServerMessage =
  | {
      readonly t: "hello";
      readonly v: typeof PROTOCOL_VERSION;
      readonly roster: readonly {
        readonly id: string;
        readonly name: string;
      }[];
      readonly full: boolean;
    }
  | {
      readonly t: "welcome";
      readonly memberId: string;
      readonly serverBehind: boolean;
      readonly snapshot: Snapshot;
    }
  | ({ readonly t: "snapshot" } & Snapshot)
  | { readonly t: "error"; readonly code: ErrorCode }
  | { readonly t: "left" }
  | { readonly t: "expired" };
