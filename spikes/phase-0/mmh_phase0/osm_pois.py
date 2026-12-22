"""Extract points of interest from an OpenStreetMap PBF extract."""

from __future__ import annotations

import argparse
import json
from collections.abc import Sequence
from dataclasses import asdict, dataclass, field
from pathlib import Path

import osmium

KEPT_KEYS: tuple[str, ...] = (
    "amenity",
    "shop",
    "name",
    "name:en",
    "name:he",
    "opening_hours",
    "website",
    "contact:website",
    "phone",
    "contact:phone",
)


@dataclass(frozen=True)
class Poi:
    """A point of interest. Coordinates are WGS84 lon, lat."""

    source_id: str
    lon: float
    lat: float
    tags: dict[str, str] = field(default_factory=dict)

    @property
    def is_cafe(self) -> bool:
        """Whether OpenStreetMap tags this as a café."""
        return self.tags.get("amenity") == "cafe"

    @property
    def names(self) -> list[str]:
        """Every name the object carries, in any language."""
        return [self.tags[key] for key in ("name", "name:en", "name:he") if self.tags.get(key)]


def extract_pois(pbf: Path) -> list[Poi]:
    """Read every node and way tagged ``amenity`` or ``shop``.

    A way (a venue mapped as its building) is placed at the mean of its node
    coordinates, which is within a few metres of its centroid at building scale.
    """
    processor = (
        osmium.FileProcessor(str(pbf), osmium.osm.NODE | osmium.osm.WAY)
        .with_locations()
        .with_filter(osmium.filter.KeyFilter("amenity", "shop"))
    )
    pois: list[Poi] = []
    for obj in processor:
        tags = {key: obj.tags[key] for key in KEPT_KEYS if key in obj.tags}
        if obj.is_node():
            if not obj.location.valid():
                continue
            pois.append(Poi(f"n{obj.id}", obj.location.lon, obj.location.lat, tags))
        elif obj.is_way():
            located = [node.location for node in obj.nodes if node.location.valid()]
            if not located:
                continue
            lon = sum(location.lon for location in located) / len(located)
            lat = sum(location.lat for location in located) / len(located)
            pois.append(Poi(f"w{obj.id}", lon, lat, tags))
    return pois


def save_pois(pois: Sequence[Poi], path: Path) -> None:
    """Write POIs as a JSON array."""
    path.write_text(json.dumps([asdict(poi) for poi in pois], ensure_ascii=False), encoding="utf-8")


def load_pois(path: Path) -> list[Poi]:
    """Read POIs written by :func:`save_pois`."""
    return [Poi(**record) for record in json.loads(path.read_text(encoding="utf-8"))]


def main(argv: Sequence[str] | None = None) -> int:
    """Command line entry point."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pbf", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args(argv)
    pois = extract_pois(args.pbf)
    save_pois(pois, args.out)
    cafes = sum(1 for poi in pois if poi.is_cafe)
    print(f"extracted {len(pois)} points of interest, {cafes} of them cafés")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
