"""Measure how long OSRM takes to find a fair meeting point, and whether it agrees with Valhalla.

Valhalla searches the road graph outward from each person at request time, and five
drivers took 3.4 to 4.5 s at p95 against a line of 1.0 s. OSRM prepares shortcuts in
advance (contraction hierarchies), so each search is small. This module runs the same
seeded sessions and the same candidate street points through OSRM. The go/no-go lines
below are the ones Valhalla was held to, and were fixed before the first run.

Three search shapes are timed, each as one table request for the whole group:
``coarse_to_fine`` and ``one_pass`` exactly as for Valhalla, and ``exhaustive``, one
pass over every 250 m street point in the middle zone (up to 20,000), which is the
reference for accuracy.

Given Valhalla's report of the same sessions, the two engines are also compared: the
ratio of their travel times over the same pairs, how far apart their fair points lie,
and how much longer the longest trip is at one engine's point when timed by the other.
"""

from __future__ import annotations

import argparse
import json
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

from .geo import REGIONS, BBox, haversine_m, spherical_centroid
from .osm_pois import Poi, load_pois
from .osrm_runner import ProfileBuild, build_engines, open_engine, timed_table, version
from .point_bench import (
    ALL_MODES,
    CANDIDATES_PER_PASS,
    FAIRNESS_TOLERANCE_S,
    MAX_P95_FIVE_DRIVERS_S,
    MAX_P95_SHORTFALL_S,
    MAX_PASSES,
    ONE_PASS_CANDIDATES,
    ZONE_REACH,
    MatrixFn,
    search_point,
    timed_runs,
)
from .routing_bench import INTERCITY_PAIRS, MAX_BUILD_S, MAX_SERVE_RSS_MB, METRO_PLAN
from .scenarios import Scenario, build_scenarios
from .stats import percentile, share, summarize
from .street_points import BASE_SPACING_M, load_points, middle_zone, thin_to_count
from .valhalla_runner import machine, open_actor, process_peak_rss_mb, timed_matrix

LonLat = tuple[float, float]

EXHAUSTIVE_CANDIDATES = 20_000
AGREEMENT_SAMPLE = 300
SHAPES: dict[str, tuple[int, int]] = {
    "coarse_to_fine": (CANDIDATES_PER_PASS, MAX_PASSES),
    "one_pass": (ONE_PASS_CANDIDATES, 1),
    "exhaustive": (EXHAUSTIVE_CANDIDATES, 1),
}


def run_scenario(
    scenario: Scenario, street_points: Sequence[LonLat], table: MatrixFn, repeats: int
) -> dict[str, Any]:
    """Run every eligible travel mode of one session in all three search shapes."""
    row: dict[str, Any] = {
        "id": scenario.scenario_id,
        "kind": scenario.kind,
        "people": len(scenario.origins),
        "modes": {},
    }
    for mode in scenario.modes:
        entry: dict[str, Any] = {}
        try:
            for shape, (per_pass, max_passes) in SHAPES.items():
                entry[shape] = timed_runs(
                    lambda mode=mode, per_pass=per_pass, max_passes=max_passes: search_point(
                        table,
                        street_points,
                        scenario.origins,
                        mode,
                        per_pass=per_pass,
                        max_passes=max_passes,
                    ),
                    repeats,
                )
        except (RuntimeError, ValueError) as error:
            entry["error"] = str(error)[:200]
        row["modes"][mode] = entry
    return row


def _is_exhaustive(result: Mapping[str, Any]) -> bool:
    return result["final_spacing_m"] <= BASE_SPACING_M * 1.01


def _shape_block(pairs: Sequence[tuple[Mapping[str, Any], Mapping[str, Any]]]) -> dict[str, Any]:
    return {
        "seconds": {
            "all": summarize([result["seconds"] for _, result in pairs]),
            "five_people": summarize([r["seconds"] for row, r in pairs if row["people"] == 5]),
            "two_people": summarize([r["seconds"] for row, r in pairs if row["people"] == 2]),
            "slowest_first_call_s": max((r["first_s"] for _, r in pairs), default=None),
        },
        "candidates": summarize([float(r["candidates_evaluated"]) for _, r in pairs]),
        "spacing_m": summarize([r["final_spacing_m"] for _, r in pairs]),
    }


