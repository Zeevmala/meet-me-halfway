"""The accuracy and speed report, against the application on the made-up town."""

from __future__ import annotations

import dataclasses
import json
import threading
from collections.abc import Iterator
from pathlib import Path
from wsgiref.simple_server import WSGIRequestHandler, make_server

import numpy as np
import pytest

from fair_point import check, check_closed, check_places
from fair_point.app import create_app
from fair_point.build_data import build
from fair_point.data import RoutingData, open_data
from fair_point.keep_out import Areas, Rules
from fair_point.search import Person

from .conftest import SIZE, SOUTH, STEP_DEG, TOWN_OVERTURE, WEST

TOKEN = "a-test-token-of-enough-length"
MIDDLE = WEST + SIZE * STEP_DEG / 2
TOP = SOUTH + SIZE * STEP_DEG
HALVES = {"west": (WEST, SOUTH, MIDDLE, TOP), "east": (MIDDLE, SOUTH, WEST + 0.05, TOP)}
PLANS = (
    check.Plan("driving", ("driving", "driving"), (1_000, 5_000), 3),
    check.Plan("driving and walking", ("driving", "walking"), (1_000, 5_000), 3),
)


# CRS: WGS84 lon, lat. No route may enter these 500 m in the middle of the town.
CLOSED = [
    (MIDDLE - 0.0026, SOUTH + 0.0237),
    (MIDDLE + 0.0026, SOUTH + 0.0237),
    (MIDDLE + 0.0026, SOUTH + 0.0283),
    (MIDDLE - 0.0026, SOUTH + 0.0283),
    (MIDDLE - 0.0026, SOUTH + 0.0237),
]


@pytest.fixture(scope="module", autouse=True)
def closed(tmp_path_factory: pytest.TempPathFactory) -> Iterator[None]:
    area = {
        "type": "Feature",
        "properties": {"name": "the middle"},
        "geometry": {"type": "Polygon", "coordinates": [CLOSED]},
    }
    path = tmp_path_factory.mktemp("areas") / "closed.geojson"
    path.write_text(json.dumps({"type": "FeatureCollection", "features": [area]}), "utf-8")
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr("fair_point.build_data.NO_ROUTES", path)
        patch.setattr("fair_point.keep_out.NO_ROUTES", path)
        yield


@pytest.fixture(scope="module")
def town_folder(closed: None, town_pbf: Path, tmp_path_factory: pytest.TempPathFactory) -> Path:
    folder = tmp_path_factory.mktemp("routing") / "data"
    build(town_pbf, folder, TOWN_OVERTURE)
    return folder


@pytest.fixture(scope="module")
def town(town_folder: Path) -> RoutingData:
    return open_data(town_folder, Rules.in_force())


class Quiet(WSGIRequestHandler):
    def log_message(self, format: str, *args: object) -> None:
        return


@pytest.fixture(scope="module")
def url(town: RoutingData) -> Iterator[str]:
    app = create_app(town.ground, town.times, town.places, None, TOKEN)
    with make_server("127.0.0.1", 0, app, handler_class=Quiet) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        yield f"http://127.0.0.1:{server.server_port}"
        server.shutdown()


def test_the_same_seed_draws_the_same_pairs(
    town: RoutingData, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(check, "PLANS", PLANS)
    first = check.draw_pairs(town.street_points, HALVES, 1)
    assert first == check.draw_pairs(town.street_points, HALVES, 1)
    assert first != check.draw_pairs(town.street_points, HALVES, 2)
    assert [pair.group for pair in first].count(check.INTERCITY_GROUP) == check.INTERCITY_EACH


@pytest.mark.parametrize("what", ["accuracy", "speed"])
def test_a_healthy_service_passes_its_lines(
    what: str,
    url: str,
    town_folder: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.setattr(check, "PLANS", PLANS)
    monkeypatch.setattr(check, "REGIONS", HALVES)
    # The town has five places. What a city should have is the next test's business.
    monkeypatch.setattr(check_places, "SHARE_WITH_NAMED", {})
    monkeypatch.setattr(check_places, "SHARE_TWO_CITIES", 0.0)
    monkeypatch.setattr(check, "KNOWN_WAYS", ())
    monkeypatch.setattr(check, "MEETINGS", ())
    monkeypatch.setenv("FAIR_POINT_TOKEN", TOKEN)
    out = tmp_path / what
    command = [what, "--url", url, "--data", str(town_folder), "--out", str(out)]
    assert check.main(command) == 0, capsys.readouterr().out
    assert "**NO**" not in out.with_suffix(".md").read_text(encoding="utf-8")

    monkeypatch.setenv("FAIR_POINT_TOKEN", "wrong")
    assert check.main(command) == 1
    assert check.main([*command, "--report-only"]) == 0


def test_routes_that_enter_a_closed_area_miss_the_line(
    town: RoutingData,
) -> None:
    def refuses(people: tuple[Person, Person]) -> tuple[int, dict[str, object]]:
        return 422, {"error": "outside-area", "id": "b"}

    def answers(people: tuple[Person, Person]) -> tuple[int, dict[str, object]]:
        return 200, {}

    good = check_closed.closed_report(town, refuses, 1)
    assert all(good["checks"].values()), good
    assert good["street_points_inside"] > 5 and good["pairs_across"] > 10
    assert not check_closed.closed_report(town, answers, 1)["checks"][
        "nobody is routed from inside"
    ]

    # The same data judged against a wider area, whose roads were never taken out.
    wide = np.array([(WEST + x, SOUTH + y) for x, y in ((0.01, 0.01), (0.04, 0.01), (0.03, 0.04))])
    ground = dataclasses.replace(
        town.ground,
        rules=dataclasses.replace(
            town.ground.rules, no_routes=Areas("wide", ((np.array([*wide, wide[0]]),),))
        ),
    )
    checks = check_closed.closed_report(dataclasses.replace(town, ground=ground), refuses, 1)
    assert not checks["checks"]["no road inside in the routing data"]
    assert not checks["checks"]["no route enters"]


def test_lists_that_are_too_short_or_nameless_miss_the_line() -> None:
    def row(group: str, named: int, nameless: int) -> dict[str, object]:
        shown = [{"kind": "cafe", "name": "Rimon", "localName": None, "extra": [0, 0]}] * named
        hidden = [{"kind": "bench", "name": None, "localName": None, "extra": [0, 0]}] * nameless
        return {"group": group, "where": "here", "status": 200, "places": shown + hidden}

    def enough(*rows: dict[str, object]) -> bool:
        summary = check_places.places_summary(rows, [0.1] * len(rows), "two cities")
        return bool(summary["checks"]["enough places"])

    assert enough(row("walking", 3, 0), row("walking", 4, 1), row("walking", 0, 0))
    assert not enough(row("walking", 3, 0), row("walking", 2, 4))
    assert enough(row("two cities", 1, 2)) and not enough(row("two cities", 2, 0))
