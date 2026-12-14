"""Local 4-gate neural-vocoder spectral comb detector & surgical comb cleaner.

Contracts locked in here:
  1. Zero false positives on clean pink noise, 60 Hz AC mains hum, vibrato
     harmonic chords, non-stationary half-song synth tones, and 4-chord
     sawtooth progressions.
  2. Lattice-agnostic detection (200 Hz, 86.13 Hz, 75 Hz, novel 137.5 Hz)
     accurate to < 0.8 Hz.
  3. Surgical comb cleaner removes planted periodic combs cleanly while
     leaving clean audio bit-exact untouched (`out is x`) and leaving an
     already-cleaned track auto-bypassed on pass 2.
  4. Windowed preview inside render() matches full export to >= 60 dB even
     when the comb cleaner is active, and Settings.bypass() is still bit-exact.
  5. Signal Chain accurately reflects active comb cleaning vs auto-bypass.
"""
import numpy as np
import pytest
from scipy import signal

from shimmer.core.analyze.comb import analyze_comb
from shimmer.core.chain import describe_chain
from shimmer.core.render import Source, render
from shimmer.core.repair import comb as comb_repair
from shimmer.core.settings import Settings

SR = 48000


def _pink(sec: float = 16.0, seed: int = 10) -> np.ndarray:
    rng = np.random.default_rng(seed)
    x = rng.standard_normal(int(sec * SR))
    b = [0.049922035, -0.095993537, 0.050612699, -0.004408786]
    a = [1, -2.494956002, 2.017265875, -0.522189400]
    y = signal.lfilter(b, a, x)
    y = 0.1 * y / (np.max(np.abs(y)) + 1e-12)
    return np.stack([y, y * 0.94 + np.roll(y, 5) * 0.06], axis=1).astype(np.float32)


def _with_comb(base: np.ndarray, spacing_hz: float, amp: float = 0.0012,
               lo_hz: float = 1000.0, hi_hz: float = 14000.0) -> np.ndarray:
    """Plant a realistic pink-weighted periodic comb (+4 to +10 dB above local
    pink-noise floor across 1-14 kHz, matching real neural vocoder fakeprints)."""
    t = np.arange(base.shape[0]) / SR
    sig = np.zeros(base.shape[0], dtype=np.float64)
    k = 1
    while k * spacing_hz < hi_hz:
        hz = k * spacing_hz
        if hz >= lo_hz:
            # Weight by 1 / (hz / 1000) so excess tracks the pink-noise slope (~+5..9 dB)
            w = amp * (1000.0 / hz)
            sig += w * np.sin(2.0 * np.pi * hz * t + (k * 0.7))
        k += 1
    out = base.astype(np.float64).copy()
    out[:, 0] += sig
    out[:, 1] += sig * 0.85
    return out.astype(np.float32)


def test_false_positive_guards():
    base = _pink(18.0, seed=1)
    t = np.arange(base.shape[0]) / SR

    # 1. Pure pink noise
    assert not analyze_comb(base, SR).detected

    # 2. 60 Hz AC mains hum + harmonics up to 1.2 kHz
    hum = sum((0.02 / k) * np.sin(2.0 * np.pi * 60.0 * k * t) for k in range(1, 20))
    assert not analyze_comb(base + hum[:, None].astype(np.float32), SR).detected

    # 3. Vibrato harmonic sawtooth chord
    vib = 1.0 + 0.008 * np.sin(2.0 * np.pi * 5.2 * t)
    ph = 2.0 * np.pi * np.cumsum(vib) / SR
    chord = np.zeros_like(t)
    for f0 in (110.0, 164.81, 220.0, 277.18):
        for h in range(1, 30):
            if f0 * h < 12000.0:
                chord += (0.015 / h) * np.sin(f0 * h * ph)
    assert not analyze_comb(base + chord[:, None].astype(np.float32), SR).detected

    # 4. Non-stationary static 200 Hz lines only in first half
    half_s = np.zeros_like(t)
    m = t < 8.0
    for k in range(5, 40):
        half_s[m] += 0.005 * np.sin(2.0 * np.pi * 200.0 * k * t[m])
    assert not analyze_comb(base + half_s[:, None].astype(np.float32), SR).detected

    # 5. Zero-vibrato 4-chord progression
    prog = np.zeros_like(t)
    chords = [(130.81, 164.81, 196.0), (146.83, 174.61, 220.0),
              (164.81, 196.0, 246.94), (174.61, 220.0, 261.63)]
    for i in range(12):
        s0, s1 = int(i * 1.5 * SR), int((i + 1) * 1.5 * SR)
        ts = t[s0:s1]
        for f0 in chords[i % 4]:
            for h in range(1, 22):
                if f0 * h < 10000.0:
                    prog[s0:s1] += (0.01 / h) * np.sin(2.0 * np.pi * f0 * h * ts)
    assert not analyze_comb(base + prog[:, None].astype(np.float32), SR).detected


