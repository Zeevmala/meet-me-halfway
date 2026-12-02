import { memo } from "react";
import { useTranslation } from "react-i18next";
import type { RankedVenue } from "../lib/venue-ranking";
import { formatDistance } from "../lib/geo-math";
import "../styles/live-midpoint.css";

interface VenueListCardProps {
  venues: readonly RankedVenue[];
  loading: boolean;
  selectedVenue: RankedVenue | null;
  onSelectVenue: (venue: RankedVenue | null) => void;
  /**
   * Close the list. The list is opened on request — a search costs money —
   * so every state of it, the empty and the loading one included, needs the
   * way back.
   */
  onClose: () => void;
}

/** Bottom card listing nearby venues ranked by composite score. */
export default memo(function VenueListCard({
  venues,
  loading,
  selectedVenue,
  onSelectVenue,
  onClose,
}: VenueListCardProps) {
  const { t } = useTranslation();

  const close = (
    <button
      type="button"
      className="live-venues-close"
      onClick={onClose}
      aria-label={t("live.closeVenues")}
    >
      <span aria-hidden="true">&#10005;</span>
    </button>
  );

  // The skeleton is for a first search only. A refetch keeps its last list
  // (the resource holds its value while pending), and the midpoint of two
  // people driving asks again every 100 m: swapping the list for a skeleton
  // each time took the rows, the selection and Clear away mid-tap.
  if (loading && venues.length === 0) {
    return (
      <div className="live-venues live-glass">
        <div className="live-venues-header">
          <span className="live-venues-title">{t("live.searchingVenues")}</span>
          {close}
        </div>
        <div className="live-venues-shimmer">
          <div className="live-venue-skeleton live-waiting-shimmer" />
          <div className="live-venue-skeleton live-waiting-shimmer" />
          <div className="live-venue-skeleton live-waiting-shimmer" />
        </div>
      </div>
    );
  }

  if (venues.length === 0) {
    return (
      <div className="live-venues live-glass">
        <div className="live-venues-header">
          <span className="live-venues-title">{t("live.nearbyVenues")}</span>
          {close}
        </div>
        <div className="live-venue-empty">{t("live.noVenues")}</div>
      </div>
    );
  }

  return (
    <div className="live-venues live-glass" aria-busy={loading}>
      <div className="live-venues-header">
        <span className="live-venues-title">{t("live.nearbyVenues")}</span>
        <span className="live-venues-actions">
          {selectedVenue && (
            <button
              type="button"
              className="live-venues-clear"
              onClick={() => onSelectVenue(null)}
            >
              {t("live.clearVenue")}
            </button>
          )}
          {close}
        </span>
      </div>
      <div className="live-venues-list" role="listbox">
        {venues.map((v) => (
          <button
            key={v.id}
            type="button"
            role="option"
            aria-selected={selectedVenue?.id === v.id}
            className={`live-venue-item${selectedVenue?.id === v.id ? " live-venue-item--selected" : ""}`}
            onClick={() => onSelectVenue(selectedVenue?.id === v.id ? null : v)}
          >
            <span className="live-venue-name">{v.displayName}</span>
            <span className="live-venue-meta">
              {v.rating > 0 && (
                <span className="live-venue-rating">
                  &#9733; {v.rating.toFixed(1)}
                </span>
              )}
              {/* bdi: in a Hebrew row "1.2 km" was laid out "km 1.2". */}
              {v.distanceFromMidpoint != null && (
                <span>
                  <bdi>{formatDistance(v.distanceFromMidpoint)}</bdi>
                </span>
              )}
              {v.openNow && (
                <span className="live-venue-open">{t("live.openNow")}</span>
              )}
            </span>
          </button>
        ))}
      </div>
    </div>
  );
});
