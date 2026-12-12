"""The side-channel phase & tail stabilizer (shimmer/core/repair/phasiness.py),
the Phasiness card's fix.

Enforces docs/GOALS.md ("Never damage the music"):
  - stabilizes phase-scrambled Side tails in 2.5-12 kHz while leaving Mid untouched
  - monotonic in Amount
  - nothing below band moves (< -40 dB)
  - pre-echo <= -60 dB more than 20 ms before a hit
  - preview window matches full export (< -60 dB) at 48 kHz and 44.1 kHz
  - mono returns input bit-exact (is x); bypass (Amount 0) is bit-exact (is x)
"""
import numpy as np
import pytest
from scipy import signal as ss

from shimmer import artifacts
from shimmer.core import Settings, Source, render
from shimmer.core.repair import phasiness

SR = 48000


def _song_with_tails(seconds=5.0, sr=SR, seed=2):
    """Percussive mid-focused hits decaying into stereo tails, then phase-scrambled."""
    rng = np.random.default_rng(seed)
    n = int(seconds * sr)
    base = np.zeros((n, 2), dtype=np.float64)
    L = int(0.35 * sr)
    for s0 in range(int(0.2 * sr), n - L, int(0.5 * sr)):
        env = np.exp(-np.linspace(0.0, 5.0, L))
        burst = ss.sosfilt(ss.butter(4, [2500.0, 11000.0], btype="bandpass", fs=sr, output="sos"),
                           rng.standard_normal(L)) * env
        # Coherent attack with light stereo ambience
        base[s0:s0 + L, 0] += 0.25 * burst
        base[s0:s0 + L, 1] += 0.23 * burst
    t = np.arange(n) / sr
    low = 0.15 * np.sin(2 * np.pi * 220.0 * t)
    base[:, 0] += low
    base[:, 1] += low
    art = artifacts.make("phasiness", n, sr, host=base).astype(np.float64)
    return base, art, base + art


def _band(x, lo, hi, sr=SR):
    sos = ss.butter(4, [lo, hi], btype="bandpass", fs=sr, output="sos")
    return ss.sosfiltfilt(sos, np.asarray(x, dtype=np.float64), axis=0)


def _db(e):
    return 10.0 * np.log10(max(float(e), 1e-30))


def _run(x, amount=1.0, sr=SR):
    return phasiness.apply(x, sr, phasiness.plan(x, sr), amount)


def test_it_stabilizes_phase_scrambled_side_tails_and_leaves_mid_untouched():
    base, art, mix = _song_with_tails()
    y = _run(mix)
    # Mid channel must be bit-exact untouched.
    mid_in = 0.5 * (mix[:, 0] + mix[:, 1])
    mid_out = 0.5 * (y[:, 0] + y[:, 1])
    assert float(np.max(np.abs(mid_out - mid_in))) < 1e-12
    # High-band Side energy on the decaying tails (50-350 ms after each onset)
    # is reduced, while attacks stay intact.
    s_in = _band(0.5 * (mix[:, 0] - mix[:, 1]), 2500, 12000)
    s_out = _band(0.5 * (y[:, 0] - y[:, 1]), 2500, 12000)
    tail_mask = np.zeros(mix.shape[0], dtype=bool)
    L = int(0.35 * SR)
    for s0 in range(int(0.2 * SR), mix.shape[0] - L, int(0.5 * SR)):
        tail_mask[s0 + int(0.05 * SR):s0 + L] = True
    drop_db = _db(np.sum(s_in[tail_mask] ** 2)) - _db(np.sum(s_out[tail_mask] ** 2))
    assert drop_db > 0.15, drop_db
    # Clean coherent tails (without phase scrambling) are left virtually untouched.
    y_clean = _run(base)
    clean_diff = float(np.sqrt(np.mean((y_clean - base) ** 2)))
    ph_diff = float(np.sqrt(np.mean((y - mix) ** 2)))
    assert ph_diff > 10.0 * clean_diff, (ph_diff, clean_diff)


def test_amount_is_monotonic():
    _, _, mix = _song_with_tails()
    e = [_db(np.sum((mix - _run(mix, a)) ** 2)) for a in (0.25, 0.5, 1.0)]
    assert e[0] < e[1] < e[2]


def test_nothing_below_band_moves():
    _, _, mix = _song_with_tails()
    y = _run(mix)
    lo_x, lo_y = _band(mix, 60, 1500), _band(y, 60, 1500)
    assert _db(np.sum((lo_y - lo_x) ** 2)) - _db(np.sum(lo_x ** 2)) < -40.0


def test_nothing_comes_before_a_hit():
    """A phase-scrambled hit after silence: pre-echo > 20 ms before it <= -60 dB."""
    x = np.zeros((2 * SR, 2))
    t0 = SR
    L = int(0.15 * SR)
    rng = np.random.default_rng(7)
    hit = _band(rng.standard_normal((L, 2)), 3000, 11000) * np.exp(
        -np.linspace(0.0, 4.0, L))[:, None]
    hit = 0.5 * hit / np.max(np.abs(hit))
    x[t0:t0 + L] = hit
    y = _run(x)
    early = float(np.abs(y[:t0 - int(0.020 * SR)]).max())
    assert 20.0 * np.log10(max(early, 1e-12) / 0.5) <= -60.0


@pytest.mark.parametrize("sr", [48000, 44100])
def test_preview_matches_export_on_a_window(sr):
    _, _, mix = _song_with_tails(4.0, sr)
    mix32 = mix.astype(np.float32)
    src = Source.from_array(mix32, sr)
    s = Settings(fixes={"phasiness": 1.0}, auto=False, mastering=False, preserve_volume=False)
    full = render(src, s).audio
    assert float(np.abs(full - mix32).max()) > 1e-4
    for w in ((0.0, 1.5), (1.337, 3.211), (2.5, 4.0)):
        part = render(src, s, window=w).audio
        a = int(round(w[0] * sr))
        ref = full[a:a + part.shape[0]]
        res = 10.0 * np.log10(np.sum((part - ref) ** 2.0) / np.sum(ref ** 2.0) + 1e-30)
        assert res < -60.0, (w, res)


def test_mono_and_bypass_are_bit_exact():
    _, _, mix = _song_with_tails(2.0)
    mono2d = mix[:, :1]
    mono1d = mix[:, 0]
    assert phasiness.apply(mono2d, SR, phasiness.plan(mono2d, SR), 1.0) is mono2d
    assert phasiness.apply(mono1d, SR, phasiness.plan(mono1d, SR), 1.0) is mono1d
    assert phasiness.apply(mix, SR, phasiness.plan(mix, SR), 0.0) is mix


def test_render_reports_it():
    _, _, mix = _song_with_tails(3.0)
    src = Source.from_array(mix.astype(np.float32), SR)
    r = render(src, Settings(fixes={"phasiness": 0.5}, auto=False, mastering=False,
                             preserve_volume=False))
    rep = r.report["fixes"]["phasiness"]
    assert rep["enabled"] and rep["tool"] == "phase_stabilizer"
    assert rep["amount"] == 0.5 and rep["max_cut_db"] == round(phasiness.MAX_CUT_DB * 0.5, 1)
