"""The data folder the service runs on: what is in it, and opening it safely."""

from __future__ import annotations

import json
from dataclasses import asdict, dataclass
from pathlib import Path

import numpy as np

from .engine import OsrmTravelTimes, engine_version
from .geo import Points

MANIFEST = "manifest.json"
STREET_POINTS = "street_points.npy"


@dataclass(frozen=True)
class Manifest:
    """What the data was built from. ``data_date`` is the day of the map data, if known."""

    data_date: str | None
    engine_version: str
    street_points: int
    extract_md5: str


@dataclass(frozen=True)
class RoutingData:
    """Everything a search needs, open and ready."""

    manifest: Manifest
    street_points: Points
    times: OsrmTravelTimes


def write_manifest(folder: Path, manifest: Manifest) -> None:
    """Write the manifest. The data build does this last, so its presence means a whole folder."""
    (folder / MANIFEST).write_text(json.dumps(asdict(manifest), indent=1), encoding="utf-8")


def open_data(folder: Path) -> RoutingData:
    """Open a data folder.

    :raises RuntimeError: when it was written by another OSRM version, whose files this
        version may misread
    """
    manifest = Manifest(**json.loads((folder / MANIFEST).read_text(encoding="utf-8")))
    if manifest.engine_version != engine_version():
        raise RuntimeError(
            f"data was built with OSRM {manifest.engine_version}, "
            f"this service runs {engine_version()}: build the data again"
        )
    street_points: Points = np.load(folder / STREET_POINTS, mmap_mode="r")
    return RoutingData(manifest, street_points, OsrmTravelTimes(folder))
