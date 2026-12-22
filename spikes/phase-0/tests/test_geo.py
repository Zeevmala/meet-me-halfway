from __future__ import annotations

import math

import pytest

from mmh_phase0.geo import BBox, GridIndex, haversine_m, nearest_indices, spherical_centroid


def test_haversine_matches_one_degree_of_latitude() -> None:
    assert haversine_m(34.8, 32.0, 34.8, 33.0) == pytest.approx(111_195, rel=1e-4)


def test_haversine_is_zero_for_the_same_point() -> None:
    assert haversine_m(34.78, 32.08, 34.78, 32.08) == 0.0


def test_bbox_rejects_a_flipped_box() -> None:
    with pytest.raises(ValueError):
        BBox(35.0, 32.0, 34.0, 33.0)


def test_bbox_area_close_to_planar_estimate() -> None:
    box = BBox(34.7, 32.0, 34.8, 32.1)
    width_km = haversine_m(34.7, 32.05, 34.8, 32.05) / 1000
    height_km = haversine_m(34.75, 32.0, 34.75, 32.1) / 1000
    assert box.area_km2() == pytest.approx(width_km * height_km, rel=1e-3)


def test_centroid_of_two_points_is_their_midpoint() -> None:
    lon, lat = spherical_centroid([(34.0, 32.0), (36.0, 32.0)])
    assert lon == pytest.approx(35.0)
    assert lat > 32.0


def test_centroid_rejects_antipodes() -> None:
    with pytest.raises(ValueError):
        spherical_centroid([(0.0, 0.0), (180.0, 0.0)])


def test_grid_index_finds_exactly_the_points_within_the_radius() -> None:
    points = [(34.78 + i * 0.0003, 32.08 + j * 0.0003) for i in range(-6, 7) for j in range(-6, 7)]
    index = GridIndex(points, 75.0)
    found = {i for i, _ in index.within(34.78, 32.08)}
    brute = {
        i for i, (lon, lat) in enumerate(points) if haversine_m(34.78, 32.08, lon, lat) <= 75.0
    }
    assert found == brute
    assert len(found) > 1


def test_nearest_indices_orders_by_distance() -> None:
    points = [(34.80, 32.0), (34.71, 32.0), (34.75, 32.0)]
    assert nearest_indices(points, 34.70, 32.0, 2) == [1, 2]


def test_grid_cell_covers_radius_at_high_latitude() -> None:
    points = [(10.0, 69.0), (10.0018, 69.0)]
    assert haversine_m(*points[0], *points[1]) < 75.0
    index = GridIndex(points, 75.0)
    assert {i for i, _ in index.within(*points[0])} == {0, 1}
    assert math.isfinite(index._cell_lon)
