// tour.js — Interactive, click-through product tour for Shimmer's main page.
//
// Walks through Shimmer in signal order (Upload -> Analyze -> Cleanup ->
// Mastering Style & EQ -> Loudness & Export -> A/B Player -> Left Rail) at
// an eighth-grade Flesch-Kincaid reading level while keeping real studio
// terms as labels (docs/STYLE.md).
//
// When started from the empty start screen (no track loaded), temporarily
// reveals a non-destructive preview of the Master Studio layout so new users
// can inspect every zone, then restores the start screen cleanly on exit.

const PAD = 6;
const MARGIN = 12;

// Tour step definitions. Copy is kept short (FK Grade ~6.4–7.9), pairs real
// DAW/mastering terms with plain-language meaning, and names no third-party
// services (docs/STYLE.md).
const STEPS = [
    {
        id: 'welcome',
        kicker: 'Overview',
        accent: 'amber',
        title: 'Welcome to Shimmer',
        // Highlight dropzone if on the empty start screen; center if a song is loaded.
        target: (ctx) => (ctx.wasEmpty ? '#dropzone' : null),
        studio: false,
        preferred: 'right',
        body: [
            'AI music tools often leave fizz, hiss, and harsh high notes in a track. Normal mastering tools make that noise louder.',
            'Shimmer fixes those artifacts first. Then it masters your song for release. Everything runs offline on your computer.',
        ],
        previewNote: 'No song loaded yet? No problem. Click Next to preview the full Master Studio layout. Your screen resets when you close the tour.',
        tip: 'Press Left or Right arrow keys to move through steps, or Esc to close anytime.',
    },
    {
        id: 'context-bar',
        kicker: 'Start here',
        accent: 'teal',
        title: 'Drop a song & pick your track type',
        target: '#master-work .bento-bar',
        studio: true,
        preferred: 'bottom',
        body: [
            'Drop a WAV, MP3, FLAC, OGG, or M4A song here, or click <strong>Queue</strong> to import a <code>.json</code> review list and step through an album one track at a time.',
            'Pick <strong>AI Track</strong> so AI Sweep scans for artifacts right away. Pick <strong>Regular Mix</strong> for normal recordings. Click <strong>Seed</strong> anytime to reload a recipe by 8-char code or load/save a Seed <code>.json</code> archive file.',
        ],
        tip: 'Re-dropping an original song you mastered before offers a 1-click Restore Settings banner and skips re-running AI Sweep. You can also drop any Seed .json file straight onto Master.',
    },
    {
        id: 'hero-stage',
        kicker: 'Visual stage',
        accent: 'cyan',
        title: 'See your song in the Hero Stage',
        target: '#hero-stage-card',
        studio: true,
        expandHero: true,
        preferred: 'bottom',
        body: [
            'Use these tabs to see your song. <strong>Waveform</strong> shows volume over time. <strong>Spectrogram</strong> shows bass, mids, and treble&mdash;and overlays horizontal <strong>AI Signals</strong> lines whenever AI Fingerprint Shield flags a track.',
            'Open <strong>Trim &amp; Fades</strong> to cut bad starts or endings and shape smooth fades. After export, <strong>What Changed</strong> shows a before-and-after chart and an 11-point Release Check.',
        ],
        tip: 'Drag the bar below this stage to resize it, or click Collapse for extra space.',
    },
    {
        id: 'sweep-strip',
        kicker: 'Automatic check',
        accent: 'cyan',
        title: 'Live AI Sweep &amp; Worth a quick listen',
        target: '#sweep-strip',
        studio: true,
        preferred: 'bottom',
        body: [
            'This bar shows what AI Sweep heard: midrange shimmer, high sheen, steady whistles, sharp &ldquo;s&rdquo; sounds, harsh upper mids, vocal grain, mud, and loudness.',
            'Mild or chorus-only spots show up as violet <strong>Jump &amp; try</strong> pills&mdash;click one to jump straight there and audition the fix with your own ears.',
        ],
        tip: 'AI Sweep only measures your track. Click Inspect Sweep to see the full report and all 11 fix cards.',
    },
    {
        id: 'ai-shield',
        kicker: 'Zone 1 · AI Protection',
        accent: 'cyan',
        title: 'AI Fingerprint Shield (like antivirus for audio)',
        target: '#ai-shield-card',
        studio: true,
        preferred: 'right',
        body: [
            'AI music tools often leave hidden, repeating high-pitched tones (a neural-vocoder fingerprint) that both harsh up highs and get spotted by AI detectors. This shield scans every track automatically and scores what it finds from <strong>0 to 100</strong>.',
            '<strong>Strong fingerprint</strong> or <strong>Moderate fingerprint</strong> means those hidden tones were found. Leave the shield <strong>ON</strong> and Shimmer removes them cleanly before mastering&mdash;then proves the drop on your final export card. Clean tracks bypass with zero change.',
        ],
        tip: 'Hover any badge or kHz pill to see what it means, click Spectrogram to see those lines visually, or click Solo signals to hear each removed pitch by itself.',
    },
    {
        id: 'zone-cleanup',
        kicker: 'Zone 1 · Fix first',
        accent: 'cyan',
        title: 'Clean up AI noise first',
        target: '.bzone.z-clean',
        studio: true,
        preferred: 'right',
        body: [
            'Click any chip to switch a fix on or off, then tap <strong>Gentle, Strong, or Heavy</strong> (or drag the slider) to dial it in.',
            '<strong>Shimmer (1&ndash;4.5 kHz)</strong> removes metallic &ldquo;shhh&rdquo; wash in vocals and mids. <strong>High Sheen (5&ndash;12.5 kHz)</strong> tames glassy cymbal fizz up top. <strong>Fixed tones</strong>, <strong>de-esser</strong>, and <strong>dynamic EQ</strong> handle steady whistles, sharp &ldquo;s&rdquo; sounds, and harsh or muddy bands.',
        ],
        tip: 'Purple timestamp chips show optional AI Sweep hints—click one (or Try suggested) to audition gentle cleanup with your own ears.',
    },
    {
        id: 'safety-removed',
        kicker: 'Zone 1 · Safety check',
        accent: 'amber',
        title: 'Check the Removed track (Key 3)',
        target: () => {
            const box = document.querySelector('.safety-removed');
            if (box && isVisible(box)) return box;
            return document.querySelector('#track-tabs [data-track="removed"]')
                || document.querySelector('.bzone.z-clean');
        },
        studio: true,
        preferred: 'right',
        body: [
            'Press <strong>3</strong> on your keyboard&mdash;or click <strong>Key 3</strong>&mdash;to hear <em>only</em> what the fixes took out. Shimmer turns it up so you can check it easily.',
            'You should hear metallic &ldquo;shhh&rdquo; spray, fizz, or sharp &ldquo;s&rdquo; sounds. If you hear singing, drums, or melody, drop that fix down a tier (<strong>Heavy &rarr; Strong &rarr; Gentle</strong>) or lower its slider.',
        ],
        tip: 'This boost is for listening only. It never goes into your export.',
    },
    {
        id: 'zone-sound',
        kicker: 'Zone 2 · Shape the sound',
        accent: 'amber',
        title: 'Pick a mastering style & tone',
        target: '.bzone.z-sound',
        studio: true,
        preferred: 'left',
        body: [
            'Pick a style card to set how Shimmer masters your track. <strong>Standard Polish</strong> adds tone EQ, <strong>multiband compression</strong>, and <strong>glue compression</strong>. It also adds soft <strong>tape saturation</strong> and mono bass under 120 Hz.',
            '<strong>Transparent</strong> shapes tone with no compression. <strong>Match Reference</strong> copies the tone balance of a finished song you load.',
        ],
        tip: 'On AI-flagged tracks, Shimmer guards stereo highs above 4 kHz automatically and offers a 1-click Safe Air button if Bright tilt or high EQ boosts could add edge.',
    },
    {
        id: 'zone-eq',
        kicker: 'Zone 2 · Tone & EQ',
        accent: 'amber',
        title: 'Fine-tune with Parametric EQ',
        target: '.eq-entry-row',
        studio: true,
        preferred: 'top',
        body: [
            'AI Sweep checks your tone and plans gentle <strong>Suggested EQ</strong> moves. Apply or remove them in one click.',
            'Want full control? Open the centered <strong>12-Band Parametric EQ</strong> modal to drag bells, shelves, cuts, and notches at 0 ms live audition. You can also start from 24 studio &amp; genre mastering curves.',
        ],
        tip: 'Every Suggested EQ move loads as a normal band you can edit or delete.',
    },
    {
        id: 'zone-export',
        kicker: 'Zone 3 · Finalize',
        accent: 'amber',
        title: 'Set loudness (LUFS) & export',
        target: '.bzone.z-out',
        studio: true,
        preferred: 'left',
        body: [
            'Pick a loudness target in <strong>LUFS</strong> (how streaming apps measure volume). <strong>Commercial (&minus;9)</strong> matches loud releases, <strong>Balanced (&minus;11)</strong> keeps more punch, and <strong>Streaming (&minus;14)</strong> matches app playback.',
            'Watch the live <strong>Loudness Advisor</strong> below it. If peaks get squashed, click <strong>Ease back to &minus;X.X LUFS</strong> to lower your Fine target to this song&rsquo;s punchy sweet spot, <strong>Cut sub-bass</strong> to clear rumble, or <strong>Hear chorus</strong> to check with your own ears.',
        ],
        tip: 'Shimmer automatically strips AI generator metadata stamps from comments (configurable in Settings) and archives a full Seed JSON in _Shimmer_Seeds\\. Press Esc anytime to cancel an export.',
    },
    {
        id: 'player-bridge',
        kicker: 'Player deck',
        accent: 'amber',
        title: 'Compare fairly with 1 / 2 / 3 A/B',
        target: '.bridge',
        studio: true,
        preferred: 'top',
        body: [
            'Press <strong>Space</strong> to play. Press <strong>1</strong>, <strong>2</strong>, or <strong>3</strong> to flip between <strong>Original</strong>, <strong>Processed</strong>, and <strong>Removed</strong> right as the track plays.',
            '<strong>Live</strong> streams your entire processed song automatically&mdash;the screen softly shimmers with a top status pill while rendering, then flashes <strong>Your track has been Shimmered.</strong> when ready. Tick <strong>Loudness-matched A/B</strong> to compare tone at equal volume.',
        ],
        tip: 'Switch Live from Full song to a 10 s, 20 s, or 30 s loop anytime to focus on one section.',
    },
    {
        id: 'left-rail',
        kicker: 'More in Shimmer',
        accent: 'purple',
        title: 'AI Detector, Remix, Batch, Tags & More',
        target: '.rail',
        studio: true,
        preferred: 'right',
        body: [
            '<strong>AI Detector</strong> scans whole folders offline in 3 simple steps&mdash;listen with <strong>1 / 2 / 3 A/B</strong>, solo each individual removed high-pitched signal, and clean AI fingerprints without touching mastering or originals.',
            '<strong>Remix</strong> splits stems, <strong>Batch</strong> runs folders with Album mode, <strong>Tag Editor</strong> edits titles &amp; metadata losslessly, and <strong>Signal Chain</strong> maps every active stage in order.',
        ],
        tip: 'Press Ctrl+K anytime to jump to any screen, action, or restart this tour.',
    },
];

