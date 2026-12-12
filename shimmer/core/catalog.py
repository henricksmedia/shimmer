"""The rules the screens show, stated once.

The old browser kept its own copies of at least twelve engine rules
(docs/ARCHITECTURE.md §7): loudness choices in three places, format
ceilings, EQ limits, stage lists. Now GET /api/rules serves this module, and
the screens read it instead of copying it.

- CARDS: the "What do you hear?" choices, in the author-approved wording
  (the mockup; ARCHITECTURE §19.3). A card with tool=None has no fix that
  has passed its tests yet, and the screen says so plainly (§19.2 D3).
- LOUDNESS_TARGETS: Commercial is the default (§19.2 D1). The keys stay as
  they were, so saved settings keep working.
- FORMATS: what each export writes, and its true-peak ceiling.
- EQ_LIMITS: the user EQ's limits.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Optional, Tuple

# ── The "What do you hear?" cards ───────────────────────────────────────

TOOLS = ("notch", "declick", "deesser", "dynamic_eq", "mid_shimmer", "spectral_denoise",
         "voice_denoise", "phase_stabilizer", "tone_target", "loudness_target")

# The name each tool shows on screen, and which tools are built. A card whose
# tool is not built yet says so plainly, rather than seem to do something
# (docs/ARCHITECTURE.md §19.2 D3).
TOOL_LABELS = {"notch": "Notch filter", "declick": "De-click", "deesser": "De-esser",
               "dynamic_eq": "Dynamic EQ", "mid_shimmer": "Mid-shimmer cleaner",
               "spectral_denoise": "Spectral de-noise",
               "voice_denoise": "Voice de-noise", "phase_stabilizer": "Phase stabilizer",
               "tone_target": "Tone target", "loudness_target": "Loudness target"}
# The de-esser and the dynamic EQ are on for the author to try in the
# rebuild (2026-09-13), measured but before their blind round
# (docs/STEP6-FIXES.md). Mid-shimmer cleaner (Shimmer, 1-4.5 kHz) removes
# sustained phase-incoherent metallic wash and Side swirl while protecting
# vocals and transients. Spectral de-noise (High Sheen, 5-12.5 kHz) defaults
# to the fast metallic sheen de-resonator, with the neural 5-12 kHz flicker
# model and a combined mode available in its mode selector. Phase stabilizer
# (Phasiness) calms unstable Side-channel phase chatter on decaying tails.
# The de-click stays off until it finds pops in dense music. The voice
# de-noise (Vocal grain) is on to try: the author picked it by ear in
# listening rounds 5-16 (2026-09-23) and kept it at 50 %, over the
# 0.10-sone limit on clean songs, so its card carries a caution that shows
# the first time it is turned on (CHANGELOG 2.0.1).
TOOLS_READY = ("notch", "tone_target", "loudness_target", "deesser", "dynamic_eq",
               "mid_shimmer", "spectral_denoise", "voice_denoise", "phase_stabilizer")

# Quick-strength presets shown on built Cleanup fix cards alongside the fine
# Amount slider (single source of truth via GET /api/rules).
STRENGTH_PRESETS: Tuple[Tuple[str, str, float], ...] = (
    ("gentle", "Gentle", 0.40),
    ("strong", "Strong", 0.70),
    ("heavy", "Heavy", 1.00),
)


@dataclass(frozen=True)
class Card:
    key: str
    label: str
    descriptor: str            # the short line under the label
    tip: str                   # the longer help text
    icon: str                  # Material Symbols name
    group: str                 # "artifacts" or "tone_level"
    tool: Optional[str]        # a key in TOOLS, or None: no fix yet
    band_hz: Optional[Tuple[float, Optional[float]]]   # (low, high); high None = "and up"
    # Where the Amount slider starts when the card is turned on. Fixed tones
    # starts at full depth: the notch is the one tool proven safe and
    # effective (96 %), and 1.1.1 applied it at full depth.
    default_amount: float = 0.5
    # Ways the fix can work, as (key, label); the first is the default. Empty
    # for a fix with one way. Settings.fix_modes holds a card's choice.
    modes: Tuple[Tuple[str, str], ...] = ()
    # A warning shown the first time the card is turned on, as (title, lead,
    # why), for a fix that can cost a song without the problem more than the
    # 0.10-sone limit the others keep to; None for most cards.
    caution: Optional[Tuple[str, str, str]] = None


CARDS: Tuple[Card, ...] = (
    Card("shimmer", "Shimmer", "Metallic “shhh” wash in mids & vocals",
         "Swirly, breathy metallic “shhh” wash in the midrange (1–4.5 kHz) riding on vocals, "
         "guitars, and stereo sides.",
         "auto_awesome", "artifacts", "mid_shimmer", (1000.0, 4500.0),
         default_amount=0.7),
    Card("sheen", "High Sheen", "Glassy cymbal fizz & top-end sizzle",
         "Glassy metallic sheen or flickering hiss in the top end (5–12.5 kHz), riding on "
         "cymbals and vocal air.",
         "flare", "artifacts", "spectral_denoise", (5000.0, 12500.0),
         modes=(("sheen", "Metallic sheen (Fast, 5–12.5 kHz)"),
                ("flicker", "Flicker (Neural model, 5–12 kHz)"),
                ("both", "Sheen + Flicker"))),
    Card("grain", "Vocal grain", "Grainy hiss riding on the voice",
         "A gritty hiss on the lead vocal that follows the voice and never quite "
         "goes away, often worse later in the song.",
         "noise_aware", "artifacts", "voice_denoise", (3500.0, 10000.0),
         modes=(("centre", "Centre of the mix"),
                ("vocal", "Vocal only (uses the Remix splitter)")),
         # On five clean songs it took 0.17-2.1 sones at 50 % (CHANGELOG 2.0.1).
         caution=("Only for songs with vocal grain",
                  "This fix thins the steady top end of the voice.",
                  "On a song without grain, it takes some sparkle away. Listen to the "
                  "Removed track: it should hold only hiss and grit.")),
    Card("tones", "Fixed tones", "A whistle or whine that never changes",
         "Steady tones the generator leaves at one pitch for the whole song.",
         "sports", "artifacts", "notch", None, default_amount=1.0),
    Card("sibilance", "Sibilance", "Harsh, spitty “s” and “sh”",
         "Sharp consonants on vocals that turn into hiss or distortion.",
         "record_voice_over", "artifacts", "deesser", (4000.0, 10000.0)),
    Card("clicks", "Clicks and crackle", "Short pops, ticks or static",
         "Brief clicks, pops or crackle, often on consonants and drum hits.",
         "bolt", "artifacts", "declick", (2000.0, None)),
    Card("harshness", "Harshness", "Piercing, painful upper mids",
         "Resonances around 2–5 kHz that come and go with the music.",
         "graphic_eq", "artifacts", "dynamic_eq", (2000.0, 5000.0)),
    Card("phasiness", "Phasiness", "Grainy or watery reverb tails",
         "Reverb and echoes that sound grainy, watery or warbly.",
         "grain", "artifacts", "phase_stabilizer", (2500.0, 12000.0)),
    Card("mud", "Low-mid build-up", "Muddy, boxy, words hard to hear",
         "Too much energy around 200–500 Hz, so the mix sounds thick and cloudy.",
         "foggy", "tone_level", "dynamic_eq", (200.0, 500.0)),
    Card("air", "Lack of air", "Dull, no sparkle",
         "Not enough top end, like a blanket over the speakers.",
         "brightness_low", "tone_level", "tone_target", (8000.0, 16000.0)),
    Card("loudness", "Loudness", "Quieter than released music",
         "Plays quieter than released songs when a player does not match levels.",
         "volume_down", "tone_level", "loudness_target", None),
)

CARD_KEYS = tuple(c.key for c in CARDS)
DEFAULT_AMOUNT = 0.5           # a card turned on starts halfway


def card(key: str) -> Card:
    for c in CARDS:
        if c.key == key:
            return c
    raise KeyError(key)


def card_mode(key: str, chosen: Optional[str] = None) -> Optional[str]:
    """The way a card's fix works: `chosen` when it is one of the card's
    modes, else the card's default; None for a card with one way."""
    modes = [m for m, _ in card(key).modes]
    if not modes:
        return None
    return chosen if chosen in modes else modes[0]


