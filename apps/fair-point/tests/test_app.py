"""The HTTP format, version 1, against the WSGI application."""

from __future__ import annotations

import dataclasses
import io
import json
import logging
from typing import Any, cast
from wsgiref.util import setup_testing_defaults

import numpy as np
import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

from fair_point.app import create_app
from fair_point.contract import MAX_BODY_BYTES
from fair_point.data import RoutingData
from fair_point.engine import Table
from fair_point.geo import Points
from fair_point.keep_out import KEEP_OUT, MEETING_AREA, Areas

from .conftest import CAFE_DOOR, ISLAND, SOUTH, WEST

TOKEN = "a-test-token-of-enough-length"
A: dict[str, Any] = {"id": "m1", "lat": SOUTH + 0.01, "lng": WEST + 0.01, "mode": "driving"}
B: dict[str, Any] = {"id": "m2", "lat": SOUTH + 0.04, "lng": WEST + 0.04, "mode": "walking"}
NEAR_CAFE = {"lat": CAFE_DOOR[1], "lng": CAFE_DOOR[0]}


class Client:
    """Calls the application the way a WSGI server does."""

    def __init__(self, town: RoutingData) -> None:
        self.app = create_app(town.ground, town.times, town.places, "2026-12-25", TOKEN)

    def call(
        self,
        body: bytes = b"",
        method: str = "POST",
        path: str = "/v1/fair-point",
        token: str | None = TOKEN,
    ) -> tuple[int, dict[str, Any]]:
        environ: dict[str, Any] = {
            "REQUEST_METHOD": method,
            "PATH_INFO": path,
            "CONTENT_LENGTH": str(len(body)),
            "wsgi.input": io.BytesIO(body),
        }
        if token is not None:
            environ["HTTP_AUTHORIZATION"] = f"Bearer {token}"
        setup_testing_defaults(environ)
        seen: list[Any] = []
        chunks = self.app(
            environ, cast(Any, lambda status, headers: seen.append((status, headers)))
        )
        status, headers = seen[0]
        payload = b"".join(chunks)
        assert dict(headers)["Content-Length"] == str(len(payload))
        assert dict(headers)["Cache-Control"] == "no-store"
        return int(status.split()[0]), json.loads(payload)

    def ask(self, value: object) -> tuple[int, dict[str, Any]]:
        return self.call(json.dumps(value).encode())

    def ask_places(self, value: object) -> tuple[int, dict[str, Any]]:
        return self.call(json.dumps(value).encode(), path="/v1/places")


@pytest.fixture(scope="module")
def client(town: RoutingData) -> Client:
    return Client(town)


def test_two_people_get_a_point_and_a_time_each(client: Client) -> None:
    status, answer = client.ask({"people": [A, B]})
    assert status == 200
    assert set(answer) == {"v", "point", "people", "kept", "basis", "dataDate"}
    assert (answer["v"], answer["basis"], answer["kept"]) == (1, "free-flow", False)
    assert answer["dataDate"] == "2026-12-25"
    assert set(answer["point"]) == {"lat", "lng"}
    assert SOUTH < answer["point"]["lat"] < SOUTH + 0.06
    assert [person["id"] for person in answer["people"]] == ["m1", "m2"]
    assert all(type(person["seconds"]) is int for person in answer["people"])


def test_the_last_point_sent_back_is_held_exactly(client: Client) -> None:
    _, first = client.ask({"people": [A, B]})
    status, second = client.ask({"people": [A, B], "current": first["point"]})
    assert status == 200
    assert second["kept"] is True and second["point"] == first["point"]
    assert second["people"] == first["people"]


def person(**changes: object) -> dict[str, object]:
    return {**A, **changes}


@pytest.mark.parametrize(
    "value",
    [
        [],
        {},
        {"people": {}},
        {"people": [A]},
        {"people": [A, A]},
        {"people": [person(id=str(n)) for n in range(6)]},
        {"people": [A, B], "extra": 1},
        {"people": [A, B], "current": None},
        {"people": [A, B], "current": {"lat": 32.0}},
        {"people": [A, person(id="m2", name="Dana")]},
        {"people": [A, person(id="")]},
        {"people": [A, person(id="x" * 65)]},
        {"people": [A, person(id=2)]},
        {"people": [A, person(id="m2", mode="transit")]},
        {"people": [A, person(id="m2", mode=["driving"])]},
        {"people": [A, person(id="m2", lat="32")]},
        {"people": [A, person(id="m2", lat=True)]},
        {"people": [A, person(id="m2", lat=90.1)]},
        {"people": [A, person(id="m2", lng=-180.1)]},
        {"people": [A, person(id="m2", lat=float("nan"))]},
        {"people": [A, person(id="m2", lat=float("inf"))]},
        {"people": [A, person(id="m2", lat=10**400)]},
    ],
)
def test_anything_else_is_a_bad_request(client: Client, value: object) -> None:
    assert client.ask(value) == (400, {"error": "bad-request"})


