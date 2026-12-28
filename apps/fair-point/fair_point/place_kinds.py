"""Which mapped things count as a place to meet, and as what kind."""

from __future__ import annotations

from collections.abc import Collection, Mapping

EAT, OUTDOORS, PRACTICAL = "eat", "outdoors", "practical"

GROUP_OF: Mapping[str, str] = {
    "cafe": EAT,
    "restaurant": EAT,
    "bar": EAT,
    "park": OUTDOORS,
    "beach": OUTDOORS,
    "viewpoint": OUTDOORS,
    "square": OUTDOORS,
    "bench": OUTDOORS,
    "parking": PRACTICAL,
    "station": PRACTICAL,
    "mall": PRACTICAL,
    "fuel": PRACTICAL,
}
"""Every kind, and the group it is listed under. The order is the code a kind has in the data."""

KINDS: tuple[str, ...] = tuple(GROUP_OF)

_OSM_KINDS: Mapping[tuple[str, str], str] = {
    ("amenity", "cafe"): "cafe",
    ("amenity", "restaurant"): "restaurant",
    ("amenity", "fast_food"): "restaurant",
    ("amenity", "food_court"): "restaurant",
    ("amenity", "bar"): "bar",
    ("amenity", "pub"): "bar",
    ("amenity", "biergarten"): "bar",
    ("leisure", "park"): "park",
    ("leisure", "garden"): "park",
    ("natural", "beach"): "beach",
    ("leisure", "beach_resort"): "beach",
    ("tourism", "viewpoint"): "viewpoint",
    ("place", "square"): "square",
    ("amenity", "bench"): "bench",
    ("amenity", "parking"): "parking",
    ("railway", "station"): "station",
    ("railway", "halt"): "station",
    ("shop", "mall"): "mall",
    ("amenity", "fuel"): "fuel",
}
OSM_KEYS: tuple[str, ...] = tuple(dict.fromkeys(key for key, _ in _OSM_KINDS))

# A garden without a name is mostly someone's own, and the rest are no use without one.
_NEEDS_NAME: frozenset[tuple[str, str]] = frozenset(
    {
        ("amenity", "cafe"),
        ("amenity", "restaurant"),
        ("amenity", "fast_food"),
        ("amenity", "food_court"),
        ("amenity", "bar"),
        ("amenity", "pub"),
        ("amenity", "biergarten"),
        ("leisure", "garden"),
        ("place", "square"),
        ("railway", "station"),
        ("railway", "halt"),
        ("shop", "mall"),
    }
)
_CLOSED_TO_ALL: frozenset[str] = frozenset({"no", "private"})
_NOT_FOR_PARKING: frozenset[str] = _CLOSED_TO_ALL | {
    "customers",
    "permit",
    "residents",
    "employees",
    "delivery",
    "military",
}

# Overture's categories, matched anywhere in a place's hierarchy.
_OVERTURE_KINDS: tuple[tuple[str, frozenset[str]], ...] = (
    ("cafe", frozenset({"cafe", "coffee_shop"})),
    ("bar", frozenset({"bar", "gastropub", "lounge", "brewery"})),
    ("restaurant", frozenset({"restaurant", "sandwich_shop", "diner", "food_court"})),
    ("mall", frozenset({"shopping_mall"})),
)
_OVERTURE_NOT: frozenset[str] = frozenset({"internet_cafe", "food_delivery_service", "caterer"})


def osm_kind(tags: Mapping[str, str]) -> str | None:
    """The kind of an OpenStreetMap object, or None when it is no place to meet."""
    access = tags.get("access", "yes")
    if access in _CLOSED_TO_ALL or tags.get("opening_hours") in {"off", "closed"}:
        return None
    for key in OSM_KEYS:
        pair = (key, tags.get(key, ""))
        kind = _OSM_KINDS.get(pair)
        if kind is None or (kind == "parking" and access in _NOT_FOR_PARKING):
            continue
        if pair in _NEEDS_NAME and not tags.get("name"):
            continue
        return kind
    return None


def overture_kind(hierarchy: Collection[str]) -> str | None:
    """The kind of an Overture place from its category hierarchy, or None."""
    categories = set(hierarchy)
    if categories & _OVERTURE_NOT:
        return None
    return next((kind for kind, known in _OVERTURE_KINDS if categories & known), None)
