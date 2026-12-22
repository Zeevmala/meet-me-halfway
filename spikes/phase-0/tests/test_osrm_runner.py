"""OSRM on the synthetic street grid: building its data and reading its tables."""

from __future__ import annotations

from pathlib import Path

import pytest

from mmh_phase0.osrm_runner import (
    PROFILE_BY_MODE,
    ProfileBuild,
    build_engines,
    build_profile,
    open_engine,
    parse_table,
    timed_table,
    version,
)


@pytest.fixture(scope="module")
def builds(synthetic_pbf: Path, tmp_path_factory: pytest.TempPathFactory) -> list[ProfileBuild]:
    return build_engines(synthetic_pbf, tmp_path_factory.mktemp("osrm"), ("auto", "pedestrian"))


def test_build_keeps_its_files_in_the_work_folder(
    builds: list[ProfileBuild], synthetic_pbf: Path
) -> None:
    assert [build.mode for build in builds] == ["auto", "pedestrian"]
    assert [build.profile for build in builds] == ["car", "foot"]
    for build in builds:
        assert build.extract_s > 0 and build.contract_s > 0
        assert build.seconds == pytest.approx(build.extract_s + build.contract_s)
        assert build.peak_rss_mb > 10 and build.data_bytes > 0
        assert build.base_path.parent.name == f"osrm_{build.profile}"
    assert not list(synthetic_pbf.parent.glob("*.osrm*"))


def test_table_times_grow_with_distance_and_walking_is_slower(
    builds: list[ProfileBuild],
) -> None:
    origin = [(34.7741, 32.0641)]
    targets = [(34.7761, 32.0641), (34.7821, 32.0641), (34.7901, 32.0641)]
    seconds, driving = timed_table(open_engine(builds[0]), origin, targets)
    _, walking = timed_table(open_engine(builds[1]), origin, targets)
    assert seconds > 0 and len(driving) == 1 and len(driving[0]) == 3
    assert all(value is not None for value in driving[0] + walking[0])
    assert driving[0][0] < driving[0][1] < driving[0][2]
    assert all(walk > drive for walk, drive in zip(walking[0], driving[0], strict=True))


def test_several_people_give_one_row_each(builds: list[ProfileBuild]) -> None:
    origins = [(34.7741, 32.0641), (34.7881, 32.0781), (34.7801, 32.0661)]
    targets = [(34.7801, 32.0701), (34.7701, 32.0601)]
    _, durations = timed_table(open_engine(builds[0]), origins, targets)
    assert len(durations) == 3 and all(len(row) == 2 for row in durations)


def test_parse_table_keeps_missing_routes_and_checks_the_shape() -> None:
    assert parse_table([[1, None], [2.5, 3]], 2, 2) == [[1.0, None], [2.5, 3.0]]
    with pytest.raises(ValueError, match="shape"):
        parse_table([[1.0, 2.0]], 2, 2)
    with pytest.raises(ValueError, match="shape"):
        parse_table([[1.0], [2.0]], 2, 2)


def test_an_unknown_travel_mode_is_refused(synthetic_pbf: Path, tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="no OSRM profile"):
        build_profile(synthetic_pbf, tmp_path, "transit")


def test_every_plan_mode_has_a_profile_and_the_version_is_known() -> None:
    assert set(PROFILE_BY_MODE) == {"auto", "bicycle", "pedestrian"}
    assert version().count(".") >= 1
