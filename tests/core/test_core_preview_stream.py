"""Progressive full-song streaming contract: consecutive preview chunks
rendered through shimmer.core.render(..., window=(a, b)) stitch together
seamlessly and match a full-song export within -60 dB.
"""
import numpy as np
import pytest

from _contract import needs

pytestmark = needs("shimmer.core.render")


def _residual_db(a, b):
    a = np.asarray(a, dtype=np.float64)
    b = np.asarray(b, dtype=np.float64)
    n = min(len(a), len(b))
    d = a[:n] - b[:n]
    return 10.0 * np.log10(np.mean(b[:n] ** 2) / max(np.mean(d ** 2), 1e-30))


@pytest.mark.parametrize("style", ("standard", "warm_analog", "vocal_clarity"))
def test_stitched_preview_chunks_match_full_song_export(dense_mix, style):
    from shimmer.core.render import Source, render
    from shimmer.core.settings import Settings

    x, sr = dense_mix
    src = Source.from_array(x, sr)
    dur = src.duration_s
    s = Settings(master_style=style)
    full = render(src, s)

    # Render in consecutive 3-second chunks (like the browser streamer)
    parts = []
    t = 0.0
    step = 3.0
    while t < dur - 1e-4:
        end = min(dur, t + step)
        r = render(src, s, window=(t, end), with_removed=False)
        parts.append(r.audio)
        t = end

    stitched = np.concatenate(parts, axis=0)
    assert abs(len(stitched) - len(full.audio)) <= 4
    assert _residual_db(stitched, full.audio) >= 60.0
