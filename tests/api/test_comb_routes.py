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
    out_dir = tmp_path / "_AI_Cleaned"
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

    # Per-signal isolated audition streams are listed and playable individually
    sigs = d.get("signals") or []
    assert len(sigs) >= 1
    first = sigs[0]
    assert first["hz"] >= 2000.0 and first["url"].endswith("/signal/0")
    sr_resp = client.get(first["url"])
    assert sr_resp.status_code == 200
    assert sr_resp.content[:4] == b"RIFF" and len(sr_resp.content) > 1000
    assert "x-shimmer-pregain-db" in {k.lower() for k in sr_resp.headers.keys()}


def test_comb_scan_folder_subfolder_filter_matches_distribute_and_skips_backups(tmp_path):
    t1_dist = tmp_path / "01 - Track A" / "distribute"
    t1_orig = t1_dist / "_originals"
    t1_suno = tmp_path / "01 - Track A" / "suno"
    t2_dist = tmp_path / "02 - Track B" / "distribute"
    for d in (t1_dist, t1_orig, t1_suno, t2_dist):
        d.mkdir(parents=True)

    _write_wav(t1_dist / "Track A.wav", combed=True)
    _write_wav(t1_dist / "Track A_cleaned.wav", combed=False)
    _write_wav(t1_orig / "Track A.wav", combed=True)
    _write_wav(t1_suno / "raw_suno.wav", combed=True)
    _write_wav(t2_dist / "Track B.wav", combed=False)

    client = TestClient(app)
    r = client.post("/api/comb/scan-folder", json={
        "folder": str(tmp_path),
        "recursive": False,
        "subfolder_filter": "distribute",
    })
    assert r.status_code == 200
    events = [
        json.loads(line[5:].strip())
        for line in r.text.splitlines()
        if line.startswith("data:")
    ]
    assert events[0]["type"] == "start" and events[0]["total"] == 2
    assert events[0]["subfolder_filter"] == "distribute"
    names = {e["name"] for e in events if e["type"] == "file"}
    assert names == {"Track A.wav", "Track B.wav"}
    assert events[-1]["detected"] == 1


def test_comb_clean_only_replace_archive_updates_in_place_and_keeps_original(tmp_path):
    t1_dist = tmp_path / "01 - Track A" / "distribute"
    t2_dist = tmp_path / "02 - Track B" / "distribute"
    t1_dist.mkdir(parents=True)
    t2_dist.mkdir(parents=True)

    combed_wav = t1_dist / "Track A.wav"
    clean_wav = t2_dist / "Track B.wav"
    _write_wav(combed_wav, combed=True)
    _write_wav(clean_wav, combed=False)
    orig_bytes = combed_wav.read_bytes()

    client = TestClient(app)
    r = client.post("/api/comb/clean-only", json={
        "paths": [str(combed_wav), str(clean_wav)],
        "root_folder": str(tmp_path),
        "save_mode": "replace_archive",
    })
    assert r.status_code == 200
    events = [
        json.loads(line[5:].strip())
        for line in r.text.splitlines()
        if line.startswith("data:")
    ]
    by_name = {e["name"]: e for e in events if e["type"] == "file"}
    assert by_name["Track A.wav"]["skipped"] is False
    assert by_name["Track A.wav"]["after"]["detected"] is False
    assert by_name["Track B.wav"]["skipped"] is True

    backup = t1_dist / "_originals" / "Track A.wav"
    assert backup.is_file()
    assert backup.read_bytes() == orig_bytes
    assert combed_wav.is_file()
    assert combed_wav.read_bytes() != orig_bytes
    # No Seed JSON clutter dropped inside distribute/
    assert not (t1_dist / "_Shimmer_Seeds").exists()
    assert not (t2_dist / "_originals").exists()


def test_comb_clean_only_sibling_cleaned_writes_beside_original(tmp_path):
    dist = tmp_path / "01 - Track A" / "distribute"
    dist.mkdir(parents=True)
    combed_wav = dist / "Track A.wav"
    _write_wav(combed_wav, combed=True)
    orig_bytes = combed_wav.read_bytes()

    client = TestClient(app)
    r = client.post("/api/comb/clean-only", json={
        "paths": [str(combed_wav)],
        "root_folder": str(tmp_path),
        "save_mode": "sibling_cleaned",
    })
    assert r.status_code == 200
    sibling = dist / "Track A_cleaned.wav"
    assert sibling.is_file()
    assert combed_wav.read_bytes() == orig_bytes
    assert not (dist / "_Shimmer_Seeds").exists()


def test_session_comb_signal_isolates_each_frequency_independently(tmp_path):
    """Clicking two different Spectrogram tags on an uploaded Master session
    returns genuinely distinct isolated frequencies (>= 25 dB separation)."""
    import io
    import soundfile as sf

    combed_wav = tmp_path / "combed.wav"
    _write_wav(combed_wav, combed=True)
    client = TestClient(app)

    with open(combed_wav, "rb") as f:
        up = client.post("/api/upload", files={"file": ("combed.wav", f, "audio/wav")})
    assert up.status_code == 200
    body = up.json()
    sid = body["session_id"]
    sigs = (body.get("comb") or {}).get("signals") or []
    assert len(sigs) >= 2

    # Pick two well-separated signals
    s0 = sigs[0]
    s1 = next((s for s in sigs[1:] if abs(float(s["hz"]) - float(s0["hz"])) >= 300.0), sigs[1])

    r0 = client.get(f"/api/session/{sid}/comb-signal/{s0['index']}?start_s=0&dur_s=8")
    r1 = client.get(f"/api/session/{sid}/comb-signal/{s1['index']}?start_s=0&dur_s=8")
    assert r0.status_code == 200 and r1.status_code == 200
    assert r0.content != r1.content

    x0, sr0 = sf.read(io.BytesIO(r0.content), dtype="float64", always_2d=True)
    x1, sr1 = sf.read(io.BytesIO(r1.content), dtype="float64", always_2d=True)
    assert sr0 == sr1

    def _band_power(arr, sr, hz):
        freqs = np.fft.rfftfreq(arr.shape[0], 1.0 / sr)
        spec = np.abs(np.fft.rfft(arr.mean(axis=1))) ** 2
        m = (freqs >= hz - 35.0) & (freqs <= hz + 35.0)
        return float(np.sum(spec[m])) + 1e-20

    f0, f1 = float(s0["hz"]), float(s1["hz"])
    sep0_db = 10.0 * np.log10(_band_power(x0, sr0, f0) / _band_power(x0, sr0, f1))
    sep1_db = 10.0 * np.log10(_band_power(x1, sr1, f1) / _band_power(x1, sr1, f0))
    assert sep0_db >= 25.0, f"Signal 0 ({f0} Hz) bled into {f1} Hz: {sep0_db:.1f} dB"
    assert sep1_db >= 25.0, f"Signal 1 ({f1} Hz) bled into {f0} Hz: {sep1_db:.1f} dB"
