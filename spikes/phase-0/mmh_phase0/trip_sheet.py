"""Draw up trips to time in real life, each with both engines' predicted time.

Neither engine's travel times have been checked against reality, and the two put the
fair meeting point in different places in about a quarter of driving sessions. This
module picks trips between stations around Tel Aviv, by foot, bicycle and car, and
predicts each one with OSRM and with Valhalla. Timing the trips for real then shows
how far each engine is off, and by how much traffic stretches a drive.

Drives are listed for two timings, off-peak and peak, because free-flow speeds are
the engines' assumption and rush hour is where it breaks.
"""

from __future__ import annotations

import argparse
import csv
import io
import json
import random
from collections import Counter
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .geo import CITIES, REGIONS, BBox, haversine_m
from .landmarks import Station, dedupe, extract_stations
from .osrm_runner import build_engines, open_engine, time_and_distance, version
from .point_bench import ALL_MODES, MatrixFn
from .valhalla_runner import build_graph, open_actor, timed_matrix

LonLat = tuple[float, float]
RouteFn = Callable[[LonLat, LonLat, str], tuple[float | None, float | None]]

MODE_ORDER: tuple[str, ...] = ("pedestrian", "bicycle", "auto")
MODE_LABEL: dict[str, str] = {"pedestrian": "Walk", "bicycle": "Cycle", "auto": "Drive"}
BANDS_M: dict[str, tuple[float, float]] = {
    "pedestrian": (700.0, 2000.0),
    "bicycle": (2500.0, 6000.0),
    "auto": (6000.0, 20000.0),
}
TRIPS_PER_MODE: dict[str, int] = {"pedestrian": 8, "bicycle": 8, "auto": 7}
MAX_USES = 2


@dataclass(frozen=True)
class Trip:
    """One trip to time."""

    number: int
    mode: str
    origin: Station
    target: Station
    straight_m: float


def plan_trips(
    stations: Sequence[Station],
    seed: int,
    anchor: BBox,
    reach: BBox,
    counts: Mapping[str, int] = TRIPS_PER_MODE,
    bands: Mapping[str, tuple[float, float]] = BANDS_M,
    max_uses: int = MAX_USES,
) -> list[Trip]:
    """Choose trips between stations, seeded so the choice is repeatable.

    Walks and rides keep both ends inside ``anchor``. Drives start inside ``anchor``
    and end anywhere inside ``reach``. A station is used at most ``max_uses`` times
    over the whole list, and no pair of stations twice. Where too few pairs fit a
    mode's distance band, the list comes back shorter.

    :param bands: straight-line distance band per travel mode, in metres
    """
    rng = random.Random(seed)
    home = [s for s in stations if anchor.contains(s.lon, s.lat)]
    wide = [s for s in stations if reach.contains(s.lon, s.lat)]
    uses: Counter[str] = Counter()
    taken: set[frozenset[str]] = set()
    trips: list[Trip] = []
    for mode in MODE_ORDER:
        if mode not in counts:
            continue
        low, high = bands[mode]
        ends = wide if mode == "auto" else home
        pairs = [
            (origin, target, distance)
            for origin in home
            for target in ends
            if origin.source_id != target.source_id
            and low <= (distance := haversine_m(origin.lon, origin.lat, target.lon, target.lat))
            and distance <= high
        ]
        rng.shuffle(pairs)
        chosen = 0
        for origin, target, distance in pairs:
            if chosen == counts[mode]:
                break
            pair = frozenset((origin.source_id, target.source_id))
            if pair in taken or uses[origin.source_id] >= max_uses:
                continue
            if uses[target.source_id] >= max_uses:
                continue
            taken.add(pair)
            uses[origin.source_id] += 1
            uses[target.source_id] += 1
            trips.append(Trip(len(trips) + 1, mode, origin, target, distance))
            chosen += 1
    return trips


def _minutes(seconds: float | None) -> float | None:
    return None if seconds is None else round(seconds / 60.0, 1)


def predict(trips: Sequence[Trip], by_osrm: RouteFn, by_valhalla: MatrixFn) -> list[dict[str, Any]]:
    """Both engines' free-flow prediction for every trip."""
    rows: list[dict[str, Any]] = []
    for trip in trips:
        origin = (trip.origin.lon, trip.origin.lat)
        target = (trip.target.lon, trip.target.lat)
        seconds, metres = by_osrm(origin, target, trip.mode)
        try:
            _, durations = by_valhalla([origin], [target], trip.mode)
            valhalla_s = durations[0][0]
        except (RuntimeError, ValueError):
            valhalla_s = None
        rows.append(
            {
                "number": trip.number,
                "mode": trip.mode,
                "from": trip.origin.name,
                "to": trip.target.name,
                "straight_km": round(trip.straight_m / 1000.0, 1),
                "osrm_min": _minutes(seconds),
                "osrm_km": None if metres is None else round(metres / 1000.0, 1),
                "valhalla_min": _minutes(valhalla_s),
                "timings": ["off-peak", "peak"] if trip.mode == "auto" else ["any time"],
            }
        )
    return rows


