import { TRAVEL_MODES, type TravelMode } from "../session/protocol";
import { ModeIcon } from "./icons";

const LABEL: Record<TravelMode, string> = {
  driving: "Drive",
  cycling: "Cycle",
  walking: "Walk",
};

export function ModePicker({
  mode,
  disabled = false,
  onPick,
}: {
  readonly mode: TravelMode;
  readonly disabled?: boolean;
  readonly onPick: (mode: TravelMode) => void;
}) {
  return (
    <div className="modes" role="group" aria-label="How you're travelling">
      {TRAVEL_MODES.map((option) => (
        <button
          key={option}
          type="button"
          aria-pressed={option === mode}
          disabled={disabled}
          onClick={() => onPick(option)}
        >
          <ModeIcon mode={option} />
          {LABEL[option]}
        </button>
      ))}
    </div>
  );
}