def aggregate(rows: Sequence[Mapping[str, Any]], modes: Sequence[str]) -> dict[str, Any]:
    """Roll scenario rows up into the reported numbers."""
    summary: dict[str, Any] = {}
    for mode in modes:
        entries = [(row, row["modes"][mode]) for row in rows if mode in row["modes"]]
        errors = sum(1 for _, entry in entries if "error" in entry)
        found = [
            (row, entry)
            for row, entry in entries
            if "error" not in entry and all(entry.get(shape) for shape in SHAPES)
        ]
        reference = [(row, entry) for row, entry in found if _is_exhaustive(entry["exhaustive"])]
        one_pass = [(row, entry["one_pass"]) for row, entry in found]
        gains = [
            result["centroid_worst_s"] - result["worst_s"]
            for _, result in one_pass
            if result["centroid_worst_s"] is not None
        ]
        block: dict[str, Any] = {
            "sessions": len(entries),
            "errors": errors,
            "no_point_found": len(entries) - errors - len(found),
            "exhaustive_sessions": len(reference),
            "unreachable_share": share(
                sum(result["unreachable"] for _, result in one_pass),
                sum(result["cells"] for _, result in one_pass),
            ),
            "fairness": {
                "tolerance_s": FAIRNESS_TOLERANCE_S,
                "sessions_with_a_routable_centroid": len(gains),
                "worst_trip_saved_vs_centroid_s": summarize(gains),
                "share_with_shorter_worst_trip": share(sum(1 for g in gains if g > 0), len(gains)),
                "share_saving_over_120s": share(sum(1 for g in gains if g > 120.0), len(gains)),
                "point_offset_from_centroid_m": summarize(
                    [result["centroid_offset_m"] for _, result in one_pass]
                ),
            },
        }
        for shape in SHAPES:
            block[shape] = _shape_block([(row, entry[shape]) for row, entry in found])
        for shape in ("one_pass", "coarse_to_fine"):
            block[f"{shape}_behind_exhaustive_s"] = summarize(
                [
                    entry[shape]["best_worst_s"] - entry["exhaustive"]["best_worst_s"]
                    for _, entry in reference
                ]
            )
        summary[mode] = block
    return summary


def _worst(cells: Sequence[float | None]) -> float | None:
    known = [cell for cell in cells if cell is not None]
    return max(known) if len(known) == len(cells) else None


def agreement_row(
    osrm_matrix: MatrixFn,
    valhalla_matrix: MatrixFn,
    origins: Sequence[LonLat],
    osrm_point: LonLat,
    valhalla_point: LonLat,
    sample: Sequence[LonLat],
    mode: str,
) -> dict[str, Any]:
    """Compare the two engines on one session.

    Both engines time every person to both engines' fair points and to a sample of
    candidates. A regret is how much longer the longest trip is at the other engine's
    point than at the engine's own, by that engine's own times; it is negative when
    the other engine's point is the better one, which the tolerance rule allows.
    """
    targets = [osrm_point, valhalla_point, *sample]
    _, by_osrm = osrm_matrix(origins, targets, mode)
    _, by_valhalla = valhalla_matrix(origins, targets, mode)
    ratios = [
        ours / theirs
        for osrm_row, valhalla_row in zip(by_osrm, by_valhalla, strict=True)
        for ours, theirs in zip(osrm_row, valhalla_row, strict=True)
        if ours is not None and theirs is not None and theirs > 0
    ]

    def regret(matrix: Sequence[Sequence[float | None]], own: int, other: int) -> float | None:
        own_worst = _worst([row[own] for row in matrix])
        other_worst = _worst([row[other] for row in matrix])
        return None if own_worst is None or other_worst is None else other_worst - own_worst

    return {
        "mode": mode,
        "cells": len(ratios),
        "ratios": ratios,
        "distance_m": haversine_m(*osrm_point, *valhalla_point),
        "regret_under_osrm_s": regret(by_osrm, 0, 1),
        "regret_under_valhalla_s": regret(by_valhalla, 1, 0),
    }


