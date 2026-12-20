// studio-board.js — Full-Canvas 80/20 Master Studio controller (Demo 3 v3 + Unified AI Sweep).
//
// Wires the Bento Master UI cleanly onto Shimmer's real engine modules
// (fault-picker.js, reference-match.js, trim.js, visualizer.js, eq.js,
// loudness-cards.js, report.js) without duplicating engine rules: all
// mastering styles, detector cards, loudness targets, and ceilings come
// from /api/rules.

import { loadRules } from './rules.js';

const INTENT_KEY = 'shimmer.trackIntent';

const TILT_NOTES = {
    warmer: 'Max warmth · softer top',
    warm: 'Rounder low end · smooth top',
    neutral: 'Balanced · no extra tilt',
    bright: 'Crisper presence & air',
    brightest: 'Max air & sparkle',
};

export async function initStudioBoard({
    picker,
    refMatch,
    masterEnabled,
    masterTarget,
    masterIntensity,
    masterTilt,
    onSettingsChange = () => {},
    onSelectTrack = () => {},
    onRequestSweep = () => {},
    onJumpAndPlay = () => {},
    getTonePlan = () => null,
    isToneApplied = () => false,
    onApplyTonePlan = () => {},
    isAiFlagged = () => false,
    getCombInfo = () => ({ detected: false, enabled: true, score: 0, count: 0, verdict: 'none' }),
    onToggleComb = () => {},
} = {}) {
    const $ = (id) => document.getElementById(id);
    const work = $('master-work');
    const tabSingle = $('tab-single');
    const appEl = document.querySelector('.app');
    if (!work || !tabSingle) return null;

    const rules = await loadRules();
    const styles = Array.isArray(rules.master_styles) ? rules.master_styles : [];
    const byKey = new Map(styles.map((s) => [s.key, s]));
    const readyTools = new Set(rules.tools_ready || []);
    const allCards = Array.isArray(rules.cards) ? rules.cards : [];
    const cardByKey = new Map(allCards.map((c) => [c.key, c]));
    // The 6 built cleanup artifact detectors (never hardcoded).
    const detectorCards = allCards.filter((c) =>
        c.tool && readyTools.has(c.tool) && c.tool !== 'tone_target' && c.tool !== 'loudness_target');

    const state = {
        intent: readIntent(),     // 'ai' | 'regular'
        stage: 'wave',            // 'wave' | 'sweep' | 'trim' | 'spec' | 'both' | 'report'
        collapsed: false,         // accordion state for the entire Hero Stage row
        autoStyle: 'standard',    // Analyze's recommended starting style
        baseFixes: {},            // Snapshot for 80% macro scaling
        findings: [],
        listenHints: [],          // Plain-English "Worth a quick listen" spots (never auto-armed)
        sweepPhase: 'idle',       // 'idle' | 'scanning' | 'done' | 'regular' | 'error'
        sweepDetail: '',
        userTouchedFix: false,
        drawer: null,
    };

    function readIntent() {
        try { return localStorage.getItem(INTENT_KEY) === 'regular' ? 'regular' : 'ai'; }
        catch (_) { return 'ai'; }
    }

    // ── Slim rail & full-canvas mode when Master work board is visible ──
    function syncShellClass() {
        const loaded = !work.hidden;
        const onMaster = tabSingle.classList.contains('active');
        tabSingle.classList.toggle('bento-active', loaded);
        document.body.classList.toggle('bento-loaded', loaded);
        if (appEl) appEl.classList.toggle('bento-master-on', loaded && onMaster);
    }
    new MutationObserver(syncShellClass).observe(work, { attributes: true, attributeFilter: ['hidden'] });
    new MutationObserver(syncShellClass).observe(tabSingle, { attributes: true, attributeFilter: ['class'] });
    syncShellClass();

    // ── Hero Stage Tabs (Waveform / AI Sweep / Trim & Fades / Spectrogram / Both / What Changed) ──
    const vizCard = work.querySelector('.viz-card');
    const trimCard = $('trim-card');
    const trimBody = $('trim-body');
    const trimToggle = $('trim-toggle');
    const reportWrap = $('stage-report-wrap');
    const sweepWrap = $('stage-sweep-wrap');
    const stageBtns = [...document.querySelectorAll('.stage-tab[data-stage]')];
    const heroCollapseBtn = $('hero-collapse-btn');
    const heroCollapseIco = $('hero-collapse-ico');
    const heroCollapseLbl = $('hero-collapse-lbl');
    const splitterEl = $('bento-splitter');
    const heroEl = work.querySelector('.bento-hero');

    function clearCustomSplit() {
        work.classList.remove('stage-custom');
        work.style.removeProperty('--hero-h');
    }

    function setCustomSplitHeight(px) {
        const maxH = Math.max(200, work.clientHeight - 200);
        const clamped = Math.max(110, Math.min(maxH, Math.round(px)));
        work.style.setProperty('--hero-h', `${clamped}px`);
        work.classList.add('stage-custom');
    }

    function emitStageChange() {
        document.dispatchEvent(new CustomEvent('shimmer:stage-change', {
            detail: {
                stage: state.stage,
                collapsed: state.collapsed,
                hasSpectrogram: !state.collapsed && (state.stage === 'spec' || state.stage === 'both'),
            },
        }));
    }

    function setStageCollapsed(collapsed) {
        state.collapsed = !!collapsed;
        work.classList.toggle('stage-collapsed', state.collapsed);
        if (heroCollapseBtn) {
            heroCollapseBtn.setAttribute('aria-expanded', String(!state.collapsed));
            heroCollapseBtn.classList.toggle('is-collapsed', state.collapsed);
        }
        if (heroCollapseIco) heroCollapseIco.textContent = state.collapsed ? 'unfold_more' : 'unfold_less';
        if (heroCollapseLbl) heroCollapseLbl.textContent = state.collapsed ? 'Expand' : 'Collapse';
        if (!state.collapsed) {
            requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
        }
        emitStageChange();
    }
    if (heroCollapseBtn) {
        heroCollapseBtn.addEventListener('click', () => setStageCollapsed(!state.collapsed));
    }

    // Draggable horizontal splitter: grab and move up/down to resize top vs bottom sections;
    // drag past top threshold to collapse, drag down from collapsed to expand, dblclick to reset.
    if (splitterEl && heroEl) {
        splitterEl.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            splitterEl.setPointerCapture(e.pointerId);
            const startY = e.clientY;
            const startH = state.collapsed ? 42 : heroEl.getBoundingClientRect().height;
            work.classList.add('is-dragging');

            const onMove = (ev) => {
                const rawH = startH + (ev.clientY - startY);
                if (rawH < 95) {
                    if (!state.collapsed) setStageCollapsed(true);
                    return;
                }
                if (state.collapsed) setStageCollapsed(false);
                setCustomSplitHeight(rawH);
                window.dispatchEvent(new Event('resize'));
            };
            const onUp = () => {
                work.classList.remove('is-dragging');
                splitterEl.removeEventListener('pointermove', onMove);
                splitterEl.removeEventListener('pointerup', onUp);
                splitterEl.removeEventListener('pointercancel', onUp);
                requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
            };
            splitterEl.addEventListener('pointermove', onMove);
            splitterEl.addEventListener('pointerup', onUp);
            splitterEl.addEventListener('pointercancel', onUp);
        });
        splitterEl.addEventListener('dblclick', () => {
            clearCustomSplit();
            if (state.collapsed) setStageCollapsed(false);
            requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
        });
        splitterEl.addEventListener('keydown', (e) => {
            if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                e.preventDefault();
                const cur = state.collapsed ? 42 : heroEl.getBoundingClientRect().height;
                const next = cur + (e.key === 'ArrowDown' ? 36 : -36);
                if (next < 95) setStageCollapsed(true);
                else {
                    if (state.collapsed) setStageCollapsed(false);
                    setCustomSplitHeight(next);
                }
                requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
            } else if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                clearCustomSplit();
                setStageCollapsed(!state.collapsed);
            }
        });
    }

    function setStage(stage, { expand = true } = {}) {
        if (expand && state.collapsed) setStageCollapsed(false);
        state.stage = stage;
        stageBtns.forEach((b) => b.classList.toggle('active', b.dataset.stage === stage));
        const isTrim = stage === 'trim';
        const isReport = stage === 'report';
        const isSweep = stage === 'sweep';
        const isSpec = stage === 'spec' || stage === 'both';
        const specAiBtn = $('spec-ai-toggle');
        if (specAiBtn) {
            const c = getCombInfo() || {};
            specAiBtn.hidden = !(isSpec && c.detected);
        }
        const isPlayer = !isTrim && !isReport && !isSweep;

        work.classList.toggle('stage-tall', isReport || isSweep);
        work.classList.toggle('stage-trim', isTrim);
        if (vizCard) vizCard.hidden = !isPlayer;
        if (reportWrap) reportWrap.hidden = !isReport;
        if (sweepWrap) sweepWrap.hidden = !isSweep;

        if (trimCard) {
            trimCard.classList.toggle('trim-stage-open', isTrim);
            if (isTrim) {
                trimCard.hidden = false;
                requestAnimationFrame(() => {
                    if (!trimBody || !trimToggle) return;
                    if (trimBody.hidden) {
                        trimToggle.click();
                    } else {
                        trimToggle.click();
                        trimToggle.click();
                    }
                });
            } else if (trimBody && !trimBody.hidden && trimToggle) {
                trimToggle.click();
            }
        }
        if (stage === 'wave') $('viz-mode-wave')?.click();
        else if (stage === 'spec') $('viz-mode-spec')?.click();
        else if (stage === 'both') $('viz-mode-overlay')?.click();
        renderSweepStrip();
        emitStageChange();
        window.dispatchEvent(new Event('resize'));
    }
    // Accordion tab behavior: clicking the already-active tab toggles collapse/expand;
    // clicking any other tab opens and switches directly to it.
    stageBtns.forEach((b) => b.addEventListener('click', () => {
        if (b.dataset.stage === state.stage && !state.collapsed) {
            setStageCollapsed(true);
        } else {
            setStage(b.dataset.stage, { expand: true });
        }
    }));

    // Clicking "Review" or "Use suggested cut" on an AI edge blip jumps right into Trim & Fades.
    $('edge-review-btn')?.addEventListener('click', () => setStage('trim'));
    $('edge-fix-btn')?.addEventListener('click', () => setStage('trim'));
    $('tel-open-trim')?.addEventListener('click', () => setStage('trim'));
    $('hero-rescan-btn')?.addEventListener('click', () => {
        if (state.intent === 'regular') setIntent('ai', { applyFixes: false, triggerSweep: false });
        onRequestSweep();
    });
    $('sweep-open-btn')?.addEventListener('click', () => setStage(state.stage === 'sweep' ? 'wave' : 'sweep'));
    $('zone-open-sweep-btn')?.addEventListener('click', () => setStage('sweep'));

    // Mirror the primary "Clean & Master" & "Download" actions into the always-visible
    // top context bar so the user never has to scroll Zone 3 to export.
    const realProcessBtn = $('process-btn');
    const topProcessBtn = $('top-process-btn');
    const topProcessLbl = $('top-process-lbl');
    const realDoneBanner = $('done-banner');
    const realDownloadLink = $('download-link');
    const topDownloadBtn = $('top-download-btn');
    function syncTopProcessBtn() {
        if (!realProcessBtn || !topProcessBtn) return;
        topProcessBtn.disabled = !!realProcessBtn.disabled;
        const txt = (realProcessBtn.textContent || 'Clean & Master').trim();
        if (topProcessLbl) topProcessLbl.textContent = txt;
        const secondary = realProcessBtn.classList.contains('btn-secondary');
        topProcessBtn.classList.toggle('btn-primary', !secondary);
        topProcessBtn.classList.toggle('btn-secondary', secondary);
        if (topDownloadBtn && realDoneBanner) {
            topDownloadBtn.hidden = !!realDoneBanner.hidden;
        }
    }
    if (topProcessBtn && realProcessBtn) {
        topProcessBtn.addEventListener('click', () => {
            if (!realProcessBtn.disabled) realProcessBtn.click();
        });
        new MutationObserver(syncTopProcessBtn).observe(realProcessBtn, {
            attributes: true, childList: true, characterData: true, subtree: true,
        });
        if (realDoneBanner) {
            new MutationObserver(syncTopProcessBtn).observe(realDoneBanner, {
                attributes: true, attributeFilter: ['hidden'],
            });
        }
        syncTopProcessBtn();
    }
    if (topDownloadBtn && realDownloadLink) {
        topDownloadBtn.addEventListener('click', () => realDownloadLink.click());
    }

    // Mirror Trim state & blip notice onto Telemetry + Stage tab glyph.
    const trimStateEl = $('trim-state');
    const edgeNoticeEl = $('edge-notice');
    const telTrimText = $('tel-trim-text');
    const trimGlyph = $('trim-stage-glyph');
    function syncTrimStatus() {
        const txt = (trimStateEl && trimStateEl.textContent || 'edges clean').trim();
        const hasBlip = edgeNoticeEl && !edgeNoticeEl.hidden;
        if (telTrimText) telTrimText.textContent = hasBlip ? 'Edge blip detected · review' : txt;
        if (trimGlyph) {
            const armed = trimStateEl && trimStateEl.classList.contains('armed');
            trimGlyph.hidden = !(hasBlip || armed);
            trimGlyph.classList.toggle('ok', !!armed && !hasBlip);
        }
    }
    if (trimStateEl) new MutationObserver(syncTrimStatus).observe(trimStateEl, { childList: true, characterData: true, subtree: true, attributes: true });
    if (edgeNoticeEl) new MutationObserver(syncTrimStatus).observe(edgeNoticeEl, { attributes: true, attributeFilter: ['hidden'] });
    syncTrimStatus();

    // Auto-switch Stage to "What Changed & Report" when a master finishes.
    document.addEventListener('shimmer:run-complete', (e) => {
        if (e.detail && e.detail.ok) {
            const empty = $('stage-report-empty');
            if (empty) empty.hidden = true;
            setStage('report');
        }
    });

    // ── AI Track vs. Regular Mix Adaptive Switch ─────────────────────
    const zonesEl = $('bento-zones');
    const cleanExp = $('clean-zone-expanded');
    const cleanRail = $('clean-zone-rail');
    const intentBtns = [...document.querySelectorAll('.intent-pill button[data-intent]')];

    function setIntent(mode, { applyFixes = false, triggerSweep = false } = {}) {
        const prev = state.intent;
        state.intent = mode === 'regular' ? 'regular' : 'ai';
        try { localStorage.setItem(INTENT_KEY, state.intent); } catch (_) {}
        intentBtns.forEach((b) => b.classList.toggle('active', b.dataset.intent === state.intent));
        if (applyFixes && picker) {
            if (state.intent === 'regular') {
                const zero = {};
                Object.keys(picker.amounts()).forEach((k) => { zero[k] = 0; });
                picker.setAmounts(zero, 'you');
                if (state.sweepPhase !== 'scanning') {
                    state.sweepPhase = 'regular';
                    state.sweepDetail = 'Regular Mix mode · AI artifact sweep skipped';
                }
            } else if (Object.keys(state.baseFixes).length) {
                picker.setAmounts({ ...state.baseFixes }, 'Analyze');
            }
            onSettingsChange();
        }
        if (triggerSweep && state.intent === 'ai' && prev === 'regular'
            && state.sweepPhase !== 'done' && state.sweepPhase !== 'scanning') {
            onRequestSweep();
        }
        syncCleanupCollapse();
        renderSweepStrip();
        renderDetectors();
    }

    function syncCleanupCollapse() {
        const amts = picker ? picker.amounts() : {};
        const anyOn = Object.values(amts).some((v) => v > 0);
        const collapse = state.intent === 'regular' && !anyOn;
        if (zonesEl) zonesEl.classList.toggle('regular-mode', collapse);
        if (cleanExp) cleanExp.hidden = collapse;
        if (cleanRail) cleanRail.hidden = !collapse;
    }

    intentBtns.forEach((b) => b.addEventListener('click', () =>
        setIntent(b.dataset.intent, { applyFixes: true, triggerSweep: true })));
    $('uncollapse-clean-btn')?.addEventListener('click', () => setStage('sweep'));

    // ── Live AI Sweep & Findings Strip + Stage Tab Pill ──────────────
    const sweepStrip = $('sweep-strip');
    const sweepLabel = $('sweep-label');
    const sweepPills = $('sweep-pills');
    const sweepBar = $('sweep-bar');
    const sweepActionBtn = $('sweep-action-btn');
    const sweepStagePill = $('sweep-stage-pill');
    const sweepOpenBtn = $('sweep-open-btn');

    function fmtAt(s) {
        if (s == null || !Number.isFinite(Number(s))) return '';
        const sec = Math.max(0, Math.round(Number(s)));
        return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
    }

    function activeListenHints(artifactKeys = null) {
        const skip = new Set(artifactKeys || state.findings
            .map((f) => f.card)
            .filter((k) => k !== 'loudness' && k !== 'air'));
        return state.listenHints.filter((h) => h && h.card && !skip.has(h.card));
    }

    function tryListenHint(hint) {
        if (!picker || !hint || !hint.card) return;
        const wasOn = picker.isOn(hint.card);
        if (wasOn) {
            picker.setOn(hint.card, false);
        } else {
            // Seek first so full-song streaming immediately prioritizes this timestamp.
            if (hint.at_s != null) onJumpAndPlay(hint.at_s);
            const pct = Math.max(10, Math.min(100, Math.round((hint.try_amount || 0.4) * 100)));
            picker.setAmounts({ [hint.card]: pct }, 'you');
        }
        state.userTouchedFix = true;
        sync();
    }

    function renderListenHintsCard() {
        const analysisBody = document.querySelector('#analysis-card .card-body');
        if (!analysisBody) return;
        let box = $('listen-hints-box');
        const hints = activeListenHints();
        if (!hints.length || state.sweepPhase === 'regular') {
            if (box) box.hidden = true;
            return;
        }
        if (!box) {
            box = document.createElement('div');
            box.id = 'listen-hints-box';
            box.className = 'listen-hints-box';
            const resultsEl = $('auto-detect-results');
            if (resultsEl && resultsEl.parentElement === analysisBody) {
                analysisBody.insertBefore(box, resultsEl);
            } else {
                analysisBody.prepend(box);
            }
        }
        box.hidden = false;
        const amts = picker ? picker.amounts() : {};
        box.innerHTML = '';

        const head = document.createElement('div');
        head.className = 'lh-head';
        head.innerHTML = `<span class="ms" aria-hidden="true">headphones</span>`
            + `<span class="lh-title">Worth a quick listen</span>`
            + `<span class="lh-sub">Mild spots — not turned on automatically. Jump there and let your ears decide.</span>`;
        box.appendChild(head);

        const list = document.createElement('div');
        list.className = 'lh-list';
        hints.forEach((h) => {
            const on = (amts[h.card] || 0) > 0;
            const at = fmtAt(h.at_s);
            const row = document.createElement('div');
            row.className = `lh-row${on ? ' is-on' : ''}`;

            const copy = document.createElement('div');
            copy.className = 'lh-copy';
            const main = document.createElement('div');
            main.className = 'lh-headline';
            main.textContent = h.headline || h.label;
            copy.appendChild(main);

            const meta = document.createElement('div');
            meta.className = 'lh-meta';
            meta.textContent = at ? `Most noticeable around ${at}` : 'Subtle across the track';
            copy.appendChild(meta);

            const actions = document.createElement('div');
            actions.className = 'lh-actions';

            if (h.at_s != null) {
                const listenBtn = document.createElement('button');
                listenBtn.type = 'button';
                listenBtn.className = 'btn btn-ghost btn-sm lh-jump';
                listenBtn.innerHTML = `<span class="ms" aria-hidden="true">play_arrow</span>${at}`;
                listenBtn.title = `Jump to ${at} and listen as-is`;
                listenBtn.addEventListener('click', () => onJumpAndPlay(h.at_s));
                actions.appendChild(listenBtn);
            }

            const tryBtn = document.createElement('button');
            tryBtn.type = 'button';
            tryBtn.className = `btn btn-sm ${on ? 'lh-btn-on' : 'lh-btn-try'}`;
            tryBtn.innerHTML = on
                ? `<span class="ms" aria-hidden="true">check_circle</span>Trying ${h.label} · Turn off`
                : `<span class="ms" aria-hidden="true">auto_fix_high</span>Jump &amp; Try Fix`;
            tryBtn.addEventListener('click', () => tryListenHint(h));
            actions.appendChild(tryBtn);

            row.append(copy, actions);
            list.appendChild(row);
        });
        box.appendChild(list);
    }

    function findingSummary(cardKey, list) {
        const meta = cardByKey.get(cardKey);
        const name = meta ? meta.label : cardKey;
        if (cardKey === 'tones') {
            return `${name} · ${list.length === 1 ? `${(list[0].value / 1000).toFixed(2)} kHz` : `${list.length} tones`}`;
        }
        if (cardKey === 'loudness') return `Loudness ${list[0].value.toFixed(1)} dB under · Zone 3`;
        if (cardKey === 'air') {
            return isAiFlagged()
                ? `Dull top (${list[0].value.toFixed(1)} dB) · Neutral safer on AI tracks`
                : `Dull top (${list[0].value.toFixed(1)} dB) · Tilt suggested`;
        }
        if (cardKey === 'mud') return `${name} (+${list[0].value.toFixed(1)} dB)`;
        if (cardKey === 'grain') return `${name} (${list[0].level || 'detected'})`;
        return `${name}${list[0].level ? ` (${list[0].level})` : ''}`;
    }

    function renderSweepStrip() {
        if (!sweepStrip || !sweepLabel || !sweepPills) return;
        const phase = state.sweepPhase;
        const amts = picker ? picker.amounts() : {};
        const groups = new Map();
        state.findings.forEach((f) => {
            if (!groups.has(f.card)) groups.set(f.card, []);
            groups.get(f.card).push(f);
        });
        const artifactKeys = [...groups.keys()].filter((k) => k !== 'loudness' && k !== 'air');
        const noteKeys = [...groups.keys()].filter((k) => k === 'loudness' || k === 'air');
        const hints = activeListenHints(artifactKeys);

        sweepStrip.classList.remove('is-scanning', 'is-clean', 'is-found', 'is-hints', 'is-regular');
        sweepPills.innerHTML = '';
        if (sweepBar) sweepBar.hidden = phase !== 'scanning';
        if (sweepActionBtn) { sweepActionBtn.hidden = true; sweepActionBtn.onclick = null; }
        if (sweepOpenBtn) {
            sweepOpenBtn.innerHTML = state.stage === 'sweep'
                ? 'Back to Waveform <span class="ms" aria-hidden="true">graphic_eq</span>'
                : 'Inspect Sweep <span class="ms" aria-hidden="true">open_in_full</span>';
        }

        if (phase === 'scanning') {
            sweepStrip.classList.add('is-scanning');
            sweepLabel.textContent = 'AI Sweep running…';
            const p = document.createElement('span');
            p.className = 'sw-pill on';
            p.innerHTML = `<span class="ms" aria-hidden="true">auto_awesome</span>${state.sweepDetail || 'Checking shimmer, fixed tones, vocal grain, sibilance & harshness'}`;
            sweepPills.appendChild(p);
            if (sweepStagePill) {
                sweepStagePill.hidden = false;
                sweepStagePill.className = 'stage-pill busy';
                sweepStagePill.textContent = 'Scanning';
            }
            return;
        }

        if (phase === 'regular') {
            sweepStrip.classList.add('is-regular');
            sweepLabel.textContent = 'Regular Mix mode · AI artifact sweep off';
            const p = document.createElement('span');
            p.className = 'sw-pill';
            p.textContent = 'Edges & loudness checked · mastering only';
            sweepPills.appendChild(p);
            if (sweepActionBtn) {
                sweepActionBtn.hidden = false;
                sweepActionBtn.textContent = 'Run AI Sweep';
                sweepActionBtn.onclick = () => {
                    setIntent('ai', { applyFixes: false, triggerSweep: false });
                    onRequestSweep();
                };
            }
            if (sweepStagePill) sweepStagePill.hidden = true;
            return;
        }

        if (phase === 'error') {
            sweepStrip.classList.add('is-found');
            sweepLabel.textContent = 'AI Sweep unavailable';
            const p = document.createElement('span');
            p.className = 'sw-pill note';
            p.textContent = state.sweepDetail || 'Click Re-scan to try again';
            sweepPills.appendChild(p);
            if (sweepActionBtn) {
                sweepActionBtn.hidden = false;
                sweepActionBtn.textContent = 'Retry Sweep';
                sweepActionBtn.onclick = () => onRequestSweep();
            }
            if (sweepStagePill) sweepStagePill.hidden = true;
            return;
        }

        if (phase === 'done') {
            const foundCount = artifactKeys.length;
            const hintCount = hints.length;
            const comb = getCombInfo() || {};
            const combFlagged = !!comb.detected;
            const combOn = combFlagged && !!comb.enabled;

            sweepStrip.classList.add(
                foundCount ? 'is-found'
                    : (hintCount || (combFlagged && !combOn)) ? 'is-hints'
                        : 'is-clean',
            );
            sweepLabel.textContent = foundCount
                ? `AI Sweep found ${foundCount} artifact${foundCount === 1 ? '' : 's'} · Auto-armed`
                : hintCount
                    ? (combOn
                        ? `AI Sweep · Shield armed + ${hintCount} spot${hintCount === 1 ? '' : 's'} to check`
                        : `AI Sweep · ${hintCount} spot${hintCount === 1 ? '' : 's'} worth a quick listen`)
                    : combFlagged
                        ? (combOn
                            ? 'AI Sweep · Shield armed · mix clean'
                            : 'AI Sweep · AI fingerprint found (Shield off)')
                        : 'AI Sweep complete · Track sounds clean';

            if (sweepStagePill) {
                sweepStagePill.hidden = false;
                sweepStagePill.className = `stage-pill ${foundCount ? 'found' : (hintCount ? 'hints' : 'clean')}`;
                sweepStagePill.textContent = foundCount
                    ? `${foundCount} found`
                    : hintCount
                        ? `${hintCount} to check`
                        : combFlagged
                            ? (combOn ? 'Shield ON' : 'Shield OFF')
                            : '✓ Clean';
            }

            // AI Fingerprint Shield status pill inside the top AI Sweep strip
            if (combFlagged) {
                const sb = document.createElement('button');
                sb.type = 'button';
                sb.className = `sw-pill ${combOn ? 'shield-on' : 'shield-off'}`;
                const nTones = comb.count ? `${comb.count} AI tone${comb.count === 1 ? '' : 's'}` : `${comb.score.toFixed(0)}/100`;
                sb.innerHTML = combOn
                    ? `<span class="ms" aria-hidden="true">verified_user</span>Shield ON · ${nTones}`
                    : `<span class="ms" aria-hidden="true">gpp_maybe</span>Shield OFF · ${nTones} · Turn ON`;
                sb.title = combOn
                    ? 'AI Fingerprint Shield is ON and will remove these hidden high-pitched tones before mastering. Click to focus Zone 1.'
                    : 'AI Fingerprint Shield is OFF. Click to turn Shield ON and remove these hidden tones.';
                sb.addEventListener('click', () => {
                    if (!combOn) {
                        onToggleComb();
                        return;
                    }
                    const card = $('ai-shield-card');
                    if (card) {
                        card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                        card.classList.add('flash');
                        setTimeout(() => card.classList.remove('flash'), 1100);
                    }
                });
                sweepPills.appendChild(sb);
            }

            // Clickable artifact finding pills
            artifactKeys.forEach((k) => {
                const list = groups.get(k) || [];
                const at = fmtAt(list[0] && list[0].at_s);
                const btn = document.createElement('button');
                btn.type = 'button';
                const on = (amts[k] || 0) > 0;
                btn.className = `sw-pill ${on ? 'on' : ''}`;
                btn.title = (on ? 'Click to turn off' : 'Click to turn on') + (at ? ` · strongest around ${at}` : '');
                btn.innerHTML = `<span class="ms" aria-hidden="true">${on ? 'check_circle' : 'radio_button_unchecked'}</span>`
                    + `${findingSummary(k, list)}${at ? ` · ${at}` : ''}${on ? ` · ${amts[k]}%` : ' · Off'}`;
                btn.addEventListener('click', () => {
                    if (!picker) return;
                    picker.setOn(k, !picker.isOn(k));
                    state.userTouchedFix = true;
                    sync();
                });
                sweepPills.appendChild(btn);
            });

            // Plain-English "Worth a quick listen" pills (mild / chorus-only spots; 1-click Jump & Try)
            hints.forEach((h) => {
                const on = (amts[h.card] || 0) > 0;
                const at = fmtAt(h.at_s);
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = `sw-pill ${on ? 'listen-on' : 'listen'}`;
                btn.title = on
                    ? `Currently auditioning ${h.label}. Click to turn off.`
                    : `Not auto-armed. Click to jump${at ? ` to ${at}` : ''} and try ${h.label} gently — click again to turn off.`;
                btn.innerHTML = on
                    ? `<span class="ms" aria-hidden="true">check_circle</span>`
                        + `<span>Trying ${h.label}${at ? ` · ${at}` : ''}</span>`
                        + `<span class="sw-try">Turn off</span>`
                    : `<span class="ms" aria-hidden="true">headphones</span>`
                        + `<span>${h.headline}${at ? ` · ${at}` : ''}</span>`
                        + `<span class="sw-try">Jump &amp; try</span>`;
                btn.addEventListener('click', () => tryListenHint(h));
                sweepPills.appendChild(btn);
            });

            // Plain-English Tone & Level notes (so "found 1, picked none" is never a mystery!)
            noteKeys.forEach((k) => {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'sw-pill note';
                btn.innerHTML = `<span class="ms" aria-hidden="true">${k === 'loudness' ? 'volume_up' : 'flare'}</span>`
                    + findingSummary(k, groups.get(k));
                btn.title = k === 'loudness'
                    ? 'Handled automatically by Zone 3 Loudness target'
                    : isAiFlagged()
                        ? 'AI track detected — Vocal Clarity or Neutral + Safe Air in Zone 2 is safer than Bright'
                        : 'Try Bright or Crisp & Punchy in Zone 2';
                btn.addEventListener('click', () => {
                    const zone = work.querySelector(k === 'loudness' ? '.bzone.z-out' : '.bzone.z-sound');
                    if (zone) {
                        zone.classList.add('flash');
                        setTimeout(() => zone.classList.remove('flash'), 1200);
                    }
                });
                sweepPills.appendChild(btn);
            });

            // Suggested EQ quick pill
            const plan = getTonePlan();
            if (plan && !plan.error) {
                const moves = Array.isArray(plan.moves) ? plan.moves.length : 0;
                const applied = isToneApplied();
                const eqPill = document.createElement('button');
                eqPill.type = 'button';
                if (moves === 0) {
                    eqPill.className = 'sw-pill ok';
                    eqPill.innerHTML = '<span class="ms" aria-hidden="true">check</span>Tone balanced';
                    eqPill.addEventListener('click', () => setStage('sweep'));
                } else if (applied) {
                    eqPill.className = 'sw-pill on';
                    eqPill.innerHTML = `<span class="ms" aria-hidden="true">equalizer</span>Suggested EQ (${moves}) ON`;
                    eqPill.addEventListener('click', () => openDrawer('eq'));
                } else {
                    eqPill.className = 'sw-pill on';
                    eqPill.innerHTML = `<span class="ms" aria-hidden="true">auto_awesome</span>Suggested EQ · ${moves} move${moves === 1 ? '' : 's'} · Apply`;
                    eqPill.addEventListener('click', () => { onApplyTonePlan(); renderSweepStrip(); });
                }
                sweepPills.appendChild(eqPill);
            }
            return;
        }

        // Idle fallback before sweep runs
        sweepLabel.textContent = 'AI Sweep waiting for track';
        if (sweepStagePill) sweepStagePill.hidden = true;
    }

    // ── Inline 6-Detector Status & 1-Click Toggle Chips in Zone 1 ────
    const detGrid = $('bento-detectors');
    const cleanSub = $('clean-zone-sub');

    function renderDetectors() {
        if (!detGrid) return;
        const amts = picker ? picker.amounts() : {};
        const scanning = state.sweepPhase === 'scanning';
        const done = state.sweepPhase === 'done';
        const foundSet = new Set(state.findings.map((f) => f.card));
        const hints = activeListenHints();
        const hintMap = new Map(hints.map((h) => [h.card, h]));
        const comb = getCombInfo() || {};
        const combFlagged = !!comb.detected;
        const combOn = combFlagged && !!comb.enabled;
        let activeCount = 0;

        detGrid.innerHTML = '';
        detectorCards.forEach((c) => {
            const pct = amts[c.key] || 0;
            const on = pct > 0;
            if (on) activeCount += 1;
            const hint = hintMap.get(c.key) || null;
            const autoPicked = on && (c.key in state.baseFixes) && !state.userTouchedFix;
            const btn = document.createElement('button');
            btn.type = 'button';
            let cls = 'det-chip';
            let st = 'off';
            if (on) {
                cls += autoPicked ? ' on-auto' : ' on-you';
                st = `${pct}%`;
            } else if (scanning) {
                cls += ' scanning';
                st = '…';
            } else if (hint) {
                cls += ' hint';
                st = fmtAt(hint.at_s) || 'Check';
            } else if (done && !foundSet.has(c.key)) {
                cls += ' clean';
                st = '✓';
            } else if (foundSet.has(c.key)) {
                st = 'found';
            }
            btn.className = cls;
            if (hint && !on) {
                const at = fmtAt(hint.at_s);
                const tryPct = Math.round((Number(hint.try_amount) || 0.4) * 100);
                btn.title = `AI Sweep: ${hint.headline}${at ? ` (${at})` : ''}. Click to try gentle cleanup (${tryPct}%) and jump there.`;
            } else {
                btn.title = `${c.label}: ${c.descriptor}. Click to toggle ${on ? 'off' : 'on'}.`;
            }
            btn.setAttribute('aria-pressed', on ? 'true' : 'false');
            btn.innerHTML = `<span class="ms" aria-hidden="true">${c.icon}</span>`
                + `<span class="dc-name">${c.label}</span>`
                + `<span class="dc-st">${st}</span>`;
            btn.addEventListener('click', () => {
                if (!picker) return;
                if (hint && !on) {
                    tryListenHint(hint);
                    return;
                }
                picker.setOn(c.key, !picker.isOn(c.key));
                state.userTouchedFix = true;
                sync();
            });
            detGrid.appendChild(btn);
        });

        const hintCount = hints.length;
        if (cleanSub) {
            if (scanning) {
                cleanSub.textContent = 'sweeping…';
            } else if (combOn) {
                cleanSub.textContent = activeCount
                    ? `Shield + ${activeCount} active`
                    : hintCount
                        ? `Shield ON · ${hintCount} to check`
                        : 'Shield ON · mix clean';
            } else if (combFlagged && !combOn) {
                cleanSub.textContent = hintCount ? `Shield OFF · ${hintCount} to check` : 'Shield OFF';
            } else if (activeCount) {
                cleanSub.textContent = `${activeCount} active`;
            } else if (done) {
                cleanSub.textContent = hintCount ? `0 auto · ${hintCount} to check` : '✓ all clean';
            } else {
                cleanSub.textContent = `${detectorCards.length} detectors`;
            }
        }
        const emptyNote = $('hear-fixes-empty');
        if (emptyNote) {
            emptyNote.textContent = scanning
                ? `Running automatic AI sweep across all ${detectorCards.length} detectors…`
                : done
                    ? (hintCount
                        ? `No broadband fixes auto-armed. Click a purple chip above (or Try ${hintCount} suggested) to audition gentle cleanup.`
                        : combOn
                            ? '✓ AI Fingerprint Shield is active; broadband mix looks clean. Click any chip above to add a fix.'
                            : '✓ Track sounds clean. Click any chip above if you still want to add a fix.')
                    : 'No cleanup fixes active. Click any detector chip above to turn one on.';
        }
    }

    // ── 80% Smart Cleanup Macro (Off / Light / Auto / Strong) ────────
    const macroBtns = [...document.querySelectorAll('#bento-macro button[data-macro]')];
    const macroNote = $('bento-macro-note');
    const tryHintsBtn = $('bento-try-hints');

    function hintBaseAmounts() {
        const out = {};
        activeListenHints().forEach((h) => {
            out[h.card] = Math.max(15, Math.min(100, Math.round((Number(h.try_amount) || 0.4) * 100)));
        });
        return out;
    }

    function applySuggestedHints() {
        if (!picker) return;
        const hBase = hintBaseAmounts();
        const keys = Object.keys(hBase);
        if (!keys.length) return;
        picker.setAmounts(hBase, 'you');
        state.userTouchedFix = true;
        macroBtns.forEach((b) => b.classList.toggle('active', Number(b.dataset.macro) === 1));
        sync();
    }
    if (tryHintsBtn) {
        tryHintsBtn.addEventListener('click', applySuggestedHints);
    }

    function syncMacroLabel() {
        const foundCount = Object.keys(state.baseFixes).length;
        const amts = picker ? picker.amounts() : {};
        const activeCount = Object.values(amts).filter((v) => v > 0).length;
        const hints = activeListenHints();
        const unappliedHints = hints.filter((h) => !((amts[h.card] || 0) > 0)).length;
        const hasScalableBase = foundCount > 0 || activeCount > 0 || hints.length > 0;

        if (macroNote) {
            if (state.sweepPhase === 'scanning') macroNote.textContent = 'Sweeping…';
            else if (!activeCount && !foundCount) {
                macroNote.textContent = hints.length ? `0 auto · ${hints.length} optional` : 'All clean';
            } else if (!activeCount) macroNote.textContent = 'All off';
            else if (state.userTouchedFix) macroNote.textContent = `${activeCount} active`;
            else macroNote.textContent = `Auto (${activeCount})`;
        }

        if (tryHintsBtn) {
            if (state.sweepPhase === 'done' && unappliedHints > 0) {
                tryHintsBtn.hidden = false;
                tryHintsBtn.textContent = `Try ${unappliedHints} suggested`;
                tryHintsBtn.title = 'Apply AI Sweep’s gentle optional suggestions in one click so you can A/B them';
            } else {
                tryHintsBtn.hidden = true;
            }
        }

        macroBtns.forEach((b) => {
            const m = Number(b.dataset.macro);
            b.classList.toggle('is-dim', m > 0 && !hasScalableBase);
            if (!activeCount && m === 0 && state.sweepPhase === 'done') {
                b.classList.add('active');
            } else if (!activeCount && m > 0 && state.sweepPhase === 'done') {
                b.classList.remove('active');
            }
        });
    }

    function applyMacro(mult) {
        if (!picker) return;
        const foundBase = Object.keys(state.baseFixes).length ? state.baseFixes : null;
        const activeBase = Object.keys(picker.amounts()).length ? picker.amounts() : null;
        const hintBase = Object.keys(hintBaseAmounts()).length ? hintBaseAmounts() : null;
        const base = foundBase || (mult === 0 ? (activeBase || {}) : (hintBase || activeBase || {}));
        const out = {};
        Object.keys(picker.amounts()).forEach((k) => { out[k] = 0; });
        Object.entries(base).forEach(([k, pct]) => {
            const cap = k === 'grain' ? 75 : 100;
            out[k] = Math.min(cap, Math.round(pct * mult));
        });
        const fromHints = !foundBase && !activeBase && !!hintBase && mult > 0;
        picker.setAmounts(out, (mult === 1 && !fromHints) ? 'Analyze' : 'you');
        if (fromHints || mult !== 1) state.userTouchedFix = true;
        else state.userTouchedFix = false;
        const nowActive = Object.values(picker.amounts()).filter((v) => v > 0).length;
        macroBtns.forEach((b) => b.classList.toggle('active',
            nowActive > 0 ? Number(b.dataset.macro) === mult : Number(b.dataset.macro) === 0));
        sync();
        if (macroNote && nowActive > 0) {
            macroNote.textContent = mult < 1 ? 'Light (0.5×)' : mult === 1 ? (fromHints ? `${nowActive} suggested` : 'Auto picks') : 'Strong (1.4×)';
        }
        renderSweepStrip();
        onSettingsChange();
    }
    macroBtns.forEach((b) => b.addEventListener('click', () => applyMacro(Number(b.dataset.macro))));

    // 1-click "Hear Removed (Key 3)" safety check in Zone 1
    $('bento-hear-removed')?.addEventListener('click', () => onSelectTrack('removed'));

    // ── Zone 2: Dynamic 8-Card StyleProfile Grid + Live DSP Strip ────
    const styleGrid = $('style-grid');
    const refDynChk = $('ref-dynamics-chk');
    const dspEls = {
        mb: $('dsp-mb'), glue: $('dsp-glue'), sat: $('dsp-sat'),
        width: $('dsp-width'), mid: $('dsp-mid'),
    };

    function currentStyleKey() {
        if (!masterEnabled.checked) return 'none';
        return refMatch ? refMatch.style() : 'standard';
    }

    function renderStyleGrid() {
        if (!styleGrid) return;
        const active = currentStyleKey();
        styleGrid.innerHTML = '';

        styles.forEach((s) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'style-card' + (active === s.key ? ' on' : '');
            btn.dataset.style = s.key;
            const autoTag = (s.key === state.autoStyle && state.findings.length > 0 && s.key !== 'standard')
                ? '<span class="sc-auto">AUTO PICK</span>' : '';
            btn.innerHTML = `<span class="sc-h"><span class="ms" aria-hidden="true">${s.icon}</span><b>${s.label}</b></span>
                <span class="sc-d">${s.descriptor}</span>${autoTag}`;
            btn.addEventListener('click', () => pickStyle(s.key));
            styleGrid.appendChild(btn);
        });

        // 8th card: No Mastering (turns masterEnabled off cleanly)
        const offBtn = document.createElement('button');
        offBtn.type = 'button';
        offBtn.className = 'style-card' + (active === 'none' ? ' on' : '');
        offBtn.dataset.style = 'none';
        offBtn.innerHTML = `<span class="sc-h"><span class="ms" aria-hidden="true">do_not_disturb_on</span><b>No Mastering</b></span>
            <span class="sc-d">Cleanup, Trim &amp; EQ only; preserves original volume.</span>`;
        offBtn.addEventListener('click', () => pickStyle('none'));
        styleGrid.appendChild(offBtn);

        syncDspBar();
        syncTelemetry();
    }

    function pickStyle(key, { auto = false } = {}) {
        if (key === 'none') {
            if (masterEnabled.checked) {
                masterEnabled.checked = false;
                masterEnabled.dispatchEvent(new Event('change'));
            }
            renderStyleGrid();
            return;
        }
        if (!masterEnabled.checked) {
            masterEnabled.checked = true;
            masterEnabled.dispatchEvent(new Event('change'));
        }
        if (key === 'reference') {
            $('tt-reference')?.click();
        } else if (refMatch) {
            refMatch.setStyle(key, { notify: true });
            const meta = byKey.get(key);
            let wantTilt = meta && meta.default_tilt ? meta.default_tilt : null;
            if (auto && isAiFlagged() && (wantTilt === 'bright' || wantTilt === 'brightest')) {
                wantTilt = 'neutral';
            }
            if (wantTilt && masterTilt.value !== wantTilt) {
                masterTilt.value = wantTilt;
                masterTilt.dispatchEvent(new Event('change'));
            }
        }
        renderStyleGrid();
    }

    function syncDspBar() {
        const key = currentStyleKey();
        const meta = byKey.get(key);
        const refDynOff = key === 'reference' && refDynChk && !refDynChk.checked;
        if (!meta) {
            if (dspEls.mb) dspEls.mb.textContent = 'Off';
            if (dspEls.glue) dspEls.glue.textContent = 'Off';
            if (dspEls.sat) dspEls.sat.textContent = 'Off';
            if (dspEls.width) dspEls.width.textContent = 'Off';
            if (dspEls.mid) dspEls.mid.textContent = 'Off';
            return;
        }
        if (dspEls.mb) dspEls.mb.textContent = refDynOff ? 'Bypassed' : meta.mb_summary;
        if (dspEls.glue) dspEls.glue.textContent = refDynOff ? 'Bypassed' : meta.glue_summary;
        if (dspEls.sat) dspEls.sat.textContent = refDynOff ? 'Bypassed' : meta.sat_summary;
        if (dspEls.width) dspEls.width.textContent = refDynOff ? 'Untouched' : meta.width_summary;
        if (dspEls.mid) dspEls.mid.textContent = meta.mid_summary;
    }

    if (refDynChk) {
        refDynChk.addEventListener('change', () => {
            if (refMatch) refMatch.setReferenceDynamics(refDynChk.checked);
            syncDspBar();
        });
    }

    $('bento-auto-style')?.addEventListener('click', () => pickStyle(state.autoStyle || 'standard', { auto: true }));

    // ── Tactile Tone Tilt & Tone Match Pill Bars (mirror real <select>s) ──
    const tiltBtns = [...document.querySelectorAll('#bento-tilt-pills button[data-tilt]')];
    const matchBtns = [...document.querySelectorAll('#bento-match-pills button[data-match]')];
    const tiltNoteEl = $('bento-tilt-note');

    function syncTonePills() {
        const t = masterTilt ? masterTilt.value : 'neutral';
        const m = masterIntensity ? masterIntensity.value : 'med';
        const air = state.findings.find((f) => f.card === 'air');
        const recTilt = (!isAiFlagged() && air) ? (air.level === 'a lot' ? 'brightest' : 'bright') : null;
        tiltBtns.forEach((b) => {
            b.classList.toggle('active', b.dataset.tilt === t);
            b.classList.toggle('rec', b.dataset.tilt === recTilt);
        });
        matchBtns.forEach((b) => b.classList.toggle('active', b.dataset.match === m));
        if (tiltNoteEl) tiltNoteEl.textContent = TILT_NOTES[t] || '';
        const toneBox = $('bento-tone-pills');
        if (toneBox) {
            toneBox.style.opacity = masterEnabled.checked ? '1' : '0.45';
            toneBox.style.pointerEvents = masterEnabled.checked ? 'auto' : 'none';
        }
    }
    tiltBtns.forEach((b) => b.addEventListener('click', () => {
        if (!masterTilt) return;
        masterTilt.value = b.dataset.tilt;
        masterTilt.dispatchEvent(new Event('change'));
        syncTonePills();
    }));
    matchBtns.forEach((b) => b.addEventListener('click', () => {
        if (!masterIntensity) return;
        masterIntensity.value = b.dataset.match;
        masterIntensity.dispatchEvent(new Event('change'));
        syncTonePills();
    }));

    // ── Telemetry Sync ───────────────────────────────────────────────
    function syncTelemetry() {
        const key = currentStyleKey();
        const meta = byKey.get(key);
        const stEl = $('tel-style-val');
        if (stEl) stEl.textContent = meta ? meta.label : 'No Mastering';
        const loudEl = $('tel-loud-val');
        if (loudEl && masterTarget) {
            if (!masterEnabled.checked) {
                loudEl.textContent = 'Off';
            } else if (masterTarget.dataset.custom === '1' && masterTarget.dataset.customLufs) {
                loudEl.textContent = `Custom (−${Math.abs(Number(masterTarget.dataset.customLufs)).toFixed(1)} LUFS)`;
            } else {
                const opt = masterTarget.options[masterTarget.selectedIndex];
                loudEl.textContent = opt ? opt.text : masterTarget.value;
            }
        }
        const fixEl = $('tel-fixes-val');
        if (fixEl && picker) {
            const n = Object.values(picker.amounts()).filter((v) => v > 0).length;
            fixEl.textContent = state.sweepPhase === 'scanning' ? 'Sweeping…'
                : n ? `${n} active`
                : state.sweepPhase === 'done' ? '✓ Clean' : 'Off';
        }
    }

    if (masterTarget) {
        masterTarget.addEventListener('loudness-custom-sync', syncTelemetry);
    }
    [masterEnabled, masterTarget, masterIntensity, masterTilt].forEach((el) => {
        if (el) el.addEventListener('change', () => {
            renderStyleGrid();
            syncTonePills();
            syncTelemetry();
        });
    });

    // ── Slide-Over Studio Drawer (EQ & Metadata Tags) ────────────────
    const veil = $('studio-veil');
    const drawer = $('studio-drawer');
    const drTitle = $('sd-title');
    const drSub = $('sd-sub');
    const drPanels = {
        eq: $('sd-panel-eq'),
        tags: $('sd-panel-tags'),
    };
    const DR_META = {
        eq: ['12-Band Parametric EQ', 'Drag nodes for 0 ms live audition · Scroll = Q · Double-click = add/remove · Ctrl+Z = undo · Space = play · 1/2 = A/B'],
        tags: ['Metadata Tags & Export Options', 'Written into WAV (INFO + ID3), FLAC, OGG, MP3 and M4A'],
    };

    function openDrawer(which) {
        if (which === 'fixes' || which === 'analysis') {
            closeDrawer();
            setStage('sweep');
            return;
        }
        if (!drawer || !veil || !drPanels[which]) return;
        state.drawer = which;
        const isEq = which === 'eq';
        drawer.classList.toggle('is-eq-modal', isEq);
        veil.classList.toggle('is-eq-veil', isEq);
        Object.entries(drPanels).forEach(([k, el]) => { if (el) el.hidden = k !== which; });
        const [t, s] = DR_META[which] || ['Inspector', ''];
        if (drTitle) drTitle.textContent = t;
        if (drSub) drSub.textContent = s;
        veil.hidden = false;
        drawer.hidden = false;
        requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
    }
    function closeDrawer() {
        state.drawer = null;
        if (veil) { veil.hidden = true; veil.classList.remove('is-eq-veil'); }
        if (drawer) { drawer.hidden = true; drawer.classList.remove('is-eq-modal'); }
        syncCleanupCollapse();
        syncTelemetry();
    }
    document.querySelectorAll('[data-open-drawer]').forEach((b) => {
        b.addEventListener('click', () => openDrawer(b.dataset.openDrawer));
    });
    $('sd-close')?.addEventListener('click', closeDrawer);
    veil?.addEventListener('click', closeDrawer);
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && drawer && !drawer.hidden) closeDrawer();
    });

    // Signal Chain jump buttons -> open the right stage tab, drawer panel, or Bento zone.
    window.shimmerOpenTarget = (key) => {
        if (work.hidden) return false;
        if (key === 'trim') { setStage('trim'); return true; }
        if (key === 'hear') { setStage('sweep'); return true; }
        if (key === 'eq') { openDrawer('eq'); return true; }
        if (key === 'mastering' || key === 'output') {
            closeDrawer();
            const el = work.querySelector(key === 'mastering' ? '.bzone.z-sound' : '.bzone.z-out');
            if (el) {
                el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                el.classList.add('flash');
                setTimeout(() => el.classList.remove('flash'), 1200);
            }
            return true;
        }
        return false;
    };

    // Public hooks called from single.js
    function newSong() {
        state.findings = [];
        state.listenHints = [];
        state.baseFixes = {};
        state.autoStyle = 'standard';
        state.userTouchedFix = false;
        state.sweepPhase = 'idle';
        state.sweepDetail = '';
        macroBtns.forEach((b) => b.classList.toggle('active', Number(b.dataset.macro) === 1));
        const empty = $('stage-report-empty');
        if (empty) empty.hidden = false;
        setStage('wave');
        sync();
    }

    function setListenHints(hints) {
        state.listenHints = Array.isArray(hints) ? hints : [];
        renderSweepStrip();
        renderDetectors();
        renderListenHintsCard();
    }

    function setSweepStatus(phase, detail = '') {
        state.sweepPhase = phase || 'idle';
        state.sweepDetail = detail || '';
        renderSweepStrip();
        renderDetectors();
        syncMacroLabel();
        syncTelemetry();
    }

    function userEdit() {
        state.userTouchedFix = true;
        if (picker) state.baseFixes = picker.amounts();
        syncCleanupCollapse();
        renderDetectors();
        renderSweepStrip();
        syncMacroLabel();
        syncTelemetry();
    }

    function setFindings(findings) {
        state.findings = Array.isArray(findings) ? findings : [];
        const base = {};
        state.findings.forEach((f) => {
            if (f.amount != null) base[f.card] = Math.max(base[f.card] || 0, Math.round(f.amount * 100));
        });
        state.baseFixes = base;

        // In Regular Mix mode, keep AI cleanup bypassed unless the user explicitly enabled a fix.
        if (state.intent === 'regular' && !state.userTouchedFix && picker) {
            const zero = {};
            Object.keys(picker.amounts()).forEach((k) => { zero[k] = 0; });
            picker.setAmounts(zero, 'you');
        }

        // Transparent Auto Style recommendation from Analyze findings
        state.autoStyle = computeAutoStyle();

        sync();
    }

    function computeAutoStyle() {
        const hasAir = state.findings.some((f) => f.card === 'air');
        const hasHarsh = state.findings.some((f) => f.card === 'harshness');
        if (hasHarsh) return 'warm_analog';
        if (hasAir) return isAiFlagged() ? 'vocal_clarity' : 'crisp_punch';
        return 'standard';
    }

    function sync() {
        state.autoStyle = computeAutoStyle();
        const specAiBtn = $('spec-ai-toggle');
        if (specAiBtn) {
            const c = getCombInfo() || {};
            const isSpec = state.stage === 'spec' || state.stage === 'both';
            specAiBtn.hidden = !(isSpec && c.detected);
        }
        renderStyleGrid();
        syncTonePills();
        syncCleanupCollapse();
        renderDetectors();
        renderSweepStrip();
        renderListenHintsCard();
        syncMacroLabel();
        syncTelemetry();
        syncTrimStatus();
    }

    setIntent(state.intent, { applyFixes: false, triggerSweep: false });
    sync();

    return {
        getIntent: () => state.intent,
        newSong,
        setSweepStatus,
        userEdit,
        setFindings,
        setListenHints,
        sync,
        openDrawer,
        closeDrawer,
        setStage,
    };
}
