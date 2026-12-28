"""What a place is called: its English name, the name on its sign, and a key to compare names by.

Nothing here makes a name up. Spelling Hebrew in Latin letters by rule was measured and
dropped: see "Names" in docs/designs/2026-12-27-places-near-the-point.md.
"""

from __future__ import annotations

import itertools
import re
import tomllib
import unicodedata
from collections.abc import Iterable, Sequence
from collections.abc import Set as AbstractSet
from dataclasses import dataclass
from difflib import SequenceMatcher
from pathlib import Path

_LATIN = re.compile(r"[A-Za-z\u00c0-\u024f]")
_SIGN = re.compile(r"[\u05d0-\u05ea\u0620-\u064a]")
_WORD = re.compile(r"[\w'\"]+")
_PARTS = re.compile(r"\s*(?:[|/()\[\]•·–—]|\s-\s|\s-|-\s)\s*")
_QUOTES = str.maketrans({"׳": "'", "’": "'", "‘": "'", "`": "'", "״": '"', "”": '"', "“": '"'})

_LISTS = tomllib.loads(Path(__file__).with_name("place_words.toml").read_text(encoding="utf-8"))
_COMMON: frozenset[str] = frozenset(_LISTS["common"])
CHAINS: tuple[tuple[str, str], ...] = tuple((sign, english) for sign, english in _LISTS["chains"])

_HEBREW: dict[str, str] = dict(zip("בגדזטכלמנספצקרשת", "BGDSTKLMNSPSKRST", strict=True))
_HEBREW |= {"ך": "K", "ם": "M", "ן": "N", "ף": "P", "ץ": "S"}
_ARABIC: dict[str, str] = dict(zip("بتثجدذرزسشصضطظغفقكلمن", "BTTGDSRSSSSDTSGPKKLMN", strict=True))
_LATIN_KEYS: dict[str, tuple[str, ...]] = {
    # Compatibility: letters that stand for more than one sound give every reading.
    **{letter: (letter.upper(),) for letter in "bdgklmnprst"},
    "ch": ("", "K", "S"),
    "kh": ("", "K"),
    "sh": ("S",),
    "ph": ("P",),
    "th": ("T",),
    "tz": ("S",),
    "ts": ("S",),
    "ck": ("K",),
    "cc": ("K",),
    "c": ("K", "S"),
    "f": ("P",),
    "j": ("G",),
    "q": ("K",),
    "v": ("B", ""),
    "w": ("B", ""),
    "x": ("KS",),
    "z": ("S",),
}
_LATIN_UNITS = re.compile("|".join(sorted(_LATIN_KEYS, key=len, reverse=True)) + "|.")
_DOUBLES = re.compile(r"(.)\1+")
_MAX_READINGS = 24

WRITTEN_FUZZY_FROM, WRITTEN_FUZZY_RATIO = 4, 0.8
"""Words of one script this long may differ by a letter or two."""
SOUND_FUZZY_FROM, SOUND_FUZZY_RATIO = 5, 0.85
"""Words of two scripts with this many consonants may differ by one that is missing."""


def has_latin(text: str) -> bool:
    """Whether the text holds a Latin letter."""
    return bool(_LATIN.search(text))


def has_sign_script(text: str) -> bool:
    """Whether the text holds a Hebrew or an Arabic letter."""
    return bool(_SIGN.search(text))


def tidy(text: str) -> str:
    """One spelling of quotes, no vowel points or invisible marks, single spaces."""
    text = unicodedata.normalize("NFC", text).translate(_QUOTES)
    kept = (c for c in text if unicodedata.category(c) not in {"Mn", "Cf", "Cc"} or c == "\n")
    return " ".join("".join(kept).split())


def words(text: str) -> list[str]:
    """Lower-case words. Quotes inside a word are dropped: they mark initials and sounds."""
    found = (word.strip("'\"_") for word in _WORD.findall(tidy(text).casefold()))
    return [word.replace('"', "").replace("'", "") for word in found if word]


def _trim(name: str) -> str:
    name = name.strip(" ,;:.")
    quoted = len(name) > 2 and name[0] == name[-1] == '"'
    return name[1:-1].strip() if quoted else name


def english_name(names: Iterable[str]) -> str | None:
    """The first name written in Latin letters, or a known chain's name, or None.

    A name in two scripts gives its Latin part when that stands on its own, as in
    "Café Xoho - קפה סוהו".
    """
    candidates = [name for name in map(tidy, names) if name]
    for name in candidates:
        if has_latin(name) and not has_sign_script(name):
            return _trim(name)
    for name in candidates:
        if not has_latin(name):
            continue
        for part in _PARTS.split(name):
            letters = len(_LATIN.findall(part))
            if letters >= 3 and not has_sign_script(part):
                return _trim(part)
    for name in candidates:
        plain = " ".join(words(name))
        for sign, english in CHAINS:
            start = " ".join(words(sign))
            if plain == start or plain.startswith(start + " "):
                return english
    return None