def test_a_valid_body_over_the_limit_is_a_bad_request(client: Client) -> None:
    body = json.dumps({"people": [A, B]}).encode()
    assert client.call(body.ljust(MAX_BODY_BYTES))[0] == 200
    assert client.call(body.ljust(MAX_BODY_BYTES + 1)) == (400, {"error": "bad-request"})


def test_places_come_in_the_agreed_format(client: Client, town: RoutingData) -> None:
    status, answer = client.ask_places({"people": [A, B], "point": NEAR_CAFE})
    assert status == 200
    assert set(answer) == {"v", "point", "places", "basis", "dataDate"}
    assert (answer["v"], answer["basis"], answer["dataDate"]) == (1, "free-flow", "2026-12-25")
    assert answer["point"] == NEAR_CAFE
    cafe = next(place for place in answer["places"] if place["name"] == "Cafe Rimon")
    assert set(cafe) == {
        *("id", "kind", "name", "localName", "lat", "lng"),
        *("stop", "walkSeconds", "mapsQuery", "people"),
    }
    assert (cafe["id"], cafe["kind"], cafe["localName"]) == ("osm:n9201", "cafe", "קפה רימון")
    assert (cafe["lng"], cafe["lat"]) == CAFE_DOOR
    assert cafe["mapsQuery"] == "קפה רימון, Herzl 1, Testville"
    assert set(cafe["stop"]) == {"lat", "lng"} and type(cafe["walkSeconds"]) is int
    assert cafe["walkSeconds"] > 0
    stop = np.array([cafe["stop"]["lng"], cafe["stop"]["lat"]])
    point = np.array([CAFE_DOOR[0], CAFE_DOOR[1]])
    for asked, told in zip((A, B), cafe["people"], strict=True):
        assert set(told) == {"id", "seconds", "extraSeconds"} and told["id"] == asked["id"]
        assert type(told["seconds"]) is int and type(told["extraSeconds"]) is int
        start = np.array([asked["lng"], asked["lat"]])
        to_stop = town.times.route_seconds(asked["mode"], start, stop)
        to_point = town.times.route_seconds(asked["mode"], start, point)
        # The walk to the door is inside the seconds, and the extra is against the point.
        assert told["seconds"] == pytest.approx(to_stop + cafe["walkSeconds"], abs=1.5)
        assert told["extraSeconds"] == pytest.approx(told["seconds"] - to_point, abs=1.5)


@settings(max_examples=60, deadline=None)
@given(st.floats(-0.01, 0.07), st.floats(-0.01, 0.07))
def test_the_point_asked_about_comes_back_unmoved(
    client: Client, north: float, east: float
) -> None:
    point = {"lat": SOUTH + north, "lng": WEST + east}
    status, answer = client.ask_places({"people": [A, B], "point": point})
    assert status == 200 and answer["point"] == point


@pytest.mark.parametrize(
    "value",
    [
        {"people": [A, B]},
        {"point": NEAR_CAFE},
        {"people": [A, B], "point": NEAR_CAFE, "extra": 1},
        {"people": [A, B], "point": NEAR_CAFE, "current": NEAR_CAFE},
        {"people": [A, B], "point": None},
        {"people": [A, B], "point": [32.0, 34.8]},
        {"people": [A, B], "point": {"lat": 32.0}},
        {"people": [A, B], "point": {**NEAR_CAFE, "name": "Rimon"}},
        {"people": [A, B], "point": {"lat": 90.1, "lng": 34.8}},
        {"people": [A, B], "point": {"lat": 32.0, "lng": 180.1}},
        {"people": [A, B], "point": {"lat": "32", "lng": 34.8}},
        {"people": [A, B], "point": {"lat": float("nan"), "lng": 34.8}},
        {"people": [A], "point": NEAR_CAFE},
        {"people": [A, person(id="m2", name="Dana")], "point": NEAR_CAFE},
    ],
)
def test_any_other_question_for_places_is_a_bad_request(client: Client, value: object) -> None:
    assert client.ask_places(value) == (400, {"error": "bad-request"})


def test_places_need_the_token_and_people_on_the_map(client: Client) -> None:
    body = json.dumps({"people": [A, B], "point": NEAR_CAFE}).encode()
    for token in (None, "wrong", TOKEN[:-1]):
        assert client.call(body, path="/v1/places", token=token) == (401, {"error": "unauthorized"})
    assert client.call(method="GET", path="/v1/places")[0] == 405
    paris = person(id="m2", lat=48.85, lng=2.35)
    asked = {"people": [A, paris], "point": NEAR_CAFE}
    assert client.ask_places(asked) == (422, {"error": "outside-area", "id": "m2"})