let root = null;
let spotEl = null;
let cardEl = null;
let active = false;
let stepIdx = 0;
let rafId = 0;
let settleTimer = 0;
let ctx = null;

function isVisible(el) {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4) return false;
    const style = window.getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden';
}

function resolveTarget(step) {
    if (!step.target) return null;
    const el = typeof step.target === 'function'
        ? step.target(ctx)
        : document.querySelector(step.target);
    if (typeof el === 'string') return document.querySelector(el);
    return el;
}

function ensureDom() {
    if (root) return;
    root = document.createElement('div');
    root.id = 'shimmer-tour-root';
    root.className = 'tour-root';
    root.hidden = true;
    root.innerHTML = `
        <div class="tour-blocker" aria-hidden="true"></div>
        <div class="tour-spot" aria-hidden="true"></div>
        <div class="tour-card" role="dialog" aria-modal="true"
             aria-labelledby="tour-title" aria-describedby="tour-body" tabindex="-1">
            <div class="tour-head">
                <span class="tour-kicker" id="tour-kicker"></span>
                <span class="tour-counter" id="tour-counter"></span>
                <button type="button" class="tour-close" id="tour-close"
                        title="Close tour (Esc)" aria-label="Close tour">&times;</button>
            </div>
            <h3 class="tour-title" id="tour-title"></h3>
            <div class="tour-body" id="tour-body"></div>
            <div class="tour-preview-note" id="tour-preview-note" hidden>
                <span class="ms" aria-hidden="true">visibility</span>
                <span id="tour-preview-note-text"></span>
            </div>
            <div class="tour-tip" id="tour-tip" hidden>
                <span class="ms" aria-hidden="true">lightbulb</span>
                <span id="tour-tip-text"></span>
            </div>
            <div class="tour-dots" id="tour-dots" role="tablist" aria-label="Tour steps"></div>
            <div class="tour-foot">
                <span class="tour-kbd">&larr; / &rarr; step &middot; Esc exit</span>
                <div class="tour-actions">
                    <button type="button" class="tour-btn tour-btn-skip" id="tour-skip">Skip</button>
                    <button type="button" class="tour-btn" id="tour-prev">Back</button>
                    <button type="button" class="tour-btn tour-btn-next" id="tour-next">Next</button>
                </div>
            </div>
        </div>
    `;
    document.body.appendChild(root);
    spotEl = root.querySelector('.tour-spot');
    cardEl = root.querySelector('.tour-card');

    root.querySelector('#tour-close').addEventListener('click', endTour);
    root.querySelector('#tour-skip').addEventListener('click', endTour);
    root.querySelector('#tour-prev').addEventListener('click', () => goTo(stepIdx - 1));
    root.querySelector('#tour-next').addEventListener('click', () => {
        if (stepIdx >= STEPS.length - 1) endTour();
        else goTo(stepIdx + 1);
    });
}

