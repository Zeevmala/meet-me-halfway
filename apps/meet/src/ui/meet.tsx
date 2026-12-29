/** The sheet once the person is in the session. */
import { useEffect, useState, type ReactNode } from "react";
import { directionsTo } from "../directions";
import type { LocationState } from "../location/locator";
import { INVITATION, whatsAppUrl } from "../session/address";
import type { ClientMessage } from "../session/protocol";
import type { MeetView, Person, Status, Target } from "../view";
import { LinkIcon, ModeIcon } from "./icons";
import { ModePicker } from "./mode-picker";
import { LookUp, PlaceName } from "./places";

const STAND_IN_NOTE =
  "Halfway by distance, not by travel time. Travel times aren't available right now.";

function words(
  status: Status,
  { basis, people }: MeetView,
): { readonly title: string; readonly text: string | null } {
  const standIn = basis === "straight-line";
  const others = people.filter(({ isMe }) => !isMe);
  const other = others.length === 1 ? (others[0]?.name ?? null) : null;
  switch (status.kind) {
    case "invite":
      return {
        title: "Send the link to your friend",
        text: "The midpoint appears once you're both on the map.",
      };
    case "location-asking":
      return {
        title: "Share your location",
        text: "It's how the midpoint is worked out. Your browser will ask first.",
      };
    case "location-refused":
      return {
        title: "Your location is off",
        text: "Allow location for this site in your browser's settings, then try again. There's no midpoint without it.",
      };
    case "location-missing":
      return {
        title: "Your phone can't find its location",
        text: "Try outside or by a window. This carries on by itself.",
      };
    case "waiting-for-location":
      return {
        title: `Waiting for ${new Intl.ListFormat("en").format(status.names)}`,
        text: "The midpoint appears once their location is on.",
      };
    case "finding":
      return { title: "Finding the fair point…", text: null };
    case "point":
      return standIn
        ? { title: "Halfway by distance", text: STAND_IN_NOTE }
        : {
            title: "Your midpoint",
            text: "Fair by travel time, not counting traffic.",
          };
    case "asked-by-me":
      return {
        title: "You suggested this spot",
        text: `Waiting for ${other ?? "someone"} to agree.${standIn ? ` ${STAND_IN_NOTE}` : ""}`,
      };
    case "asked-by-other":
      return {
        title: `${status.name} suggests meeting here`,
        text: standIn ? STAND_IN_NOTE : null,
      };
    case "agreed":
      return {
        title: "You're meeting here",
        text: standIn ? "Halfway by distance, not by travel time." : null,
      };
    case "outside-area":
      return {
        title: "Only Israel is covered for now",
        text: `${status.name === null ? "Someone's" : `${status.name}'s`} location is outside the map data.`,
      };
    case "no-fair-point":
      return {
        title: "No midpoint found",
        text: "There's no place you can all reach this way. Try another way of travelling.",
      };
    case "not-yet":
      return {
        title: "No midpoint yet",
        text: "Travel times aren't available right now. This keeps trying by itself.",
      };
  }
}

const ASK_AGAIN_MS = [3000, 10_000, 30_000];