def sign_name(names: Iterable[str]) -> str | None:
    """The first name written in Hebrew or Arabic letters, or None.

    A name in two scripts gives its Hebrew or Arabic part when that stands on its own.
    """
    candidates = [name for name in map(tidy, names) if has_sign_script(name)]
    for name in candidates:
        if not has_latin(name):
            return _trim(name)
    for name in candidates:
        for part in _PARTS.split(name):
            if len(_SIGN.findall(part)) >= 3 and not has_latin(part):
                return _trim(part)
    return _trim(candidates[0]) if candidates else None


def _readings(word: str) -> set[str]:
    if has_sign_script(word):
        if word.startswith("ال") and len(word) > 4:
            word = word[2:]
        # A doubled vav is the consonant; a single one is nearly always a vowel here.
        word = word.replace("וו", "ב")
        return {_DOUBLES.sub(r"\1", "".join(_HEBREW.get(c) or _ARABIC.get(c, "") for c in word))}
    plain = "".join(c for c in unicodedata.normalize("NFKD", word) if not unicodedata.combining(c))
    if plain.isdigit():
        return {plain}
    units = [_LATIN_KEYS.get(unit, ("",)) for unit in _LATIN_UNITS.findall(plain)]
    every = itertools.islice(itertools.product(*units), _MAX_READINGS)
    return {_DOUBLES.sub(r"\1", "".join(reading)) for reading in every}


@dataclass(frozen=True)
class TellingWord:
    """A word that says which place this is: as written, and every way it can sound."""

    text: str
    in_sign_script: bool
    sounds: frozenset[str]


def telling_words(name: str, towns: AbstractSet[str] = frozenset()) -> tuple[TellingWord, ...]:
    """A name's words without those that neighbours share."""
    found = []
    for word in words(name):
        if word in _COMMON or word in towns:
            continue
        sounds = frozenset(_readings(word) - {""})
        if sounds:
            found.append(TellingWord(word, has_sign_script(word), sounds))
    return tuple(found)


def _alike(a: str, b: str) -> float:
    return SequenceMatcher(None, min(a, b), max(a, b), autojunk=False).ratio()


def _agreement(a: TellingWord, b: TellingWord) -> int:
    """How many consonants two words agree on; 0 when they are different words.

    Words of one script are compared as they are written. Only across scripts is the sound,
    which is a much weaker sign, all there is.
    """
    longest = max(map(len, a.sounds | b.sounds))
    if a.in_sign_script == b.in_sign_script:
        if a.text == b.text:
            return max(2, longest)
        long_enough = min(len(a.text), len(b.text)) >= WRITTEN_FUZZY_FROM
        return longest if long_enough and _alike(a.text, b.text) >= WRITTEN_FUZZY_RATIO else 0
    if shared := a.sounds & b.sounds:
        return max(map(len, shared))
    for one, other in itertools.product(a.sounds, b.sounds):
        if (
            min(len(one), len(other)) >= SOUND_FUZZY_FROM
            and _alike(one, other) >= SOUND_FUZZY_RATIO
        ):
            return min(len(one), len(other))
    return 0


def _best_agreements(fewer: Sequence[TellingWord], more: Sequence[TellingWord]) -> list[int]:
    return [max((_agreement(word, other) for other in more), default=0) for word in fewer]


def _words_agree(a: Sequence[TellingWord], b: Sequence[TellingWord]) -> bool:
    """Whether two names are the same, or one is the other with more words."""
    if len(a) == len(b):
        return bool(a) and all(
            all(best) and sum(best) >= 2
            for best in (_best_agreements(a, b), _best_agreements(b, a))
        )
    fewer, more = (a, b) if len(a) < len(b) else (b, a)
    best = _best_agreements(fewer, more)
    return bool(best) and all(best) and sum(best) >= 3


def chain_of(name: str) -> str | None:
    """Which chain a name begins with, in either script, or None."""
    plain = " ".join(words(name)) + " "
    return next((chain for start, chain in _CHAIN_STARTS if plain.startswith(start)), None)


def _chain_starts() -> tuple[tuple[str, str], ...]:
    found = []
    for sign, english in CHAINS:
        telling = telling_words(english)
        chain = telling[0].text if telling else english
        found += [(" ".join(words(start)) + " ", chain) for start in (sign, english)]
    return tuple(found)


_CHAIN_STARTS = _chain_starts()


def share_a_word(a: Sequence[str], b: Sequence[str], towns: AbstractSet[str]) -> bool:
    """Whether some telling word of one place is also in a name of the other."""
    words_a = [word for name in a for word in telling_words(name, towns)]
    words_b = [word for name in b for word in telling_words(name, towns)]
    return any(best >= 2 for best in _best_agreements(words_a, words_b))


def names_agree(a: Sequence[str], b: Sequence[str], towns: AbstractSet[str]) -> bool:
    """Whether any name of one place agrees with any name of another.

    Two branches of one chain this close are one. Names made of common words only
    ("Pizza Bar") agree when they are the same words.
    """
    for one, other in itertools.product(a, b):
        chain = chain_of(one)
        if chain is not None and chain == chain_of(other):
            return True
        telling, telling_other = telling_words(one, towns), telling_words(other, towns)
        if _words_agree(telling, telling_other):
            return True
        if not telling and not telling_other and words(one) == words(other):
            return True
    return False
