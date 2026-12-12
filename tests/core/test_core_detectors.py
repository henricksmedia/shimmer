"""The detectors behind Analyze's findings (shimmer/core/analyze/detectors.py).

Each must stay quiet on a finished master and speak up when its fault is
there. The lines themselves were set on the test library (docs/DETECTORS.md).
"""
import os

import numpy as np
import pytest
from scipy import signal as ss

from shimmer.core.analyze import detectors as D
from shimmer.core.analyze.findings import findings, listen_hints, slow_findings
from shimmer.core.render import Source

SR = 48000
REF = os.path.join(os.path.dirname(__file__), "..", "..", "assets", "reference")
REFS = [os.path.join(REF, n) for n in ("reference-hey.wav", "reference-leave-the-world-behind.wav")]
REQUIRE_CORPUS = os.environ.get("SHIMMER_REQUIRE_CORPUS") == "1"


def _noise(seconds=20.0, seed=1):
    rng = np.random.default_rng(seed)
    x = rng.standard_normal(int(seconds * SR))
    # Roughly the slope of a mix: pink-ish, -3 dB per octave.
    b, a = [0.049922035, -0.095993537, 0.050612699, -0.004408786], [1, -2.494956002, 2.017265875, -0.522189400]
    y = ss.lfilter(b, a, x)
    y = np.stack([y, y], axis=1)
    return (0.1 * y / np.max(np.abs(y))).astype(np.float32)


def test_levels():
    assert D._level(1.0, 3.0, 6.0) == ""
    assert D._level(3.0, 3.0, 6.0) == D.SOME
    assert D._level(7.0, 3.0, 6.0) == D.A_LOT


def test_a_dull_song_reads_darker_than_a_bright_one():
    x = _noise()
    sos = ss.butter(4, 6000, btype="lowpass", fs=SR, output="sos")
    dull = ss.sosfilt(sos, x, axis=0).astype(np.float32)
    a_bright = D.air(Source.from_array(x, SR))
    a_dull = D.air(Source.from_array(dull, SR))
    assert a_dull is not None and a_bright is not None
    assert a_dull.value > a_bright.value + 6.0
    assert a_dull.level == D.A_LOT


def test_a_low_mid_bump_is_found():
    x = _noise(seed=2)
    sos = ss.butter(2, [200, 500], btype="bandpass", fs=SR, output="sos")
    bumped = (x + 1.5 * ss.sosfilt(sos, x, axis=0)).astype(np.float32)
    plain = D.lowmid(Source.from_array(x, SR))
    more = D.lowmid(Source.from_array(bumped, SR))
    assert more.value > plain.value + 3.0


def test_findings_carry_level_and_amount():
    x = _noise(seed=3)
    sos = ss.butter(2, [200, 500], btype="bandpass", fs=SR, output="sos")
    muddy = (x + 3.0 * ss.sosfilt(sos, x, axis=0)).astype(np.float32)
    f = {g.card: g for g in findings(Source.from_array(muddy, SR))}
    assert "mud" in f and f["mud"].level in (D.SOME, D.A_LOT)
    assert f["mud"].amount == D.AMOUNT[f["mud"].level]


def test_the_slow_detectors_read_a_share():
    src = Source.from_array(_noise(8.0, seed=4), SR)
    got = D.slow(src)
    assert set(got) == {c for c, _, _ in D.SLOW}
    for card, r in got.items():
        if card == "grain":
            assert r.unit == "dB" and r.value >= 0.0
        else:
            assert 0.0 <= r.value <= 100.0 and r.unit == "%"


