"""Build a Valhalla routing graph and ask it for travel-time matrices."""

from __future__ import annotations

import json
import multiprocessing
import os
import resource
import subprocess
import sys
import time
from collections.abc import Sequence
from concurrent.futures import ProcessPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import valhalla

LonLat = tuple[float, float]


ONE_TO_MANY = "timedistancematrix"
WIDE_MATRIX_PAIRS = 20_000
MATRIX_MODES: tuple[str, ...] = ("auto", "bicycle", "pedestrian")


@dataclass(frozen=True)
class GraphBuild:
    """What building the routing graph cost, and the two configurations that read it.

    ``config_path`` leaves Valhalla's matrix algorithm at its default. ``one_to_many_config_path``
    forces one Dijkstra search per person for every travel mode. ``wide_config_path`` does the
    same and raises the matrix size limit, for reference runs over thousands of candidates.
    """

    config_path: Path
    one_to_many_config_path: Path
    wide_config_path: Path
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
    for mode in MATRIX_MODES:
        config["service_limits"][mode]["max_matrix_location_pairs"] = WIDE_MATRIX_PAIRS
    wide_config_path = workdir / "valhalla_wide.json"
    wide_config_path.write_text(json.dumps(config), encoding="utf-8")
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
        config_path,
        one_to_many_config_path,
        wide_config_path,
        seconds,
        _dir_bytes(tile_dir),
        peak_rss_mb,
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


_WORKER_ACTOR: valhalla.Actor | None = None


def _start_worker(config_path: str) -> None:
    global _WORKER_ACTOR
    _WORKER_ACTOR = valhalla.Actor(config_path)


def _warm_worker(pause_s: float) -> int:
    time.sleep(pause_s)
    return os.getpid()


def _worker_peak_rss() -> tuple[int, float]:
    time.sleep(0.2)
    return os.getpid(), process_peak_rss_mb()


def _one_person(origin: LonLat, targets: Sequence[LonLat], costing: str) -> list[float | None]:
    if _WORKER_ACTOR is None:
        raise RuntimeError("worker has no routing graph loaded")
    try:
        _, durations, _ = timed_matrix(_WORKER_ACTOR, [origin], targets, costing)
    except valhalla.ValhallaError as error:
        raise RuntimeError(str(error)) from None
    return durations[0]


class MatrixPool:
    """Worker processes that each hold the routing graph, as a routing server's workers do.

    One request per person is sent to the pool, so a session's searches run side by side
    instead of one after another.
    """

    def __init__(self, config_path: Path, workers: int) -> None:
        """Start the workers and wait until each has loaded the graph."""
        if workers < 1:
            raise ValueError("at least one worker is needed")
        self.workers = workers
        # Compatibility: spawn, not fork. The parent already holds a loaded Valhalla graph,
        # and forking a process with native threads and open tile files is unsafe.
        self._executor = ProcessPoolExecutor(
            max_workers=workers,
            mp_context=multiprocessing.get_context("spawn"),
            initializer=_start_worker,
            initargs=(str(config_path),),
        )
        started = {
            future.result()
            for future in [self._executor.submit(_warm_worker, 0.5) for _ in range(workers * 3)]
        }
        if len(started) < workers:
            raise RuntimeError(f"only {len(started)} of {workers} routing workers started")

    def per_person(
        self, origins: Sequence[LonLat], targets: Sequence[LonLat], costing: str
    ) -> tuple[float, list[list[float | None]]]:
        """Send one request per person at once: wall seconds until all answered, and the matrix."""
        started = time.perf_counter()
        futures = [
            self._executor.submit(_one_person, origin, targets, costing) for origin in origins
        ]
        durations = [future.result() for future in futures]
        return time.perf_counter() - started, durations

    def peak_rss_mb(self) -> dict[int, float]:
        """Peak resident memory of each worker, by process id."""
        readings = [self._executor.submit(_worker_peak_rss) for _ in range(self.workers * 3)]
        peaks: dict[int, float] = {}
        for future in readings:
            pid, megabytes = future.result()
            peaks[pid] = max(megabytes, peaks.get(pid, 0.0))
        return peaks

    def close(self) -> None:
        """Stop the workers."""
        self._executor.shutdown(wait=True, cancel_futures=True)
