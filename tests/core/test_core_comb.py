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
    assert [800.0, 20200.0] in (fixes_on["band"].get("ranges") or [])
    tone_on = next(st for st in v_on["stages"] if st["key"] == "tone")
    assert "mid-only air >4 kHz" in tone_on["badges"]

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


def test_comb_repair_removes_modulated_grid_whistles_and_clock_subgrid_spikes():
    """On a verified vocoder-comb track, modulated primary-grid whistles (e.g.
    14.2 kHz with +/- 5 Hz sidebands) and verified 50/25 Hz clock spikes are
    also caught, removed, and individually isolatable — while clean audio with
    isolated tones still auto-bypasses bit-exact."""
    base = _pink(16.0, seed=7)
    t = np.arange(base.shape[0]) / SR

    # Clean track with an isolated 14.2 kHz modulated tone + 3 isolated spikes
    # (NO periodic 1-8 kHz comb) must STILL auto-bypass bit-exact!
    mod_142 = (0.0018 * (1.0 + 0.7 * np.cos(2.0 * np.pi * 5.0 * t))
               * np.sin(2.0 * np.pi * 14200.0 * t))
    clean_plus = base.astype(np.float64).copy()
    clean_plus[:, 0] += mod_142
    clean_plus[:, 1] += mod_142
    clean_plus = clean_plus.astype(np.float32)
    assert not analyze_comb(clean_plus, SR).detected
    pl_bypass = comb_repair.plan(clean_plus, SR)
    assert not pl_bypass.enabled
    assert comb_repair.apply(clean_plus, SR, pl_bypass) is clean_plus

    # Verified 200 Hz comb track + modulated 14.2 kHz whistle + 50 Hz clock spikes
    combed = _with_comb(base, 200.0, amp=0.0014).astype(np.float64)
    combed[:, 0] += mod_142
    combed[:, 1] += mod_142
    for clk_hz in (6450.0, 7350.0, 8250.0, 12950.0):
        sig = 0.0007 * np.sin(2.0 * np.pi * clk_hz * t)
        combed[:, 0] += sig
        combed[:, 1] -= sig  # Side-channel clock spikes
    combed = combed.astype(np.float32)

    before = analyze_comb(combed, SR)
    assert before.detected
    mid_hz = [round(tooth.hz) for tooth in before.mid_teeth]
    side_hz = [round(tooth.hz) for tooth in before.side_teeth]
    assert any(abs(h - 14200) <= 5 for h in mid_hz), f"Missed modulated 14.2 kHz: {mid_hz}"
    for clk_hz in (6450, 7350, 8250, 12950):
        assert any(abs(h - clk_hz) <= 5 for h in side_hz), f"Missed clock spike {clk_hz}: {side_hz}"

    sigs = before.audible_signals()
    assert len(sigs) >= 2
    assert any(abs(s["hz"] - 14200.0) <= 5.0 for s in sigs)

    pl = comb_repair.plan(combed, SR, analysis=before)
    cleaned = comb_repair.apply(combed, SR, pl, amount=1.0)
    assert not analyze_comb(cleaned, SR).detected

    # Isolating 14.2 kHz from `removed` keeps 14.2 kHz and rejects 6450 Hz by >= 25 dB
    removed = (combed.astype(np.float64) - cleaned.astype(np.float64)).astype(np.float32)
    iso_142 = comb_repair.isolate_removed_signal(removed, SR, 14200.0, half_bw_hz=24.0, channel="Mid")
    assert iso_142.shape == removed.shape
    freqs = np.fft.rfftfreq(iso_142.shape[0], 1.0 / SR)
    spec = np.abs(np.fft.rfft(iso_142.mean(axis=1)))
    p_142 = float(np.max(spec[(freqs >= 14170) & (freqs <= 14230)]))
    p_6450 = float(np.max(spec[(freqs >= 6430) & (freqs <= 6470)])) + 1e-12
    assert 20.0 * np.log10(p_142 / p_6450) >= 25.0


