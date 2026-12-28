"""The HTTP format, version 1: reading a request strictly and writing an answer.

CRS: ``lat`` and ``lng`` are WGS84 (EPSG:4326) decimal degrees.
"""

from __future__ import annotations

import json
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from .engine import PROFILES
from .geo import DECIMALS, LonLat
from .places import Offer
from .search import FairPoint, Person

VERSION = 1
MAX_BODY_BYTES = 4096
MAX_PEOPLE = 5
MAX_ID_LENGTH = 64


class BadRequest(Exception):
    """The body does not match the format."""


@dataclass(frozen=True)
class Request:
    """A valid request."""

    people: tuple[Person, ...]
    current: LonLat | None


@dataclass(frozen=True)
class PlacesRequest:
    """A valid question for places near a point."""

    people: tuple[Person, ...]
    point: LonLat


def _fields(value: object, required: frozenset[str], optional: frozenset[str]) -> dict[str, Any]:
    if not isinstance(value, dict) or not required <= value.keys() <= required | optional:
        raise BadRequest
    return value


def _degrees(value: object, limit: float) -> float:
    # Compatibility: bool is an int in Python, and json.loads accepts NaN, Infinity and integers
    # too large for a float. This comparison is false for all three.
    if isinstance(value, bool) or not isinstance(value, int | float):
        raise BadRequest
    if not -limit <= value <= limit:
        raise BadRequest
    return float(value)


def _person(value: object) -> Person:
    fields = _fields(value, frozenset({"id", "lat", "lng", "mode"}), frozenset())
    person_id, mode = fields["id"], fields["mode"]
    if not isinstance(person_id, str) or not 1 <= len(person_id) <= MAX_ID_LENGTH:
        raise BadRequest
    if not isinstance(mode, str) or mode not in PROFILES:
        raise BadRequest
    return Person(person_id, _degrees(fields["lng"], 180.0), _degrees(fields["lat"], 90.0), mode)


def _parsed(body: bytes) -> object:
    try:
        value: object = json.loads(body)
    except (ValueError, RecursionError) as error:
        raise BadRequest from error
    return value


def _people(listed: object) -> tuple[Person, ...]:
    if not isinstance(listed, list) or not 2 <= len(listed) <= MAX_PEOPLE:
        raise BadRequest
    people = tuple(_person(entry) for entry in listed)
    if len({person.id for person in people}) != len(people):
        raise BadRequest
    return people


def _place(value: object) -> LonLat:
    place = _fields(value, frozenset({"lat", "lng"}), frozenset())
    return _degrees(place["lng"], 180.0), _degrees(place["lat"], 90.0)


def read_request(body: bytes) -> Request:
    """Parse a request body.

    :raises BadRequest: for anything the format does not allow, unknown fields included
    """
    fields = _fields(_parsed(body), frozenset({"people"}), frozenset({"current"}))
    current = _place(fields["current"]) if "current" in fields else None
    return Request(_people(fields["people"]), current)


def read_places_request(body: bytes) -> PlacesRequest:
    """Parse a request for places.

    :raises BadRequest: for anything the format does not allow, unknown fields included
    """
    fields = _fields(_parsed(body), frozenset({"people", "point"}), frozenset())
    return PlacesRequest(_people(fields["people"]), _place(fields["point"]))


def write_answer(
    people: Sequence[Person], point: FairPoint, data_date: str | None
) -> Mapping[str, Any]:
    """The answer's JSON object.

    A kept point is echoed exactly, so a caller can compare it with the one it sent.
    """
    lat, lng = point.lat, point.lon
    if not point.kept:
        lat, lng = round(lat, DECIMALS), round(lng, DECIMALS)
    return {
        "v": VERSION,
        "point": {"lat": lat, "lng": lng},
        "people": [
            {"id": person.id, "seconds": round(seconds)}
            for person, seconds in zip(people, point.seconds, strict=True)
        ],
        "kept": point.kept,
        "basis": "free-flow",
        "dataDate": data_date,
    }


def write_places(
    people: Sequence[Person], point: LonLat, offers: Sequence[Offer], data_date: str | None
) -> Mapping[str, Any]:
    """The JSON object of an answer with places. The point is echoed exactly."""
    return {
        "v": VERSION,
        "point": {"lat": point[1], "lng": point[0]},
        "places": [
            {
                "id": offer.id,
                "kind": offer.kind,
                "name": offer.name,
                "localName": offer.local_name,
                "lat": offer.door[1],
                "lng": offer.door[0],
                "stop": {"lat": offer.stop[1], "lng": offer.stop[0]},
                "walkSeconds": round(offer.walk_s),
                "mapsQuery": offer.maps_query,
                "people": [
                    {"id": person.id, "seconds": round(seconds), "extraSeconds": round(extra)}
                    for person, seconds, extra in zip(
                        people, offer.seconds, offer.extra_s, strict=True
                    )
                ],
            }
            for offer in offers
        ],
        "basis": "free-flow",
        "dataDate": data_date,
    }
