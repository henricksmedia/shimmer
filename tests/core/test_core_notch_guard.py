"""The notch plan leaves held notes alone (shimmer/core/repair/notch.py).

On "Alive Again" the scan found A7 (3514 Hz) and the plan cut it by 15.8 dB
(docs/CHAIN-AUDIT.md section 3). The generator's own lines sit on a 200 Hz
grid (14.2, 16.0, 17.6 and 19.2 kHz on five songs), and they must still be
cut.
"""
from shimmer.core.repair import notch

SR = 48000


def _line(hz, excess=7.4, duty=0.58):
    return {"hz": hz, "excess_db": excess, "excess_hi_db": excess + 2.0, "duty": duty}


def test_a_held_note_is_left_alone():
    assert notch.looks_like_a_note(3513.9)                 # A7, 3 cents flat
    assert notch.plan_from_lines([_line(3513.9)], SR).notches == []


def test_the_generators_grid_lines_are_still_cut():
    lines = [_line(hz) for hz in (14200.5, 15999.3, 17600.5, 19199.5, 4000.0)]
    kept = sorted(round(n.hz) for n in notch.plan_from_lines(lines, SR).notches)
    assert kept == [4000, 14200, 15999, 17600, 19200]


def test_an_off_grid_line_between_notes_is_still_cut():
    # 3650 Hz: 63 cents above A7 and 37 under A#7, and off the grid.
    assert not notch.looks_like_a_note(3650.0)
    assert [round(n.hz) for n in notch.plan_from_lines([_line(3650.0)], SR).notches] == [3650]


def test_grid_carrier_detector_catches_high_pitch_whistles_and_ignores_clean_music():
    import numpy as np
    from scipy import signal as ss
    from shimmer.core.analyze.tones import scan_fixed_lines

    rng = np.random.default_rng(123)
    n = SR * 24
    t = np.arange(n, dtype=np.float64) / SR
    # Clean musical stimulus: A440 chord + rhythmic 7-15 kHz broadband hi-hats
    white = rng.normal(0.0, 0.04, (n, 2))
    sos_hh = ss.butter(4, [7000.0, 15000.0], btype="bandpass", fs=SR, output="sos")
    hh = ss.sosfilt(sos_hh, white, axis=0) * (0.5 + 0.5 * np.sin(2.0 * np.pi * 4.0 * t))[:, None]
    chord = sum(0.04 * np.sin(2.0 * np.pi * f0 * t) for f0 in (440.0, 880.0, 1318.5, 1760.0, 3520.0))
    clean = (chord[:, None] + hh + 0.005 * white).astype(np.float32)

    # Clean music must produce ZERO false-positive notches
    assert notch.plan_from_lines(scan_fixed_lines(clean, SR), SR).notches == []

    # Inject a steady 14,200 Hz carrier AND a section-only 16,800 Hz carrier (active for 12 s)
    env_168 = np.where((t >= 4.0) & (t <= 16.0), 1.0, 0.0)
    whistle = (
        0.008 * np.sin(2.0 * np.pi * 14200.0 * t)
        + 0.0025 * env_168 * np.sin(2.0 * np.pi * 16800.0 * t)
    ).astype(np.float32)
    dirty = clean + whistle[:, None]

    pl = notch.plan_from_lines(scan_fixed_lines(dirty, SR), SR)
    found_hz = [round(n.hz) for n in pl.notches]
    assert any(abs(h - 14200) <= 10 for h in found_hz), f"Missed 14.2 kHz carrier: {found_hz}"
    assert any(abs(h - 16800) <= 10 for h in found_hz), f"Missed 16.8 kHz carrier: {found_hz}"
    for n_item in pl.notches:
        if n_item.kind == "grid":
            assert n_item.bw_hz == notch.GRID_NOTCH_BW_HZ

    # Notching removes the carriers cleanly without leaving them detectable
    cleaned, _ = notch.apply_static_repair(dirty, SR, pl)
    after = notch.plan_from_lines(scan_fixed_lines(cleaned, SR), SR)
    assert after.notches == []