def test_render_deduplicates_shared_notch_and_comb_frequencies():
    """When both Fixed tones (notch) and AI Vocoder Shield (comb_clean) are active,
    shared grid frequencies are handled once (no double-cut spectral hole)."""
    base = _pink(16.0, seed=11)
    combed = _with_comb(base, 200.0, amp=0.0014).astype(np.float64)
    t = np.arange(base.shape[0]) / SR
    # Plant a strong 14,200 Hz whistle that both Fixed tones and comb_clean detect
    w = 0.003 * np.sin(2.0 * np.pi * 14200.0 * t)
    combed[:, 0] += w
    combed[:, 1] += w
    combed = combed.astype(np.float32)

    src = Source.from_array(combed, SR)
    s_comb_only = Settings(auto=False, comb_clean=True, mastering=False, preserve_volume=False)
    s_both = Settings(auto=True, comb_clean=True, mastering=False, preserve_volume=False)
    y_comb = render(src, s_comb_only).audio
    y_both = render(src, s_both).audio

    # Energy around 14,200 Hz must not be over-cut deeper than comb-only (+/- 1.5 dB)
    freqs = np.fft.rfftfreq(y_comb.shape[0], 1.0 / SR)
    band = (freqs >= 14190.0) & (freqs <= 14210.0)
    e_comb = float(np.mean(np.abs(np.fft.rfft(y_comb.mean(axis=1)))[band] ** 2)) + 1e-20
    e_both = float(np.mean(np.abs(np.fft.rfft(y_both.mean(axis=1)))[band] ** 2)) + 1e-20
    diff_db = 10.0 * np.log10(e_both / e_comb)
    assert abs(diff_db) <= 1.5, f"Double-cut detected at 14.2 kHz: {diff_db:+.2f} dB"


def test_comb_repair_removes_offgrid_whistles_and_preserves_musical_notes():
    """On a verified vocoder-comb track, stationary off-grid whistles (both
    stereo-locked razor spikes like 4253.4 Hz / 5346.7 Hz and ultra-high
    off-tune carriers like 15279 Hz) are removed, while on-tune musical notes
    (e.g. A7 = 3520 Hz) are untouched, and clean tracks still bypass bit-exact."""
    base = _pink(16.0, seed=19)
    t = np.arange(base.shape[0]) / SR

    # Off-grid whistles (+28c at 4253.4 Hz, +24c at 5346.7 Hz, +41c at 15279 Hz)
    # plus a real musical note A7 (3520.0 Hz, slight vibrato -> ~18 Hz wide)
    w_4253 = 0.0022 * np.sin(2.0 * np.pi * 4253.4 * t)
    w_5347 = 0.0016 * np.sin(2.0 * np.pi * 5346.7 * t)
    w_15279 = (0.0014 * (1.0 + 0.6 * np.cos(2.0 * np.pi * 6.0 * t))
               * np.sin(2.0 * np.pi * 15279.0 * t))
    note_a7 = 0.0040 * np.sin(2.0 * np.pi * 3520.0 * t + 1.8 * np.sin(2.0 * np.pi * 5.0 * t))

    # Clean track (NO periodic comb) + those exact tones -> MUST bypass bit-exact!
    clean_plus = base.astype(np.float64).copy()
    clean_plus[:, 0] += w_4253 + w_5347 + w_15279 + note_a7
    clean_plus[:, 1] += 0.3 * w_4253 + 0.3 * w_5347 + w_15279 + note_a7
    clean_plus = clean_plus.astype(np.float32)
    assert not analyze_comb(clean_plus, SR).detected
    pl_clean = comb_repair.plan(clean_plus, SR)
    assert not pl_clean.enabled
    assert comb_repair.apply(clean_plus, SR, pl_clean) is clean_plus

    # Verified 200 Hz comb track + off-grid whistles + musical A7 note
    combed = _with_comb(base, 200.0, amp=0.0014).astype(np.float64)
    combed[:, 0] += w_4253 + w_5347 + w_15279 + note_a7
    combed[:, 1] += 0.3 * w_4253 + 0.3 * w_5347 + w_15279 + note_a7
    combed = combed.astype(np.float32)

    before = analyze_comb(combed, SR)
    assert before.detected
    mid_whistles = [round(tooth.hz) for tooth in before.mid_teeth if tooth.tooth_kind == "whistle"]
    side_whistles = [round(tooth.hz) for tooth in before.side_teeth if tooth.tooth_kind == "whistle"]
    assert any(abs(h - 4253) <= 4 for h in mid_whistles), f"Missed Mid 4253 Hz: {mid_whistles}"
    assert any(abs(h - 4253) <= 4 for h in side_whistles), f"Missed Side 4253 Hz: {side_whistles}"
    assert any(abs(h - 5347) <= 4 for h in mid_whistles), f"Missed Mid 5347 Hz: {mid_whistles}"
    assert any(abs(h - 15279) <= 10 for h in mid_whistles), f"Missed Mid 15279 Hz: {mid_whistles}"
    # Musical A7 (3520 Hz) must NEVER be flagged as a whistle
    assert all(abs(tooth.hz - 3520.0) > 15.0 for tooth in before.mid_teeth)

    pl = comb_repair.plan(combed, SR, analysis=before)
    cleaned = comb_repair.apply(combed, SR, pl, amount=1.0)
    assert not analyze_comb(cleaned, SR).detected

    freqs = np.fft.rfftfreq(combed.shape[0], 1.0 / SR)
    S_b = np.abs(np.fft.rfft(combed.mean(axis=1))) ** 2
    S_a = np.abs(np.fft.rfft(cleaned.mean(axis=1))) ** 2

    def _band_delta_db(hz: float, bw: float) -> float:
        m = (freqs >= hz - bw) & (freqs <= hz + bw)
        return float(10.0 * np.log10((np.sum(S_a[m]) + 1e-20) / (np.sum(S_b[m]) + 1e-20)))

    assert _band_delta_db(4253.4, 6.0) <= -8.0
    assert _band_delta_db(5346.7, 6.0) <= -6.0
    assert _band_delta_db(15279.0, 14.0) <= -6.0
    assert abs(_band_delta_db(3520.0, 20.0)) <= 0.35, "Musical A7 note was altered!"


