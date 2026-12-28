/** The places offered beside the midpoint, and what one is called. */
import { lookUp } from "../directions";
import type { Venue } from "../session/protocol";
import { kindOf, type Offer } from "../view";

/** Its English name, or else what it is and what the sign says, or else what it is. */
export function PlaceName({ venue }: { readonly venue: Venue }) {
  const { name, localName } = venue;
  if (name !== null) return <bdi>{name}</bdi>;
  if (localName === null) return <>{kindOf(venue)}</>;
  return (
    <>
      {kindOf(venue)} · <bdi>{localName}</bdi>
    </>
  );
}

export function LookUp({
  venue,
  className,
}: {
  readonly venue: Venue;
  readonly className?: string;
}) {
  return (
    <a
      className={className}
      href={lookUp(venue)}
      target="_blank"
      rel="noopener"
    >
      Look it up
    </a>
  );
}

export function PlacesSheet({
  offers,
  picked,
  online,
  onPick,
  onSuggest,
  onBack,
}: {
  readonly offers: readonly Offer[];
  readonly picked: Offer;
  readonly online: boolean;
  readonly onPick: (id: string) => void;
  readonly onSuggest: () => void;
  readonly onBack: () => void;
}) {
  return (
    <>
      <header>
        <h1 id="places">Places near the midpoint</h1>
      </header>
      <div className="places" role="radiogroup" aria-labelledby="places">
        {offers.map(({ place, cost }) => (
          <label key={place.id}>
            <input
              type="radio"
              name="place"
              checked={place.id === picked.place.id}
              // The button that opened this is gone, and the focus with it.
              autoFocus={place.id === picked.place.id}
              onChange={() => onPick(place.id)}
            />
            <span className="who">
              <span className="place-name">
                <PlaceName venue={place} />
              </span>
              <span className="quiet note">
                {place.name !== null && `${kindOf(place)} · `}
                {cost}
              </span>
            </span>
          </label>
        ))}
      </div>
      <div className="actions is-sticky">
        <button
          type="button"
          className="primary"
          disabled={!online}
          onClick={onSuggest}
        >
          Meet here
        </button>
        <LookUp venue={picked.place} className="secondary" />
      </div>
      <button type="button" className="plain" onClick={onBack}>
        Back to the midpoint
      </button>
      <p className="fine">
        Places © OpenStreetMap contributors, Overture Maps Foundation
      </p>
    </>
  );
}