def aggregate_agreement(
    rows: Sequence[Mapping[str, Any]], modes: Sequence[str]
) -> dict[str, dict[str, Any] | None]:
    """Roll the per-session comparisons up, per travel mode."""
    blocks: dict[str, dict[str, Any] | None] = {}
    for mode in modes:
        mine = [row for row in rows if row["mode"] == mode]
        if not mine:
            blocks[mode] = None
            continue
        ratios = [ratio for row in mine for ratio in row["ratios"]]
        regrets = {
            key: [row[key] for row in mine if row[key] is not None]
            for key in ("regret_under_osrm_s", "regret_under_valhalla_s")
        }
        over = sum(
            1
            for row in mine
            if any(
                row[key] is not None and row[key] > FAIRNESS_TOLERANCE_S
                for key in ("regret_under_osrm_s", "regret_under_valhalla_s")
            )
        )
        blocks[mode] = {
            "sessions": len(mine),
            "cells": len(ratios),
            "osrm_over_valhalla": None
            if not ratios
            else {
                "p05": percentile(ratios, 5),
                "p50": percentile(ratios, 50),
                "p95": percentile(ratios, 95),
            },
            "point_distance_m": summarize([row["distance_m"] for row in mine]),
            "regret_under_osrm_s": summarize(regrets["regret_under_osrm_s"]),
            "regret_under_valhalla_s": summarize(regrets["regret_under_valhalla_s"]),
            "share_regret_over_tolerance": share(over, len(mine)),
        }
    return blocks


def compare_with_valhalla(
    rows: Sequence[Mapping[str, Any]],
    valhalla_rows: Sequence[Mapping[str, Any]],
    scenarios: Sequence[Scenario],
    street_points: Sequence[LonLat],
    osrm_matrix: MatrixFn,
    valhalla_matrix: MatrixFn,
) -> list[dict[str, Any]]:
    """One comparison per session and travel mode both engines found a point for."""
    theirs = {row["id"]: row for row in valhalla_rows}
    origins_by_id = {scenario.scenario_id: scenario.origins for scenario in scenarios}
    compared: list[dict[str, Any]] = []
    for row in rows:
        other = theirs.get(row["id"])
        if other is None:
            continue
        origins = origins_by_id[row["id"]]
        zone = middle_zone(street_points, origins, spherical_centroid(origins), ZONE_REACH)
        sample, _ = thin_to_count(zone, AGREEMENT_SAMPLE, BASE_SPACING_M)
        for mode, entry in row["modes"].items():
            mine = entry.get("one_pass")
            found = other["modes"].get(mode, {}).get("parallel")
            if not mine or not found:
                continue
            valhalla_point = (float(found["point"][0]), float(found["point"][1]))
            try:
                compared.append(
                    agreement_row(
                        osrm_matrix,
                        valhalla_matrix,
                        origins,
                        mine["point"],
                        valhalla_point,
                        sample,
                        mode,
                    )
                    | {"id": row["id"]}
                )
            except (RuntimeError, ValueError):
                continue
    return compared


def verdict(
    summary: Mapping[str, Any], serving_rss_mb: float, build_seconds: float
) -> dict[str, str]:
    """Hold the numbers against the lines Valhalla was held to."""
    driving = summary["auto"]
    headline = driving["one_pass"]["seconds"]["five_people"]
    behind = driving["one_pass_behind_exhaustive_s"]
    checks = {
        "latency": headline is not None
        and headline["p95"] <= MAX_P95_FIVE_DRIVERS_S
        and driving["errors"] == 0,
        "memory": serving_rss_mb <= MAX_SERVE_RSS_MB,
        "build": build_seconds <= MAX_BUILD_S,
        "accuracy": behind is not None and behind["p95"] <= MAX_P95_SHORTFALL_S,
    }
    result = {name: "go" if passed else "no-go" for name, passed in checks.items()}
    result["overall"] = "go" if all(checks.values()) else "no-go"
    return result


