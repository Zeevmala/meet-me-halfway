import { memo, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { SessionPhase } from "../graph/types";
import type { ParticipantIndex } from "../lib/participant-config";
import { MAX_PARTICIPANTS } from "../lib/participant-config";
import { isDerivedName, participantInitial } from "../lib/display-name";
import { useShareLink } from "../hooks/useShareLink";
import { CheckGlyph, ShareGlyph } from "./icons";
import "../styles/live-midpoint.css";

interface SessionBadgeProps {
  code: string;
  phase: SessionPhase;
  ownConnected: boolean;
  ownIndex: ParticipantIndex;
  ownName: string;
  onNameChange: (name: string) => void;
  /**
   * There is a slot left to invite into. The code is then the invite button:
   * the one control here in every phase that has a code, which is why the
   * share button — lost from the bottom card twice, by phase gaps — lives
   * here now.
   */
  canInvite: boolean;
  /**
   * Slots claimed in the database. The pills are the people with a position
   * on the map; someone who joined and has published none — no fix yet,
   * location refused, connection dropped — holds a slot and gets no pill. When
   * the two differ the badge says how many joined, so that person is not
   * invisible and a full session does not look like it has room.
   */
  claimedSlots: number;
  participants: Array<{
    index: ParticipantIndex;
    connected: boolean;
    name: string | null;
  }>;
}

/** Top bar overlay: session code (and invite), live dot, participant pills. */
export default memo(function SessionBadge({
  code,
  phase,
  ownConnected,
  ownIndex,
  ownName,
  onNameChange,
  canInvite,
  claimedSlots,
  participants,
}: SessionBadgeProps) {
  const { t } = useTranslation();
  const { copied, share } = useShareLink(code);

  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editing]);

  const startEdit = useCallback(() => {
    setDraft(ownName);
    setEditing(true);
  }, [ownName]);

  const commit = useCallback(() => {
    const trimmed = draft.trim();
    if (trimmed && trimmed !== ownName) {
      onNameChange(trimmed);
    }
    setEditing(false);
  }, [draft, ownName, onNameChange]);

  const cancel = useCallback(() => {
    setEditing(false);
  }, []);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === "Enter") {
        e.preventDefault();
        commit();
      } else if (e.key === "Escape") {
        e.preventDefault();
        cancel();
      }
    },
    [commit, cancel],
  );

  // Show the chosen name; fall back to a generic "You" for the auto-derived
  // device label so the self pill never reads as a cryptic OS initial.
  const ownLabel =
    ownName.trim().length > 0 && !isDerivedName(ownName)
      ? ownName
      : t("live.you");

  return (
    <header className="live-badge live-glass">
      {canInvite ? (
        <button
          type="button"
          className="live-badge-share"
          onClick={() => void share()}
          aria-label={t("live.inviteCode", { code })}
        >
          {copied ? <CheckGlyph /> : <ShareGlyph />}
          <span className="live-badge-code">{code}</span>
        </button>
      ) : (
        <span className="live-badge-code">{code}</span>
      )}
      {(phase === "connected" || phase === "some_stale") && (
        <span className="live-badge-dot" aria-label={t("live.liveIndicator")} />
      )}
      {/* Where native share is missing the tap copies; say that it did. */}
      <span className="live-sr-only" role="status">
        {copied ? t("live.linkCopied") : ""}
      </span>
      <div className="live-badge-pills">
        {editing ? (
          <span className="live-pill live-pill--editing">
            <span
              className={`live-pill-dot ${ownConnected ? `live-pill-dot--p${ownIndex}` : "live-pill-dot--gray"}`}
            />
            <input
              ref={inputRef}
              className="live-pill-input"
              type="text"
              value={draft}
              maxLength={20}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={commit}
              onKeyDown={handleKeyDown}
              aria-label={t("live.editName")}
            />
          </span>
        ) : (
          <button
            type="button"
            className="live-pill live-pill--editable"
            onClick={startEdit}
            aria-label={t("live.editName")}
          >
            <span
              className={`live-pill-dot ${ownConnected ? `live-pill-dot--p${ownIndex}` : "live-pill-dot--gray"}`}
            />
            <span className="live-pill-label">{ownLabel}</span>
          </button>
        )}
        {participants.map((p) => {
          const letter = participantInitial(p.name, p.index);
          return (
            <div key={p.index} className="live-pill">
              <span
                className={`live-pill-dot ${p.connected ? `live-pill-dot--p${p.index}` : "live-pill-dot--gray"}`}
              />
              {letter}
            </div>
          );
        })}
      </div>
      {claimedSlots > participants.length + 1 && (
        <span className="live-badge-count">
          {t("live.participantCount", {
            count: claimedSlots,
            max: MAX_PARTICIPANTS,
          })}
        </span>
      )}
    </header>
  );
});
