"""Smart Loudness Advisor tests: loudest-chorus timestamp, root-cause diagnosis,
and verified sweet-spot LUFS solver inside render()."""
import numpy as np

from shimmer.core.audio import meters
from shimmer.core.render import Source, render
from shimmer.core.settings import Settings

SR = 48000


def _dynamic_song(sec: float = 16.0, chorus_start: float = 9.0, chorus_len: float = 4.0) -> np.ndarray:
    """Synthetic song with a quiet verse, loud punchy chorus starting at `chorus_start`,
    and sharp snare/kick transients so pushing too hot triggers limiter GR."""
    rng = np.random.default_rng(42)
    n = int(sec * SR)
    t = np.arange(n, dtype=np.float64) / SR
    # Musical mid-range tone + gentle noise bed
    bed = (
        0.05 * np.sin(2.0 * np.pi * 220.0 * t)
        + 0.03 * np.sin(2.0 * np.pi * 440.0 * t)
        + 0.02 * np.sin(2.0 * np.pi * 880.0 * t)
        + 0.015 * rng.standard_normal(n)
    )
    # Loud chorus envelope (+6 dB) with realistic punchy drum transients every 0.5 s
    env = np.where((t >= chorus_start) & (t < chorus_start + chorus_len), 2.0, 1.0)
    sig = bed * env
    for beat_t in np.arange(0.5, sec - 0.2, 0.5):
        i0 = int(beat_t * SR)
        dur = min(int(0.06 * SR), n - i0)
        tt = np.arange(dur) / SR
        hit = 0.14 * np.exp(-tt / 0.015) * np.sin(2.0 * np.pi * 120.0 * tt)
        if chorus_start <= beat_t < chorus_start + chorus_len:
            hit *= 1.4
        sig[i0:i0 + dur] += hit
    sig = sig / (np.max(np.abs(sig)) + 1e-12) * 0.75
    return np.stack([sig, sig * 0.96], axis=1).astype(np.float32)


def test_short_term_max_with_time_finds_loudest_chorus():
    x = _dynamic_song(sec=16.0, chorus_start=9.0, chorus_len=4.0)
    st_lufs, loudest_s = meters.short_term_max_with_time(x, SR)
    assert np.isfinite(st_lufs)
    # 3 s window maximizing loudness inside [9.0, 13.0] must start in [8.5, 10.5]
    assert 8.5 <= loudest_s <= 10.5, f"Expected chorus around 9-10 s, got {loudest_s}"
    assert abs(st_lufs - meters.short_term_max_lufs(x, SR)) < 1e-6


def test_loudness_health_diagnoses_causes_and_plain_english_headlines():
    h_crushed = meters.loudness_health(
        -8.0, -6.5, -1.0, limiter_gr_db=-8.5,
        loudest_at_s=74.2, sub_excess_db=1.0, recommended_lufs=-11.5,
    )
    assert h_crushed["stress"] == "crushed"
    assert h_crushed["cause"] == "target_too_hot"
    assert h_crushed["recommended_lufs"] == -11.5
    assert h_crushed["loudest_at_s"] == 74.2
    assert h_crushed["stress_pct"] >= 75
    assert "−11.5 LUFS" in h_crushed["stress_note"]

    h_both = meters.loudness_health(
        -8.5, -7.0, -1.0, limiter_gr_db=-7.5,
        loudest_at_s=50.0, sub_excess_db=5.0, recommended_lufs=-11.0,
    )
    assert h_both["stress"] == "crushed"
    assert h_both["cause"] == "both"
    assert h_both["sub_heavy"] is True

    h_clean = meters.loudness_health(
        -11.5, -10.2, -1.0, limiter_gr_db=-1.4,
        loudest_at_s=42.0, sub_excess_db=0.5, recommended_lufs=-11.0,
    )
    assert h_clean["stress"] == "clean"
    assert h_clean["cause"] == "clean"
    assert h_clean["stress_pct"] <= 45


def test_render_sweet_spot_recommendation_actually_lands_clean():
    x = _dynamic_song(sec=16.0, chorus_start=9.0, chorus_len=4.0)
    src = Source.from_array(x, SR)

    # Push very hot (-6.5 LUFS) -> should report crushed/pushed with a cleaner sweet spot
    hot = render(src, Settings(
        auto=False, comb_clean=False, mastering=True,
        custom_lufs=-6.5, format="wav",
    ))
    h_hot = hot.report["mastering"]["health"]
    assert h_hot is not None
    assert h_hot["stress"] in ("pushed", "crushed")
    assert 8.0 <= h_hot["loudest_at_s"] <= 11.0
    rec = h_hot["recommended_lufs"]
    assert rec is not None and -14.0 <= rec < -6.5

    # Applying the exact recommended_lufs must land in clean headroom!
    fitted = render(src, Settings(
        auto=False, comb_clean=False, mastering=True,
        custom_lufs=rec, format="wav",
    ))
    h_fit = fitted.report["mastering"]["health"]
    assert h_fit["stress"] == "clean", f"Auto-fit {rec} LUFS did not land clean: {h_fit}"
    assert h_fit["total_peak_gr_db"] <= 3.8
    assert h_fit["plr_db"] >= 8.0