def _fmt(value: float | None, unit: str = "", digits: int = 2) -> str:
    return "n/a" if value is None else f"{value:.{digits}f}{unit}"


def _stat(block: Mapping[str, Any] | None, key: str, unit: str = "", digits: int = 2) -> str:
    return _fmt(None if block is None else block[key], unit, digits)


def _ms(block: Mapping[str, Any] | None, key: str) -> str:
    return _fmt(None if block is None else block[key] * 1000.0, " ms", 0)


def _agreement_lines(agreement: Mapping[str, Any]) -> list[str]:
    out = [
        "",
        "### Agreement with Valhalla",
        "",
        "| Mode | Sessions | Pairs | OSRM time / Valhalla time, p5 | p50 | p95 "
        "| Points apart, p50 | p95 | Regret by Valhalla's times, p95 | by OSRM's, p95 "
        "| Sessions over tolerance |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ]
    for mode, block in agreement.items():
        if block is None:
            continue
        over = block["share_regret_over_tolerance"]
        out.append(
            f"| {mode} | {block['sessions']} | {block['cells']} | "
            f"{_stat(block['osrm_over_valhalla'], 'p05')} | "
            f"{_stat(block['osrm_over_valhalla'], 'p50')} | "
            f"{_stat(block['osrm_over_valhalla'], 'p95')} | "
            f"{_stat(block['point_distance_m'], 'p50', ' m', 0)} | "
            f"{_stat(block['point_distance_m'], 'p95', ' m', 0)} | "
            f"{_stat(block['regret_under_valhalla_s'], 'p95', ' s', 0)} | "
            f"{_stat(block['regret_under_osrm_s'], 'p95', ' s', 0)} | "
            f"{_fmt(None if over is None else over * 100, ' %', 0)} |"
        )
    out += [
        "",
        "A regret is how much longer the longest trip is at the other engine's point than at "
        f"the engine's own, by that engine's times. The tolerance is {FAIRNESS_TOLERANCE_S:.0f} s.",
    ]
    return out


def render_markdown(report: Mapping[str, Any]) -> str:
    """The report as a GitHub job summary."""
    summary, checks, build = report["summary"], report["verdict"], report["build"]
    memory, lines_ = report["memory"], report["thresholds"]
    out = [
        "## Routing: time to a fair meeting point with OSRM",
        "",
        f"Verdict: **{checks['overall']}** (latency {checks['latency']}, memory "
        f"{checks['memory']}, build {checks['build']}, accuracy {checks['accuracy']}).",
        "",
        f"Machine: {report['machine']['cpus']} CPUs, {report['machine']['memory_gb']} GB, "
        f"{report['machine']['cpu_model']}. OSRM {report['osrm']}, contraction hierarchies, "
        "one table request for the whole group, in one process.",
        "",
        "| Mode | Sessions | One pass p50 | One pass p95, 5 people | One pass p95, 2 people "
        "| Coarse to fine p95, 5 people | Exhaustive p95, 5 people | Exhaustive candidates p50 "
        "| No route | Errors |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ]
    for mode, stats in summary.items():
        unreachable = stats["unreachable_share"]
        out.append(
            f"| {mode} | {stats['sessions']} | {_ms(stats['one_pass']['seconds']['all'], 'p50')} | "
            f"{_ms(stats['one_pass']['seconds']['five_people'], 'p95')} | "
            f"{_ms(stats['one_pass']['seconds']['two_people'], 'p95')} | "
            f"{_ms(stats['coarse_to_fine']['seconds']['five_people'], 'p95')} | "
            f"{_ms(stats['exhaustive']['seconds']['five_people'], 'p95')} | "
            f"{_stat(stats['exhaustive']['candidates'], 'p50', '', 0)} | "
            f"{_fmt(None if unreachable is None else unreachable * 100, ' %', 1)} | "
            f"{stats['errors']} |"
        )
    driving = summary["auto"]
    fair = driving["fairness"]
    improved, big = fair["share_with_shorter_worst_trip"], fair["share_saving_over_120s"]
    out += [
        "",
        f"Lines: driving, 5 people, one pass p95 at most {lines_['max_p95_five_drivers_s']:.1f} s; "
        f"serving memory at most {lines_['max_serve_rss_mb']:.0f} MB with all profiles loaded "
        f"(measured {_fmt(memory['serving_peak_mb'], ' MB', 0)}, of which "
        f"{_fmt(memory['before_engines_mb'], ' MB', 0)} was there before the engines loaded); "
        f"preparing all profiles at most {lines_['max_build_s']:.0f} s "
        f"(measured {_fmt(build['seconds'], ' s', 0)}); best longest trip within "
        f"{lines_['max_p95_shortfall_s']:.0f} s of the exhaustive search's at p95.",
        "",
        f"Accuracy, driving, over {driving['exhaustive_sessions']} sessions the exhaustive pass "
        f"covered at 250 m: one pass is behind by p95 "
        f"{_stat(driving['one_pass_behind_exhaustive_s'], 'p95', ' s', 0)}, max "
        f"{_stat(driving['one_pass_behind_exhaustive_s'], 'max', ' s', 0)}; coarse to fine by p95 "
        f"{_stat(driving['coarse_to_fine_behind_exhaustive_s'], 'p95', ' s', 0)}, max "
        f"{_stat(driving['coarse_to_fine_behind_exhaustive_s'], 'max', ' s', 0)}.",
        "",
        f"Fairness, driving, against the distance centroid "
        f"({fair['sessions_with_a_routable_centroid']} sessions): the fair point's longest trip "
        f"is shorter in {_fmt(None if improved is None else improved * 100, ' %', 0)} of "
        f"sessions and by over two minutes in {_fmt(None if big is None else big * 100, ' %', 0)}; "
        f"median saving {_stat(fair['worst_trip_saved_vs_centroid_s'], 'p50', ' s', 0)}.",
        "",
        "| Profile | Extract | Contract | Peak memory while preparing | Dataset on disk |",
        "| --- | --- | --- | --- | --- |",
    ]
    for mode, profile in build["profiles"].items():
        out.append(
            f"| {profile['profile']} ({mode}) | {_fmt(profile['extract_s'], ' s', 0)} | "
            f"{_fmt(profile['contract_s'], ' s', 0)} | {_fmt(profile['peak_rss_mb'], ' MB', 0)} | "
            f"{_fmt(profile['data_mb'], ' MB', 0)} |"
        )
    if report["agreement"] is not None:
        out += _agreement_lines(report["agreement"])
    return "\n".join(out) + "\n"


def measure(
    pbf: Path,
    pois: Sequence[Poi],
    street_points: Sequence[LonLat],
    workdir: Path,
    regions: Mapping[str, BBox],
    metro_plan: Mapping[str, int],
    intercity_pairs: Sequence[tuple[str, str]],
    seed: int,
    repeats: int,
    valhalla_report: Mapping[str, Any] | None = None,
    valhalla_config: Path | None = None,
) -> dict[str, Any]:
    """Run the whole OSRM measurement and return the report.

    :param valhalla_report: the point-search report of the same sessions, to compare with
    :param valhalla_config: a Valhalla configuration over the same extract, for the comparison
    """
    if not street_points:
        raise ValueError("no street points to choose from")
    workdir.mkdir(parents=True, exist_ok=True)
    builds: list[ProfileBuild] = build_engines(pbf, workdir, ALL_MODES)
    scenarios = build_scenarios(pois, regions, metro_plan, intercity_pairs, seed)
    before_engines_mb = process_peak_rss_mb()
    engines = {build.mode: open_engine(build) for build in builds}

    def table(
        origins: Sequence[LonLat], targets: Sequence[LonLat], mode: str
    ) -> tuple[float, list[list[float | None]]]:
        return timed_table(engines[mode], origins, targets)

    rows = [run_scenario(scenario, street_points, table, repeats) for scenario in scenarios]
    serving_peak_mb = process_peak_rss_mb()
    summary = aggregate(rows, ALL_MODES)

    agreement: dict[str, dict[str, Any] | None] | None = None
    if valhalla_report is not None and valhalla_config is not None:
        actor = open_actor(valhalla_config)

        def by_valhalla(
            origins: Sequence[LonLat], targets: Sequence[LonLat], mode: str
        ) -> tuple[float, list[list[float | None]]]:
            seconds, durations, _ = timed_matrix(actor, origins, targets, mode)
            return seconds, durations

        compared = compare_with_valhalla(
            rows, valhalla_report["scenarios"], scenarios, street_points, table, by_valhalla
        )
        agreement = aggregate_agreement(compared, ALL_MODES)

    build_seconds = sum(build.seconds for build in builds)
    return {
        "measurement": "point_search_osrm",
        "osrm": version(),
        "algorithm": "CH",
        "machine": machine(),
        "inputs": {
            "pbf_bytes": pbf.stat().st_size,
            "street_points": len(street_points),
            "base_spacing_m": BASE_SPACING_M,
            "shapes": {name: {"per_pass": p, "max_passes": m} for name, (p, m) in SHAPES.items()},
            "seed": seed,
            "repeats": repeats,
            "sessions": len(scenarios),
        },
        "build": {
            "seconds": build_seconds,
            "peak_rss_mb": max(build.peak_rss_mb for build in builds),
            "data_mb": sum(build.data_bytes for build in builds) / 2**20,
            "profiles": {
                build.mode: {
                    "profile": build.profile,
                    "extract_s": build.extract_s,
                    "contract_s": build.contract_s,
                    "peak_rss_mb": build.peak_rss_mb,
                    "data_mb": build.data_bytes / 2**20,
                }
                for build in builds
            },
        },
        "memory": {"before_engines_mb": before_engines_mb, "serving_peak_mb": serving_peak_mb},
        "summary": summary,
        "agreement": agreement,
        "thresholds": {
            "max_p95_five_drivers_s": MAX_P95_FIVE_DRIVERS_S,
            "max_serve_rss_mb": MAX_SERVE_RSS_MB,
            "max_build_s": MAX_BUILD_S,
            "max_p95_shortfall_s": MAX_P95_SHORTFALL_S,
        },
        "verdict": verdict(summary, serving_peak_mb, build_seconds),
        "scenarios": rows,
    }


def main(argv: Sequence[str] | None = None) -> int:
    """Command line entry point."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pbf", type=Path, required=True)
    parser.add_argument("--pois", type=Path, required=True)
    parser.add_argument("--street-points", type=Path, required=True)
    parser.add_argument("--workdir", type=Path, required=True)
    parser.add_argument("--out-json", type=Path, required=True)
    parser.add_argument("--out-md", type=Path, required=True)
    parser.add_argument("--valhalla-report", type=Path)
    parser.add_argument("--valhalla-config", type=Path)
    parser.add_argument("--seed", type=int, default=20261222)
    parser.add_argument("--repeats", type=int, default=2)
    args = parser.parse_args(argv)
    valhalla_report = None
    if args.valhalla_report is not None:
        valhalla_report = json.loads(args.valhalla_report.read_text(encoding="utf-8"))
    report = measure(
        args.pbf,
        load_pois(args.pois),
        load_points(args.street_points),
        args.workdir,
        REGIONS,
        METRO_PLAN,
        INTERCITY_PAIRS,
        args.seed,
        args.repeats,
        valhalla_report,
        args.valhalla_config,
    )
    args.out_json.write_text(json.dumps(report, indent=1), encoding="utf-8")
    args.out_md.write_text(render_markdown(report), encoding="utf-8")
    print(render_markdown(report))
    compact = {key: value for key, value in report.items() if key != "scenarios"}
    print("PHASE0_OSRM_JSON " + json.dumps(compact, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