@pytest.mark.parametrize("spacing_hz", [200.0, 86.1328125, 75.0, 137.5])
def test_lattice_agnostic_comb_detection(spacing_hz):
    base = _pink(16.0, seed=2)
    combed = _with_comb(base, spacing_hz)
    r = analyze_comb(combed, SR)
    assert r.detected
    assert r.verdict in ("moderate", "strong")
    assert r.spacing_hz is not None and abs(r.spacing_hz - spacing_hz) < 0.8
    assert r.teeth_1_8k >= 6


def test_comb_cleaner_removes_planted_comb_and_auto_bypasses_clean_and_second_pass():
    base = _pink(16.0, seed=3)
    # Clean track -> bit-exact bypass
    pl_clean = comb_repair.plan(base, SR)
    assert not pl_clean.enabled
    assert comb_repair.apply(base, SR, pl_clean) is base

    # Planted 200 Hz comb -> detected, removed, and pass 2 auto-bypasses
    combed = _with_comb(base, 200.0, amp=0.0014)
    before = analyze_comb(combed, SR)
    assert before.detected and before.verdict == "strong"

    pl = comb_repair.plan(combed, SR, analysis=before)
    assert pl.enabled and pl.teeth_mid >= 20
    cleaned = comb_repair.apply(combed, SR, pl, amount=1.0)
    after = analyze_comb(cleaned, SR)
    assert not after.detected
    assert after.mid_net_db < before.mid_net_db * 0.25

    # Pass 2 auto-bypasses
    pl2 = comb_repair.plan(cleaned, SR, analysis=after)
    assert not pl2.enabled
    assert comb_repair.apply(cleaned, SR, pl2) is cleaned


def test_render_integrates_comb_pre_master_with_preview_match_and_bypass():
    base = _pink(16.0, seed=4)
    combed = _with_comb(base, 200.0, amp=0.0014)
    src = Source.from_array(combed, SR)

    # Settings.bypass() stays bit-exact even on a combed track
    byp = render(src, Settings.bypass()).audio
    assert np.array_equal(byp, combed)

    # Default comb_clean=True cleans in Stage 2 (Fixes) and reports verified before -> after
    s = Settings(auto=False, comb_clean=True, mastering=False, preserve_volume=False)
    full = render(src, s, with_removed=True)
    comb_rep = full.report["fixes"].get("comb", {})
    assert comb_rep.get("enabled") is True
    assert comb_rep.get("after_detected") is False
    assert isinstance(comb_rep.get("after_score"), float) and comb_rep["after_score"] < comb_rep["score"]
    assert full.removed is not None and float(np.max(np.abs(full.removed))) > 1e-4
    assert not analyze_comb(full.audio, SR).detected

    # Windowed live preview matches full export to >= 60 dB
    win = render(src, s, window=(5.0, 9.0)).audio
    ref = full.audio[5 * SR:9 * SR]
    snr_db = 10.0 * np.log10(np.mean(ref.astype(np.float64) ** 2)
                             / max(np.mean((win.astype(np.float64) - ref.astype(np.float64)) ** 2), 1e-30))
    assert snr_db >= 60.0

    # Disabling comb_clean bypasses bit-exact
    off = render(src, Settings(auto=False, comb_clean=False, mastering=False, preserve_volume=False))
    assert "comb" not in off.report["fixes"]
    assert np.array_equal(off.audio, combed)


