"""GET /api/rules — the rules the screens show, from the engine's catalog.

The browser kept its own copies of the Loudness choices, format ceilings,
EQ limits and more (docs/ARCHITECTURE.md §7). The screens read them from
here instead (docs/API.md §7), so the two can never disagree again.
"""
from __future__ import annotations

import dataclasses
from typing import Any, Dict

from fastapi import APIRouter

from ..core import catalog

router = APIRouter()


def rules() -> Dict[str, Any]:
    return {
        "loudness_targets": [dataclasses.asdict(t) for t in catalog.LOUDNESS_TARGETS],
        "default_loudness": catalog.DEFAULT_LOUDNESS,
        "loudness_limits": dict(catalog.LOUDNESS_LIMITS),
        "genre_loudness_ranges": [
            {"key": k, "label": label, "min_lufs": lo, "max_lufs": hi, "default_lufs": rec}
            for k, label, lo, hi, rec in catalog.GENRE_LOUDNESS_RANGES
        ],
        "formats": [dataclasses.asdict(f) for f in catalog.FORMATS],
        "default_format": catalog.DEFAULT_FORMAT,
        "cards": [dataclasses.asdict(c) for c in catalog.CARDS],
        "tools": list(catalog.TOOLS),
        "tool_labels": dict(catalog.TOOL_LABELS),
        "tools_ready": list(catalog.TOOLS_READY),
        "default_amount": catalog.DEFAULT_AMOUNT,
        "strength_presets": [
            {"key": k, "label": label, "amount": amt}
            for k, label, amt in catalog.STRENGTH_PRESETS
        ],
        "eq_limits": dict(catalog.EQ_LIMITS),
        "eq_types": list(catalog.EQ_TYPES),
        "stages": [{"key": k, "label": label} for k, label in catalog.STAGES],
        "tone_intensities": list(catalog.TONE_INTENSITIES),
        "tone_tilts": list(catalog.TONE_TILTS),
        "master_styles": [dataclasses.asdict(m) for m in catalog.MASTER_STYLES],
        "default_master_style": catalog.DEFAULT_MASTER_STYLE,
    }


@router.get("/api/rules")
def get_rules() -> Dict[str, Any]:
    return rules()
