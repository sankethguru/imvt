"""Shared pytest fixtures."""

import pytest


@pytest.fixture(autouse=True)
def _isolated_overpass_cache(tmp_path, monkeypatch):
    """Never touch the user's real ~/.cache/imvt from tests."""
    monkeypatch.setenv("IMVT_CACHE_DIR", str(tmp_path / "overpass-cache"))
    monkeypatch.delenv("IMVT_OVERPASS_URL", raising=False)
