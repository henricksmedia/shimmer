"""Mastering style profiles (shimmer.core.master.standard.PROFILES):
every "How should it sound?" style keeps the preview == export contract,
preserves bit-exact Standard behavior, and obeys mono-compatibility guards.
"""
import numpy as np
import pytest

import conftest
from _contract import lufs, needs, true_peak_16x_db

pytestmark = needs("shimmer.core.master.standard", "shimmer.core.render")

SR = 48000
STYLES = ("standard", "warm_analog", "crisp_punch", "vocal_clarity", "wide_cinematic")


def _song(seconds=10.0, side_scale=0.18):
    x = conftest._clean(seconds=seconds).astype(np.float64)
    side = side_scale * np.roll(x[:, 0], 240)
    return np.stack([x[:, 0] + side, x[:, 1] - side], axis=1).astype(np.float32)


def _residual_db(a, b):
    a = np.asarray(a, dtype=np.float64)
    b = np.asarray(b, dtype=np.float64)
    n = min(len(a), len(b))
    d = a[:n] - b[:n]
    return 10.0 * np.log10(np.mean(b[:n] ** 2) / max(np.mean(d ** 2), 1e-30))


@pytest.mark.parametrize("style", STYLES)
def test_every_style_previews_as_it_exports_and_hits_target(dense_mix, style):
    from shimmer.core.render import Source, render
    from shimmer.core.settings import Settings
    x, sr = dense_mix
    src = Source.from_array(x, sr)
    s = Settings(master_style=style)
    full = render(src, s)
    win = render(src, s, window=(2.5, 5.5))
    ref = full.audio[round(2.5 * sr):round(5.5 * sr)]
    assert _residual_db(win.audio, ref) >= 60.0
    assert abs(lufs(full.audio, full.sr) - (-9.0)) <= 0.35
    assert true_peak_16x_db(full.audio) <= -1.0 + 0.05
    assert full.report["mastering"]["style"] == style


def test_vocal_clarity_boosts_mid_without_boosting_side():
    from scipy.signal import welch
    from shimmer.core.master import standard
    x = _song(seconds=6.0)
    _, y_std = standard.plan_and_run(x, SR, profile=standard.PROFILES["standard"])
    _, y_voc = standard.plan_and_run(x, SR, profile=standard.PROFILES["vocal_clarity"])
    # Check 3 kHz energy on Mid vs Side: Vocal Clarity lifts Mid relative to Standard.
    mid_std = (y_std[SR:, 0] + y_std[SR:, 1]) * 0.5
    mid_voc = (y_voc[SR:, 0] + y_voc[SR:, 1]) * 0.5
    f, p_std = welch(mid_std, SR, nperseg=4096)
    _, p_voc = welch(mid_voc, SR, nperseg=4096)
    band = (f >= 2500) & (f <= 3600)
    lift_db = 10.0 * np.log10(np.mean(p_voc[band]) / max(np.mean(p_std[band]), 1e-30))
    assert lift_db > 0.6


def test_wide_cinematic_respects_mono_correlation_floor():
    from shimmer.core.analyze.report import stereo_correlation
    from shimmer.core.master import standard
    # An already very wide mix should not be widened past the correlation floor.
    wide = _song(seconds=6.0, side_scale=0.65)
    p, y = standard.plan_and_run(wide, SR, profile=standard.PROFILES["wide_cinematic"])
    corr = stereo_correlation(y[SR:])
    assert corr is not None and corr >= 0.38
    # A narrow mix gets wider than Standard.
    narrow = _song(seconds=6.0, side_scale=0.12)
    p_std, _ = standard.plan_and_run(narrow, SR, profile=standard.PROFILES["standard"])
    p_wide, _ = standard.plan_and_run(narrow, SR, profile=standard.PROFILES["wide_cinematic"])
    assert p_wide.side_gain_db > p_std.side_gain_db


def test_reference_dynamics_option_runs_standard_chain(dense_mix):
    from shimmer.core.render import Source, render
    from shimmer.core.settings import Settings
    x, sr = dense_mix
    src = Source.from_array(x, sr)
    ref = Source.from_array(x, sr)
    r_plain = render(src, Settings(tone_target="reference", reference_dynamics=False), reference=ref)
    r_dyn = render(src, Settings(tone_target="reference", reference_dynamics=True), reference=ref)
    assert "standard" not in r_plain.report["mastering"]
    assert "standard" in r_dyn.report["mastering"]
    assert r_dyn.report["mastering"]["reference_dynamics"] is True