# ── Loudness choices ────────────────────────────────────────────────────

@dataclass(frozen=True)
class LoudnessTarget:
    key: str
    lufs: float
    label: str
    sublabel: str
    default: bool


LOUDNESS_TARGETS: Tuple[LoudnessTarget, ...] = (
    LoudnessTarget("cd", -9.0, "Commercial", "As loud as most released songs", True),
    LoudnessTarget("loud", -11.0, "Balanced", "A little quieter, with more punch left in", False),
    LoudnessTarget("streaming", -14.0, "Streaming standard",
                   "The level streaming apps play songs at; sounds quiet in other players",
                   False),
)

DEFAULT_LOUDNESS = next(t.key for t in LOUDNESS_TARGETS if t.default)

# Custom LUFS bounds and genre guidance ranges served via GET /api/rules.
LOUDNESS_LIMITS = {"min_lufs": -16.0, "max_lufs": -6.0, "step": 0.5}
GENRE_LOUDNESS_RANGES: Tuple[Tuple[str, str, float, float, float], ...] = (
    ("pop_rock", "Pop / Rock", -13.0, -10.0, -11.0),
    ("hip_hop", "Hip-Hop", -10.0, -8.0, -9.0),
    ("edm", "EDM / Club", -8.0, -6.0, -7.5),
)


