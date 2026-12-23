"""Build OSRM routing data and ask it for travel-time tables.

OSRM answers from contraction hierarchies: a preprocessing step adds shortcut edges to
the road graph, so a search at request time touches a few hundred nodes instead of
spreading across the map. The price is one prepared dataset per travel profile, with
its speeds fixed when the dataset is built.
"""

from __future__ import annotations

import os
import sys
import time
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from importlib import metadata
from pathlib import Path

import osrm

LonLat = tuple[float, float]

PROFILE_BY_MODE: dict[str, str] = {"auto": "car", "bicycle": "bicycle", "pedestrian": "foot"}
MAX_TABLE_LOCATIONS = 25_000
_LOG_TAIL_CHARS = 600


@dataclass(frozen=True)
class ProfileBuild:
    """What preparing one travel profile cost, and where its dataset lies."""

    mode: str
    profile: str
    base_path: Path
    extract_s: float
    contract_s: float
    peak_rss_mb: float
    data_bytes: int

    @property
    def seconds(self) -> float:
        """Extraction and contraction together."""
        return self.extract_s + self.contract_s


def version() -> str:
    """The installed OSRM version, which the bindings share with the engine."""
    return metadata.version("osrm-bindings")


def _profile_path(profile: str) -> Path:
    path = Path(osrm.__file__).parent / "share" / "profiles" / f"{profile}.lua"
    if not path.is_file():
        raise FileNotFoundError(f"OSRM profile not found: {path}")
    return path


def _run_tool(arguments: Sequence[str], log_path: Path) -> tuple[float, float]:
    """Run one OSRM command line tool to its end.

    :returns: wall seconds and the tool's peak resident memory in megabytes
    """
    # Compatibility: posix_spawn and wait4 exist on Linux and macOS only; CI runs Linux.
    command = [sys.executable, "-m", "osrm", *arguments]
    redirect = [
        (os.POSIX_SPAWN_OPEN, 1, str(log_path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644),
        (os.POSIX_SPAWN_DUP2, 1, 2),
    ]
    started = time.perf_counter()
    pid = os.posix_spawn(sys.executable, command, os.environ, file_actions=redirect)
    _, status, usage = os.wait4(pid, 0)
    seconds = time.perf_counter() - started
    if os.waitstatus_to_exitcode(status) != 0:
        tail = log_path.read_text(encoding="utf-8", errors="replace")[-_LOG_TAIL_CHARS:]
        raise RuntimeError(f"osrm {arguments[0]} failed: {tail}")
    # Compatibility: ru_maxrss is kilobytes on Linux (bytes on macOS); CI runs Linux.
    # A spawned child's peak starts from its parent's resident memory, so a tool that
    # needs less than this process holds reads as this process's size.
    return seconds, usage.ru_maxrss / 1024


def build_profile(pbf: Path, workdir: Path, mode: str) -> ProfileBuild:
    """Extract and contract one travel profile from a PBF extract.

    OSRM writes its files beside its input, so the extract is linked into a folder
    of its own under ``workdir`` first.
    """
    if mode not in PROFILE_BY_MODE:
        raise ValueError(f"no OSRM profile for travel mode {mode!r}")
    profile = PROFILE_BY_MODE[mode]
    folder = workdir / f"osrm_{profile}"
    folder.mkdir(parents=True, exist_ok=True)
    link = folder / "extract.osm.pbf"
    if link.is_symlink() or link.exists():
        link.unlink()
    link.symlink_to(pbf.resolve())
    base_path = folder / "extract.osrm"
    extract_s, extract_rss = _run_tool(
        ["extract", "-p", str(_profile_path(profile)), str(link)], folder / "extract.log"
    )
    contract_s, contract_rss = _run_tool(["contract", str(base_path)], folder / "contract.log")
    data_bytes = sum(file.stat().st_size for file in folder.glob("extract.osrm*"))
    return ProfileBuild(
        mode, profile, base_path, extract_s, contract_s, max(extract_rss, contract_rss), data_bytes
    )


def build_engines(pbf: Path, workdir: Path, modes: Iterable[str]) -> list[ProfileBuild]:
    """Prepare one dataset per travel mode, one after another."""
    return [build_profile(pbf, workdir, mode) for mode in modes]


def open_engine(build: ProfileBuild) -> osrm.OSRM:
    """Load one profile's dataset into this process."""
    return osrm.OSRM(
        storage_config=str(build.base_path),
        algorithm="CH",
        use_shared_memory=False,
        max_locations_distance_table=MAX_TABLE_LOCATIONS,
    )


def parse_table(
    rows: Iterable[Iterable[float | None]], sources: int, targets: int
) -> list[list[float | None]]:
    """Read ``durations[source][target]`` in seconds; a pair with no route stays None."""
    matrix = [[None if cell is None else float(cell) for cell in row] for row in rows]
    if len(matrix) != sources or any(len(row) != targets for row in matrix):
        raise ValueError("table response has the wrong shape")
    return matrix


def timed_table(
    engine: osrm.OSRM, origins: Sequence[LonLat], targets: Sequence[LonLat]
) -> tuple[float, list[list[float | None]]]:
    """One table request for the whole group: wall seconds and the duration matrix.

    OSRM takes lon, lat order (WGS84), which is how this package holds coordinates.
    The time includes turning the response into Python lists, as a server would
    have to serialise it.
    """
    people = len(origins)
    parameters = osrm.TableParameters(
        coordinates=[*origins, *targets],
        sources=list(range(people)),
        destinations=list(range(people, people + len(targets))),
        annotations=["duration"],
        generate_hints=False,
    )
    parameters.skip_waypoints = True
    started = time.perf_counter()
    response = engine.Table(parameters)
    durations = parse_table(response["durations"], people, len(targets))
    return time.perf_counter() - started, durations


def time_and_distance(
    engine: osrm.OSRM, origin: LonLat, target: LonLat
) -> tuple[float | None, float | None]:
    """Seconds and metres of the fastest route between two points, or None where there is none.

    OSRM takes lon, lat order (WGS84).
    """
    parameters = osrm.TableParameters(
        coordinates=[origin, target],
        sources=[0],
        destinations=[1],
        annotations=["duration", "distance"],
        generate_hints=False,
    )
    parameters.skip_waypoints = True
    response = engine.Table(parameters)
    seconds = parse_table(response["durations"], 1, 1)[0][0]
    metres = parse_table(response["distances"], 1, 1)[0][0]
    return seconds, metres