def _cell(value: float | None) -> str:
    return "n/a" if value is None else f"{value:.1f}"


def _timing_rows(rows: Sequence[Mapping[str, Any]]) -> list[list[str]]:
    lines: list[list[str]] = []
    for row in rows:
        for timing in row["timings"]:
            lines.append(
                [
                    str(len(lines) + 1),
                    MODE_LABEL[row["mode"]],
                    row["from"],
                    row["to"],
                    timing,
                    _cell(row["osrm_km"]),
                    _cell(row["osrm_min"]),
                    _cell(row["valhalla_min"]),
                ]
            )
    return lines


HEADER: tuple[str, ...] = (
    "#",
    "Mode",
    "From",
    "To",
    "When",
    "Road km",
    "OSRM min",
    "Valhalla min",
)


def render_markdown(rows: Sequence[Mapping[str, Any]]) -> str:
    """The sheet as a table, one line per timing."""
    out = ["| " + " | ".join(HEADER) + " |", "| " + " | ".join("---" for _ in HEADER) + " |"]
    out += ["| " + " | ".join(line) + " |" for line in _timing_rows(rows)]
    return "\n".join(out) + "\n"


def render_csv(rows: Sequence[Mapping[str, Any]]) -> str:
    """The sheet as CSV, with empty columns for the measured time."""
    buffer = io.StringIO()
    writer = csv.writer(buffer, lineterminator="\n")
    writer.writerow([*HEADER, "Date", "Start time", "Measured min"])
    for line in _timing_rows(rows):
        writer.writerow([*line, "", "", ""])
    return buffer.getvalue()


def build_sheet(
    pbf: Path,
    workdir: Path,
    seed: int,
    anchor: BBox,
    reach: BBox,
    counts: Mapping[str, int] = TRIPS_PER_MODE,
    bands: Mapping[str, tuple[float, float]] = BANDS_M,
    max_uses: int = MAX_USES,
) -> dict[str, Any]:
    """Pick the trips and predict them with both engines, building each engine's data."""
    stations = dedupe(extract_stations(pbf))
    trips = plan_trips(stations, seed, anchor, reach, counts, bands, max_uses)
    workdir.mkdir(parents=True, exist_ok=True)
    engines = {build.mode: open_engine(build) for build in build_engines(pbf, workdir, ALL_MODES)}
    actor = open_actor(build_graph(pbf, workdir).one_to_many_config_path)

    def by_osrm(origin: LonLat, target: LonLat, mode: str) -> tuple[float | None, float | None]:
        return time_and_distance(engines[mode], origin, target)

    def by_valhalla(
        origins: Sequence[LonLat], targets: Sequence[LonLat], mode: str
    ) -> tuple[float, list[list[float | None]]]:
        seconds, durations, _ = timed_matrix(actor, origins, targets, mode)
        return seconds, durations

    rows = predict(trips, by_osrm, by_valhalla)
    return {
        "measurement": "trip_sheet",
        "osrm": version(),
        "seed": seed,
        "stations": len(stations),
        "anchor_stations": sorted(
            f"{s.name} ({s.kind})" for s in stations if anchor.contains(s.lon, s.lat)
        ),
        "wanted": dict(counts),
        "trips": rows,
        "timings": sum(len(row["timings"]) for row in rows),
    }


def main(argv: Sequence[str] | None = None) -> int:
    """Command line entry point."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pbf", type=Path, required=True)
    parser.add_argument("--workdir", type=Path, required=True)
    parser.add_argument("--out-json", type=Path, required=True)
    parser.add_argument("--out-md", type=Path, required=True)
    parser.add_argument("--out-csv", type=Path, required=True)
    parser.add_argument("--seed", type=int, default=20261223)
    args = parser.parse_args(argv)
    report = build_sheet(
        args.pbf, args.workdir, args.seed, CITIES["Tel Aviv-Yafo"], REGIONS["Gush Dan"]
    )
    args.out_json.write_text(json.dumps(report, indent=1, ensure_ascii=False), encoding="utf-8")
    table = render_markdown(report["trips"])
    args.out_md.write_text("## Trips to time in real life\n\n" + table, encoding="utf-8")
    args.out_csv.write_text(render_csv(report["trips"]), encoding="utf-8")
    print(table)
    print("PHASE0_TRIPS_JSON " + json.dumps(report, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
