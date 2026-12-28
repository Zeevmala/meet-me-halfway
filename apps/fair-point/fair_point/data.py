"""The data folder the service runs on: what is in it, and opening it safely."""

from __future__ import annotations

import json
from dataclasses import asdict, dataclass
from pathlib import Path

import numpy as np

from .engine import OsrmTravelTimes, engine_version
from .geo import Points
from .keep_out import NO_ROUTES, Ground, KeepOut, allowed_ground
from .places import PlaceBook

MANIFEST = "manifest.json"
STREET_POINTS = "street_points.npy"

BUILD_RULES = "13ba5eee032d"
"""A digest of the files that decide what a place is, how people walk and cycle, and where no
route may go. ``tests/test_build_rules.py`` fails until it matches them. The workflow keeps built
data by this file's content, among others, so a changed rule always builds new data, and a folder
built by other rules does not open."""


@dataclass(frozen=True)
class Manifest:
    """What the data was built from. ``data_date`` is the day of the map data, if known.

    ``overture_release`` is None when the places are from OpenStreetMap alone.
    """

    data_date: str | None
    engine_version: str
    street_points: int
    extract_md5: str
    places: int
    build_rules: str
    overture_release: str | None


@dataclass(frozen=True)
class RoutingData:
    """Everything a search needs, open and ready.

    ``street_points`` holds every one the build found. Only ``ground`` may be searched.
    """

    manifest: Manifest
    street_points: Points
    ground: Ground
    times: OsrmTravelTimes
    places: PlaceBook


def write_manifest(folder: Path, manifest: Manifest) -> None:
    """Write the manifest. The data build does this last, so its presence means a whole folder."""
    (folder / MANIFEST).write_text(json.dumps(asdict(manifest), indent=1), encoding="utf-8")


def open_data(folder: Path, keep_out: KeepOut) -> RoutingData:
    """Open a data folder.

    The areas are applied here and not in the build, so that a change of line is in force at
    the next start, on whatever data there is.

    :raises RuntimeError: when it was written by another OSRM version, whose files this
        version may misread, or by other rules
    """
    manifest = Manifest(**json.loads((folder / MANIFEST).read_text(encoding="utf-8")))
    if manifest.engine_version != engine_version():
        raise RuntimeError(
            f"data was built with OSRM {manifest.engine_version}, "
            f"this service runs {engine_version()}: build the data again"
        )
    if manifest.build_rules != BUILD_RULES:
        raise RuntimeError("the data was built by other rules: build the data again")
    street_points: Points = np.load(folder / STREET_POINTS, mmap_mode="r")
    ground = allowed_ground(street_points, keep_out, KeepOut.read(NO_ROUTES))
    if len(ground.street_points) == 0:
        raise RuntimeError("no street is left to meet on")
    return RoutingData(
        manifest, street_points, ground, OsrmTravelTimes(folder), PlaceBook(folder, keep_out)
    )
