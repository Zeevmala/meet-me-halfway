/**
 * The wire protocol, read from the session service's own source, so the
 * client and the server cannot describe it differently.
 */
export type {
  Basis,
  ClientMessage,
  Destination,
  ErrorCode,
  Estimate,
  Meeting,
  Proposal,
  RosterEntry,
  ServerMessage,
  Snapshot,
  SnapshotMember,
  TravelMode,
  TravelTime,
} from "../../../session/src/core/types";
export { TRAVEL_MODES } from "../../../session/src/core/types";
export { nameKey, normalizeName } from "../../../session/src/core/protocol";