def loudness_target(key: str) -> LoudnessTarget:
    for t in LOUDNESS_TARGETS:
        if t.key == key:
            return t
    raise KeyError(key)


# ── Export formats ──────────────────────────────────────────────────────

@dataclass(frozen=True)
class Format:
    key: str
    ext: str
    label: str
    subtype: Optional[str]     # WAV/FLAC sample format; None for lossy
    sr: Optional[int]          # fixed output rate, or None: the source's
    bits: Optional[int]        # 16 means TPDF dither is applied
    lossy: bool
    ceiling_dbtp: float
    bitrate: Optional[str]
    quality: Optional[float] = None   # OGG Vorbis quality, 0-1; None = libsndfile's default
    max_sr: Optional[int] = None      # the highest rate the format holds (MP3: 48 kHz)

    def rate_for(self, song_sr: int) -> int:
        """The rate this format is written at, for a song at `song_sr`: the
        fixed rate, else the song's own, held to max_sr."""
        if self.sr:
            return int(self.sr)
        return int(min(song_sr, self.max_sr)) if self.max_sr else int(song_sr)


# Lossy ceilings leave room for the codec's overshoot, set from measurement
# (ARCHITECTURE §19.1 item 12; testing/scripts/lossy_ceilings.py,
# 2026-09-12, both test mixes at -9 LUFS). export() also checks every lossy
# file after encoding and corrects it, so these only need to be close.
#   OGG at libsndfile's default quality overshot by up to +2.2 dB (decoded
#   +0.26 dBTP); at quality 0.8 by +0.17 to +0.98, so -2.0 decodes at
#   -1.29 to -1.91.
#   MP3 320k overshot by +0.58 to +1.24, mid-song (VBR V0 was no better on
#   both mixes).
#   M4A, ffmpeg's built-in AAC encoder, overshot by up to +2.9 dB, mid-song on
#   sharp hits; 320k and VBR were worse (testing/scripts/codec_probe.py). On
#   the 30-song test set (2026-09-24) it glitched: turned down on 28 songs,
#   by up to 6.2 dB. So an M4A now uses the system's AAC encoder when ffmpeg
#   has one (audio/io.py _aac_encoders); the built-in one is the fallback.
FORMATS: Tuple[Format, ...] = (
    Format("wav", ".wav", "WAV 24-bit", "PCM_24", None, 24, False, -1.0, None),
    Format("wav16", ".wav", "WAV 16-bit 44.1 kHz", "PCM_16", 44100, 16, False, -1.0, None),
    Format("flac", ".flac", "FLAC", "PCM_24", None, 24, False, -1.0, None),
    # The release copy as FLAC: the same audio as WAV 16-bit, about half the
    # size. For upload sites with a file size limit.
    Format("flac16", ".flac", "FLAC 16-bit 44.1 kHz", "PCM_16", 44100, 16, False, -1.0, None),
    # An MP3 holds 48 kHz at most. Above that, render() resamples first,
    # as for the release copies, so the ceiling holds at the written rate
    # (the encoder would otherwise resample after the limiter).
    Format("mp3", ".mp3", "MP3 320 kbps", None, None, None, True, -2.0, "320k",
           max_sr=48000),
    Format("ogg", ".ogg", "OGG Vorbis", None, None, None, True, -2.0, None, quality=0.8),
    Format("m4a", ".m4a", "M4A (AAC)", None, None, None, True, -2.0, "256k"),
)

# What a listener decodes from a lossy file stays at or under this.
# export() checks every lossy file after encoding and turns it down to hold
# it; the release check grades the file against it. The lossy ceilings above
# are only the limiter's aim before encoding.
LOSSY_FILE_LIMIT_DBTP = -1.0

DEFAULT_FORMAT = "wav"


def output_format(key: str) -> Format:
    k = str(key or "").strip().lower().lstrip(".")
    for f in FORMATS:
        if f.key == k:
            return f
    raise KeyError(key)


# ── The stages a render and export report, in signal order ──────────────
# The progress window lights these by key as the server reports them
# (shimmer.core.render, shimmer.api.render).

STAGES = (
    ("load", "Read"), ("edit", "Trim"), ("rate", "Sample rate"), ("fixes", "Fixes"),
    ("tone", "Tone"), ("eq", "EQ"), ("master", "Master"), ("export", "Export"),
    ("report", "Report"),
)