/** What the target's surroundings are called, once that is known. Null until then, and where nothing is near. */
function useNearby(target: Target | null): string | null {
  const [found, setFound] = useState<{ at: string; name: string | null }>();
  const at = target === null ? null : `${target.lat},${target.lng}`;
  useEffect(() => {
    if (at === null) return;
    const [lat = 0, lng = 0] = at.split(",").map(Number);
    let stale = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = (attempt: number): void => {
      // Loaded late, like the map: the first screen needs neither.
      import("../map/nearby")
        .then(({ nearby }) => nearby({ lat, lng }))
        .then(
          (name) => {
            if (!stale) setFound({ at, name });
          },
          () => {
            const wait = ASK_AGAIN_MS[attempt];
            if (stale || wait === undefined) return;
            timer = setTimeout(() => ask(attempt + 1), wait);
          },
        );
    };
    ask(0);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [at]);
  return found !== undefined && found.at === at ? found.name : null;
}

function PersonRow({ person }: { readonly person: Person }) {
  const { name, isMe, mode, colour, travel, note, rejoined } = person;
  return (
    <li style={{ "--person": `var(--p${colour})` } as React.CSSProperties}>
      <span className="dot" aria-hidden="true" />
      <span className="who">
        <span>
          <bdi>{name}</bdi>
          {isMe && <span className="quiet"> (you)</span>}
        </span>
        {note !== null && <span className="quiet note">{note}</span>}
        {rejoined !== null && <span className="quiet note">{rejoined}</span>}
      </span>
      <span className="how">
        {travel === null ? (
          <ModeIcon mode={mode} />
        ) : (
          <span className="time">{travel}</span>
        )}
      </span>
    </li>
  );
}

function CopyLink({ url }: { readonly url: string }) {
  const [copied, setCopied] = useState<"yes" | "no" | null>(null);
  useEffect(() => {
    if (copied !== "yes") return;
    const timer = setTimeout(() => setCopied(null), 2500);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <>
      <button
        type="button"
        className="secondary"
        onClick={() => {
          navigator.clipboard.writeText(url).then(
            () => setCopied("yes"),
            () => setCopied("no"),
          );
        }}
      >
        <LinkIcon />
        <span aria-live="polite">
          {copied === "yes" ? "Copied" : "Copy link"}
        </span>
      </button>
      {copied === "no" && (
        <input
          className="link"
          readOnly
          value={url}
          aria-label="The link to send"
          onFocus={(event) => event.target.select()}
        />
      )}
    </>
  );
}

/**
 * The phone's own share sheet, which hands the link to WhatsApp or any other
 * app without a web page in between. Where a browser has none, WhatsApp's
 * address, which does pass the link through its servers if the app isn't there.
 */
function SendLink({ url }: { readonly url: string }) {
  const invitation = { text: INVITATION, url };
  if (
    typeof navigator.canShare === "function" &&
    navigator.canShare(invitation)
  ) {
    return (
      <button
        type="button"
        className="primary"
        onClick={() => {
          // Rejected when the person closes the sheet, which is an answer too.
          navigator.share(invitation).catch(() => undefined);
        }}
      >
        Send the link
      </button>
    );
  }
  return (
    <a
      className="primary"
      href={whatsAppUrl(url)}
      target="_blank"
      rel="noopener"
    >
      Send on WhatsApp
    </a>
  );
}

/** Leaving is one tap. Ending it for the other person too takes a second. */
function WaysOut({
  online,
  onSend,
}: {
  readonly online: boolean;
  readonly onSend: (message: ClientMessage) => void;
}) {
  const [asking, setAsking] = useState(false);
  if (asking) {
    return (
      <div className="ending" role="group" aria-labelledby="ending">
        <p id="ending">
          End it for everyone? The link stops working and all locations are
          deleted.
        </p>
        <div className="actions">
          <button
            type="button"
            className="secondary is-final"
            disabled={!online}
            onClick={() => onSend({ t: "end" })}
          >
            End it
          </button>
          <button
            type="button"
            className="secondary"
            autoFocus
            onClick={() => setAsking(false)}
          >
            Keep it
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="ways-out">
      <button
        type="button"
        className="plain"
        disabled={!online}
        onClick={() => onSend({ t: "leave" })}
      >
        Leave
      </button>
      <button
        type="button"
        className="plain"
        disabled={!online}
        onClick={() => setAsking(true)}
      >
        End for everyone
      </button>
    </div>
  );
}

/** The sheet's main buttons. While they are held a tap on them does nothing, and assistive technology is told so. */
function Row({
  isHeld,
  children,
}: {
  readonly isHeld: boolean;
  readonly children: ReactNode;
}) {
  return (
    <div
      className="actions"
      role="group"
      aria-disabled={isHeld ? "true" : undefined}
    >
      {children}
    </div>
  );
}

export function MeetSheet({
  view,
  isRowHeld,
  url,
  location,
  onSend,
  onLocate,
  onPlaces,
}: {
  readonly view: MeetView;
  /** The buttons below the people have just changed, and take no tap yet. */
  readonly isRowHeld: boolean;
  readonly url: string;
  readonly location: LocationState;
  readonly onSend: (message: ClientMessage) => void;
  readonly onLocate: () => void;
  readonly onPlaces: () => void;
}) {
  const { status, people, online } = view;
  const { title, text } = words(status, view);
  const venue = view.target?.venue ?? null;
  const near = useNearby(venue === null ? view.target : null);
  const me = people.find(({ isMe }) => isMe);
  const act = (label: string, message: ClientMessage, main = false) => (
    <button
      type="button"
      className={main ? "primary" : "secondary"}
      disabled={!online}
      onClick={() => onSend(message)}
    >
      {label}
    </button>
  );

  let actions: ReactNode = null;
  switch (status.kind) {
    case "invite":
      actions = (
        <Row isHeld={isRowHeld}>
          <SendLink url={url} />
          <CopyLink url={url} />
        </Row>
      );
      break;
    case "location-asking":
      actions =
        location === "asking" ? null : (
          <Row isHeld={isRowHeld}>
            <button type="button" className="primary" onClick={onLocate}>
              Share location
            </button>
          </Row>
        );
      break;
    case "location-refused":
      actions = (
        <Row isHeld={isRowHeld}>
          <button type="button" className="primary" onClick={onLocate}>
            Try again
          </button>
        </Row>
      );
      break;
    case "point": {
      const { lat, lng } = status;
      actions = (
        <Row isHeld={isRowHeld}>
          {act("Meet here", { t: "propose", lat, lng }, true)}
          {view.offers.length > 0 && (
            <button type="button" className="secondary" onClick={onPlaces}>
              Places nearby
            </button>
          )}
        </Row>
      );
      break;
    }
    case "asked-by-me": {
      const { proposalId } = status;
      actions = (
        <Row isHeld={isRowHeld}>
          {act("Cancel", { t: "withdraw", proposalId })}
        </Row>
      );
      break;
    }
    case "asked-by-other": {
      const { proposalId } = status;
      actions = (
        <Row isHeld={isRowHeld}>
          {act("Agree", { t: "accept", proposalId }, true)}
          {act("Not here", { t: "withdraw", proposalId })}
        </Row>
      );
      break;
    }
    case "agreed": {
      const directions = directionsTo(status, me?.mode ?? "driving", venue);
      actions = (
        <Row isHeld={isRowHeld}>
          <a
            className="primary"
            href={directions.url}
            target="_blank"
            rel="noopener"
          >
            Open in {directions.app}
          </a>
          {act("Change", { t: "unlock" })}
        </Row>
      );
      break;
    }
    default:
      break;
  }

  return (
    <>
      <header aria-live="polite">
        <h1 tabIndex={-1}>{title}</h1>
        {venue !== null && (
          <p className="where">
            <PlaceName venue={venue} />
          </p>
        )}
        {near !== null && <p className="where">Near {near}</p>}
        {text !== null && <p className="lead">{text}</p>}
        {venue !== null && (
          <p className="lead">
            <LookUp venue={venue} />
          </p>
        )}
      </header>
      <ul className="people" aria-label="Who's here">
        {people.map((person) => (
          <PersonRow key={person.id} person={person} />
        ))}
      </ul>
      {actions}
      {me !== undefined && status.kind !== "agreed" && (
        <ModePicker
          mode={me.mode}
          disabled={!online}
          onPick={(mode) => onSend({ t: "mode", mode })}
        />
      )}
      <WaysOut online={online} onSend={onSend} />
    </>
  );
}