def test_grain_is_the_spikes_on_the_voice():
    # Sharp, short bursts in 4-8 kHz on a steady centre tone read as grain;
    # the same tone without them does not.
    rng = np.random.default_rng(5)
    t = np.arange(int(60 * SR)) / SR
    voice = 0.2 * np.sin(2 * np.pi * 220 * t) * (1 + 0.3 * np.sin(2 * np.pi * 3 * t))
    hiss = ss.sosfilt(ss.butter(4, [4000, 8000], btype="bandpass", fs=SR, output="sos"),
                      rng.standard_normal(t.size)) * 0.02
    clean = np.stack([voice + hiss] * 2, axis=1).astype(np.float32)
    bursts = np.zeros(t.size)
    for s in rng.integers(0, t.size - 700, 3000):     # 12 ms bursts, as the grain step sees them
        bursts[s:s + 600] += rng.standard_normal(600)
    grit = ss.sosfilt(ss.butter(4, [4000, 8000], btype="bandpass", fs=SR, output="sos"), bursts)
    gritty = np.stack([voice + hiss + grit] * 2, axis=1).astype(np.float32)
    a = D.grain_db(D.grain_windows(Source.from_array(clean, SR)))
    b = D.grain_db(D.grain_windows(Source.from_array(gritty, SR)))
    assert b > a + 1.0, (a, b)


def _shimmer_burst(n_samples: int) -> np.ndarray:
    """Synthetic metallic AI shimmer: narrowband 5-12 kHz spikes flickering in time."""
    t = np.arange(n_samples) / SR
    gate_a = (np.sin(2 * np.pi * 32.0 * t) > 0).astype(np.float64)
    gate_b = 1.0 - gate_a
    sig = np.zeros(n_samples, dtype=np.float64)
    for i, hz in enumerate(range(5200, 11800, 480)):
        gate = gate_a if (i % 2 == 0) else gate_b
        sig += 0.008 * gate * np.sin(2 * np.pi * hz * t)
    return np.stack([sig, sig], axis=1).astype(np.float32)


def test_sheen_detector_quiet_on_pink_noise_and_fires_on_metallic_flicker():
    clean = _noise(12.0, seed=6)
    r_clean = D.sheen(Source.from_array(clean, SR))
    assert r_clean.unit == "%" and r_clean.value < 5.0 and r_clean.level == ""

    fizzy = (clean + _shimmer_burst(clean.shape[0])).astype(np.float32)
    r_fizzy = D.sheen(Source.from_array(fizzy, SR))
    assert r_fizzy.unit == "%"
    assert r_fizzy.value >= D.SHEEN_SOME * 100.0
    assert r_fizzy.level in (D.SOME, D.A_LOT)


def test_sheen_detector_catches_sustained_metallic_comb_sheen_without_flicker():
    """Quasi-stationary narrowband Side comb resonances in 2-10 kHz (no 32 Hz
    flicker) must still be caught by the metallic resonance roughness branch."""
    clean = _noise(12.0, seed=11)
    t = np.arange(clean.shape[0]) / SR
    comb = np.zeros_like(clean, dtype=np.float64)
    for hz in (3800, 4650, 5500, 6400, 7300, 8250, 9100):
        s = 0.006 * np.sin(2 * np.pi * hz * t)
        comb[:, 0] += s
        comb[:, 1] -= s
    sheeny = (clean + comb).astype(np.float32)
    r = D.sheen(Source.from_array(sheeny, SR))
    assert r.unit == "%" and r.value >= D.SHEEN_SOME * 100.0
    assert r.level in (D.SOME, D.A_LOT)


def test_sheen_detector_catches_sustained_glassy_high_band_shelf():
    """Broad, spectrally flat 6.5-12 kHz metallic sheen shelf sitting well
    above the 2-4 kHz midrange must be caught by the sheen shelf branch."""
    clean = _noise(12.0, seed=14)
    rng = np.random.default_rng(15)
    sos = ss.butter(4, [7000, 11800], btype="bandpass", fs=SR, output="sos")
    w = ss.sosfilt(sos, rng.standard_normal(clean.shape[0]))
    w = (0.08 * w / np.max(np.abs(w))).astype(np.float32)
    wash = np.stack([w, w], axis=1)
    r = D.sheen(Source.from_array((clean + wash).astype(np.float32), SR))
    assert r.unit == "%" and r.value >= D.SHEEN_SOME * 100.0
    assert r.level in (D.SOME, D.A_LOT)


