"""Build a Valhalla routing graph and ask it for travel-time matrices."""

from __future__ import annotations

import json
import os
import resource
import subprocess
import sys
import time
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import valhalla

LonLat = tuple[float, float]


ONE_TO_MANY = "timedistancematrix"


@dataclass(frozen=True)
class GraphBuild:
    """What building the routing graph cost, and the two configurations that read it.

    ``config_path`` leaves Valhalla's matrix algorithm at its default. ``one_to_many_config_path``
    forces one Dijkstra search per person for every travel mode.
    """

    config_path: Path
    one_to_many_config_path: Path
    seconds: float
    tile_bytes: int
    peak_rss_mb: float


def _dir_bytes(path: Path) -> int:
    return sum(file.stat().st_size for file in path.rglob("*") if file.is_file())


def build_graph(pbf: Path, workdir: Path, concurrency: int | None = None) -> GraphBuild:
    """Build routing tiles from a PBF extract with Valhalla's default configuration.

    Admin and time-zone databases are not built: free-flow matrices need neither.
    """
    tile_dir = workdir / "valhalla_tiles"
    tile_dir.mkdir(parents=True, exist_ok=True)
    config = valhalla.get_config(tile_extract="", tile_dir=tile_dir)
    config_path = workdir / "valhalla.json"
    config_path.write_text(json.dumps(config), encoding="utf-8")
    config["thor"]["source_to_target_algorithm"] = ONE_TO_MANY
    one_to_many_config_path = workdir / "valhalla_one_to_many.json"
    one_to_many_config_path.write_text(json.dumps(config), encoding="utf-8")
    command = [sys.executable, "-m", "valhalla", "valhalla_build_tiles", "-c", str(config_path)]
    if concurrency:
        command += ["-j", str(concurrency)]
    command.append(str(pbf))
    started = time.perf_counter()
    subprocess.run(command, check=True, stdout=subprocess.DEVNULL)
    seconds = time.perf_counter() - started
    # Compatibility: ru_maxrss is kilobytes on Linux (bytes on macOS); CI runs Linux.
    peak_rss_mb = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss / 1024
    return GraphBuild(
        config_path, one_to_many_config_path, seconds, _dir_bytes(tile_dir), peak_rss_mb
    )


def open_actor(config_path: Path) -> valhalla.Actor:
    """Load the routing graph in this process."""
    return valhalla.Actor(str(config_path))


def parse_durations(
    response: dict[str, Any], sources: int, targets: int
) -> list[list[float | None]]:
    """Read ``durations[source][target]`` in seconds from either matrix response format."""
    body = response["sources_to_targets"]
    if isinstance(body, dict):
        rows = body["durations"]
        matrix = [[None if cell is None else float(cell) for cell in row] for row in rows]
    else:
        matrix = [
            [None if cell.get("time") is None else float(cell["time"]) for cell in row]
            for row in body
        ]
    if len(matrix) != sources or any(len(row) != targets for row in matrix):
        raise ValueError("matrix response has the wrong shape")
    return matrix


def timed_matrix(
    actor: valhalla.Actor,
    origins: Sequence[LonLat],
    targets: Sequence[LonLat],
    costing: str,
) -> tuple[float, list[list[float | None]], str]:
    """One sources-to-targets request: wall seconds, the duration matrix, the algorithm used.

    Valhalla takes lat/lon keys; this package holds lon, lat tuples.
    """
    request = {
        "sources": [{"lon": lon, "lat": lat} for lon, lat in origins],
        "targets": [{"lon": lon, "lat": lat} for lon, lat in targets],
        "costing": costing,
        "units": "kilometers",
        "verbose": False,
    }
    started = time.perf_counter()
    response = actor.matrix(request)
    seconds = time.perf_counter() - started
    durations = parse_durations(response, len(origins), len(targets))
    return seconds, durations, str(response.get("algorithm", "unknown"))


def process_peak_rss_mb() -> float:
    """Peak resident memory of this process, in megabytes."""
    return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024


def machine() -> dict[str, Any]:
    """The machine the numbers were taken on."""
    model = "unknown"
    cpuinfo = Path("/proc/cpuinfo")
    if cpuinfo.exists():
        for line in cpuinfo.read_text(encoding="utf-8", errors="replace").splitlines():
            if line.startswith("model name"):
                model = line.split(":", 1)[1].strip()
                break
    memory_gb = None
    if hasattr(os, "sysconf") and "SC_PHYS_PAGES" in os.sysconf_names:
        memory_gb = round(os.sysconf("SC_PHYS_PAGES") * os.sysconf("SC_PAGE_SIZE") / 2**30, 1)
    return {"cpus": os.cpu_count(), "cpu_model": model, "memory_gb": memory_gb}