def test_signal_chain_shows_comb_active_and_auto_bypassed():
    s = Settings(auto=False, comb_clean=True, mastering=True)
    # Active comb: populates Fixes row AND spectrum bar
    v_on = describe_chain(s, comb={"detected": True, "spacing_hz": 200.0, "teeth_1_8k": 24})
    fixes_on = next(st for st in v_on["stages"] if st["key"] == "fixes")
    assert fixes_on["on"] is True
    assert any(r["key"] == "comb" and r["tag"]["kind"] == "on" for r in fixes_on["fixes"])
    assert [800.0, 19500.0] in (fixes_on["band"].get("ranges") or [])

    # Clean track -> auto-bypassed
    v_off = describe_chain(s, comb={"detected": False, "spacing_hz": None, "teeth_1_8k": 0})
    fixes_off = next(st for st in v_off["stages"] if st["key"] == "fixes")
    assert fixes_off["on"] is False
    assert any(r["key"] == "comb" and r["tag"]["text"] == "Bypassed" for r in fixes_off["fixes"])

    # Detected comb with comb_clean=False -> explicitly shown as Off
    s_disabled = Settings(auto=False, comb_clean=False, mastering=True)
    v_dis = describe_chain(s_disabled, comb={"detected": True, "spacing_hz": 200.0, "teeth_1_8k": 24})
    fixes_dis = next(st for st in v_dis["stages"] if st["key"] == "fixes")
    assert fixes_dis["on"] is False
    assert any(r["key"] == "comb" and r["tag"]["text"] == "Off" for r in fixes_dis["fixes"])

    # Cleanup-aware Tone EQ guard + 1 kHz Side guard + non-default Mastering Style
    s_guarded = Settings(auto=False, fixes={"shimmer": 0.6}, master_style="warm_analog", mastering=True)
    v_g = describe_chain(s_guarded)
    tone_g = next(st for st in v_g["stages"] if st["key"] == "tone")
    master_g = next(st for st in v_g["stages"] if st["key"] == "master")
    assert "cleanup guard" in tone_g["badges"]
    assert "Warm Analog" in master_g["badges"]
    assert "side guard ≤1 kHz" in master_g["badges"]
    width_step = next(txt for title, txt in master_g["steps"] if title == "Mono bass and width")
    assert "1 kHz" in width_step


def test_generator_comment_stripping_default_and_opt_in():
    from shimmer.core import tags as tags_mod

    src = {
        "title": "Leave The World Behind",
        "artist": "The Treq",
        "comment": "made with suno; created=2026-04-08T13:09:48Z; id=1919b7f2-f663-4570-8145-b465a68ce80b\nMixed at Treq Studio",
    }
    # Default: generator line stripped, real user comment + Shimmer note preserved
    out_clean = tags_mod.build_tags(src, {"notes": True}, note="Shimmer 2.7.0: pass 1, seed #70309c4c")
    assert "suno" not in out_clean.get("comment", "").lower()
    assert "Mixed at Treq Studio" in out_clean.get("comment", "")
    assert "Shimmer 2.7.0" in out_clean.get("comment", "")

    # Opt-in keep_generator_tags=True preserves source comment line
    out_keep = tags_mod.build_tags(src, {"notes": True, "keep_generator_tags": True},
                                   note="Shimmer 2.7.0: pass 1, seed #70309c4c")
    assert "made with suno" in out_keep.get("comment", "").lower()
    assert "Mixed at Treq Studio" in out_keep.get("comment", "")
