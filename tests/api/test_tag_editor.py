"""Tests for the lossless Tag & Rename Editor API (/api/tags/scan,
/api/tags/update, /api/tags/job/{job_id})."""
from __future__ import annotations

import json
import os

import numpy as np
import soundfile as sf
from fastapi.testclient import TestClient

from shimmer.core import tags as core_tags
from shimmer.server import app

SR = 48000


def _write_wav(path, seconds: float = 0.5) -> np.ndarray:
    t = np.arange(int(seconds * SR), dtype=np.float64) / SR
    sig = 0.25 * np.sin(2.0 * np.pi * 440.0 * t)
    stereo = np.stack([sig, sig], axis=1).astype(np.float32)
    sf.write(str(path), stereo, SR, subtype="PCM_16")
    return sf.read(str(path), dtype="float32")[0]


def test_scan_and_lossless_update_preserve_pcm_and_provenance(tmp_path):
    raw_name = "01 - Midnight Signal (BEST) (STUDIO v3)_processed_a1b2c3d4.wav"
    wav_path = tmp_path / raw_name
    orig_pcm = _write_wav(wav_path)
    (tmp_path / "readme.txt").write_text("ignore me", encoding="utf-8")

    # Seed an existing Shimmer provenance note & old title
    core_tags.write_tags(str(wav_path), {
        "title": "Midnight Signal (BEST) (STUDIO v3)",
        "artist": "Old Artist",
        "comment": "Shimmer 2.5.2: pass 1, mastered -11 LUFS, seed #a1b2c3d4",
        "software": "Shimmer 2.5.2",
    })

    with TestClient(app) as client:
        # 1. Scan folder
        r = client.post("/api/tags/scan", json={"folder": str(tmp_path)})
        assert r.status_code == 200, r.text
        data = r.json()
        assert data["count"] == 1
        entry = data["files"][0]
        assert entry["name"] == raw_name
        assert entry["suggested_title"] == "Midnight Signal"
        assert entry["tags"]["title"] == "Midnight Signal (BEST) (STUDIO v3)"

        # 2. Lossless tag update + safe rename
        ru = client.post("/api/tags/update", json={
            "items": [{
                "path": str(wav_path),
                "tags": {
                    "title": "Midnight Signal",
                    "artist": "Test Artist",
                    "album": "Test Album",
                    "track": "1/6",
                    "year": "2026",
                },
                "rename_to": "01 - Midnight Signal",
            }],
        })
        assert ru.status_code == 200, ru.text
        upd = ru.json()
        assert upd["ok"] is True
        assert upd["updated"] == 1
        res = upd["results"][0]
        assert res["renamed"] is True
        assert res["name"] == "01 - Midnight Signal.wav"
        new_path = tmp_path / "01 - Midnight Signal.wav"
        assert new_path.is_file()
        assert not wav_path.exists()

        # Verify tags updated AND Shimmer provenance comment preserved
        got = core_tags.read_tags(str(new_path))
        assert got["title"] == "Midnight Signal"
        assert got["artist"] == "Test Artist"
        assert got["album"] == "Test Album"
        assert got["track"] == "1/6"
        assert got["year"] == "2026"
        assert "seed #a1b2c3d4" in got.get("comment", "")

        # Verify audio PCM frames are 100% bit-identical (zero re-encoding!)
        after_pcm = sf.read(str(new_path), dtype="float32")[0]
        assert np.array_equal(orig_pcm, after_pcm)


def test_rename_refuses_to_clobber_existing_file(tmp_path):
    a = tmp_path / "track_a.wav"
    b = tmp_path / "track_b.wav"
    _write_wav(a)
    _write_wav(b)

    with TestClient(app) as client:
        r = client.post("/api/tags/update", json={
            "items": [{
                "path": str(a),
                "tags": {"title": "Track B"},
                "rename_to": "track_b",
            }],
        })
        assert r.status_code == 200
        body = r.json()
        assert body["ok"] is False
        assert "already exists" in body["results"][0]["error"]
        assert a.is_file() and b.is_file()
        # Tag update still persisted safely
        assert core_tags.read_tags(str(a))["title"] == "Track B"


def test_retag_finished_export_job_updates_download_and_saved_copy(tmp_path):
    src_wav = tmp_path / "Draft Song (FINAL).wav"
    out_dir = tmp_path / "exports"
    _write_wav(src_wav, seconds=1.0)

    with TestClient(app) as client:
        sess = client.post("/api/load-local", json={"path": str(src_wav)}).json()
        sid = sess["session_id"]

        rp = client.post(
            "/api/process",
            data={
                "session_id": sid,
                "params": json.dumps({
                    "fixes": {},
                    "mastering": {"enabled": False},
                    "tags": {"enabled": True, "title": "Draft Song (FINAL)"},
                }),
                "output_format": "wav",
                "save_folder": str(out_dir),
            },
        )
        assert rp.status_code == 200, rp.text
        job_id = rp.json()["job_id"]
        with client.stream("GET", f"/api/progress/{job_id}") as stream:
            for _ in stream.iter_lines():
                pass

        # Capture PCM before re-tagging
        m1 = client.get(f"/api/metrics/{job_id}").json()["metrics"]
        saved_before = m1["export"]["saved"]["path"]
        assert os.path.isfile(saved_before)
        pcm_before = sf.read(saved_before, dtype="float32")[0]

        # Losslessly fix Title + rename saved copy without re-mastering
        rt = client.post(
            f"/api/tags/job/{job_id}",
            json={"tags": {"title": "Clean Final Title"}, "rename_to": "Clean Final Title"},
        )
        assert rt.status_code == 200, rt.text
        tbody = rt.json()
        assert tbody["ok"] is True
        assert tbody["tags"]["title"] == "Clean Final Title"
        assert tbody["saved_name"] == "Clean Final Title.wav"
        assert os.path.isfile(tbody["saved_path"])
        assert not os.path.exists(saved_before)

        # Saved copy audio is bit-exact identical
        pcm_after = sf.read(tbody["saved_path"], dtype="float32")[0]
        assert np.array_equal(pcm_before, pcm_after)
        assert core_tags.read_tags(tbody["saved_path"])["title"] == "Clean Final Title"
