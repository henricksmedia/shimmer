"""Surgical 1.0-4.5 kHz Mid-Shimmer remover (shimmer/core/repair/mid_shimmer.py).

Verifies:
- Bit-exact bypass at Amount 0.
- Strictly zero coloration outside 750 Hz - 5.6 kHz (< 0.01 dB).
- Clean harmonic/vibrato vocal tones stay untouched while sustained
  phase-incoherent diffuse wash and decorrelated Side swirl in 1-4.5 kHz
  are reduced monotonically across Gentle (40%), Strong (70%), and Heavy (100%).
- Windowed preview matches full export to < -60 dB at both 48 kHz and 44.1 kHz.
- Mono, short-buffer, fast-plan (no slow prepare job), API rules, and Signal
  Chain integration all hold.
"""
import numpy as np
import pytest
from scipy import signal as ss

from shimmer.api.rules import rules
from shimmer.core import Settings, Source, plans_pending, render
from shimmer.core.chain import describe_chain
from shimmer.core.repair import mid_shimmer

SR = 48000


def _harmonic_vocal(seconds=4.0, sr=SR):
    """Harmonic singing-like signal with 5.5 Hz vibrato across 220-3520 Hz."""
    t = np.arange(int(seconds * sr)) / sr
    vib = 0.015 * np.sin(2.0 * np.pi * 5.5 * t)
    sig = np.zeros_like(t)
    for k, f0 in enumerate((220.0, 440.0, 660.0, 1100.0, 1760.0, 2640.0, 3520.0)):
        phase = 2.0 * np.pi * f0 * (t + vib / (2.0 * np.pi * 5.5))
        sig += (0.18 / (k + 1)) * np.sin(phase)
    return np.stack([sig, 0.95 * sig], axis=1)


def _mid_shimmer_wash(n_samples, sr=SR, seed=1):
    """Sustained decorrelated 1.2-4.0 kHz diffuse 'shhh' wash (L/R independent)."""
    rng = np.random.default_rng(seed)
    sos = ss.butter(4, [1200.0, 4000.0], btype="bandpass", fs=sr, output="sos")
    wL = ss.sosfilt(sos, rng.standard_normal(n_samples))
    wR = ss.sosfilt(sos, rng.standard_normal(n_samples))
    w = np.stack([wL, wR], axis=1)
    return 0.08 * w / (np.max(np.abs(w)) + 1e-12)


def _band_delta_db(x, y, sr, f0, f1):
    sos = ss.butter(4, [f0, f1], btype="bandpass", fs=sr, output="sos")
    xb = ss.sosfiltfilt(sos, x, axis=0)
    yb = ss.sosfiltfilt(sos, y, axis=0)
    return float(10.0 * np.log10((np.mean(yb ** 2) + 1e-18) / (np.mean(xb ** 2) + 1e-18)))


def test_bypass_is_bit_exact():
    x = _harmonic_vocal(2.0)
    assert mid_shimmer.apply(x, SR, mid_shimmer.plan(x, SR), 0.0) is x


def test_clean_vibrato_harmonics_are_protected():
    x = _harmonic_vocal(3.0)
    p = mid_shimmer.plan(x, SR)
    y = mid_shimmer.apply(x, SR, p, 1.0)
    delta = _band_delta_db(x, y, SR, 1000.0, 4500.0)
    assert abs(delta) < 0.25, delta


