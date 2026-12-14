"""API tests for the local AI Detector routes (/api/comb/scan-folder, /api/comb/scan-upload)."""
import json

import numpy as np
import soundfile as sf
from fastapi.testclient import TestClient

from shimmer.server import app

SR = 48000


def _write_wav(path, combed: bool):
    rng = np.random.default_rng(10 if combed else 20)
    n = SR * 12
    x = rng.standard_normal(n).astype(np.float64) * 0.05
    if combed:
        t = np.arange(n) / SR
        for k in range(5, 45):
            hz = 200.0 * k
            if hz < 14000:
                x += 0.002 * np.sin(2.0 * np.pi * hz * t + k * 0.5)
    stereo = np.stack([x, x * 0.92], axis=1).astype(np.float32)
    sf.write(str(path), stereo, SR, subtype="PCM_16")


def test_comb_scan_folder_streams_results_and_flags_combed_only(tmp_path):
    _write_wav(tmp_path / "clean_mix.wav", combed=False)
    _write_wav(tmp_path / "vocoder_track.wav", combed=True)

    client = TestClient(app)
    r = client.post("/api/comb/scan-folder", json={"folder": str(tmp_path), "recursive": False})
    assert r.status_code == 200
    events = [
        json.loads(line[5:].strip())
        for line in r.text.splitlines()
        if line.startswith("data:")
    ]
    assert events[0]["type"] == "start" and events[0]["total"] == 2
    by_name = {e["name"]: e for e in events if e["type"] == "file"}
    assert by_name["clean_mix.wav"]["result"]["detected"] is False
    assert by_name["vocoder_track.wav"]["result"]["detected"] is True
    assert abs(by_name["vocoder_track.wav"]["result"]["spacing_hz"] - 200.0) < 0.8
    assert events[-1]["type"] == "done" and events[-1]["detected"] == 1


def test_comb_scan_folder_rejects_missing_folder():
    client = TestClient(app)
    r = client.post("/api/comb/scan-folder", json={"folder": "/no/such/folder/shimmer_xyz"})
    assert r.status_code == 400


def test_comb_scan_upload_returns_diagnostic(tmp_path):
    wav = tmp_path / "single.wav"
    _write_wav(wav, combed=True)
    client = TestClient(app)
    with open(wav, "rb") as f:
        r = client.post("/api/comb/scan-upload", files={"file": ("single.wav", f, "audio/wav")})
    assert r.status_code == 200
    d = r.json()
    assert d["name"] == "single.wav"
    assert d["result"]["detected"] is True
    assert d["result"]["verdict"] in ("moderate", "strong")


def test_comb_clean_only_cleans_flagged_skips_clean_and_preserves_original(tmp_path):
    clean_wav = tmp_path / "already_clean.wav"
    combed_wav = tmp_path / "has_comb.wav"
    out_dir = tmp_path / "_Comb_Cleaned"
    _write_wav(clean_wav, combed=False)
    _write_wav(combed_wav, combed=True)
    orig_bytes = combed_wav.read_bytes()

    client = TestClient(app)
    r = client.post("/api/comb/clean-only", json={
        "paths": [str(clean_wav), str(combed_wav)],
        "root_folder": str(tmp_path),
        "output_folder": str(out_dir),
    })
    assert r.status_code == 200
    events = [
        json.loads(line[5:].strip())
        for line in r.text.splitlines()
        if line.startswith("data:")
    ]
    by_name = {e["name"]: e for e in events if e["type"] == "file"}
    assert by_name["already_clean.wav"]["skipped"] is True
    assert by_name["has_comb.wav"]["skipped"] is False
    assert by_name["has_comb.wav"]["before"]["detected"] is True
    assert by_name["has_comb.wav"]["after"]["detected"] is False
    assert (out_dir / "has_comb.wav").is_file()
    assert not (out_dir / "already_clean.wav").exists()
    # Original file is never modified or overwritten
    assert combed_wav.read_bytes() == orig_bytes
    assert events[-1]["type"] == "done"
    assert events[-1]["cleaned"] == 1 and events[-1]["skipped"] == 1


def test_comb_audition_builds_synced_orig_clean_and_removed_wavs(tmp_path):
    combed_wav = tmp_path / "audition_me.wav"
    _write_wav(combed_wav, combed=True)
    client = TestClient(app)

    r = client.post("/api/comb/audition", json={"path": str(combed_wav)})
    assert r.status_code == 200
    d = r.json()
    assert d["name"] == "audition_me.wav"
    assert d["before"]["detected"] is True
    assert d["after"]["detected"] is False
    assert len(d["peaks"]) == 240
    assert d["auto_boost_db"] >= 0.0

    for kind in ("orig", "clean", "removed"):
        ar = client.get(d["urls"][kind])
        assert ar.status_code == 200
        assert ar.content[:4] == b"RIFF" and len(ar.content) > 1000