def test_mid_shimmer_detector_quiet_on_pink_noise_and_fires_on_mid_comb():
    """Midrange (1-4.5 kHz) Shimmer detector stays silent on clean pink noise
    and fires cleanly on planted 1-4.5 kHz metallic Side comb resonances."""
    clean = _noise(12.0, seed=16)
    r_clean = D.shimmer(Source.from_array(clean, SR))
    assert r_clean.unit == "%" and r_clean.value < 5.0 and r_clean.level == ""

    t = np.arange(clean.shape[0]) / SR
    comb = np.zeros_like(clean, dtype=np.float64)
    for hz in (1350, 1750, 2150, 2600, 3100, 3650, 4150):
        s = 0.012 * np.sin(2 * np.pi * hz * t)
        comb[:, 0] += s
        comb[:, 1] -= s
    r_mid = D.shimmer(Source.from_array((clean + comb).astype(np.float32), SR))
    assert r_mid.unit == "%" and r_mid.value >= D.SHIMMER_SOME * 100.0
    assert r_mid.level in (D.SOME, D.A_LOT)


def test_phasiness_detector_quiet_on_clean_and_fires_on_scrambled_tails():
    from shimmer import artifacts
    clean = _noise(12.0, seed=12)
    r_clean = D.phasiness(Source.from_array(clean, SR))
    assert r_clean.unit == "%" and r_clean.value < 5.0 and r_clean.level == ""
    # Mono input always reads 0 %
    assert D.phasiness(Source.from_array(clean[:, :1], SR)).value == 0.0

    # Planted decaying hits with phase-scrambled tails
    rng = np.random.default_rng(13)
    n = int(12.0 * SR)
    base = np.zeros((n, 2), dtype=np.float64)
    L = int(0.35 * SR)
    for s0 in range(int(0.2 * SR), n - L, int(0.45 * SR)):
        env = np.exp(-np.linspace(0.0, 5.0, L))
        b = ss.sosfilt(ss.butter(4, [3000.0, 11000.0], btype="bandpass", fs=SR, output="sos"),
                       rng.standard_normal(L)) * env
        base[s0:s0 + L, 0] += 0.25 * b
        base[s0:s0 + L, 1] += 0.24 * b
    ph = artifacts.make("phasiness", n, SR, host=base).astype(np.float64)
    r_ph = D.phasiness(Source.from_array((base + ph).astype(np.float32), SR))
    assert r_ph.unit == "%" and r_ph.value >= D.PHASINESS_SOME * 100.0
    assert r_ph.level in (D.SOME, D.A_LOT)


def test_listen_hints_reports_plain_english_chorus_issue_without_duplicating_auto_armed():
    base = _noise(25.0, seed=7)
    a, b = int(10.0 * SR), int(13.5 * SR)
    base[a:b] += _shimmer_burst(b - a)
    src = Source.from_array(base, SR)

    # Mild chorus-only high sheen should NOT auto-arm slow_findings,
    # but SHOULD surface as a plain-English "Worth a quick listen" hint.
    auto = {f.card for f in slow_findings(src)}
    assert "sheen" not in auto

    hints = listen_hints(src, already_found=auto)
    sh = [h for h in hints if h["card"] == "sheen"]
    assert len(sh) == 1
    h = sh[0]
    assert h["at_s"] is not None and 0.0 <= h["at_s"] <= 25.0
    assert 0.1 <= h["try_amount"] <= 1.0
    # Plain-English guarantee: zero dB / Hz / % jargon in the headline
    for jargon in ("dB", "Hz", "kHz", "%"):
        assert jargon not in h["headline"], h["headline"]

    # Already auto-armed cards are never duplicated in listen_hints
    assert not any(x["card"] == "sheen" for x in listen_hints(src, already_found={"sheen"}))


@pytest.mark.skipif(not all(os.path.exists(p) for p in REFS) and not REQUIRE_CORPUS,
                    reason="reference masters not on this machine")
@pytest.mark.parametrize("path", REFS)
def test_a_finished_master_raises_nothing(path):
    src = Source.load(path)
    cards = {f.card for f in findings(src) + slow_findings(src)}
    assert not cards & {"air", "mud", "grain", "sibilance", "harshness", "shimmer", "sheen", "phasiness"}, cards
    # Clean commercial masters should also stay below shimmer/sheen/phasiness listen_hints.
    hints = {h["card"] for h in listen_hints(src, already_found=cards)}
    assert not hints & {"shimmer", "sheen", "phasiness"}, hints
