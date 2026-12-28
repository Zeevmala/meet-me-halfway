"""Travel times from OSRM, one prepared dataset per travel mode, in this process.

OSRM moves every coordinate to a road its profile may use, however far away, and times
the trip between those places. When the nearest road is an island cut off from the
network, it moves further, to the network. So each table also carries how far every
coordinate was actually moved, and the search refuses places moved too far.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from importlib import metadata
from pathlib import Path
from typing import Any, Protocol

import numpy as np
import osrm

from .fairness import Seconds
from .geo import Points

PROFILES: Mapping[str, str] = {"driving": "car", "cycling": "bicycle", "walking": "foot"}
"""Travel mode, as the session service names it, to OSRM profile."""

TOP_SPEED_M_S: Mapping[str, float] = {
    "driving": 110 / 3.6,
    "cycling": 21 / 3.6,
    "walking": 5 / 3.6,
}
"""Faster than each profile ever goes: a limit of 130 km/h times the car profile's 0.8, the
bicycle profile's own ceiling, and the foot profile's one speed."""

MAX_TABLE_LOCATIONS = 25_000


@dataclass(frozen=True)
class Table:
    """Times from each origin to each target, and how far OSRM moved each of them."""

    seconds: Seconds
    origins_moved_m: Seconds
    targets_moved_m: Seconds


class TravelTimes(Protocol):
    """What the search needs from a routing engine."""

    def table(self, mode: str, origins: Points, targets: Points) -> Table:
        """Times for one travel mode, from every origin to every target."""
        ...


def engine_version() -> str:
    """The installed OSRM version. Its data files are only valid for the version that wrote them."""
    return metadata.version("osrm-bindings")


def _parameters(origins: Points, targets: Points) -> osrm.TableParameters:
    return osrm.TableParameters(
        coordinates=[(float(lon), float(lat)) for lon, lat in np.concatenate([origins, targets])],
        sources=list(range(len(origins))),
        destinations=list(range(len(origins), len(origins) + len(targets))),
        annotations=["duration"],
        generate_hints=False,
    )


class OsrmTravelTimes:
    """OSRM's datasets, mapped from disk so that worker processes share one copy."""

    def __init__(self, data_dir: Path) -> None:
        """Open the three datasets a data build wrote.

        :raises RuntimeError: when a dataset is missing or unreadable
        """
        self._engines: dict[str, Any] = {
            mode: osrm.OSRM(
                storage_config=str(data_dir / profile / "map.osrm"),
                algorithm="CH",
                use_shared_memory=False,
                use_mmap=True,
                max_locations_distance_table=MAX_TABLE_LOCATIONS,
            )
            for mode, profile in PROFILES.items()
        }

    def table(self, mode: str, origins: Points, targets: Points) -> Table:
        """One table request. Times are in seconds, NaN where there is no route."""
        response = self._engines[mode].Table(_parameters(origins, targets))
        seconds = np.array(response["durations"], dtype=np.float64)
        if seconds.shape != (len(origins), len(targets)):
            raise RuntimeError("OSRM answered with a table of the wrong shape")
        return Table(
            seconds,
            np.array([place["distance"] for place in response["sources"]], dtype=np.float64),
            np.array([place["distance"] for place in response["destinations"]], dtype=np.float64),
        )

    def nearest_roads(self, mode: str, places: Points) -> Points:
        """Where OSRM moves each place to, as WGS84 lon, lat: a spot on a road of its data."""
        response = self._engines[mode].Table(_parameters(places, places[:1]))
        roads: Points = np.array([place["location"] for place in response["sources"]], np.float64)
        return roads

    def route_seconds(self, mode: str, origin: Points, target: Points) -> float:
        """The time of OSRM's own route between two places, to check a table against."""
        pair = [(float(place[0]), float(place[1])) for place in (origin, target)]
        response = self._engines[mode].Route(osrm.RouteParameters(coordinates=pair))
        return float(response["routes"][0]["duration"])

    def route_line(self, mode: str, origin: Points, target: Points) -> Points:
        """The way OSRM's own route goes, as WGS84 lon, lat, to see what it passes through."""
        pair = [(float(place[0]), float(place[1])) for place in (origin, target)]
        response = self._engines[mode].Route(
            osrm.RouteParameters(coordinates=pair, geometries="geojson", overview="full")
        )
        line: Points = np.array(
            [tuple(place) for place in response["routes"][0]["geometry"]["coordinates"]],
            dtype=np.float64,
        )
        return line
