"""Distances, thinning and the middle zone. CRS: WGS84 lon, lat, inside Israel's extent."""

from __future__ import annotations

import numpy as np
import numpy.typing as npt
import pytest
from hypothesis import given
from hypothesis import strategies as st
from hypothesis.extra.numpy import arrays

from fair_point.candidates import near_any, thin_to_count, thin_to_lattice, within_each
from fair_point.geo import Points, centre_of, distances_m
from fair_point.keep_out import Ground

unit = st.floats(0, 1)


def _in_israel(values: Points) -> Points:
    moved: Points = values * np.array([1.7, 3.8]) + np.array([34.2, 29.5])
    return moved


def clouds(least: int, most: int) -> st.SearchStrategy[Points]:
    shape = st.tuples(st.integers(least, most), st.just(2))
    return arrays(np.float64, shape, elements=unit).map(_in_israel)


def rows(points: Points) -> set[tuple[float, float]]:
    return {(float(lon), float(lat)) for lon, lat in points}


def test_distance_matches_a_known_geodesic() -> None:
    # Reference: WGS84 geodesic for one degree of latitude at 32 N is 110,873 m and one of
    # longitude is 94,493 m. The sphere is within 0.4% of both.
    north = distances_m(np.array([[35.0, 32.5]]), 35.0, 31.5)[0]
    east = distances_m(np.array([[35.5, 32.0]]), 34.5, 32.0)[0]
    assert north == pytest.approx(110_873, rel=0.004)
    assert east == pytest.approx(94_493, rel=0.004)


@given(clouds(2, 5))
def test_the_centre_is_no_farther_from_anyone_than_the_farthest_pair_is_apart(
    people: Points,
) -> None:
    span = max(distances_m(people, float(lon), float(lat)).max() for lon, lat in people)
    assert distances_m(people, *centre_of(people)).max() <= span + 1e-3


@given(clouds(2, 2))
def test_the_centre_of_two_is_halfway(people: Points) -> None:
    first, second = distances_m(people, *centre_of(people))
    assert first == pytest.approx(second, abs=0.01)


@given(clouds(1, 80), st.floats(50, 50_000))
def test_thinning_keeps_one_of_the_points_per_cell(points: Points, spacing: float) -> None:
    kept = thin_to_lattice(points, spacing)
    assert 1 <= len(kept) <= len(points)
    assert rows(kept) <= rows(points)
    assert np.array_equal(kept, thin_to_lattice(kept, spacing))
    assert np.array_equal(kept, thin_to_lattice(points[::-1], spacing))


@given(clouds(1, 120), st.integers(1, 40))
def test_thinning_to_a_count_never_exceeds_it(points: Points, limit: int) -> None:
    kept, spacing = thin_to_count(points, limit, 100.0)
    assert 1 <= len(kept) <= limit or len(points) <= limit
    assert rows(kept) <= rows(points)
    assert (spacing == 100.0) == (len(points) <= limit)


def test_thinning_to_a_count_uses_most_of_it(open_ground: Ground) -> None:
    kept, _ = thin_to_count(open_ground.street_points, 600, 100.0)
    assert 400 <= len(kept) <= 600


def test_impossible_limits_are_refused() -> None:
    points = np.array([[35.0, 32.0]])
    with pytest.raises(ValueError, match="spacing"):
        thin_to_lattice(points, 0.0)
    with pytest.raises(ValueError, match="limit"):
        thin_to_count(points, 0, 100.0)
    assert len(thin_to_lattice(np.empty((0, 2)), 100.0)) == 0


radii = st.lists(st.floats(100, 200_000), min_size=4, max_size=4).map(np.array)


@given(clouds(1, 80), clouds(2, 4), radii)
def test_a_zone_is_exactly_the_points_near_everyone(
    points: Points, people: Points, reach: npt.NDArray[np.float64]
) -> None:
    reach = reach[: len(people)]
    near_all = np.all(
        [
            distances_m(points, float(lon), float(lat)) <= radius
            for (lon, lat), radius in zip(people, reach, strict=True)
        ],
        axis=0,
    )
    assert np.array_equal(within_each(points, people, reach), near_all)


@given(clouds(1, 80), clouds(1, 4), radii)
def test_near_any_is_exactly_the_points_near_someone(
    points: Points, places: Points, reach: npt.NDArray[np.float64]
) -> None:
    reach = reach[: len(places)]
    near = np.any(
        [
            distances_m(points, float(lon), float(lat)) <= radius
            for (lon, lat), radius in zip(places, reach, strict=True)
        ],
        axis=0,
    )
    assert np.array_equal(near_any(points, places, reach), points[near])