def test_ai_shield_enables_mid_only_side_treble_guard():
    """When AI Fingerprint Shield cleans a verified AI track, Tone EQ boosts
    above 4 kHz stay in Mid only (Side <= 0 dB), preview matches full render,
    and clean human tracks are completely unaffected."""
    from shimmer.core.master import tone as tone_mod

    # 1. Unit check on side_no_boost_bands
    assert tone_mod.side_no_boost_bands({}, ai_shield_active=False) == ()
    assert (4000.0, 20000.0) in tone_mod.side_no_boost_bands({}, ai_shield_active=True)

    # 2. Stereo pink noise + high-frequency Side energy: apply bright curve with vs without guard
    rng = np.random.default_rng(77)
    n = int(6.0 * SR)
    mid = rng.standard_normal(n).astype(np.float64) * 0.05
    side = rng.standard_normal(n).astype(np.float64) * 0.04
    stereo = np.column_stack([mid + side, mid - side]).astype(np.float32)
    bright_curve = [0.0 if f < 3000.0 else 3.0 for f in tone_mod.REF_FREQS]

    y_unguarded = tone_mod.apply_tone_curve(stereo, SR, bright_curve)
    y_guarded = tone_mod.apply_tone_curve(
        stereo, SR, bright_curve,
        side_guard_bands=tone_mod.side_no_boost_bands({}, ai_shield_active=True),
    )

    freqs = np.fft.rfftfreq(n, 1.0 / SR)
    hi = (freqs >= 5000.0) & (freqs <= 14000.0)

    def _ms_hi_db(arr):
        m = 0.5 * (arr[:, 0] + arr[:, 1])
        s = 0.5 * (arr[:, 0] - arr[:, 1])
        em = float(np.mean(np.abs(np.fft.rfft(m))[hi] ** 2)) + 1e-20
        es = float(np.mean(np.abs(np.fft.rfft(s))[hi] ** 2)) + 1e-20
        return 10.0 * np.log10(em), 10.0 * np.log10(es)

    m0, s0 = _ms_hi_db(stereo)
    mu, su = _ms_hi_db(y_unguarded)
    mg, sg = _ms_hi_db(y_guarded)

    # Mid STILL gets the full ~+3 dB bright boost; Side stays <= +0.1 dB with guard
    assert (mg - m0) >= 2.2, f"Mid boost was lost: {mg - m0:+.2f} dB"
    assert abs(mg - mu) <= 0.15
    assert (su - s0) >= 2.2
    assert (sg - s0) <= 0.15, f"Side > 4 kHz was still boosted: {sg - s0:+.2f} dB"

    # 3. Clean track in full render(): comb_clean=True vs False is bit-exact identical
    clean = _pink(12.0, seed=42)
    src_clean = Source.from_array(clean, SR)
    r_on = render(src_clean, Settings(auto=False, comb_clean=True, mastering=True, tilt="bright"))
    r_off = render(src_clean, Settings(auto=False, comb_clean=False, mastering=True, tilt="bright"))
    assert np.max(np.abs(r_on.audio - r_off.audio)) == 0.0

    # 4. Combed track in render(): preview window matches full render (> 55 dB)
    combed = _with_comb(_pink(14.0, seed=43), 200.0, amp=0.0014)
    src_comb = Source.from_array(combed, SR)
    s_bright = Settings(auto=False, comb_clean=True, mastering=True, tilt="bright")
    r_full = render(src_comb, s_bright)
    r_win = render(src_comb, s_bright, window=(4.0, 9.0))
    sl = r_full.audio[int(4.0 * SR):int(9.0 * SR)]
    diff_rms = float(np.sqrt(np.mean((sl - r_win.audio) ** 2))) + 1e-12
    sig_rms = float(np.sqrt(np.mean(sl ** 2))) + 1e-12
    match_db = 20.0 * np.log10(sig_rms / diff_rms)
    assert match_db >= 55.0, f"Preview vs export mismatch with Mid-Only Air Guard: {match_db:.1f} dB"