function enterStudioPreview() {
    if (!ctx || !ctx.wasEmpty || ctx.inPreview) return;
    const emptyEl = document.getElementById('master-empty');
    const workEl = document.getElementById('master-work');
    const slot = document.getElementById('dropzone-slot');
    if (!workEl) return;

    if (emptyEl) emptyEl.hidden = true;
    workEl.hidden = false;
    workEl.classList.add('tour-preview-mode');

    // Keep Zone 1 expanded during empty preview so Cleanup & Key 3 are visible.
    const zonesEl = document.getElementById('bento-zones');
    const cleanExp = document.getElementById('clean-zone-expanded');
    const cleanRail = document.getElementById('clean-zone-rail');
    if (zonesEl && zonesEl.classList.contains('regular-mode')) {
        ctx.uncollapsedRegularForPreview = true;
        zonesEl.classList.remove('regular-mode');
        if (cleanExp) cleanExp.hidden = false;
        if (cleanRail) cleanRail.hidden = true;
    }

    if (slot && !slot.querySelector('.tour-preview-pill')) {
        const pill = document.createElement('span');
        pill.className = 'tour-preview-pill';
        pill.innerHTML = '<span class="ms" aria-hidden="true">visibility</span>Tour Preview &middot; No song loaded';
        slot.appendChild(pill);
    }
    ctx.inPreview = true;
    window.dispatchEvent(new Event('resize'));
}

