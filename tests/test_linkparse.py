"""Tests for imvt.linkparse. No network access: short links use httpx.MockTransport."""

from __future__ import annotations

import asyncio

import httpx
import pytest

from imvt import linkparse
from imvt.linkparse import is_short_link, parse_location, resolve_short_link
from imvt.models import LatLon


def _assert_at(text: str, lat: float, lon: float) -> None:
    result = parse_location(text)
    assert isinstance(result, LatLon)
    assert result.lat == pytest.approx(lat)
    assert result.lon == pytest.approx(lon)


# --- plain coordinates -------------------------------------------------------


@pytest.mark.parametrize(
    "text",
    ["12.9716, 77.5946", "12.9716 77.5946", "12.9716,77.5946"],
)
def test_plain_coordinate_variants(text: str) -> None:
    _assert_at(text, 12.9716, 77.5946)


def test_plain_coordinates_with_surrounding_text() -> None:
    _assert_at("Meet at 12.9716, 77.5946 near the gate", 12.9716, 77.5946)


def test_negative_coordinates() -> None:
    _assert_at("-33.8688, 151.2093", -33.8688, 151.2093)


# --- Google Maps -----------------------------------------------------------


def test_google_viewport_at_sign() -> None:
    _assert_at("https://www.google.com/maps/@12.97,77.59,17z", 12.97, 77.59)


def test_google_q_parameter() -> None:
    _assert_at("https://www.google.com/maps?q=12.97,77.59", 12.97, 77.59)


def test_google_q_parameter_percent_encoded_comma() -> None:
    _assert_at("https://www.google.com/maps?q=12.97%2C77.59", 12.97, 77.59)


def test_google_query_parameter_percent_encoded() -> None:
    _assert_at("https://www.google.com/maps/search/?api=1&query=12.97%2C77.59", 12.97, 77.59)


def test_google_ll_parameter() -> None:
    _assert_at("https://www.google.com/maps?ll=12.97,77.59", 12.97, 77.59)


def test_google_center_parameter() -> None:
    _assert_at("https://www.google.com/maps?center=12.97,77.59&zoom=15", 12.97, 77.59)


def test_google_plus_encoded_space_in_parameter() -> None:
    _assert_at("https://www.google.com/maps?q=12.97,+77.59", 12.97, 77.59)


def test_google_place_pin_preferred_over_viewport() -> None:
    url = (
        "https://www.google.com/maps/place/Central+Park/@12.90,77.50,17z/"
        "data=!3m1!4b1!4m6!3m5!1s0x0:0x0!8m2!3d12.9510!4d77.6100"
    )
    _assert_at(url, 12.951, 77.61)


def test_google_place_pin_alone() -> None:
    _assert_at("https://maps.google.com/?data=!3d12.95!4d77.61", 12.95, 77.61)


# --- Apple Maps ------------------------------------------------------------


def test_apple_ll_parameter_with_label() -> None:
    _assert_at("https://maps.apple.com/?ll=12.97,77.59&q=Pin", 12.97, 77.59)


def test_apple_q_parameter() -> None:
    _assert_at("https://maps.apple.com/?q=12.97,77.59", 12.97, 77.59)


def test_apple_sll_parameter() -> None:
    _assert_at("https://maps.apple.com/?sll=12.97,77.59", 12.97, 77.59)


def test_apple_coordinate_parameter() -> None:
    _assert_at("https://maps.apple.com/?coordinate=12.97,77.59", 12.97, 77.59)


def test_apple_q_parameter_percent_encoded() -> None:
    _assert_at("https://maps.apple.com/?q=12.97%2C77.59", 12.97, 77.59)


def test_apple_address_without_coordinates_is_rejected() -> None:
    with pytest.raises(ValueError):
        parse_location("https://maps.apple.com/?address=Central+Park%2C+Springfield")


# --- invalid input ---------------------------------------------------------


@pytest.mark.parametrize(
    "text",
    [
        "",
        "hello world",
        "lat 12.97 lon 77.59",
        "https://www.google.com/maps?q=Springfield",
        "95, 10",
        "10, 200",
        "https://www.google.com/maps/@91.0,10.0,17z",
    ],
)
def test_invalid_or_out_of_range_raises(text: str) -> None:
    with pytest.raises(ValueError):
        parse_location(text)


# --- is_short_link ---------------------------------------------------------


@pytest.mark.parametrize(
    "text",
    [
        "https://maps.app.goo.gl/AbC123",
        "https://goo.gl/maps/xyz",
        "maps.app.goo.gl/abc",
        "Look here: https://maps.app.goo.gl/AbC123 thanks",
        "https://maps.apple/p/xyz",
    ],
)
def test_is_short_link_true(text: str) -> None:
    assert is_short_link(text) is True


