import { memo, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { SessionPhase } from "../graph/types";
import type { ParticipantIndex } from "../lib/participant-config";
import { isDerivedName, participantInitial } from "../lib/display-name";
import { useShareLink } from "../hooks/useShareLink";
import { CheckGlyph, PencilGlyph, ShareGlyph } from "./icons";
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
   * Everyone else, by slot. `connected: false` is someone who left the app
   * without leaving the session: their pill stays, greyed.
   */
  participants: Array<{
    index: ParticipantIndex;
    connected: boolean;
    name: string | null;
  }>;
}

/**
 * Up to this many other people get their name on their pill; past it there is
 * no room on a phone, and the pills fall back to initials.
 */
const NAMED_PILLS_MAX = 2;

/** Top bar overlay: session code (and invite), live dot, participant pills. */
export default memo(function SessionBadge({
  code,
  phase,
  ownConnected,
  ownIndex,
  ownName,
  onNameChange,
  canInvite,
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

  // A device label ("iPhone", "Windows") is what everyone else reads until
  // this person types a name, and nothing said the pill was where to type it:
  // it read "You", and two friends sat looking at "Android" and "iPhone".
  const named = ownName.trim().length > 0 && !isDerivedName(ownName);

  const startEdit = useCallback(() => {
    // Nothing to edit in a label the device made up: start empty.
    setDraft(named ? ownName : "");
    setEditing(true);
  }, [named, ownName]);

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

  // The chosen name, or the invitation to choose one.
  const ownLabel = named ? ownName : t("live.addName");
  const showNames = participants.length <= NAMED_PILLS_MAX;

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
              placeholder={t("live.namePlaceholder")}
              autoComplete="given-name"
              enterKeyHint="done"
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
            className={`live-pill live-pill--editable${named ? "" : " live-pill--cta"}`}
            onClick={startEdit}
            aria-label={t(named ? "live.editName" : "live.addName")}
          >
            <span
              className={`live-pill-dot ${ownConnected ? `live-pill-dot--p${ownIndex}` : "live-pill-dot--gray"}`}
            />
            <span className="live-pill-label">{ownLabel}</span>
            {!named && <PencilGlyph size={12} />}
          </button>
        )}
        {participants.map((p) => {
          const letter = participantInitial(p.name, p.index);
          return (
            <div
              key={p.index}
              className={`live-pill${p.connected ? "" : " live-pill--away"}`}
              title={p.name ?? undefined}
            >
              <span
                className={`live-pill-dot ${p.connected ? `live-pill-dot--p${p.index}` : "live-pill-dot--gray"}`}
              />
              {showNames && p.name ? (
                <span className="live-pill-label live-pill-label--peer">
                  {p.name}
                </span>
              ) : (
                letter
              )}
            </div>
          );
        })}
      </div>
    </header>
  );
});