function exitStudioPreview() {
    if (!ctx || !ctx.inPreview) return;
    const emptyEl = document.getElementById('master-empty');
    const workEl = document.getElementById('master-work');
    const slot = document.getElementById('dropzone-slot');

    slot?.querySelector('.tour-preview-pill')?.remove();

    if (ctx.uncollapsedRegularForPreview) {
        const zonesEl = document.getElementById('bento-zones');
        const cleanExp = document.getElementById('clean-zone-expanded');
        const cleanRail = document.getElementById('clean-zone-rail');
        zonesEl?.classList.add('regular-mode');
        if (cleanExp) cleanExp.hidden = true;
        if (cleanRail) cleanRail.hidden = false;
        ctx.uncollapsedRegularForPreview = false;
    }

    if (workEl) {
        workEl.classList.remove('tour-preview-mode');
        workEl.hidden = true;
    }
    if (emptyEl) emptyEl.hidden = false;
    ctx.inPreview = false;
    window.dispatchEvent(new Event('resize'));
}

function prepareStepView(step) {
    // Always stay on the Master tab during the walkthrough.
    const masterTab = document.querySelector('.tab[data-tab="single"]');
    if (masterTab && !masterTab.classList.contains('active')) {
        masterTab.click();
    }

    if (ctx.wasEmpty) {
        if (step.studio) enterStudioPreview();
        else exitStudioPreview();
    }

    // If the user had collapsed the Hero Stage, temporarily expand it for Step 3.
    const workEl = document.getElementById('master-work');
    if (step.expandHero && workEl && workEl.classList.contains('stage-collapsed')) {
        document.getElementById('hero-collapse-btn')?.click();
        ctx.expandedHeroTemporarily = true;
    }
}

