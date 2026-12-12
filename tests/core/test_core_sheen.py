"""The dynamic spectral de-resonator (shimmer/core/repair/sheen.py), the
Shimmer card's fast default fix.

Enforces docs/GOALS.md ("Never damage the music"):
  - removes metallic_sheen resonances in 2-10 kHz
  - monotonic in Amount
  - nothing below band moves (< -40 dB)
  - pre-echo <= -60 dB more than 20 ms before a hit
  - preview window matches full export (< -60 dB) at 48 kHz and 44.1 kHz
  - mono works; bypass (Amount 0) is bit-exact (is x)
  - default sheen mode is fast (no slow prepare job), while flicker/both are slow
"""
import numpy as np
import pytest
from scipy import signal as ss

from shimmer import artifacts
from shimmer.core import Settings, Source, plans_pending, render
from shimmer.core.repair import hash_remover, sheen

SR = 48000


def _song(seconds=6.0, sr=SR, seed=1):
    """A small mix: centred chord, wide pad, and bright hi-hats."""
    rng = np.random.default_rng(seed)
    n = int(seconds * sr)
    t = np.arange(n) / sr
    chord = sum((0.5 / h) * np.sin(2 * np.pi * f * h * t)
                for f in (196.0, 247.0, 294.0) for h in range(1, 20) if f * h < 6000.0)
    chord = 0.2 * chord / np.max(np.abs(chord))
    pad = ss.sosfilt(ss.butter(2, [200.0, 3000.0], btype="bandpass", fs=sr, output="sos"),
                     rng.standard_normal((n, 2)), axis=0)
    hat = np.zeros((n, 2))
    L = int(0.04 * sr)
    for s0 in range(int(0.1 * sr), n - L, int(0.25 * sr)):
        hit = rng.standard_normal(L) * np.exp(-np.linspace(0.0, 8.0, L))
        hat[s0:s0 + L] += hit[:, None]
    hat = 0.08 * ss.sosfilt(ss.butter(4, 7000.0, btype="highpass", fs=sr, output="sos"),
                            hat, axis=0)
    y = chord[:, None] + 0.03 * pad + hat
    r = int(0.02 * sr)
    y[:r] *= np.linspace(0.0, 1.0, r)[:, None]
    y[-r:] *= np.linspace(1.0, 0.0, r)[:, None]
    return y


def _band(x, lo, hi, sr=SR):
    sos = ss.butter(4, [lo, hi], btype="bandpass", fs=sr, output="sos")
    return ss.sosfiltfilt(sos, np.asarray(x, dtype=np.float64), axis=0)


def _db(e):
    return 10.0 * np.log10(max(float(e), 1e-30))


def _run(x, amount=1.0, sr=SR, mode="sheen"):
    return sheen.apply(x, sr, sheen.plan(x, sr, mode=mode), amount)


def test_it_removes_metallic_sheen():
    x = _song()
    art = artifacts.make("metallic_sheen", x.shape[0], SR, host=x).astype(np.float64)
    art *= 0.12 / max(float(np.max(np.abs(art))), 1e-9)
    y, y0 = _run(x + art), _run(x)
    before = _db(np.sum(_band(art, 2000, 10000) ** 2))
    after = _db(np.sum(_band(y - y0, 2000, 10000) ** 2))
    assert before - after > 0.6, (before, after)


def test_it_damps_sustained_glassy_high_band_sheen_shelf():
    """Broad, spectrally flat 7-12 kHz metallic sheen shelf sitting above the
    2-4 kHz midrange gets pulled down smoothly while low bands stay untouched."""
    rng = np.random.default_rng(19)
    x = _song(seconds=4.0, sr=SR, seed=9)
    wash = _band(rng.standard_normal(x.shape), 7000, 11800)
    wash *= 0.12 / max(float(np.max(np.abs(wash))), 1e-9)
    mix = x + wash
    y = _run(mix, amount=1.0)
    e_before = _db(np.sum(_band(mix, 7000, 12000) ** 2))
    e_after = _db(np.sum(_band(y, 7000, 12000) ** 2))
    assert e_before - e_after > 1.2, (e_before, e_after)
    lo_x, lo_y = _band(mix, 60, 1200), _band(y, 60, 1200)
    assert _db(np.sum((lo_y - lo_x) ** 2)) - _db(np.sum(lo_x ** 2)) < -40.0


