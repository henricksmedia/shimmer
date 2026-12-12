"""The Trim card's fades (shimmer/core/analyze/edges.py apply_fades):
4 selectable mastering curves (S-Curve default for fade-out, Smooth
quarter-sine default for fade-in, Fast linear-in-dB, Linear) plus
continuous curve tension (-1..+1), each held to half the song."""
import numpy as np
import pytest

from shimmer.core.analyze.edges import (FADE_CLOSE, FADE_MAX_S, FADE_OUT_RANGE_DB,
                                        FADE_SHAPES, TRIM_FADE_MS, apply_fades,
                                        apply_trim, fade_in_curve, fade_out_curve,
                                        smart_trim_plan)

SR = 48000


def _ones(seconds):
    return np.ones((int(seconds * SR), 2), dtype=np.float32)


def test_no_fade_leaves_the_song_alone():
    x = _ones(3)
    y, rep = apply_fades(x, SR, 0, 0)
    assert not rep["applied"]
    assert np.array_equal(y, x)


def test_default_fade_out_is_mastering_scurve():
    y, rep = apply_fades(_ones(20), SR, 0, 4)
    assert rep["applied"] and rep["fade_out_s"] == 4.0 and rep["fade_in_s"] == 0.0
    assert rep["fade_out_shape"] == "scurve"
    n = 4 * SR
    g = y[-n:, 0]
    assert abs(g[0] - 1.0) < 1e-6 and g[-1] == 0.0
    # Raised-cosine S-curve sits at 0.5 (-6 dB) at midpoint and decreases monotonically.
    assert abs(g[n // 2] - 0.5) < 1e-3
    assert np.all(np.diff(g) <= 1e-6)
    assert np.array_equal(y[:-n], np.ones_like(y[:-n]))


def test_fast_fade_out_falls_evenly_in_db():
    y, rep = apply_fades(_ones(20), SR, 0, 4, fade_out_shape="fast")
    assert rep["fade_out_shape"] == "fast"
    n = 4 * SR
    g = y[-n:, 0]
    assert g[0] == 1.0 and g[-1] == 0.0
    db = 20 * np.log10(g[: int(n * (1 - FADE_CLOSE))])
    steps = np.diff(db[:: SR // 10])
    assert np.ptp(steps) < 0.05
    assert abs(20 * np.log10(g[n // 2]) + FADE_OUT_RANGE_DB / 2) < 0.01


def test_fade_in_starts_in_silence_and_reaches_full_level():
    y, rep = apply_fades(_ones(10), SR, 1, 0)
    assert rep["fade_in_s"] == 1.0 and rep["fade_in_shape"] == "smooth"
    assert y[0, 0] == 0.0
    assert abs(y[SR - 1, 0] - 1.0) < 1e-6
    assert 0.70 < y[SR // 2, 0] < 0.72
    assert np.all(np.diff(y[:SR, 0]) >= 0)


@pytest.mark.parametrize("shape", FADE_SHAPES)
def test_every_shape_and_tension_keeps_exact_endpoints_and_monotonicity(shape):
    c_in = fade_in_curve(1001, shape=shape, tension=0.0)
    c_out = fade_out_curve(1001, shape=shape, tension=0.0)
    assert c_in[0] == 0.0 and abs(c_in[-1] - 1.0) < 1e-6
    assert abs(c_out[0] - 1.0) < 1e-6 and c_out[-1] == 0.0
    assert np.all(np.diff(c_in) >= -1e-6)
    assert np.all(np.diff(c_out) <= 1e-6)

    # Positive tension bows upward (louder midpoint); negative bows downward.
    up = fade_out_curve(1001, shape=shape, tension=0.6)
    dn = fade_out_curve(1001, shape=shape, tension=-0.6)
    assert up[500] > c_out[500] > dn[500]
    assert abs(up[0] - 1.0) < 1e-6 and up[-1] == 0.0
    assert abs(dn[0] - 1.0) < 1e-6 and dn[-1] == 0.0


def test_fades_are_held_to_half_the_song_and_the_limit():
    y, rep = apply_fades(_ones(4), SR, 10, 10)
    assert rep["fade_in_s"] == 2.0 and rep["fade_out_s"] == 2.0
    y, rep = apply_fades(_ones(100), SR, 0, 99)
    assert rep["fade_out_s"] == FADE_MAX_S


def test_bad_lengths_mean_no_fade():
    x = _ones(2)
    for bad in (-3, float("nan"), float("inf"), "x", None):
        y, rep = apply_fades(x, SR, bad, bad)
        assert not rep["applied"]


def test_curves_match_the_screen():
    # static/js/trim.js draws and auditions with the exact same formulas.
    t = np.array([0.5, 0.95])
    want_fast = 10 ** (-FADE_OUT_RANGE_DB * t / 20) * np.clip((1 - t) / FADE_CLOSE, 0, 1)
    assert np.allclose(fade_out_curve(21, shape="fast")[[10, 19]], want_fast, atol=1e-6)
    want_scurve = 0.5 * (1.0 + np.cos(np.pi * t))
    assert np.allclose(fade_out_curve(21, shape="scurve")[[10, 19]], want_scurve, atol=1e-6)
    assert abs(fade_in_curve(3, shape="smooth")[1] - np.sin(np.pi / 4)) < 1e-6


def test_apply_trim_uses_10ms_raised_cosine_microfade():
    x = _ones(2)
    y, rep = apply_trim(x, SR, in_s=0.2, out_s=1.8)
    assert rep["applied"] and rep["fade_ms"] == TRIM_FADE_MS == 10.0
    n_fade = int(SR * 0.010)
    assert y[0, 0] == 0.0 and y[-1, 0] == 0.0
    # Raised-cosine hits 0.5 at midpoint and has gentle slope near both ends
    assert abs(y[n_fade // 2, 0] - 0.5) < 0.02
    assert abs(y[1, 0]) < 1e-3


def test_smart_trim_detects_abrupt_wall_and_leading_silence():
    t = np.arange(int(12 * SR)) / SR
    tone = (0.4 * np.sin(2 * np.pi * 220 * t)).astype(np.float32)
    # 0.5 s dead silence at start, loud all the way to the end (abrupt wall)
    tone[: int(0.5 * SR)] = 0.0
    x = np.stack([tone, tone], axis=1)
    plan = smart_trim_plan(x, SR)
    assert plan["head"]["kind"] == "head_silence"
    assert 0.35 <= plan["head"]["in_s"] <= 0.46  # 80 ms attack pad preserved
    assert plan["head"]["fade_in_s"] == 0.02
    assert plan["tail"]["kind"] == "abrupt_wall"
    assert plan["tail"]["fade_out_shape"] == "scurve"
    assert plan["tail"]["fade_out_s"] >= 2.5


def test_smart_trim_detects_natural_reverb_tail():
    t = np.arange(int(12 * SR)) / SR
    tone = (0.4 * np.sin(2 * np.pi * 220 * t)).astype(np.float32)
    # Smooth decay from 7 s -> 9 s, then silence from 9 s -> 12 s
    decay = np.ones_like(tone)
    i0, i1 = int(7 * SR), int(9 * SR)
    decay[i0:i1] = np.geomspace(1.0, 1e-4, i1 - i0).astype(np.float32)
    decay[i1:] = 0.0
    x = np.stack([tone * decay, tone * decay], axis=1)
    plan = smart_trim_plan(x, SR)
    assert plan["tail"]["kind"] == "natural_tail"
    assert plan["tail"]["out_s"] is not None
    assert 8.5 <= plan["tail"]["out_s"] <= 9.6
    assert plan["tail"]["fade_out_s"] == 0.5
    assert plan["tail"]["fade_out_shape"] == "scurve"


def test_smart_trim_detects_false_ending_dip():
    t = np.arange(int(20 * SR)) / SR
    sig = (0.4 * np.sin(2 * np.pi * 220 * t)).astype(np.float32)
    # Deep dip at 15.0 s followed by quiet wandering ghost tail
    sig[int(14.5 * SR) : int(15.2 * SR)] *= 0.02
    sig[int(15.2 * SR) :] *= 0.15
    x = np.stack([sig, sig], axis=1)
    dips = [{"at_s": 15.0, "level_db": -40.0, "dip_db": 28.0, "rise_db": 12.0}]
    plan = smart_trim_plan(x, SR, dips=dips)
    assert plan["tail"]["kind"] == "false_ending"
    assert abs(plan["tail"]["out_s"] - 15.25) < 0.05
    assert 1.2 <= plan["tail"]["fade_out_s"] <= 2.5
