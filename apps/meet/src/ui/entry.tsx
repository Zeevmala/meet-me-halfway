/** The two ways in: starting a session, and joining one from its link. */
import { useId, useState, type FormEvent } from "react";
import { storage } from "../session/open";
import {
  nameKey,
  normalizeName,
  type ErrorCode,
  type RosterEntry,
  type TravelMode,
} from "../session/protocol";
import { ModePicker } from "./mode-picker";

const NAME_KEY = "halfway.name";
const NAME_LENGTH = 24;

interface Entry {
  readonly name: string;
  readonly mode: TravelMode;
}

function EntryForm({
  action,
  problem,
  busy = false,
  onSubmit,
}: {
  /** The button's words for a name. */
  readonly action: (name: string | null) => string;
  readonly problem: string | null;
  readonly busy?: boolean;
  readonly onSubmit: (entry: Entry) => void;
}) {
  const [raw, setRaw] = useState(() => storage.read(NAME_KEY) ?? "");
  const [mode, setMode] = useState<TravelMode>("driving");
  const name = normalizeName(raw);
  const nameId = useId();
  const problemId = useId();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (name === null || busy) return;
    storage.write(NAME_KEY, name);
    onSubmit({ name, mode });
  };
  return (
    <form className="entry" onSubmit={submit}>
      <label htmlFor={nameId}>Your name</label>
      <input
        id={nameId}
        value={raw}
        onChange={(event) => setRaw(event.target.value)}
        maxLength={NAME_LENGTH}
        autoComplete="given-name"
        autoCapitalize="words"
        enterKeyHint="go"
        aria-describedby={problem === null ? undefined : problemId}
      />
      <ModePicker mode={mode} onPick={setMode} />
      {problem !== null && (
        <p className="problem" id={problemId} role="alert">
          {problem}
        </p>
      )}
      <button className="primary" disabled={name === null || busy}>
        {action(name)}
      </button>
    </form>
  );
}

/** The same words for the person who starts and the one who joins. */
function WhoSees() {
  return (
    <p className="fine">
      Everyone with the link sees your location until you leave, or for 24 hours
      at most.{" "}
      <a href="/privacy.html" target="_blank" rel="noopener">
        Privacy
      </a>
    </p>
  );
}

const NOT_STARTED = {
  failed: "That didn't work. Check your connection, then try again.",
  "too-many":
    "Too many links were started from this network. Try again in a minute.",
} as const;

export function StartSheet({
  busy,
  problem,
  onStart,
}: {
  readonly busy: boolean;
  readonly problem: keyof typeof NOT_STARTED | null;
  readonly onStart: (entry: Entry) => void;
}) {
  return (
    <>
      <header>
        <h1>Meet halfway</h1>
        <p className="lead">
          Find the point that's fair for both of you, by travel time.
        </p>
      </header>
      <EntryForm
        action={() => (busy ? "Starting…" : "Start")}
        problem={problem && NOT_STARTED[problem]}
        busy={busy}
        onSubmit={onStart}
      />
      <WhoSees />
    </>
  );
}

function listed(names: readonly string[]): string {
  return new Intl.ListFormat("en").format(names);
}

const PROBLEM: Partial<Record<ErrorCode, string>> = {
  "name-taken": "Someone here already has that name.",
  "session-full": "This session is full.",
  "unknown-member": "That person has left. Join with your name.",
  "bad-message": "That didn't work. Try again.",
  "too-large": "That didn't work. Try again.",
};

export function JoinSheet({
  roster,
  full,
  refusal,
  onJoin,
  onRejoin,
}: {
  readonly roster: readonly RosterEntry[];
  readonly full: boolean;
  readonly refusal: ErrorCode | null;
  readonly onJoin: (entry: Entry) => void;
  readonly onRejoin: (memberId: string) => void;
}) {
  const names = roster.map(({ name }) => name);
  // With two people in, whoever opens the link in a new browser is most likely
  // one of them. With one, it is the friend it was sent to.
  const returning = roster.length < 2 ? [] : roster;
  const memberNamed = (name: string | null) =>
    name === null
      ? undefined
      : roster.find((member) => nameKey(member.name) === nameKey(name));
  return (
    <>
      <header>
        <h1>
          {names.length === 0
            ? "Meet halfway"
            : `${listed(names)} ${names.length === 1 ? "wants" : "want"} to meet halfway`}
        </h1>
        <p className="lead">
          {full
            ? "This session is full. If you were in it before, use the same name."
            : "You'll see each other on the map, and the point that's fair for you both."}
        </p>
      </header>
      {returning.length > 0 && (
        <div className="again" role="group" aria-label="Already in it?">
          <p>Already in it?</p>
          {returning.map(({ id, name }) => (
            <button
              key={id}
              type="button"
              className="secondary"
              onClick={() => onRejoin(id)}
            >
              <span>
                I'm <bdi>{name}</bdi>
              </span>
            </button>
          ))}
        </div>
      )}
      <EntryForm
        action={(name) => {
          const member = memberNamed(name);
          return member === undefined ? "Join" : `Rejoin as ${member.name}`;
        }}
        problem={refusal === null ? null : (PROBLEM[refusal] ?? null)}
        onSubmit={({ name, mode }) => {
          const member = memberNamed(name);
          if (member === undefined) onJoin({ name, mode });
          else onRejoin(member.id);
        }}
      />
      <WhoSees />
    </>
  );
}