function positionCard(targetRect, preferred) {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const cardRect = cardEl.getBoundingClientRect();
    const cw = cardRect.width || 412;
    const ch = cardRect.height || 260;
    const gap = 16;

    const candidates = {
        bottom: {
            space: vh - (targetRect.bottom + gap),
            need: ch + MARGIN,
            top: targetRect.bottom + gap,
            left: targetRect.left + (targetRect.width - cw) / 2,
        },
        top: {
            space: targetRect.top - gap,
            need: ch + MARGIN,
            top: targetRect.top - gap - ch,
            left: targetRect.left + (targetRect.width - cw) / 2,
        },
        right: {
            space: vw - (targetRect.right + gap),
            need: cw + MARGIN,
            top: targetRect.top + (targetRect.height - ch) / 2,
            left: targetRect.right + gap,
        },
        left: {
            space: targetRect.left - gap,
            need: cw + MARGIN,
            top: targetRect.top + (targetRect.height - ch) / 2,
            left: targetRect.left - gap - cw,
        },
    };

    const order = [preferred, 'bottom', 'top', 'right', 'left']
        .filter((p, i, arr) => p && candidates[p] && arr.indexOf(p) === i);

    // Pick first direction that fits cleanly; otherwise pick the roomiest side.
    let chosen = order.find((p) => candidates[p].space >= candidates[p].need);
    if (!chosen) {
        chosen = order.reduce((best, p) =>
            (candidates[p].space > candidates[best].space ? p : best), order[0]);
    }

    const pos = candidates[chosen];
    const clampedLeft = Math.max(MARGIN, Math.min(vw - cw - MARGIN, pos.left));
    const clampedTop = Math.max(MARGIN, Math.min(vh - ch - MARGIN, pos.top));

    cardEl.style.left = `${Math.round(clampedLeft)}px`;
    cardEl.style.top = `${Math.round(clampedTop)}px`;
}

function layoutCurrentStep() {
    if (!active || !root) return;
    const step = STEPS[stepIdx];
    const target = resolveTarget(step);

    if (!target || !isVisible(target)) {
        root.classList.add('is-centered');
        return;
    }

    root.classList.remove('is-centered');
    const r = target.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    const top = Math.max(2, r.top - PAD);
    const left = Math.max(2, r.left - PAD);
    const right = Math.min(vw - 2, r.right + PAD);
    const bottom = Math.min(vh - 2, r.bottom + PAD);

    spotEl.style.top = `${Math.round(top)}px`;
    spotEl.style.left = `${Math.round(left)}px`;
    spotEl.style.width = `${Math.max(16, Math.round(right - left))}px`;
    spotEl.style.height = `${Math.max(16, Math.round(bottom - top))}px`;

    positionCard({ top, left, right, bottom, width: right - left, height: bottom - top }, step.preferred);
}

function scheduleLayout({ settle = false } = {}) {
    cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(() => {
        layoutCurrentStep();
        // Second frame catches grid/font reflow right after revealing #master-work.
        rafId = requestAnimationFrame(layoutCurrentStep);
    });
    if (settle) {
        clearTimeout(settleTimer);
        // Re-measure after CSS grid transitions (180 ms) and smooth scroll finish.
        settleTimer = setTimeout(() => { if (active) layoutCurrentStep(); }, 240);
    }
}

