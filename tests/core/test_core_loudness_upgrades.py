"""Tests for Dual-Stage Program-Dependent Limiter, Custom LUFS, Loudness Health,
Sub-Bass Headroom detection, and Key-4 Reference Audio streaming.
"""
import io
import json
import math
import struct

import numpy as np
import soundfile as sf
from fastapi.testclient import TestClient
from scipy.signal import resample_poly

from shimmer.api.rules import rules
from shimmer.core import Settings, Source, render
from shimmer.core.audio import meters
from shimmer.core.chain import describe_chain
from shimmer.core.master import limiter
from shimmer.server import app

SR = 48000


def _wav_bytes(x: np.ndarray, sr: int = SR) -> bytes:
    buf = io.BytesIO()
    sf.write(buf, x.astype(np.float32), sr, format="WAV", subtype="PCM_16")
    return buf.getvalue()


def _dense_song(seconds: float = 5.0, seed: int = 3) -> np.ndarray:
    rng = np.random.default_rng(seed)
    t = np.arange(int(seconds * SR)) / SR
    bass = 0.22 * np.sin(2.0 * np.pi * 65.0 * t)
    vox = 0.14 * np.sin(2.0 * np.pi * 440.0 * t) + 0.08 * np.sin(2.0 * np.pi * 880.0 * t)
    noise = 0.04 * rng.standard_normal(t.size)
    sig = bass + vox + noise
    return np.stack([sig, 0.94 * sig], axis=1).astype(np.float32)


def test_dual_stage_limiter_cuts_bass_vocal_thd_and_holds_16x_ceiling():
    t = np.arange(SR * 3) / SR
    sig = 0.72 * np.sin(2.0 * np.pi * 60.0 * t) + 0.18 * np.sin(2.0 * np.pi * 1000.0 * t)
    sig = sig * (10.0 ** ((-1.0 + 6.0) / 20.0)) / np.max(np.abs(sig))
    x = np.column_stack([sig, sig])

    y1, lev = limiter.sustained_leveler(x, SR, -1.0)
    y2, sh = limiter.soft_peak_shaper(y1, -1.0)
    y3, lim = limiter.true_peak_limiter(y2, SR, -1.0)

    assert lev["max_gain_reduction_db"] < -2.0
    assert "max_gain_reduction_db" in sh

    # Distortion energy outside 60 Hz & 1 kHz stays well below -24 dB
    seg = y3[SR:int(2.5 * SR), 0].astype(np.float64)
    spec = np.abs(np.fft.rfft(seg * np.hanning(len(seg)))) ** 2
    f = np.fft.rfftfreq(len(seg), 1.0 / SR)
    fund = (np.abs(f - 60.0) < 15.0) | (np.abs(f - 1000.0) < 15.0)
    thd_db = 10.0 * math.log10(float(np.sum(spec[~fund]) + 1e-20) / float(np.sum(spec[fund]) + 1e-20))
    assert thd_db < -25.0, thd_db

    # 16x oversampled true peak stays strictly under -1.0 dBTP
    p16 = max(float(np.max(np.abs(resample_poly(y3[:, c].astype(np.float64), 16, 1)))) for c in range(2))
    assert 20.0 * math.log10(max(p16, 1e-12)) <= -1.0