def test_comb_repair_mirrors_sibling_channel_and_quiet_grid_teeth():
    """On a verified AI comb track, a grid tooth caught in Mid must also be cut
    in Side when Side carries intro/section bleed at that frequency (without
    double-cutting or affecting clean tracks)."""
    rng = np.random.default_rng(91)
    n = int(16.0 * SR)
    t = np.arange(n, dtype=np.float64) / SR
    # Quiet 4 s intro (0.18x) followed by loud 12 s chorus (1.0x)
    env = np.where(t < 4.0, 0.18, 1.0)
    mid_base = _pink(16.0, seed=92)[:, 0].astype(np.float64) * env
    side_base = _pink(16.0, seed=93)[:, 0].astype(np.float64) * env * 0.65

    # Standard 200 Hz comb in Mid
    for k in range(5, 45):
        f_hz = k * 200.0
        mid_base += 0.0016 * np.sin(2.0 * np.pi * f_hz * t + rng.uniform(0, 2 * np.pi))

    # Plant 14,200 Hz strong in Mid whole-song, and ONLY in the quiet 4 s intro in Side
    mid_base += 0.0022 * np.sin(2.0 * np.pi * 14200.0 * t)
    side_base += np.where(t < 4.0, 0.0012 * np.sin(2.0 * np.pi * 14200.0 * t + 0.5), 0.0)

    stereo = np.column_stack([mid_base + side_base, mid_base - side_base]).astype(np.float32)
    before = analyze_comb(stereo, SR)
    assert before.detected

    pl = comb_repair.plan(stereo, SR, analysis=before)
    cleaned = comb_repair.apply(stereo, SR, pl, amount=1.0)

    # Measure Side channel 14,200 Hz energy inside the quiet 4 s intro
    n_intro = int(4.0 * SR)
    side_b = 0.5 * (stereo[:n_intro, 0] - stereo[:n_intro, 1])
    side_a = 0.5 * (cleaned[:n_intro, 0] - cleaned[:n_intro, 1])
    freqs = np.fft.rfftfreq(n_intro, 1.0 / SR)
    band = (freqs >= 14192.0) & (freqs <= 14208.0)
    eb = float(np.sum(np.abs(np.fft.rfft(side_b))[band] ** 2)) + 1e-20
    ea = float(np.sum(np.abs(np.fft.rfft(side_a))[band] ** 2)) + 1e-20
    drop_db = 10.0 * np.log10(ea / eb)
    assert drop_db <= -5.0, f"Intro Side 14.2 kHz bleed was not mirrored/cut: {drop_db:+.2f} dB"


