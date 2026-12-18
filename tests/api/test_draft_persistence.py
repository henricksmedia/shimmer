"""Tests for per-track Master draft persistence, edges_reviewed, tags, and disabled_notches."""
import os
import time

import numpy as np
import soundfile as sf
from fastapi.testclient import TestClient

from shimmer import projects_store
from shimmer.api.render import _build_recipe
from shimmer.core.settings import Settings
from shimmer.server import app


def test_master_draft_save_route_preserves_remix_and_clears_on_export(tmp_path, monkeypatch):
    monkeypatch.setenv("SHIMMER_CONFIG_DIR", str(tmp_path))
    digest = "a" * 40
    assert projects_store.save_project(digest, {"name": "demo.wav", "remix": {"vocals": 0.9}})

    client = TestClient(app)
    draft_recipe = {
        "fixes": {"shimmer": 0.6},
        "trim": {"in_s": 0.25, "out_s": 120.5, "edges_reviewed": True},
        "tags": {"title": "Midnight Drive", "artist": "Studio Artist"},
        "disabled_notches": [3514],
    }
    r = client.post(f"/api/project/{digest}/draft", json={"recipe": draft_recipe, "name": "demo.wav"})
    assert r.status_code == 200 and r.json()["ok"] is True

    proj = projects_store.load_project(digest)
    assert proj["remix"] == {"vocals": 0.9}
    assert proj["master_draft"]["trim"]["edges_reviewed"] is True
    assert proj["master_draft"]["tags"]["title"] == "Midnight Drive"
    assert proj["master_draft"]["disabled_notches"] == [3514]

    # Exporting a finished recipe clears master_draft and preserves remix
    rec = _build_recipe(
        "1234abcd", "demo.wav", "demo_processed_1234abcd.wav", Settings(),
        0.25, 120.5, 0.0, 1.5, "smooth", "scurve", 0.0, 0.0,
        tags_written={"title": "Midnight Drive", "artist": "Studio Artist"},
        disabled_notches=[3514.0],
    )
    assert rec["trim"]["edges_reviewed"] is True
    assert rec["disabled_notches"] == [3514.0]
    assert rec["tags"]["title"] == "Midnight Drive"

    assert projects_store.save_recipe("1234abcd", rec, source_digest=digest)
    proj_after = projects_store.load_project(digest)
    assert "master_draft" not in proj_after
    assert proj_after["remix"] == {"vocals": 0.9}
    assert proj_after["master_recipe"]["seed"] == "1234abcd"


def test_upload_surfaces_unsaved_draft_when_newer_than_last_master(tmp_path, monkeypatch):
    monkeypatch.setenv("SHIMMER_CONFIG_DIR", str(tmp_path))
    wav = tmp_path / "song.wav"
    sr = 48000
    t = np.arange(sr * 3, dtype=np.float32) / sr
    sig = 0.1 * np.sin(2.0 * np.pi * 440.0 * t)
    sf.write(str(wav), np.stack([sig, sig], axis=1), sr, subtype="PCM_16")

    from shimmer import core
    digest = core.file_digest(str(wav))
    assert projects_store.save_master_draft(digest, {
        "trim": {"in_s": 0.4, "out_s": 2.6, "edges_reviewed": True},
        "tags": {"title": "Saved Draft Title"},
    }, name="song.wav")

    client = TestClient(app)
    with open(wav, "rb") as f:
        r = client.post("/api/upload", files={"file": ("song.wav", f, "audio/wav")})
    assert r.status_code == 200
    match = r.json().get("recipe_match")
    assert match is not None
    assert match["kind"] == "draft"
    assert match["recipe"]["trim"]["edges_reviewed"] is True
    assert match["recipe"]["tags"]["title"] == "Saved Draft Title"