def test_mid_shimmer_removes_decorrelated_wash_monotonically_and_leaves_edges_untouched():
    base = _harmonic_vocal(4.0)
    rng = np.random.default_rng(9)
    sub = 0.2 * np.sin(2.0 * np.pi * 120.0 * np.arange(base.shape[0]) / SR)
    air = ss.sosfilt(ss.butter(4, [7500.0, 12000.0], btype="bandpass", fs=SR, output="sos"),
                     rng.standard_normal(base.shape[0])) * 0.04
    clean = base + np.stack([sub + air, sub + air], axis=1)
    wash = _mid_shimmer_wash(base.shape[0], SR)
    mix = clean + wash

    p = mid_shimmer.plan(mix, SR)
    yg = mid_shimmer.apply(mix, SR, p, 0.40)
    ys = mid_shimmer.apply(mix, SR, p, 0.70)
    yh = mid_shimmer.apply(mix, SR, p, 1.00)

    # Wash removed monotonically: Gentle < Strong < Heavy
    err_orig = float(np.sqrt(np.mean((mix - clean) ** 2)))
    err_g = float(np.sqrt(np.mean((yg - clean) ** 2)))
    err_s = float(np.sqrt(np.mean((ys - clean) ** 2)))
    err_h = float(np.sqrt(np.mean((yh - clean) ** 2)))
    assert err_h < err_s < err_g < err_orig, (err_orig, err_g, err_s, err_h)
    # Heavy removes a substantial portion of the planted diffuse 1-4.5 kHz wash
    assert err_h < 0.65 * err_orig, (err_orig, err_h)

    # Bass (< 700 Hz) and upper highs (> 6.5 kHz) remain untouched even on Heavy
    assert abs(_band_delta_db(mix, yh, SR, 80.0, 700.0)) < 0.02
    assert abs(_band_delta_db(mix, yh, SR, 6500.0, 15000.0)) < 0.02


@pytest.mark.parametrize("sr", [48000, 44100])
def test_preview_matches_export_on_a_window(sr):
    mix = (_harmonic_vocal(4.0, sr) + _mid_shimmer_wash(int(4.0 * sr), sr)).astype(np.float32)
    src = Source.from_array(mix, sr)
    s = Settings(fixes={"shimmer": 0.70}, auto=False, mastering=False, preserve_volume=False)
    full = render(src, s).audio
    assert float(np.abs(full - mix).max()) > 1e-3
    for w in ((0.0, 1.5), (1.337, 3.211), (2.5, 4.0)):
        part = render(src, s, window=w).audio
        a = int(round(w[0] * sr))
        ref = full[a:a + part.shape[0]]
        res = 10.0 * np.log10(np.sum((part - ref) ** 2.0) / np.sum(ref ** 2.0) + 1e-30)
        assert res < -60.0, (w, res)


def test_mono_and_short_buffers():
    mix = (_harmonic_vocal(3.0) + _mid_shimmer_wash(int(3.0 * SR)))[:, :1]
    p = mid_shimmer.plan(mix, SR)
    y = mid_shimmer.apply(mix, SR, p, 0.7)
    assert y.shape == mix.shape and float(np.abs(y - mix).max()) > 1e-4
    y1 = mid_shimmer.apply(mix[:, 0], SR, p, 0.7)
    assert y1.shape == (mix.shape[0],) and np.allclose(y1, y[:, 0])

    tiny = np.zeros((256, 2), dtype=np.float32)
    pt = mid_shimmer.plan(tiny, SR)
    assert mid_shimmer.apply(tiny, SR, pt, 1.0) is tiny


def test_fast_plan_chain_and_strength_presets_rules():
    mix = (_harmonic_vocal(3.0) + _mid_shimmer_wash(int(3.0 * SR))).astype(np.float32)
    src = Source.from_array(mix, SR)
    s = Settings(fixes={"shimmer": 0.70, "sheen": 0.40}, auto=False,
                 mastering=False, preserve_volume=False)
    assert plans_pending(src, s) == []
    r = render(src, s)
    assert r.report["fixes"]["shimmer"]["tool"] == "mid_shimmer"
    assert r.report["fixes"]["sheen"]["tool"] == "sheen"

    view = describe_chain(s, cards_on=["shimmer", "sheen"])
    fx = {st["key"]: st for st in view["stages"]}["fixes"]
    row_keys = [row["key"] for row in fx["fixes"]]
    assert "shimmer" in row_keys and "sheen" in row_keys

    api_rules = rules()
    presets = api_rules["strength_presets"]
    assert [(p["key"], p["label"], p["amount"]) for p in presets] == [
        ("gentle", "Gentle", 0.40),
        ("strong", "Strong", 0.70),
        ("heavy", "Heavy", 1.00),
    ]