@pytest.mark.parametrize(
    "text",
    [
        "https://www.google.com/maps/@12.97,77.59,17z",
        "https://maps.apple.com/?ll=12.97,77.59",
        "https://goo.gl/abc",
        "12.97, 77.59",
        "",
    ],
)
def test_is_short_link_false(text: str) -> None:
    assert is_short_link(text) is False


# --- resolve_short_link ----------------------------------------------------

_FINAL = "https://www.google.com/maps/place/Central+Park/@12.9716,77.5946,17z"


def _redirect_handler(request: httpx.Request) -> httpx.Response:
    if request.url.host == "maps.app.goo.gl":
        return httpx.Response(302, headers={"location": _FINAL})
    if str(request.url) == _FINAL:
        return httpx.Response(200, text="ok")
    return httpx.Response(404)


def test_resolve_short_link_follows_redirects_with_client() -> None:
    async def run() -> str:
        async with httpx.AsyncClient(transport=httpx.MockTransport(_redirect_handler)) as client:
            return await resolve_short_link("https://maps.app.goo.gl/AbC123", client=client)

    assert asyncio.run(run()) == _FINAL


def test_resolve_short_link_owned_client_uses_redirects_and_timeout(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    real_client = httpx.AsyncClient
    seen: dict[str, object] = {}

    def factory(**kwargs: object) -> httpx.AsyncClient:
        seen.update(kwargs)
        return real_client(transport=httpx.MockTransport(_redirect_handler), **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(linkparse.httpx, "AsyncClient", factory)

    result = asyncio.run(resolve_short_link("https://maps.app.goo.gl/AbC123"))

    assert result == _FINAL
    assert seen["follow_redirects"] is True
    assert seen["timeout"] == 10.0


def test_resolve_short_link_raises_on_http_error() -> None:
    async def run() -> str:
        transport = httpx.MockTransport(lambda request: httpx.Response(500))
        async with httpx.AsyncClient(transport=transport) as client:
            return await resolve_short_link("https://maps.app.goo.gl/broken", client=client)

    with pytest.raises(httpx.HTTPStatusError):
        asyncio.run(run())


# --- Google search and place paths with "+" after the comma ----------------


@pytest.mark.parametrize(
    "url",
    [
        "https://www.google.com/maps/search/12.9716,+77.5946",
        "https://www.google.com/maps/search/12.9716,%2B77.5946",
        "https://www.google.com/maps/search/12.9716,%20%2B77.5946",
    ],
)
def test_google_search_path_plus_after_comma(url: str) -> None:
    _assert_at(url, 12.9716, 77.5946)


def test_google_place_path_coordinates() -> None:
    _assert_at("https://www.google.com/maps/place/12.9716,77.5946/data=!3m1", 12.9716, 77.5946)


def test_google_place_path_plus_after_comma() -> None:
    _assert_at("https://www.google.com/maps/place/12.9716,+77.5946/data=!3m1", 12.9716, 77.5946)


# --- redirect cap ---------------------------------------------------------------


def test_resolve_short_link_owned_client_caps_redirects(monkeypatch: pytest.MonkeyPatch) -> None:
    real_client = httpx.AsyncClient
    seen: dict[str, object] = {}

    def loop_handler(request: httpx.Request) -> httpx.Response:
        # Every hop redirects to a fresh URL, so only the cap can stop the chain.
        n = int(request.url.params.get("n", "0"))
        return httpx.Response(302, headers={"location": f"https://maps.app.goo.gl/next?n={n + 1}"})

    def factory(**kwargs: object) -> httpx.AsyncClient:
        seen.update(kwargs)
        return real_client(transport=httpx.MockTransport(loop_handler), **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(linkparse.httpx, "AsyncClient", factory)

    with pytest.raises(httpx.TooManyRedirects):
        asyncio.run(resolve_short_link("https://maps.app.goo.gl/start"))
    assert seen["max_redirects"] == 5


def test_resolve_short_link_allows_redirects_within_cap(monkeypatch: pytest.MonkeyPatch) -> None:
    def chain_handler(request: httpx.Request) -> httpx.Response:
        if str(request.url) == _FINAL:
            return httpx.Response(200, text="ok")
        n = int(request.url.params.get("n", "0"))
        if n < 4:
            return httpx.Response(302, headers={"location": f"https://maps.app.goo.gl/next?n={n + 1}"})
        return httpx.Response(302, headers={"location": _FINAL})  # fifth and last redirect

    real_client = httpx.AsyncClient

    def factory(**kwargs: object) -> httpx.AsyncClient:
        return real_client(transport=httpx.MockTransport(chain_handler), **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(linkparse.httpx, "AsyncClient", factory)
    assert asyncio.run(resolve_short_link("https://maps.app.goo.gl/start")) == _FINAL