def test_amount_is_monotonic():
    x = _song()
    art = artifacts.make("metallic_sheen", x.shape[0], SR, host=x).astype(np.float64)
    mix = x + 0.06 * art
    e = [_db(np.sum((mix - _run(mix, a)) ** 2)) for a in (0.25, 0.5, 1.0)]
    assert e[0] < e[1] < e[2]


def test_nothing_below_band_moves():
    x = _song()
    art = artifacts.make("metallic_sheen", x.shape[0], SR, host=x).astype(np.float64)
    mix = x + 0.06 * art
    y = _run(mix)
    lo_x, lo_y = _band(mix, 60, 1200), _band(y, 60, 1200)
    assert _db(np.sum((lo_y - lo_x) ** 2)) - _db(np.sum(lo_x ** 2)) < -40.0


def test_nothing_comes_before_a_hit():
    """A bright resonant hit after silence: pre-echo > 20 ms before it <= -60 dB."""
    x = np.zeros((2 * SR, 2))
    t0 = SR
    L = int(0.08 * SR)
    t = np.arange(L) / SR
    hit = _band(np.random.default_rng(3).standard_normal((L, 2)), 2000, 10000) * np.exp(
        -np.linspace(0.0, 5.0, L))[:, None]
    ring = 0.4 * np.sin(2 * np.pi * 4500.0 * t) * np.exp(-np.linspace(0.0, 3.0, L))
    hit[:, 0] += ring
    hit[:, 1] -= 0.8 * ring
    x[t0:t0 + L] = 0.5 * hit / np.max(np.abs(hit))
    y = _run(x)
    assert float(np.abs(y - x).max()) > 1e-4
    early = float(np.abs(y[:t0 - int(0.020 * SR)]).max())
    assert 20.0 * np.log10(max(early, 1e-12) / 0.5) <= -60.0


@pytest.mark.parametrize("sr", [48000, 44100])
def test_preview_matches_export_on_a_window(sr):
    x = _song(4.0, sr)
    art = artifacts.make("metallic_sheen", x.shape[0], sr, host=x).astype(np.float64)
    mix = (x + 0.06 * art).astype(np.float32)
    src = Source.from_array(mix, sr)
    s = Settings(fixes={"sheen": 1.0}, auto=False, mastering=False, preserve_volume=False)
    full = render(src, s).audio
    assert float(np.abs(full - mix).max()) > 1e-3
    for w in ((0.0, 1.5), (1.337, 3.211), (2.5, 4.0)):
        part = render(src, s, window=w).audio
        a = int(round(w[0] * sr))
        ref = full[a:a + part.shape[0]]
        res = 10.0 * np.log10(np.sum((part - ref) ** 2.0) / np.sum(ref ** 2.0) + 1e-30)
        assert res < -60.0, (w, res)


def test_mono_works():
    x = _song(3.0)
    art = artifacts.make("metallic_sheen", x.shape[0], SR, host=x).astype(np.float64)
    mono = (x[:, :1] + 0.06 * art[:, :1])
    y = _run(mono)
    assert y.shape == mono.shape and float(np.abs(y - mono).max()) > 1e-4
    y1 = _run(mono[:, 0])
    assert y1.shape == (mono.shape[0],) and np.allclose(y1, y[:, 0])


def test_bypass_is_bit_exact():
    x = _song(2.0)
    assert sheen.apply(x, SR, sheen.plan(x, SR), 0.0) is x


def test_default_sheen_mode_is_fast_and_reported():
    x = _song(3.0).astype(np.float32)
    src = Source.from_array(x, SR)
    s_sheen = Settings(fixes={"sheen": 0.5}, auto=False, mastering=False, preserve_volume=False)
    assert plans_pending(src, s_sheen) == []
    r = render(src, s_sheen)
    rep = r.report["fixes"]["sheen"]
    assert rep["enabled"] and rep["tool"] == "sheen" and rep["mode"] == "sheen"
    assert rep["amount"] == 0.5
    if hash_remover.available():
        assert plans_pending(src, Settings(fixes={"sheen": 0.5},
                                           fix_modes={"sheen": "flicker"})) == ["sheen"]
        assert plans_pending(src, Settings(fixes={"sheen": 0.5},
                                           fix_modes={"sheen": "both"})) == ["sheen"]
