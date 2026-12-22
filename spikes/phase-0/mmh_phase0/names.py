"""Name handling for venues written in Hebrew, Latin or both scripts."""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Iterable
from difflib import SequenceMatcher

_HEBREW = re.compile(r"[\u0590-\u05FF]")
_LATIN = re.compile(r"[A-Za-z]")
_NOT_WORD = re.compile(r"[^\w\u0590-\u05FF]+", re.UNICODE)


def has_hebrew(text: str | None) -> bool:
    """Whether the text holds at least one Hebrew letter."""
    return bool(text) and bool(_HEBREW.search(text or ""))


def has_latin(text: str | None) -> bool:
    """Whether the text holds at least one unaccented Latin letter."""
    return bool(text) and bool(_LATIN.search(text or ""))


def normalize(text: str) -> str:
    """Casefold, strip accents and niqqud, and collapse punctuation to single spaces."""
    decomposed = unicodedata.normalize("NFKD", text)
    stripped = "".join(ch for ch in decomposed if not unicodedata.combining(ch))
    return _NOT_WORD.sub(" ", stripped.casefold()).strip()


def best_similarity(names_a: Iterable[str], names_b: Iterable[str]) -> float:
    """The highest similarity ratio (0 to 1) between any name of one venue and any of the other."""
    normalized_a = [n for n in (normalize(name) for name in names_a) if n]
    normalized_b = [n for n in (normalize(name) for name in names_b) if n]
    best = 0.0
    for a in normalized_a:
        for b in normalized_b:
            best = max(best, SequenceMatcher(None, a, b, autojunk=False).ratio())
    return best
