"""The HTTP service, as a WSGI application.

A search holds Python's interpreter lock while OSRM computes, so a process answers one
request at a time and capacity comes from worker processes, not threads.
"""

from __future__ import annotations

import hmac
import json
import logging
import os
import re
import traceback
from collections.abc import Iterable, Mapping, Sequence
from pathlib import Path
from typing import TYPE_CHECKING, Any

from .contract import (
    MAX_BODY_BYTES,
    BadRequest,
    read_places_request,
    read_request,
    write_answer,
    write_places,
)
from .data import open_data
from .engine import TravelTimes
from .keep_out import Ground, Rules
from .places import PlaceBook
from .search import NoFairPoint, OutsideArea, Person, find_fair_point

if TYPE_CHECKING:
    from _typeshed.wsgi import StartResponse, WSGIApplication, WSGIEnvironment

LOG = logging.getLogger(__name__)
MIN_TOKEN_LENGTH = 24

_COORDINATE = re.compile(r"\d+\.\d+|\d{6,}")
"""Degrees, or the whole microdegrees OSRM counts in."""


def _without_locations(text: str) -> str:
    """A traceback names code, but the message in it can come from a library and quote a value."""
    return _COORDINATE.sub("#", text)


_REASONS: Mapping[int, str] = {
    200: "200 OK",
    400: "400 Bad Request",
    401: "401 Unauthorized",
    404: "404 Not Found",
    405: "405 Method Not Allowed",
    422: "422 Unprocessable Content",
    500: "500 Internal Server Error",
}


def _authorized(environ: WSGIEnvironment, token: str) -> bool:
    given = str(environ.get("HTTP_AUTHORIZATION", ""))
    return hmac.compare_digest(given.encode("latin-1", "replace"), f"Bearer {token}".encode())


def _read_body(environ: WSGIEnvironment) -> bytes:
    try:
        length = int(environ.get("CONTENT_LENGTH") or 0)
    except ValueError as error:
        raise BadRequest from error
    if not 0 < length <= MAX_BODY_BYTES:
        raise BadRequest
    body: bytes = environ["wsgi.input"].read(length)
    return body


def _refuse_outside(people: Sequence[Person], rules: Rules) -> None:
    """Nobody is searched for from outside the covered area, however near a road of it is.

    It comes before the search, because one for someone far away costs as much as any other.

    :raises OutsideArea: naming the first person who is
    """
    for person in people:
        if not rules.may_start_from((person.lon, person.lat)):
            raise OutsideArea(person.id)


def create_app(
    ground: Ground, times: TravelTimes, places: PlaceBook, data_date: str | None, token: str
) -> WSGIApplication:
    """The application over data that is already open.

    :param token: the secret a caller sends as ``Authorization: Bearer``
    """
    if len(token) < MIN_TOKEN_LENGTH:
        raise ValueError(f"the token must be at least {MIN_TOKEN_LENGTH} characters")

    def answer(environ: WSGIEnvironment) -> tuple[int, Mapping[str, Any]]:
        path, method = environ.get("PATH_INFO", ""), environ.get("REQUEST_METHOD", "")
        if path == "/healthz":
            if method != "GET":
                return 405, {"error": "method-not-allowed"}
            return 200, {
                "ok": True,
                "dataDate": data_date,
                "keepOut": ground.rules.keep_out.name,
                "noRoutes": ground.rules.no_routes.name,
                "meetingArea": ground.rules.meeting_area.name,
            }
        if path not in {"/v1/fair-point", "/v1/places"}:
            return 404, {"error": "not-found"}
        if method != "POST":
            return 405, {"error": "method-not-allowed"}
        if not _authorized(environ, token):
            return 401, {"error": "unauthorized"}
        try:
            if path == "/v1/places":
                asked = read_places_request(_read_body(environ))
                _refuse_outside(asked.people, ground.rules)
                offers = places.offers(asked.people, asked.point, times)
                return 200, write_places(asked.people, asked.point, offers, data_date)
            request = read_request(_read_body(environ))
            _refuse_outside(request.people, ground.rules)
            point = find_fair_point(request.people, ground, times, current=request.current)
        except BadRequest:
            return 400, {"error": "bad-request"}
        except OutsideArea as error:
            return 422, {"error": "outside-area", "id": error.person_id}
        except NoFairPoint:
            return 422, {"error": "no-fair-point"}
        return 200, write_answer(request.people, point, data_date)

    def app(environ: WSGIEnvironment, start_response: StartResponse) -> Iterable[bytes]:
        try:
            status, payload = answer(environ)
        except Exception:
            LOG.error("request failed\n%s", _without_locations(traceback.format_exc()))
            status, payload = 500, {"error": "internal"}
        body = json.dumps(payload).encode()
        start_response(
            _REASONS[status],
            [
                ("Content-Type", "application/json"),
                ("Content-Length", str(len(body))),
                ("Cache-Control", "no-store"),
            ],
        )
        return [body]

    return app


def app_from_env() -> WSGIApplication:
    """What gunicorn runs: data from ``FAIR_POINT_DATA``, the secret from ``FAIR_POINT_TOKEN``."""
    data = open_data(Path(os.environ["FAIR_POINT_DATA"]), Rules.in_force())
    return create_app(
        data.ground,
        data.times,
        data.places,
        data.manifest.data_date,
        os.environ["FAIR_POINT_TOKEN"],
    )
