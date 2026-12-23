"""Railway and light-rail stations from an OpenStreetMap extract.

Stations make good ends for trips timed in real life: they are public, named, and
easy to find on foot, by bicycle and by car.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path

import osmium

from .geo import haversine_m

STATION_KINDS: frozenset[str] = frozenset({"station", "halt", "tram_stop"})
SAME_STOP_RADIUS_M = 300.0


@dataclass(frozen=True)
class Station:
    """A named stop. Coordinates are WGS84 lon, lat."""

    source_id: str
    name: str
    lon: float
    lat: float
    kind: str


def extract_stations(pbf: Path) -> list[Station]:
    """Every node tagged as a railway station, halt or tram stop that carries a name.

    The English name is used where the node has one, the local name otherwise.
    """
    processor = osmium.FileProcessor(str(pbf), osmium.osm.NODE).with_filter(
        osmium.filter.KeyFilter("railway")
    )
    stations: list[Station] = []
    for node in processor:
        kind = node.tags.get("railway")
        name = node.tags.get("name:en") or node.tags.get("name")
        if kind not in STATION_KINDS or not name or not node.location.valid():
            continue
        stations.append(Station(f"n{node.id}", name, node.location.lon, node.location.lat, kind))
    return stations


def dedupe(stations: Sequence[Station], radius_m: float = SAME_STOP_RADIUS_M) -> list[Station]:
    """Keep one node per stop: platforms of one stop share a name and lie close together."""
    kept: list[Station] = []
    for station in sorted(stations, key=lambda s: (s.name, s.source_id)):
        twin = any(
            other.name == station.name
            and haversine_m(other.lon, other.lat, station.lon, station.lat) <= radius_m
            for other in kept
        )
        if not twin:
            kept.append(station)
    return kept