def test_custom_lufs_settings_render_and_signal_chain():
    s = Settings(custom_lufs=-10.0)
    assert s.effective_target_lufs() == -10.0
    assert Settings.from_dict(s.to_dict()).custom_lufs == -10.0
    # Clamping bounds
    assert Settings(custom_lufs=-25.0).custom_lufs == -16.0
    assert Settings(custom_lufs=-2.0).custom_lufs == -6.0

    src = Source.from_array(_dense_song(5.0), SR)
    r = render(src, Settings(mastering=True, custom_lufs=-10.0, auto=False))
    got_lufs = meters.loudness(r.audio, r.sr)
    assert abs(got_lufs - (-10.0)) < 0.25, got_lufs
    m = r.report["mastering"]
    assert m["target_lufs"] == -10.0
    assert m["custom_lufs"] == -10.0
    h = m["health"]
    assert h is not None
    assert h["stress"] in ("clean", "pushed", "crushed")
    assert h["short_term_max_lufs"] >= h["integrated_lufs"] - 0.5
    assert isinstance(h["total_peak_gr_db"], float)
    assert isinstance(h["sub_excess_db"], float)

    # Windowed preview matches full export to < -60 dB with dual-stage limiter
    part = render(src, Settings(mastering=True, custom_lufs=-10.0, auto=False),
                  window=(1.337, 3.5)).audio
    a = int(round(1.337 * r.sr))
    ref = r.audio[a:a + part.shape[0]]
    err_db = 10.0 * math.log10(float(np.sum((part - ref) ** 2)) / (float(np.sum(ref ** 2)) + 1e-20) + 1e-20)
    assert err_db < -60.0, err_db

    # Signal Chain shows Custom label and custom LUFS
    chain = describe_chain(Settings(mastering=True, custom_lufs=-10.0))
    assert any("Custom" in f and "10 LUFS" in f for f in chain["summary"]["facts"])


def test_sub_bass_headroom_flags_sub_heavy_tracks_only():
    t = np.arange(SR * 4) / SR
    sub_heavy = (0.35 * np.sin(2.0 * np.pi * 40.0 * t) + 0.08 * np.sin(2.0 * np.pi * 160.0 * t))
    sub_heavy = np.stack([sub_heavy, sub_heavy], axis=1).astype(np.float32)
    balanced = (0.08 * np.sin(2.0 * np.pi * 40.0 * t) + 0.25 * np.sin(2.0 * np.pi * 160.0 * t))
    balanced = np.stack([balanced, balanced], axis=1).astype(np.float32)

    r_sub = render(Source.from_array(sub_heavy, SR), Settings(mastering=True, auto=False))
    r_bal = render(Source.from_array(balanced, SR), Settings(mastering=True, auto=False))
    assert r_sub.report["mastering"]["health"]["sub_heavy"] is True
    assert r_bal.report["mastering"]["health"]["sub_heavy"] is False


def test_rules_reference_audio_and_preview_loudness_health_routes():
    api_rules = rules()
    assert api_rules["loudness_limits"]["min_lufs"] == -16.0
    assert api_rules["loudness_limits"]["max_lufs"] == -6.0
    assert len(api_rules["genre_loudness_ranges"]) == 3

    song_wav = _wav_bytes(_dense_song(4.0, seed=1))
    ref_wav = _wav_bytes(_dense_song(4.0, seed=2) * 1.4)

    with TestClient(app) as client:
        up = client.post("/api/upload", files={"file": ("song.wav", song_wav, "audio/wav")})
        assert up.status_code == 200
        sid = up.json()["session_id"]

        # Preview returns loudness_health in meta JSON
        prev = client.post("/api/preview", json={
            "session_id": sid,
            "start_s": 0.0,
            "end_s": 3.0,
            "mastering": {"enabled": True, "target": "cd", "custom_lufs": -10.0},
            "fixes": {},
            "auto": False,
        })
        assert prev.status_code == 200
        meta_len = struct.unpack("<I", prev.content[:4])[0]
        meta = json.loads(prev.content[4:4 + meta_len].decode("utf-8"))
        assert meta["whole_lufs_processed"] == -10.0
        assert meta["loudness_health"] is not None
        assert meta["loudness_health"]["stress"] in ("clean", "pushed", "crushed")

        # Reference audio upload returns lufs_i & short_term_max_lufs and streams via /api/reference-audio
        ref_up = client.post("/api/reference", data={"session_id": sid},
                             files={"file": ("ref.wav", ref_wav, "audio/wav")})
        assert ref_up.status_code == 200
        rinfo = ref_up.json()["reference"]
        assert isinstance(rinfo["lufs_i"], float)
        assert isinstance(rinfo["short_term_max_lufs"], float)

        stream = client.get(f"/api/reference-audio/{sid}")
        assert stream.status_code == 200 and len(stream.content) > 1000

        # Deleting reference removes audio stream cleanly
        assert client.delete(f"/api/reference/{sid}").status_code == 200
        assert client.get(f"/api/reference-audio/{sid}").status_code == 404