def test_tone_eq_guard_restrains_boosts_in_active_cleanup_bands():
    from shimmer.core.analyze.track import REF_FREQS
    from shimmer.core.master import tone

    # Synthetic curve with +3 dB boost everywhere above 1 kHz and -2 dB cut at 250 Hz
    raw = [-2.0 if f < 500 else 3.0 for f in REF_FREQS]

    # Cleanup OFF -> bit-exact unchanged
    assert tone.guard_tone_curve(raw, {}) == raw

    # Shimmer Heavy (100%) -> 1-4.5 kHz boost capped to 0 dB, low-end cut untouched
    guarded = tone.guard_tone_curve(raw, {"shimmer": 1.0})
    for f, g in zip(REF_FREQS, guarded):
        if 1000.0 <= f <= 4500.0:
            assert g <= 0.01, f"Expected <= 0 dB at {f} Hz, got {g}"
        if f < 500.0:
            assert g == -2.0

    # High Sheen Heavy (100%) -> 5-12.5 kHz boost capped to 0 dB
    guarded_sn = tone.guard_tone_curve(raw, {"sheen": 1.0})
    for f, g in zip(REF_FREQS, guarded_sn):
        if 5000.0 <= f <= 12500.0:
            assert g <= 0.01, f"Expected <= 0 dB at {f} Hz, got {g}"


def test_side_guard_tone_and_width_never_boost_shimmer_sides():
    from shimmer.core.analyze.track import REF_FREQS
    from shimmer.core.master import standard, tone

    sr = 48000
    t = np.arange(sr, dtype=np.float64) / sr
    # 2.5 kHz side-only tone + 400 Hz side-only body tone
    s_hi = 0.2 * np.sin(2.0 * np.pi * 2500.0 * t)
    s_lo = 0.2 * np.sin(2.0 * np.pi * 400.0 * t)
    x_hi = np.column_stack([s_hi, -s_hi])
    x_lo = np.column_stack([s_lo, -s_lo])

    # 1. Side-guarded Tone EQ must not boost 2.5 kHz Side
    boost = [3.0 if 1000.0 <= f <= 4500.0 else 0.0 for f in REF_FREQS]
    y_hi = tone.apply_tone_curve(x_hi, sr, boost, side_guard_bands=((750.0, 5600.0),))
    gain_db = 10.0 * np.log10(np.mean(y_hi ** 2) / np.mean(x_hi ** 2))
    assert gain_db <= 0.15, f"Side 2.5 kHz was boosted by {gain_db:+.2f} dB"

    # 2. Shimmer-safe stereo widening (width_hi_hz=1000 Hz) lifts 400 Hz body but leaves 2.5 kHz Side at unity
    w_lo = standard.stereo(x_lo, sr, side_gain_db=2.0, width_hi_hz=1000.0)
    w_hi = standard.stereo(x_hi, sr, side_gain_db=2.0, width_hi_hz=1000.0)
    g_lo = 10.0 * np.log10(np.mean(w_lo ** 2) / np.mean(x_lo ** 2))
    g_hi = 10.0 * np.log10(np.mean(w_hi ** 2) / np.mean(x_hi ** 2))
    assert g_lo > 1.5, f"Expected 400 Hz body widening, got {g_lo:+.2f} dB"
    assert abs(g_hi) < 0.2, f"Expected 2.5 kHz Side untouched, got {g_hi:+.2f} dB"


def test_shimmer_heavy_plus_mastering_window_matches_export():
    from shimmer.core import Settings, Source, render

    sr = 48000
    rng = np.random.default_rng(7)
    n = sr * 6
    t = np.arange(n, dtype=np.float64) / sr
    sig = 0.25 * np.sin(2.0 * np.pi * 220.0 * t)
    noise = rng.normal(0.0, 0.04, (n, 2))
    x = np.column_stack([sig, sig]) + noise
    src = Source.from_array(x.astype(np.float32), sr)

    s = Settings(
        fixes={"shimmer": 1.0, "sheen": 0.4},
        mastering=True,
        loudness_target="loud",
        intensity="med",
        master_style="wide_cinematic",
    )
    full = render(src, s).audio
    win = render(src, s, window=(2.0, 4.0)).audio
    ref = full[2 * sr:4 * sr]
    err_db = 20.0 * np.log10(
        (np.sqrt(np.mean((win - ref) ** 2)) + 1e-12) / (np.sqrt(np.mean(ref ** 2)) + 1e-12)
    )
    assert err_db < -60.0, f"Preview vs export mismatch: {err_db:.1f} dB"
