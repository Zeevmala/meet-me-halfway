from __future__ import annotations

from pathlib import Path

import pytest

from mmh_phase0.geo import haversine_m
from mmh_phase0.street_points import (
    extract_street_points,
    load_points,
    middle_zone,
    save_points,
    thin_to_count,
    thin_to_lattice,
    within_radius,
)

from .conftest import GRID, grid_lonlat


def test_lattice_keeps_one_point_per_cell_nearest_its_centre() -> None:
    points = [(34.78000, 32.08000), (34.78010, 32.08010), (34.79000, 32.08000)]
    kept = thin_to_lattice(points, 250.0)
    assert len(kept) == 2
    assert (34.79000, 32.08000) in kept


def test_lattice_is_deterministic_and_order_free() -> None:
    points = [(34.78 + i * 0.0007, 32.08 + j * 0.0005) for i in range(20) for j in range(20)]
    assert thin_to_lattice(points, 250.0) == thin_to_lattice(list(reversed(points)), 250.0)


def test_lattice_spacing_is_close_to_nominal() -> None:
    points = [(34.78 + i * 0.0002, 32.08 + j * 0.0002) for i in range(60) for j in range(60)]
    kept = thin_to_lattice(points, 250.0)
    nearest = [min(haversine_m(*a, *b) for b in kept if b != a) for a in kept[: len(kept) // 2]]
    assert 150.0 < sum(nearest) / len(nearest) < 300.0


def test_thin_to_count_widens_until_under_the_limit() -> None:
    points = [(34.78 + i * 0.003, 32.08 + j * 0.003) for i in range(30) for j in range(30)]
    kept, spacing = thin_to_count(points, 100, 250.0)
    assert len(kept) <= 100 and spacing > 250.0
    untouched, base = thin_to_count(points[:50], 100, 250.0)
    assert untouched == points[:50] and base == 250.0


def test_middle_zone_is_the_lens_between_two_people() -> None:
    a, b = (34.70, 32.00), (34.80, 32.00)
    centre = (34.75, 32.00)
    line = [(34.70 + i * 0.005, 32.00) for i in range(21)]
    zone = middle_zone(line, [a, b], centre, 1.6)
    longitudes = sorted(lon for lon, _ in zone)
    assert longitudes[0] == pytest.approx(34.72) and longitudes[-1] == pytest.approx(34.78)
    assert middle_zone([(34.75, 32.20)], [a, b], centre, 1.6) == []


def test_middle_zone_needs_a_reach_over_one() -> None:
    with pytest.raises(ValueError):
        middle_zone([], [(34.7, 32.0), (34.8, 32.0)], (34.75, 32.0), 1.0)


def test_within_radius() -> None:
    points = [(34.780, 32.080), (34.781, 32.080), (34.800, 32.080)]
    assert within_radius(points, (34.780, 32.080), 150.0) == points[:2]


def test_extract_finds_the_grid_streets(synthetic_pbf: Path, tmp_path: Path) -> None:
    points = extract_street_points(synthetic_pbf)
    assert 60 <= len(points) <= GRID * GRID
    west, south = grid_lonlat(0, 0)
    east, north = grid_lonlat(GRID - 1, GRID - 1)
    assert all(
        west - 1e-9 <= lon <= east + 1e-9 and south - 1e-9 <= lat <= north + 1e-9
        for lon, lat in points
    )
    save_points(points, tmp_path / "points.json")
    assert load_points(tmp_path / "points.json") == [(round(a, 7), round(b, 7)) for a, b in points]
