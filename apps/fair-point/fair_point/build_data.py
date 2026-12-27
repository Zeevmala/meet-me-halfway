"""Turn an OpenStreetMap extract into the service's data folder.

``python -m fair_point.build_data --pbf israel.osm.pbf --out data``
"""

from __future__ import annotations

import argparse
import hashlib
import subprocess
import sys
import time
from collections.abc import Sequence
from pathlib import Path

import numpy as np
import osmium
import osrm

from .data import STREET_POINTS, Manifest, open_data, write_manifest
from .engine import PROFILES, engine_version
from .keep_out import IN_FORCE, KeepOut
from .street_points import extract_street_points

# Files the preparation writes for its own later steps. OSRM does not read them to answer.
_INTERMEDIATE: tuple[str, ...] = (
    ".cnbg",
    ".cnbg_to_ebg",
    ".ebg",
    ".enw",
    ".restrictions",
    ".turn_penalties_index",
)


def _run(arguments: Sequence[str]) -> None:
    result = subprocess.run(
        [sys.executable, "-m", "osrm", *arguments], capture_output=True, text=True, check=False
    )
    if result.returncode != 0:
        raise RuntimeError(f"osrm {arguments[0]} failed: {(result.stdout + result.stderr)[-800:]}")


def build_profile(pbf: Path, out: Path, profile: str) -> None:
    """Prepare one OSRM dataset, as ``out/{profile}/map.osrm*``."""
    lua = Path(osrm.__file__).parent / "share" / "profiles" / f"{profile}.lua"
    folder = out / profile
    folder.mkdir(parents=True)
    # OSRM writes its files beside its input and names them after it.
    link = folder / "map.osm.pbf"
    link.symlink_to(pbf.resolve())
    base = folder / "map.osrm"
    _run(["extract", "-p", str(lua), str(link)])
    _run(["contract", str(base)])
    link.unlink()
    for suffix in _INTERMEDIATE:
        Path(f"{base}{suffix}").unlink(missing_ok=True)


def data_date(pbf: Path) -> str | None:
    """The day the extract was cut, from its header."""
    with osmium.io.Reader(str(pbf)) as reader:
        stamp = reader.header().get("osmosis_replication_timestamp", "")
    return stamp[:10] or None


def build(pbf: Path, out: Path) -> Manifest:
    """Build the whole data folder and check that the service can open it.

    :param out: a folder that does not exist yet
    """
    out.mkdir(parents=True)
    street_points = extract_street_points(pbf)
    if len(street_points) == 0:
        raise RuntimeError("the extract holds no street to meet on")
    np.save(out / STREET_POINTS, street_points)
    print(f"{len(street_points)} street points", flush=True)
    for profile in PROFILES.values():
        started = time.perf_counter()
        build_profile(pbf, out, profile)
        print(f"{profile}: prepared in {time.perf_counter() - started:.0f} s", flush=True)
    with pbf.open("rb") as handle:
        md5 = hashlib.file_digest(handle, "md5").hexdigest()
    manifest = Manifest(data_date(pbf), engine_version(), len(street_points), md5)
    write_manifest(out, manifest)
    open_data(out, KeepOut.read(IN_FORCE))
    return manifest


def main(argv: Sequence[str] | None = None) -> int:
    """Command line entry point."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pbf", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    arguments = parser.parse_args(argv)
    print(build(arguments.pbf, arguments.out))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