# ── Mastering tone (1.1.1's controls, kept) ─────────────────────────────

TONE_INTENSITIES = ("low", "med", "high")
TONE_TILTS = ("warmer", "warm", "neutral", "bright", "brightest")

# What mastering's tone moves toward, and how it masters:
#   standard   the chain online mastering services run (Mixea, LANDR,
#              eMastered): a gentle tone EQ toward a finished-master
#              curve, multiband and glue compression, saturation, mono bass
#              and width, then loudness and the limiter (master.standard)
#   builtin    1.1.1's tone target, then loudness and the limiter
#   reference  a reference track the user loads (needs one; without it,
#              the default is used)
TONE_TARGETS = ("standard", "builtin", "reference")
DEFAULT_TONE_TARGET = "standard"


# ── Mastering styles ("How should it sound?") ──────────────────────────

@dataclass(frozen=True)
class MasterStyle:
    key: str
    label: str
    descriptor: str
    icon: str
    default_tilt: str
    tone_target: str           # "standard", "builtin", or "reference"
    uses_standard_chain: bool  # True when master.standard dynamics/sat/width run
    mb_summary: str
    glue_summary: str
    sat_summary: str
    width_summary: str
    mid_summary: str


MASTER_STYLES: Tuple[MasterStyle, ...] = (
    MasterStyle(
        "standard", "Standard Polish",
        "Balanced modern release: tone EQ, glue, 30% tape & mono bass.",
        "auto_fix_high", "neutral", "standard", True,
        "1.8 / 1.5 / 2.0", "1.8:1 · >150Hz", "30% (120–4k)", "Auto narrow", "Flat",
    ),
    MasterStyle(
        "warm_analog", "Warm Analog",
        "Richer 55% tape drive, deeper glue & rounder highs.",
        "wb_twilight", "warm", "standard", True,
        "1.8 / 1.5 / 1.6", "2.0:1 · Warm", "55% Rich tape", "Natural (+0.5)", "Flat",
    ),
    MasterStyle(
        "crisp_punch", "Crisp & Punchy",
        "Snappier drum transients (45ms attack) & clean air lift.",
        "flare", "bright", "standard", True,
        "2.0 / 45ms att", "1.8:1 · Punch", "18% Clean", "+0.8 dB 130–4k", "Flat",
    ),
    MasterStyle(
        "vocal_clarity", "Vocal Clarity",
        "Mid-only presence lift (+1.2 dB @ 3k); sides stay clean.",
        "mic", "neutral", "standard", True,
        "1.8 / 1.3 / 2.0", "1.8:1 · >150Hz", "25% (120–4k)", "Sides untouched", "+1.2dB @ 3k Mid",
    ),
    MasterStyle(
        "wide_cinematic", "Wide Cinematic",
        "+1.8 dB safe stereo width & gentler dynamics for swells.",
        "surround_sound", "neutral", "standard", True,
        "1.5 / 1.3 / 1.6", "1.5:1 · Gentle", "25% (120–4k)", "+1.8 dB (140–4k)", "Flat",
    ),
    MasterStyle(
        "transparent", "Transparent",
        "Built-in tone target with zero compression or tape.",
        "waves", "neutral", "builtin", False,
        "Bypassed", "Bypassed", "Bypassed", "Untouched", "Flat",
    ),
    MasterStyle(
        "reference", "Match Reference",
        "Match any released song’s tonal curve (±3 dB safe).",
        "album", "neutral", "reference", False,
        "Standard (Opt)", "1.8:1 (Opt)", "30% (Opt)", "Mono <120Hz", "Ref ±3 dB",
    ),
)

MASTER_STYLE_KEYS = tuple(m.key for m in MASTER_STYLES)
DEFAULT_MASTER_STYLE = "standard"


def master_style(key: str) -> MasterStyle:
    k = str(key or "").strip().lower()
    for m in MASTER_STYLES:
        if m.key == k:
            return m
    raise KeyError(key)

# Matching a reference track: how much of the difference to take by
# default. iZotope's Match EQ manual advises "under 50%"; Sound On Sound
# (Bazil, 2017) keeps the result within ±3 dB (docs/MASTERING-SOURCES.md §4).
MATCH_AMOUNT = 0.5


# ── User EQ ─────────────────────────────────────────────────────────────

EQ_LIMITS = {"max_bands": 12, "gain_limit_db": 18.0,
             "freq_min_hz": 20.0, "freq_max_hz": 20000.0, "q_min": 0.1, "q_max": 18.0}
EQ_TYPES = ("bell", "low_shelf", "high_shelf", "highpass", "lowpass", "notch")
