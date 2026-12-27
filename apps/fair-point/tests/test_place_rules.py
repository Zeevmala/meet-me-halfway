"""The fingerprint of the rules for places: see ``PLACE_RULES`` in ``fair_point/data.py``."""

from __future__ import annotations

import hashlib
from pathlib import Path

import fair_point
from fair_point.data import PLACE_RULES

RULES = (
    "build_places.py",
    "place_kinds.py",
    "place_merge.py",
    "place_names.py",
    "place_sources.py",
    "place_stops.py",
    "place_words.toml",
    "street_points.py",
)


def test_the_fingerprint_is_that_of_the_rules_as_they_are() -> None:
    folder = Path(fair_point.__file__).parent
    digest = hashlib.sha256()
    for name in RULES:
        digest.update((folder / name).read_bytes().replace(b"\r\n", b"\n"))
    assert digest.hexdigest()[:12] == PLACE_RULES, "set PLACE_RULES to the digest on the left"
