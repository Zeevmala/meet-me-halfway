"""The accuracy and speed report, against the application on the made-up town."""

from __future__ import annotations

import threading
from collections.abc import Iterator
from pathlib import Path
from wsgiref.simple_server import WSGIRequestHandler, make_server

import pytest

from fair_point import check
from fair_point.app import create_app
from fair_point.data import RoutingData

from .conftest import SIZE, SOUTH, STEP_DEG, WEST

TOKEN = "a-test-token-of-enough-length"
MIDDLE = WEST + SIZE * STEP_DEG / 2
TOP = SOUTH + SIZE * STEP_DEG
HALVES = {"west": (WEST, SOUTH, MIDDLE, TOP), "east": (MIDDLE, SOUTH, WEST + 0.05, TOP)}
PLANS = (
    check.Plan("driving", ("driving", "driving"), (1_000, 5_000), 3),
    check.Plan("driving and walking", ("driving", "walking"), (1_000, 5_000), 3),
)


class Quiet(WSGIRequestHandler):
    def log_message(self, format: str, *args: object) -> None:
        return


@pytest.fixture(scope="module")
def url(town: RoutingData) -> Iterator[str]:
    app = create_app(town.street_points, town.times, None, TOKEN)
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
    monkeypatch.setenv("FAIR_POINT_TOKEN", TOKEN)
    out = tmp_path / what
    command = [what, "--url", url, "--data", str(town_folder), "--out", str(out)]
    assert check.main(command) == 0, capsys.readouterr().out
    assert "**NO**" not in out.with_suffix(".md").read_text(encoding="utf-8")

    monkeypatch.setenv("FAIR_POINT_TOKEN", "wrong")
    assert check.main(command) == 1
    assert check.main([*command, "--report-only"]) == 0