function renderStep() {
    const step = STEPS[stepIdx];
    prepareStepView(step);

    root.dataset.accent = step.accent || 'amber';
    root.querySelector('#tour-kicker').textContent = step.kicker;
    root.querySelector('#tour-counter').textContent = `${stepIdx + 1} / ${STEPS.length}`;
    root.querySelector('#tour-title').textContent = step.title;

    const bodyEl = root.querySelector('#tour-body');
    bodyEl.innerHTML = step.body.map((p) => `<p>${p}</p>`).join('');

    const previewNoteEl = root.querySelector('#tour-preview-note');
    const showPreviewNote = Boolean(step.previewNote && ctx.wasEmpty);
    previewNoteEl.hidden = !showPreviewNote;
    if (showPreviewNote) {
        root.querySelector('#tour-preview-note-text').textContent = step.previewNote;
    }

    const tipEl = root.querySelector('#tour-tip');
    tipEl.hidden = !step.tip;
    if (step.tip) {
        root.querySelector('#tour-tip-text').textContent = step.tip;
    }

    const dotsEl = root.querySelector('#tour-dots');
    dotsEl.innerHTML = STEPS.map((s, i) => {
        const cls = i === stepIdx ? 'active' : (i < stepIdx ? 'done' : '');
        return `<button type="button" class="tour-dot ${cls}" data-step-idx="${i}"
                    title="Step ${i + 1}: ${s.title}" aria-label="Go to step ${i + 1}: ${s.title}"
                    aria-selected="${i === stepIdx ? 'true' : 'false'}"></button>`;
    }).join('');
    dotsEl.querySelectorAll('.tour-dot').forEach((dot) => {
        dot.addEventListener('click', () => goTo(Number(dot.dataset.stepIdx)));
    });

    const prevBtn = root.querySelector('#tour-prev');
    const nextBtn = root.querySelector('#tour-next');
    const skipBtn = root.querySelector('#tour-skip');
    prevBtn.disabled = stepIdx === 0;
    const isLast = stepIdx === STEPS.length - 1;
    nextBtn.textContent = isLast ? 'Finish' : 'Next';
    skipBtn.hidden = isLast;

    // Scroll target into view on stacked / narrow viewports before measuring.
    const target = resolveTarget(step);
    if (target && isVisible(target)) {
        try {
            target.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
        } catch (_) {
            target.scrollIntoView();
        }
    }

    scheduleLayout({ settle: true });
}

function goTo(index) {
    const clamped = Math.max(0, Math.min(STEPS.length - 1, index));
    stepIdx = clamped;
    renderStep();
}

function onKeyDown(e) {
    if (!active) return;
    if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        endTour();
    } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (stepIdx < STEPS.length - 1) goTo(stepIdx + 1);
        else endTour();
    } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (stepIdx > 0) goTo(stepIdx - 1);
    }
}

function onViewportChange() {
    if (active) scheduleLayout();
}

export function startTour(startIndex = 0) {
    ensureDom();
    if (active) {
        goTo(startIndex);
        return;
    }

    const workEl = document.getElementById('master-work');
    const activeTab = document.querySelector('.tab.active');

    ctx = {
        prevTab: activeTab?.dataset.tab || 'single',
        wasEmpty: Boolean(workEl && workEl.hidden),
        inPreview: false,
        uncollapsedRegularForPreview: false,
        expandedHeroTemporarily: false,
        returnFocusEl: document.activeElement,
    };

    // Close any open slide-over studio drawer so it doesn't obscure tour zones.
    const drawer = document.getElementById('studio-drawer');
    if (drawer && !drawer.hidden) {
        document.getElementById('sd-close')?.click();
    }

    active = true;
    stepIdx = Math.max(0, Math.min(STEPS.length - 1, startIndex));
    root.hidden = false;

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('scroll', onViewportChange, true);

    renderStep();
    root.querySelector('#tour-next')?.focus();
}

export function endTour() {
    if (!active) return;
    active = false;
    cancelAnimationFrame(rafId);
    clearTimeout(settleTimer);

    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('resize', onViewportChange);
    window.removeEventListener('scroll', onViewportChange, true);

    if (root) root.hidden = true;

    if (ctx) {
        if (ctx.inPreview) exitStudioPreview();

        // Restore Hero Stage collapse state if we expanded it during Step 3.
        if (ctx.expandedHeroTemporarily) {
            const workEl = document.getElementById('master-work');
            if (workEl && !workEl.classList.contains('stage-collapsed')) {
                document.getElementById('hero-collapse-btn')?.click();
            }
        }

        // Return to the tab the user was on before launching the tour.
        if (ctx.prevTab && ctx.prevTab !== 'single') {
            document.querySelector(`.tab[data-tab="${ctx.prevTab}"]`)?.click();
        }

        if (ctx.returnFocusEl && typeof ctx.returnFocusEl.focus === 'function') {
            try { ctx.returnFocusEl.focus(); } catch (_) {}
        }
    }
    ctx = null;
}

export function initTour() {
    // Topbar button, start-screen link, and any element with [data-tour-start].
    document.getElementById('tour-launch-btn')?.addEventListener('click', () => startTour(0));
    document.getElementById('tour-start-empty')?.addEventListener('click', () => startTour(0));
    document.addEventListener('click', (e) => {
        const trigger = e.target.closest?.('[data-tour-start]');
        if (trigger) startTour(0);
    });
}