def test_comb_repair_cut_only_and_notch_floor_never_weaker_than_shield_off():
    """AI Fingerprint Shield FIR must be strictly cut-only (no flanking boosts)
    and yielding a shared Fixed-tones notch to Shield must never leave a
    shallower cut than Shield OFF in either Mid or Side."""
    rng = np.random.default_rng(104)
    n = int(16.0 * SR)
    t = np.arange(n, dtype=np.float64) / SR
    base = _pink(16.0, seed=105).astype(np.float64)
    # 200 Hz comb in Mid
    for k in range(5, 45):
        f_hz = k * 200.0
        base[:, 0] += 0.0014 * np.sin(2.0 * np.pi * f_hz * t + rng.uniform(0, 2 * np.pi))
        base[:, 1] += 0.0014 * np.sin(2.0 * np.pi * f_hz * t + rng.uniform(0, 2 * np.pi))
    # Strong 14,200 Hz whistle in Mid + moderate stereo imbalance (Side)
    base[:, 0] += 0.0032 * np.sin(2.0 * np.pi * 14200.0 * t)
    base[:, 1] += 0.0018 * np.sin(2.0 * np.pi * 14200.0 * t + 0.3)
    combed = base.astype(np.float32)

    src = Source.from_array(combed, SR)
    s_off = Settings(auto=True, comb_clean=False, mastering=False, preserve_volume=False)
    s_on = Settings(auto=True, comb_clean=True, mastering=False, preserve_volume=False)
    y_off = render(src, s_off).audio
    y_on = render(src, s_on).audio

    # 1. FIR kernels must be strictly cut-only (<= +0.4 dB anywhere across spectrum)
    pl = comb_repair.plan(combed, SR)
    assert pl.enabled and pl.h_mid is not None and pl.h_side is not None
    for h in (pl.h_mid, pl.h_side):
        H_db = 20.0 * np.log10(np.maximum(np.abs(np.fft.rfft(h, n=65536)), 1e-6))
        assert float(np.max(H_db)) <= 0.45, f"Unexpected FIR boost: {float(np.max(H_db)):+.2f} dB"

    # 2. Shield ON must not be louder than Shield OFF at 14,200 Hz in Mid OR Side
    freqs = np.fft.rfftfreq(n, 1.0 / SR)
    core = (freqs >= 14196.0) & (freqs <= 14204.0)
    for ch_name, fn in (
        ("Mid", lambda a: 0.5 * (a[:, 0] + a[:, 1])),
        ("Side", lambda a: 0.5 * (a[:, 0] - a[:, 1])),
    ):
        e_off = float(np.sum(np.abs(np.fft.rfft(fn(y_off)))[core] ** 2)) + 1e-20
        e_on = float(np.sum(np.abs(np.fft.rfft(fn(y_on)))[core] ** 2)) + 1e-20
        delta_db = 10.0 * np.log10(e_on / e_off)
        assert delta_db <= 1.0, (
            f"Shield ON left {ch_name} 14.2 kHz louder than Shield OFF: {delta_db:+.2f} dB"
        )


def test_audible_signals_prioritizes_human_audible_over_ultrasonic():
    """Spectrogram / UI AI Signals must surface human-audible tones (<= 14.5 kHz)
    before ultrasonic carriers (> 16.5 kHz) even when ultrasonics have higher raw excess."""
    from shimmer.core.analyze.comb import CombAnalysis, CombTooth

    def _tooth(hz: float, ex: float) -> CombTooth:
        return CombTooth(
            hz=hz, grid_hz=hz, excess_db=ex, fwhm_hz=4.0,
            first_half_db=ex, second_half_db=ex, is_subgrid=False, tooth_kind="primary",
        )

    ca = CombAnalysis(
        detected=True, verdict="strong", spacing_hz=200.0, subgrid_hz=None, score=80.0,
        mid_net_db=3.0, side_net_db=2.0, mid_grid_mean_db=3.5, mid_off_mean_db=0.5,
        mid_max_db=14.0, teeth_1_8k=12, teeth_3_8k=10, teeth_1_8k_total=35,
        hit_frac_1_8k=0.35, hit_frac_8_20k=0.40, hull_ac_1x=0.3, hull_ac_2x=0.25, hull_ac_3x=0.2,
        mid_teeth=(
            _tooth(19800.0, 14.0),
            _tooth(19200.0, 13.0),
            _tooth(18000.0, 12.0),
            _tooth(16000.0, 11.0),
            _tooth(14200.0, 9.0),
            _tooth(8000.0, 6.5),
            _tooth(4600.0, 5.0),
        ),
        side_teeth=(),
    )
    sigs = ca.audible_signals(max_signals=7)
    hzs = [s["hz"] for s in sigs]
    # All <= 14.5 kHz tones appear first (sorted by excess), then 16.0 kHz, then > 16.5 kHz
    assert hzs[:3] == [14200.0, 8000.0, 4600.0], f"Expected audible tones first, got {hzs}"
    assert hzs[3] == 16000.0
    assert hzs[4:] == [19800.0, 19200.0, 18000.0]
