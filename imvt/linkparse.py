"""Parse map links and raw coordinates into ``LatLon`` values.

Supported inputs:

* plain coordinates (``12.9716, 77.5946``, ``12.9716 77.5946``, ``12.9716,77.5946``),
  optionally surrounded by other text;
* Google Maps URLs: ``!3d..!4d..`` place pins (preferred), ``/@lat,lon``,
  and the ``q=``, ``query=``, ``ll=``, ``center=`` parameters;
* Apple Maps URLs: ``ll=``, ``q=``, ``sll=``, ``coordinate=``
  (``address=`` alone carries no coordinates and is rejected);
* short links (``maps.app.goo.gl``, ``goo.gl/maps``, ``maps.apple``), which must
  be resolved over HTTP with :func:`resolve_short_link` first.
"""

from __future__ import annotations

import re
from collections.abc import Callable
from urllib.parse import unquote, urlsplit

import httpx

from imvt.models import LatLon

_TIMEOUT_S = 10.0
_MAX_REDIRECTS = 5

_NUM = r"-?\d+(?:\.\d+)?"
_PIN_RE = re.compile(rf"!3d({_NUM})!4d({_NUM})")
_AT_RE = re.compile(rf"@({_NUM}),({_NUM})")
_PARAM_RE = re.compile(r"[?&;](?:q|query|ll|center|sll|coordinate)=([^&#\s]*)", re.IGNORECASE)
_PAIR_RE = re.compile(rf"({_NUM})\s*,?\s*({_NUM})")
_COMMA_RE = re.compile(rf"(?<![\d.])({_NUM})\s*,\s*\+?\s*({_NUM})(?!\d|\.\d)")

_URL_RE = re.compile(r"https?://\S+", re.IGNORECASE)
_BARE_SHORT_RE = re.compile(r"(?:maps\.app\.goo\.gl|goo\.gl|maps\.apple(?:\.com)?)/\S+", re.IGNORECASE)

Pair = tuple[float, float]


def _pair(value: str) -> Pair | None:
    """Return ``(lat, lon)`` if ``value`` is exactly one coordinate pair, else None."""
    match = _PAIR_RE.fullmatch(value.strip())
    if match is None:
        return None
    return float(match.group(1)), float(match.group(2))


def _pin_pairs(text: str) -> list[Pair]:
    """Google ``!3d<lat>!4d<lon>`` data pins, which mark the place itself."""
    return [(float(a), float(b)) for a, b in _PIN_RE.findall(text)]


def _at_pairs(text: str) -> list[Pair]:
    """Google ``@<lat>,<lon>,<zoom>`` viewport centres."""
    return [(float(a), float(b)) for a, b in _AT_RE.findall(text)]


def _param_pairs(text: str) -> list[Pair]:
    """Coordinates carried in ``q``, ``query``, ``ll``, ``center``, ``sll`` or ``coordinate``."""
    pairs: list[Pair] = []
    for match in _PARAM_RE.finditer(text):
        pair = _pair(match.group(1).replace("+", " "))
        if pair is not None:
            pairs.append(pair)
    return pairs


def _plain_pairs(text: str) -> list[Pair]:
    """Bare coordinates: the whole input, or comma-separated pairs inside surrounding text."""
    pairs: list[Pair] = []
    whole = _pair(text)
    if whole is not None:
        pairs.append(whole)
    pairs.extend((float(a), float(b)) for a, b in _COMMA_RE.findall(text))
    return pairs


def _first_in_range(pairs: list[Pair]) -> LatLon:
    """Return the first pair inside the valid lat/lon ranges, or raise ``ValueError``."""
    for lat, lon in pairs:
        if -90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0:
            return LatLon(lat=lat, lon=lon)
    raise ValueError(f"coordinates out of range: {pairs[0][0]}, {pairs[0][1]}")


def parse_location(text: str) -> LatLon:
    """Extract a latitude/longitude pair from a map link or raw coordinates.

    Sources are tried in priority order (Google place pin, Google viewport,
    URL query parameters, bare coordinates). The first source that yields any
    coordinates decides the result. A source whose coordinates are all out of
    range is an error, not a fallthrough.

    Args:
        text: A pasted URL, coordinate string or any text containing one.

    Returns:
        The parsed location.

    Raises:
        ValueError: If no coordinates are found, or they are out of range.
    """
    decoded = unquote(text).strip()
    sources: tuple[Callable[[str], list[Pair]], ...] = (
        _pin_pairs,
        _at_pairs,
        _param_pairs,
        _plain_pairs,
    )
    for source in sources:
        pairs = source(decoded)
        if pairs:
            return _first_in_range(pairs)
    raise ValueError("no coordinates found in input")


def _first_url(text: str) -> str | None:
    """Return the first http(s) URL in ``text``, or a bare short-link host path with https added."""
    match = _URL_RE.search(text) or _BARE_SHORT_RE.search(text)
    if match is None:
        return None
    url = match.group(0)
    return url if url.lower().startswith("http") else f"https://{url}"


def is_short_link(text: str) -> bool:
    """Return True if ``text`` contains a map short link that needs resolving.

    Recognised hosts: ``maps.app.goo.gl``, ``goo.gl/maps...``, ``maps.apple/...``
    and ``maps.apple.com/p/...``. Full Google or Apple URLs return False.
    """
    url = _first_url(text.strip())
    if url is None:
        return False
    parts = urlsplit(url)
    host = (parts.hostname or "").lower()
    if host == "maps.app.goo.gl" or host == "maps.apple":
        return True
    if host == "goo.gl":
        return parts.path.startswith("/maps")
    if host == "maps.apple.com":
        return parts.path.startswith("/p/")
    return False


async def resolve_short_link(url: str, client: httpx.AsyncClient | None = None) -> str:
    """Follow redirects of a short map link and return the final URL.

    Args:
        url: The short link to resolve.
        client: Optional client to use (for example one with a mock transport).
            Redirects are followed and the timeout is 10 s either way. An owned
            client caps redirects at 5; a caller-supplied client keeps its own
            ``max_redirects`` setting, since httpx only accepts it per client.

    Returns:
        The URL after all redirects, as a string.

    Raises:
        httpx.TooManyRedirects: If the redirect chain exceeds the cap.
        httpx.HTTPStatusError: If the final response is an HTTP error.
        httpx.HTTPError: On transport failures or timeouts.
    """
    if client is None:
        async with httpx.AsyncClient(
            follow_redirects=True, timeout=_TIMEOUT_S, max_redirects=_MAX_REDIRECTS
        ) as owned:
            response = await owned.get(url)
    else:
        response = await client.get(url, follow_redirects=True, timeout=_TIMEOUT_S)
    response.raise_for_status()
    return str(response.url)
