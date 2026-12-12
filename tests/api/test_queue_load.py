"""Tests for Review Queue local file loading (/api/load-local, /api/original/{sid})
and session-only suggest/tone/process routes."""
from __future__ import annotations

import json
import os
import time

import numpy as np
import soundfile as sf
from fastapi.testclient import TestClient

from shimmer.server import app

SR = 48000


def _write_wav(path, seconds: float = 2.0) -> str:
    t = np.arange(int(seconds * SR)) / SR
    sig = 0.25 * np.sin(2.0 * np.pi * 440.0 * t)
    stereo = np.stack([sig, sig], axis=1).astype(np.float32)
    sf.write(str(path), stereo, SR, subtype="PCM_16")
    return str(path)


def test_load_local_opens_session_streams_audio_and_never_touches_source(tmp_path):
    wav_path = _write_wav(tmp_path / "demo_track.wav")
    before_bytes = open(wav_path, "rb").read()

    with TestClient(app) as client:
        r = client.post("/api/load-local", json={"path": wav_path})
        assert r.status_code == 200, r.text
        data = r.json()
        sid = data["session_id"]
        assert sid
        assert data["name"] == "demo_track.wav"
        assert data["size_bytes"] == len(before_bytes)
        assert data["audio_url"] == f"/api/original/{sid}"
        assert "edges" in data and "smart_trim" in data and "findings" in data

        # Original audio streams directly from the session
        audio_resp = client.get(data["audio_url"])
        assert audio_resp.status_code == 200
        assert len(audio_resp.content) == len(before_bytes)

        # Session-only /api/suggest and /api/tone work without re-uploading a File
        rs = client.post("/api/suggest", data={"session_id": sid, "tone": "false"})
        assert rs.status_code == 200, rs.text
        assert "findings" in rs.json()

        rt = client.post("/api/tone", data={"session_id": sid, "tone_family": "neutral"})
        assert rt.status_code == 200, rt.text
        assert "tone_plan" in rt.json()

        # Session-only /api/process export with trim works and keeps source intact
        rp = client.post(
            "/api/process",
            data={
                "session_id": sid,
                "params": json.dumps({
                    "fixes": {"shimmer": 1.0},
                    "mastering": {"enabled": True, "target": "loud"},
                }),
                "output_format": "wav",
                "trim_in_s": "0.1",
                "trim_out_s": "1.8",
            },
        )
        assert rp.status_code == 200, rp.text
        job_id = rp.json()["job_id"]

        # Drain progress SSE until the background export completes
        with client.stream("GET", f"/api/progress/{job_id}") as stream:
            for _ in stream.iter_lines():
                pass
        m = client.get(f"/api/metrics/{job_id}")
        assert m.status_code == 200
        out_wav = client.get(f"/api/result/{job_id}?kind=processed")
        assert out_wav.status_code == 200 and len(out_wav.content) > 10000

        # Dropping the session must never delete or modify the user's original file
        assert client.delete(f"/api/upload/{sid}").status_code == 200
        assert os.path.isfile(wav_path)
        assert open(wav_path, "rb").read() == before_bytes
        assert client.get(f"/api/original/{sid}").status_code == 404


def test_load_local_rejects_bad_paths_and_non_audio(tmp_path):
    client = TestClient(app)
    assert client.post("/api/load-local", json={"path": ""}).status_code == 400
    assert client.post("/api/load-local", json={"path": str(tmp_path / "missing.wav")}).status_code == 404

    txt = tmp_path / "notes.txt"
    txt.write_text("not audio", encoding="utf-8")
    assert client.post("/api/load-local", json={"path": str(txt)}).status_code == 400
