"""Recipe Seed persistence and lookup routes (shimmer.projects_store & shimmer.api.render)."""
from fastapi.testclient import TestClient

from shimmer import projects_store
from shimmer.server import app


def test_extract_seed_from_filename_and_tags():
    assert projects_store.extract_seed_from_filename("MySong_processed_a3f9c21b.wav") == "a3f9c21b"
    assert projects_store.extract_seed_from_filename("MySong_trimmed_DEADBEEF.mp3") == "deadbeef"
    assert projects_store.extract_seed_from_filename("Track_seed-1234abcd.flac") == "1234abcd"
    assert projects_store.extract_seed_from_filename("Plain_Song_v2.wav") is None

    assert projects_store.extract_seed_from_tags(
        {"comment": "Shimmer 2.0: pass 1, mastered -9 LUFS, seed #0f1e2d3c"}
    ) == "0f1e2d3c"
    assert projects_store.extract_seed_from_tags({"comment": "no seed here"}) is None


def test_save_and_load_recipe_preserves_remix_project(tmp_path, monkeypatch):
    monkeypatch.setenv("SHIMMER_CONFIG_DIR", str(tmp_path))
    digest = "a" * 40
    projects_store.save_project(digest, {"name": "Song.wav", "remix": {"lanes": [1, 2]}})

    recipe = {
        "source_name": "Song.wav",
        "summary": "Warm Analog · 2 EQ bands",
        "fixes": {"shimmer": 0.35},
        "mastering": {"enabled": True, "style": "warm_analog", "tilt": "warm"},
        "eq": {"enabled": True, "bands": [{"type": "bell", "freq_hz": 315, "gain_db": -1.5, "q": 1.4, "enabled": True}]},
    }
    assert projects_store.save_recipe("a3f9c21b", recipe, source_digest=digest)

    loaded = projects_store.load_recipe("A3F9C21B")
    assert loaded["seed"] == "a3f9c21b"
    assert loaded["mastering"]["style"] == "warm_analog"
    assert loaded["source_digest"] == digest

    # Original project's remix data stays intact alongside the linked master recipe.
    proj = projects_store.load_project(digest)
    assert proj["remix"] == {"lanes": [1, 2]}
    assert proj["last_seed"] == "a3f9c21b"
    assert proj["master_recipe"]["seed"] == "a3f9c21b"

    listed = projects_store.list_recipes()
    assert len(listed) == 1 and listed[0]["seed"] == "a3f9c21b"


def test_recipe_api_routes(tmp_path, monkeypatch):
    monkeypatch.setenv("SHIMMER_CONFIG_DIR", str(tmp_path))
    projects_store.save_recipe("cafe1234", {
        "source_name": "Demo.wav",
        "summary": "Crisp & Punchy · Bright",
        "fixes": {},
        "mastering": {"enabled": True, "style": "crisp_punch"},
    })

    client = TestClient(app)
    ok = client.get("/api/recipe/cafe1234")
    assert ok.status_code == 200
    assert ok.json()["recipe"]["seed"] == "cafe1234"

    missing = client.get("/api/recipe/00000000")
    assert missing.status_code == 404

    bad = client.get("/api/recipe/not-a-seed!")
    assert bad.status_code == 400

    all_r = client.get("/api/recipes")
    assert all_r.status_code == 200
    assert any(r["seed"] == "cafe1234" for r in all_r.json()["recipes"])
