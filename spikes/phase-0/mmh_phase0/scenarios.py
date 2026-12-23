"""Seeded benchmark sessions: who is where, and which venues are candidates."""

from __future__ import annotations

import random
from collections.abc import Mapping, Sequence
from dataclasses import dataclass

from .geo import BBox, nearest_indices, spherical_centroid
from .osm_pois import Poi

LonLat = tuple[float, float]

METRO_MODES: tuple[str, ...] = ("auto", "bicycle", "pedestrian")
INTERCITY_MODES: tuple[str, ...] = ("auto",)
GROUP_SIZES: tuple[int, ...] = (5, 5, 2, 3, 4)


@dataclass(frozen=True)
class Scenario:
    """One benchmark session."""

    scenario_id: str
    kind: str
    origins: tuple[LonLat, ...]
    modes: tuple[str, ...]


def _pool_by_region(pool: Sequence[Poi], regions: Mapping[str, BBox]) -> dict[str, list[LonLat]]:
    grouped: dict[str, list[LonLat]] = {name: [] for name in regions}
    for poi in pool:
        for name, bbox in regions.items():
            if bbox.contains(poi.lon, poi.lat):
                grouped[name].append((poi.lon, poi.lat))
    return grouped


def build_scenarios(
    origin_pool: Sequence[Poi],
    regions: Mapping[str, BBox],
    metro_plan: Mapping[str, int],
    intercity_pairs: Sequence[tuple[str, str]],
    seed: int,
) -> list[Scenario]:
    """Draw sessions whose people stand at mapped places, so every origin is somewhere populated.

    :param origin_pool: places to draw people's positions from
    :param regions: named boxes to draw within
    :param metro_plan: how many single-region sessions to draw per region
    :param intercity_pairs: region pairs; each yields one session split across both
    :param seed: makes the draw repeatable
    """
    rng = random.Random(seed)
    by_region = _pool_by_region(origin_pool, regions)
    scenarios: list[Scenario] = []
    counter = 0

    def draw(region: str, count: int) -> list[LonLat]:
        available = by_region[region]
        if len(available) < count:
            raise ValueError(f"region {region!r} has {len(available)} places, {count} needed")
        return rng.sample(available, count)

    for region, sessions in metro_plan.items():
        for _ in range(sessions):
            size = GROUP_SIZES[counter % len(GROUP_SIZES)]
            scenarios.append(
                Scenario(
                    f"metro-{counter:02d}-{region}", "metro", tuple(draw(region, size)), METRO_MODES
                )
            )
            counter += 1
    for region_a, region_b in intercity_pairs:
        size = GROUP_SIZES[counter % len(GROUP_SIZES)]
        in_a = (size + 1) // 2
        origins = draw(region_a, in_a) + draw(region_b, size - in_a)
        scenarios.append(
            Scenario(
                f"intercity-{counter:02d}-{region_a}-{region_b}",
                "intercity",
                tuple(origins),
                INTERCITY_MODES,
            )
        )
        counter += 1
    return scenarios


def candidate_venues(venues: Sequence[Poi], origins: Sequence[LonLat], count: int) -> list[Poi]:
    """The venues nearest the group's centroid, nearest first.

    The first venue is therefore what the live app's centroid rule would suggest.
    """
    lon, lat = spherical_centroid(origins)
    indices = nearest_indices(((venue.lon, venue.lat) for venue in venues), lon, lat, count)
    return [venues[index] for index in indices]