@pytest.mark.parametrize("body", [b"", b"{", b"\xff\xfe", b"[" * 4000, b" " * (MAX_BODY_BYTES + 1)])
def test_a_body_that_is_not_json_is_a_bad_request(client: Client, body: bytes) -> None:
    assert client.call(body) == (400, {"error": "bad-request"})


@pytest.mark.parametrize("token", [None, "", "wrong", TOKEN + "x", TOKEN[:-1], "é"])
def test_a_wrong_token_is_refused_before_the_body_is_read(
    client: Client, token: str | None
) -> None:
    assert client.call(b"{", token=token) == (401, {"error": "unauthorized"})


def test_someone_outside_the_map_is_named(client: Client) -> None:
    paris = person(id="m2", lat=48.85, lng=2.35)
    assert client.ask({"people": [A, paris]}) == (422, {"error": "outside-area", "id": "m2"})
    cut_off = person(id="m1", lat=ISLAND[1], lng=ISLAND[0] + 0.0005)
    assert client.ask({"people": [cut_off, B]}) == (422, {"error": "outside-area", "id": "m1"})


@pytest.mark.parametrize("path", ["/v1/fair-point", "/v1/places"])
def test_nobody_is_routed_from_where_no_route_may_go(town: RoutingData, path: str) -> None:
    # B stands on a street of the data, so only the rule can refuse them.
    lon, lat = B["lng"], B["lat"]
    ring = [(lon - 1e-3, lat - 1e-3), (lon + 1e-3, lat - 1e-3), (lon, lat + 1e-3)]
    closed = Areas("here", ((np.array([*ring, ring[0]]),),))
    client = Client(town)
    question: dict[str, Any] = {"people": [A, B]}
    if path == "/v1/places":
        question["point"] = {"lat": A["lat"], "lng": A["lng"]}
    body = json.dumps(question).encode()
    assert client.call(body, path=path)[0] == 200
    ground = dataclasses.replace(
        town.ground, rules=dataclasses.replace(town.ground.rules, no_routes=closed)
    )
    client.app = create_app(ground, town.times, town.places, None, TOKEN)
    assert client.call(body, path=path) == (422, {"error": "outside-area", "id": "m2"})


@pytest.mark.parametrize("path", ["/v1/fair-point", "/v1/places"])
@pytest.mark.parametrize("where", [(33.2700, 35.2000), (29.5300, 35.0050), (32.0000, 34.6000)])
def test_someone_outside_the_covered_area_is_refused_before_any_search(
    town: RoutingData, path: str, where: tuple[float, float]
) -> None:
    class Unasked:
        def table(self, mode: str, origins: Points, targets: Points) -> Table:
            raise AssertionError("a search was started")

    # In Lebanon, in Aqaba, and 15 km out at sea.
    abroad = person(id="m2", lat=where[0], lng=where[1])
    question: dict[str, Any] = {"people": [A, abroad]}
    if path == "/v1/places":
        question["point"] = {"lat": A["lat"], "lng": A["lng"]}
    client = Client(town)
    client.app = create_app(town.ground, Unasked(), town.places, None, TOKEN)
    refused = 422, {"error": "outside-area", "id": "m2"}
    assert client.call(json.dumps(question).encode(), path=path) == refused


def test_health_needs_no_token_and_other_routes_do_not_exist(client: Client) -> None:
    health = {
        "ok": True,
        "dataDate": "2026-12-25",
        "keepOut": Areas.read(KEEP_OUT).name,
        "noRoutes": "gaza",
        "meetingArea": Areas.read(MEETING_AREA).name,
    }
    assert client.call(method="GET", path="/healthz", token=None) == (200, health)
    assert client.call(method="POST", path="/healthz")[0] == 405
    assert client.call(method="GET")[0] == 405
    assert client.call(path="/v1/other")[0] == 404


def test_a_failure_is_logged_without_anyones_location(
    town: RoutingData, caplog: pytest.LogCaptureFixture
) -> None:
    class Broken:
        def table(self, mode: str, origins: Points, targets: Points) -> Table:
            whole = round(float(origins[0, 0]) * 1e6)
            raise RuntimeError(f"engine stopped at {origins.tolist()}, {whole}")

    client = Client(town)
    client.app = create_app(town.ground, Broken(), town.places, None, TOKEN)
    with caplog.at_level(logging.DEBUG):
        assert client.ask({"people": [A, B]}) == (500, {"error": "internal"})
    assert "engine stopped" in caplog.text
    whole = str(round(float(str(A["lng"])) * 1e6))
    for secret in (str(A["lat"]), str(A["lng"]), str(B["lat"]), whole, TOKEN):
        assert secret not in caplog.text


def test_a_short_token_stops_the_service_from_starting(town: RoutingData) -> None:
    with pytest.raises(ValueError, match="token"):
        create_app(town.ground, town.times, town.places, None, "short")
