// single.js — Orchestrates the Single-File tab.

import { renderControls, CONTROL_SPEC as ADV_SPEC, GROUPS as ADV_GROUPS } from './controls.js';
import { initPresetSelect, presetToSliderValues, runAutoDetect } from './preset.js';
import {
    submitProcess, cancelJob, fetchRecipe, fetchRecipes, fetchRecipesInfo, recipeDownloadUrl,
    openSSE, fetchMetrics, resultUrl,
    fetchTonePlan, fetchToneFamilies, uploadFile, loadLocalFile, dropSession, renderPreview,
    browseFolder, revealPath, updateJobTags, saveJobToFolder,
} from './api.js';
import { initReviewQueue } from './queue.js';
import { initTagEditor } from './tag-editor.js';
import { makeSettingsSaver, loadSettings } from './settings.js';
import { openHelp } from './help.js';
import { createUnifiedPlayer, fmtTime } from './visualizer.js';
import { initEqPanel } from './eq.js';
import { PHASES as CHAIN_PHASES } from './chain.js';
import { processModal } from './progress-chain.js';
import { initTrim } from './trim.js';
import { initReport } from './report.js';
import { initFaultPicker } from './fault-picker.js';
import { loadRules, loudnessLufs, stagePhases } from './rules.js';
import { NAMES as SIZE_NAMES, downloadBlock, fitsSub, judge, mb as fmtMB, mmss,
         renderSizeLine, verdictTitle } from './size-limit.js';
import { initReferenceMatch } from './reference-match.js';
import { initQuickMaster } from './quick-master.js';
import { initStudioBoard } from './studio-board.js';
import { initShimmerChime, playShimmerChime } from './shimmer-chime.js';
import { reportError, renderInlineError } from './errors.js';

// The progress window's colours for the engine's stages (the stage list
// itself comes from /api/rules). Signal order runs around the colour wheel.

const PREVIEW_DEBOUNCE_MS = 1500;
const LIVE_SYNC_DEBOUNCE_MS = 1500;
const PREVIEW_CACHE_MAX = 96;
const STREAM_FIRST_CHUNK_S = 5;
const STREAM_CHUNK_S = 15;
const TILT_DB = { warmer: -2.0, warm: -1.0, neutral: 0.0, bright: 1.0, brightest: 2.0 };


export async function initSingleTab() {
    const $ = (id) => document.getElementById(id);
    const RULES = await loadRules();

    const dropzone     = $('dropzone');
    const fileInput    = $('file-input');
    const pickBtn      = $('pick-file-btn');
    const selectedFile = $('selected-file');
    const presetSelect = $('preset-select');
    const presetDesc   = $('preset-desc');
    const autoBtn      = $('analyze-btn');
    const masterEnabled = $('master-enabled');
    const masterTarget  = $('master-target');
    const masterIntensity = $('master-intensity');
    const masterTilt = $('master-tilt');
    const masteringReadout = $('mastering-readout');
    const preserveVolCard = $('preserve-vol-card');
    const abLoudnessMatch = $('ab-loudness-match');
    const stepUpload = $('step-upload');
    const stepAnalyze = $('step-analyze');
    const stepProcess = $('step-process');
    const slidersHost  = $('sliders-host');
    const preserveVol  = $('preserve-vol');
    const trimSilence  = $('trim-silence');
    const rememberSettings = $('remember-settings');
    const outputFormat = $('output-format');
    // Settings tab, Downloads: automatic download and the download
    // location (the browser, or a folder the server writes into). Read
    // through downloadPrefs() / activeSaveFolder().
    const dlAuto        = $('dl-auto');
    const dlLocBrowser  = $('dl-location-browser');
    const dlLocFolder   = $('dl-location-folder');
    const dlState       = $('dl-state');
    const keepGenTags   = $('keep-gen-tags');
    const sweepChimeToggle = $('sweep-chime-toggle');
    const testChimeBtn  = $('test-chime-btn');
    const sweepChimeEnabled = () => (!sweepChimeToggle || sweepChimeToggle.checked);
    initShimmerChime();
    const settingsSeedsPath = $('settings-seeds-path');
    const settingsOpenSeedsBtn = $('settings-open-seeds-btn');
    const doneSaveSeedBtn = $('done-save-seed-btn');
    let centralRecipesDir = '';
    const sizeLimitOn   = $('size-limit-on');
    const sizeLimitMb   = $('size-limit-mb');
    const sizeLine      = $('size-line');

    // ── The size limit (Settings · Downloads) ────────────────────────
    // How big the file will be, under Format in Output: the engine renders
    // three windows as the export will be (POST /api/size) and this tab
    // compares the result with the limit. Asked again when settings change;
    // a format change only re-judges, since every format comes back at once.
    const sizeState = { timer: null, key: '', sizes: null, durationS: 0, judged: null };
    // Tone target (Standard, built-in or a reference track), set up with the
    // cards below; null until then, so early calls see the default.
    let refMatch = null;
    function sizeLimit() {
        const n = Math.round(Number(sizeLimitMb && sizeLimitMb.value));
        return { enabled: !!(sizeLimitOn && sizeLimitOn.checked), mb: n >= 1 ? n : 50 };
    }
    function scheduleSizeCheck(delay = 700) {
        clearTimeout(sizeState.timer);
        // Early in loading, parts of this tab may not exist yet: skip, and
        // the next settings change asks again.
        sizeState.timer = setTimeout(() => { checkSize().catch(() => {}); }, delay);
    }
    async function checkSize() {
        const lim = sizeLimit();
        const sid = previewState.sessionId;
        if (!lim.enabled || !sid) { renderSize(); return; }
        const payload = {
            session_id: sid,
            preset: presetSelect.value,
            preset_strength: currentStrength(),
            overrides: controls.getValues(),
            preserve_volume: preserveVol.checked && !masterEnabled.checked,
            mastering: masteringPayload(),
            eq: eqPanel.getPayload(),
            repair: repairPayload(),
            comb_clean: combCleanEnabled(),
            ...picker.payload(),
        };
        const key = JSON.stringify(payload);
        if (key !== sizeState.key || !sizeState.sizes) {
            sizeState.key = key;
            if (sizeLine && !sizeState.sizes) {
                sizeLine.hidden = false;
                sizeLine.textContent = 'Working out the size…';
            }
            try {
                const r = await fetch('/api/size', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: key,
                });
                if (!r.ok) throw new Error(`size ${r.status}`);
                const d = await r.json();
                if (key !== sizeState.key) return;          // the settings moved on
                sizeState.sizes = d.sizes;
                sizeState.durationS = d.duration_s;
            } catch (_) {
                sizeState.sizes = null;
            }
        }
        renderSize();
    }
    function renderSize() {
        const lim = sizeLimit();
        sizeState.judged = (lim.enabled && sizeState.sizes)
            ? judge(sizeState.sizes, outputFormat.value, lim.mb) : null;
        renderSizeLine(sizeLine, sizeState.judged, sizeState.durationS, pickFormat);
        syncInspectorStates();
    }
    function forgetSizes() {
        sizeState.key = '';
        sizeState.sizes = null;
        renderSize();
    }
    // A suggestion only changes the format; the user runs it.
    function pickFormat(key) {
        outputFormat.value = key;
        outputFormat.dispatchEvent(new Event('change'));
    }
    const saveFolder    = $('save-folder');
    const saveFolderRow = $('save-folder-row');
    const browseSaveBtn = $('browse-save-btn');
    const zoneSaveDest  = $('zone-save-dest');
    let recentSaveFolders = [];
    const processBtn   = $('process-btn');
    const progressEl   = $('progress');
    const strengthEl   = $('preset-strength');
    const strengthValEl = $('preset-strength-value');

    const audioOrig = $('audio-original');
    const audioProc = $('audio-processed');
    const audioDiff = $('audio-diff');
    const metricsBox = $('metrics-box');
    // Renders the stat readout. Accepts a string, an array of strings (one
    // unlabeled row), or an array of {label, chips} groups (one labeled
    // row each; empty groups are skipped). Empty input hides the box.
    function setMetrics(items) {
        metricsBox.innerHTML = '';
        const list = items == null ? [] : (Array.isArray(items) ? items : [String(items)]);
        const isGrouped = list.length > 0 &&
            list.every(g => g && typeof g === 'object' && Array.isArray(g.chips));
        const groups = isGrouped ? list : [{ label: '', chips: list }];
        let count = 0;
        for (const g of groups) {
            const chips = g.chips.map(s => String(s).trim()).filter(s => s.length > 0);
            if (!chips.length) continue;
            const row = document.createElement('div');
            row.className = 'metric-row';
            if (g.label) {
                const lab = document.createElement('span');
                lab.className = 'metric-row-label';
                lab.textContent = g.label;
                row.appendChild(lab);
            }
            for (const text of chips) {
                const chip = document.createElement('span');
                chip.className = 'metric-chip';
                if (/^Error\b/i.test(text)) chip.classList.add('err');
                chip.textContent = text;
                chip.title = text;
                row.appendChild(chip);
            }
            metricsBox.appendChild(row);
            count += chips.length;
        }
        metricsBox.hidden = count === 0;
    }
    // The Release check card (shimmer/release.py grades, this draws): a
    // verdict pill, one line per check, then how loud it plays on each
    // service. Hidden when a run was not mastered.
    const releaseCard = $('release-card');
    const releaseVerdict = $('release-verdict');
    const releaseList = $('release-list');
    const releasePlatforms = $('release-platforms');
    function releaseVerdictText(rel) {
        if (rel.status === 'pass') return '✓ Ready to upload';
        if (rel.status === 'fail') return `✕ Not ready · ${rel.failed} problem${rel.failed === 1 ? '' : 's'}`;
        return `⚠ ${rel.warned} thing${rel.warned === 1 ? '' : 's'} to look at`;
    }
    function renderReleaseCard(rel) {
        if (!releaseCard) return;
        if (!rel || !Array.isArray(rel.checks) || !rel.checks.length) {
            releaseCard.hidden = true;
            return;
        }
        releaseVerdict.textContent = releaseVerdictText(rel);
        releaseVerdict.className = `rc-verdict ${rel.status}`;
        releaseList.innerHTML = '';
        const glyph = { pass: '✓', warn: '!', fail: '✕', info: 'i' };
        for (const c of rel.checks) {
            const li = mkEl('li', `rc-row ${c.status}`);
            // Value and advice flow together in one column, so the advice
            // wraps under the value instead of into a sliver.
            const text = mkEl('span', 'rc-text');
            text.append(mkEl('span', 'rc-value', c.value || ''));
            if (c.detail) text.append(mkEl('span', 'rc-detail', c.detail));
            li.append(mkEl('span', 'rc-icon', glyph[c.status] || '·'),
                      mkEl('span', 'rc-label', c.label),
                      text);
            releaseList.appendChild(li);
        }
        releasePlatforms.innerHTML = '';
        const plats = Array.isArray(rel.platforms) ? rel.platforms : [];
        releasePlatforms.hidden = plats.length === 0;
        if (plats.length) {
            releasePlatforms.appendChild(mkEl('span', 'rc-plat-label', 'How loud it plays'));
            for (const p of plats) {
                const chip = mkEl('span', 'rc-chip', `${p.name}: ${p.note}`);
                chip.title = `${p.name} normalises to ${p.target_lufs} LUFS`;
                releasePlatforms.appendChild(chip);
            }
        }
        releaseCard.hidden = false;
    }
    const autoDetectResults = $('auto-detect-results');
    // Step 2 in the dock: runs Analyze and jumps to the Analysis card,
    // then shows the verdict as a green status. Same for the card header.
    const analyzeDockBtn = $('analyze-dock-btn');
    const analysisCard = $('analysis-card');
    const analysisStatus = $('analysis-status');
    function setAnalyzeDock(state, text = '') {
        if (!analyzeDockBtn) return;
        analyzeDockBtn.classList.toggle('busy', state === 'busy');
        analyzeDockBtn.classList.toggle('done', state === 'done');
        const label = analyzeDockBtn.querySelector('.adb-text');
        const step = analyzeDockBtn.querySelector('.adb-step');
        if (label) label.textContent = state === 'busy' ? 'Analyzing…'
            : state === 'done' ? 'View analysis' : 'Analyze';
        if (step) step.textContent = state === 'done' ? '✓' : '2';
        analyzeDockBtn.title = state === 'done'
            ? 'Analysis is done. Opens the results in the workspace.'
            : 'Listens to your track and picks the best cleanup preset. Jumps to the Analysis card.';
        if (analysisStatus) {
            analysisStatus.hidden = state !== 'done';
            analysisStatus.textContent = state === 'done' ? `Ready · ${text}` : '';
        }
        if (analysisExpandBtn) analysisExpandBtn.hidden = state !== 'done';
        syncSheetStatus();
    }
    // The slow detectors (POST /api/detect: Sibilance, Harshness), run
    // once per song after the upload. The promise gives their findings,
    // [] if they could not run; `onStatus` hears what is being listened
    // for while they run.
    let slowDetectFor = null;
    let slowDetectPromise = null;
    let slowDetectStatus = () => {};
    function slowDetect(sid) {
        if (!sid) return Promise.resolve([]);
        if (slowDetectFor === sid && slowDetectPromise) return slowDetectPromise;
        slowDetectFor = sid;
        const ask = async () => {
            const res = await fetch('/api/detect', {
                method: 'POST',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({session_id: sid}),
            });
            return res.ok ? res.json() : {ready: true, findings: []};
        };
        slowDetectPromise = (async () => {
            try {
                let r = await ask();
                if (!r.ready) {
                    await new Promise((resolve) => openSSE(`/api/progress/${r.job_id}`, {
                        onMessage: (msg) => {
                            if (msg.detail && slowDetectFor === sid) slowDetectStatus(msg.detail);
                        },
                        onDone: resolve,
                        onError: resolve,
                    }));
                    r = await ask();
                }
                if (r.ready && studioBoard && previewState.sessionId === sid) {
                    studioBoard.setListenHints(r.listen_hints || []);
                }
                return r.ready ? (r.findings || []) : [];
            } catch (_) {
                return [];
            }
        })();
        return slowDetectPromise;
    }
    // The upload's findings, so the slow ones can be added to them.
    let uploadFindings = [];

    // The file in the workspace. Declared here, ahead of every helper
    // that reads it: settings restore fires a preset change during
    // startup, and that path (pushSettings -> syncDockStatus) used to
    // hit "Cannot access 'currentFile' before initialization".
    let currentFile = null;
    let currentFileDigest = null;
    let draftSaveTimer = null;
    let lastDraftSig = '';
    let reviewQueue = null;
    let autoSweptSid = null;
    let recipeRestoredSid = null;
    const combCleanToggle = $('comb-clean-toggle');
    let lastCombAnalysis = null;
    let safeAirUndo = null;
    let applyingSafeAir = false;
    const specSoloPill    = $('spec-solo-pill');
    const specSoloLbl     = $('spec-solo-lbl');
    const specSolo = { audio: null, idx: -1, seq: 0, url: '', startS: 0, rafId: 0, resumeSongOnStop: false, sig: null };
    const aiTrebleGuard = $('ai-treble-guard');
    const atgIco = $('atg-ico');
    const atgTitle = $('atg-title');
    const atgSub = $('atg-sub');
    const atgActions = $('atg-actions');
    // What stage 3 will do, from the live controls (never a stale copy):
    // the fixes the cards turn on, and master target or cleaning only.
    const dockStatus = $('dock-status');
    function fixesSummary() {
        let fixes = {};
        try { fixes = picker.payload().fixes || {}; } catch (_) { return ''; }
        const cards = (RULES && RULES.cards) || [];
        const names = Object.entries(fixes).filter(([, amount]) => amount > 0)
            .map(([key]) => (cards.find((c) => c.key === key) || {}).label || key);
        if (!names.length) return 'no fixes';
        return names.length <= 2 ? names.join(' + ') : `${names.length} fixes`;
    }
    function syncDockStatus() {
        if (!dockStatus) return;
        if (!currentFile) { dockStatus.hidden = true; return; }
        let tail = 'cleaning only';
        if (masterEnabled.checked) {
            if (masterTarget && masterTarget.dataset.custom === '1' && masterTarget.dataset.customLufs) {
                const v = Math.abs(Number(masterTarget.dataset.customLufs)).toFixed(1);
                tail = `master to Custom (−${v} LUFS)`;
            } else {
                const opt = masterTarget.options[masterTarget.selectedIndex];
                const t = opt ? opt.text : '';
                const short = t.includes(')') ? t.slice(0, t.indexOf(')') + 1) : t;
                tail = `master to ${short}`;
            }
        }
        const fixes = fixesSummary();
        dockStatus.textContent = fixes ? `${fixes} · ${tail}` : tail;
        dockStatus.hidden = false;
    }

    function jumpToAnalysis() {
        if (typeof studioBoard !== 'undefined' && studioBoard) studioBoard.setStage('sweep');
        if (!analysisCard) return;
        analysisCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
        analysisCard.classList.remove('flash');
        void analysisCard.offsetWidth;   // restart the animation
        analysisCard.classList.add('flash');
    }
    if (analyzeDockBtn) {
        analyzeDockBtn.addEventListener('click', () => {
            if (typeof studioBoard !== 'undefined' && studioBoard) {
                studioBoard.setStage('sweep');
            }
            if (analyzeDockBtn.classList.contains('done')) return;
            if (!analyzeDockBtn.classList.contains('busy')) autoBtn.click();
        });
    }

    // ── Analysis workspace: the results slide up over the page ───────
    // The result nodes are moved into the sheet while it is open and
    // moved back into the card on close, so there is one copy and a
    // re-run of Analyze while the sheet is open renders into the sheet.
    const analysisSheet = $('analysis-sheet');
    const analysisSheetBody = $('analysis-sheet-body');
    const analysisSheetStatus = $('analysis-sheet-status');
    const analysisSheetClose = $('analysis-sheet-close');
    const analysisSheetLoop = $('analysis-sheet-loop');
    const analysisHome = $('analysis-home');
    const analysisExpandBtn = $('analysis-expand-btn');
    const tagsEnabled = $('tags-enabled');
    const tagTitle = $('tag-title');
    const tagTitleHint = $('tag-title-hint');
    const tagFields = {
        artist: $('tag-artist'), album_artist: $('tag-album-artist'), album: $('tag-album'),
        genre: $('tag-genre'), year: $('tag-year'), track: $('tag-track'),
        copyright: $('tag-copyright'), isrc: $('tag-isrc'),
    };
    const tagsKeep = $('tags-keep');
    const tagsNotes = $('tags-notes');
    const tagsCard = $('tags-sec');
    const repairListHost = $('repair-list');
    let sheetCloseTimer = null;

    function placeAnalysisSheet() {
        if (!analysisSheet) return;
        const bridge = document.querySelector('.bridge');
        const rail = document.querySelector('.rail');
        const bottom = bridge ? bridge.getBoundingClientRect().height : 0;
        const left = rail ? rail.getBoundingClientRect().width : 0;
        analysisSheet.style.bottom = `${bottom}px`;
        analysisSheet.style.left = `${left}px`;
        analysisSheet.style.maxHeight = `calc(100dvh - ${bottom + 52}px)`;
    }
    function syncSheetStatus() {
        if (!analysisSheetStatus || !analysisStatus) return;
        analysisSheetStatus.hidden = analysisStatus.hidden;
        analysisSheetStatus.textContent = analysisStatus.textContent;
    }
    function openAnalysisSheet() {
        if (!analysisSheet || !analysisSheetBody) return;
        if (sheetCloseTimer) { clearTimeout(sheetCloseTimer); sheetCloseTimer = null; }
        placeAnalysisSheet();
        analysisSheetBody.append(autoDetectResults, repairListHost);
        syncSheetStatus();
        analysisSheet.hidden = false;
        requestAnimationFrame(() => analysisSheet.classList.add('open'));
        if (analysisSheetClose) analysisSheetClose.focus();
    }
    function closeAnalysisSheet(immediate = false) {
        if (!analysisSheet || analysisSheet.hidden) return;
        analysisSheet.classList.remove('open');
        const finish = () => {
            sheetCloseTimer = null;
            analysisSheet.hidden = true;
            if (analysisHome) analysisHome.after(autoDetectResults, repairListHost);
        };
        if (immediate) finish();
        else sheetCloseTimer = setTimeout(finish, 240);
    }
    if (analysisSheetClose) analysisSheetClose.addEventListener('click', () => closeAnalysisSheet());
    if (analysisExpandBtn) analysisExpandBtn.addEventListener('click', openAnalysisSheet);
    if (analysisSheetLoop) {
        analysisSheetLoop.addEventListener('click', () => {
            // Switch to an explicit 20 s loop parked on the worst stretch
            // the analysis found.
            previewState.anchorMode = 'auto';
            if (previewWindow && previewWindow.value === 'full') {
                previewWindow.value = '20';
                stopStreamEngine();
                player.exitStream();
                syncPreviewControlsUI();
            }
            if (!previewState.active) {
                previewToggle.checked = true;
                applyPreviewToggle(true);
            } else {
                doPreviewRender();
            }
        });
    }
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && analysisSheet && !analysisSheet.hidden) closeAnalysisSheet();
    });
    window.addEventListener('resize', () => {
        if (analysisSheet && !analysisSheet.hidden) placeAnalysisSheet();
    });
    const downloadLink = $('download-link');
    const doneBanner = $('done-banner');
    const doneChips = $('done-chips');
    const doneFixBtn = $('done-fix-title-btn');
    const doneFixRow = $('done-fix-row');
    const doneFixInput = $('done-fix-input');
    const doneFixRenameChk = $('done-fix-rename-chk');
    const doneFixSaveBtn = $('done-fix-save-btn');
    const doneFixFolderBtn = $('done-fix-folder-btn');
    const doneFixMsg = $('done-fix-msg');

    // ── Advanced controls drawer ─────────────────────────────────────
    const advOpenBtn  = $('advanced-open-btn');
    const advDrawer   = $('advanced-drawer');
    const advBackdrop = $('advanced-drawer-backdrop');
    const advCloseBtn = $('advanced-close');

    const advContext = $('adv-context');
    const advLive = $('adv-live');
    const advResetAll = $('adv-reset-all');
    const advFocus = $('adv-focus');
    let advLastFocus = null;

    function openAdvancedDrawer() {
        advDrawer.hidden = false;
        advBackdrop.hidden = false;
        syncAdvancedBaseline();
        syncAdvancedHeader();
        renderAdvFocus(null);
        advLastFocus = document.activeElement;
        const first = advDrawer.querySelector('input[type="range"]');
        if (first) first.focus({ preventScroll: true });
    }
    function closeAdvancedDrawer() {
        advDrawer.hidden = true;
        advBackdrop.hidden = true;
        if (advLastFocus && advLastFocus.focus) advLastFocus.focus({ preventScroll: true });
    }
    advOpenBtn.addEventListener('click', openAdvancedDrawer);
    advCloseBtn.addEventListener('click', closeAdvancedDrawer);
    advBackdrop.addEventListener('click', closeAdvancedDrawer);
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && !advDrawer.hidden) closeAdvancedDrawer();
    });
    if (advResetAll) {
        advResetAll.addEventListener('click', () => {
            if (controls.resetAll()) { pushSettings(); schedulePreviewRender(); }
            syncAdvancedHeader();
        });
    }

    // The preset's values at the current strength: the tick under every
    // slider, and what "changed" is measured against.
    function syncAdvancedBaseline() {
        const preset = byName.get(presetSelect.value);
        if (!preset) return;
        controls.setBaseline(presetToSliderValues(preset, currentStrength()));
    }
    function syncAdvancedHeader() {
        // Only while the pane is open: it is refreshed on open, and the
        // page's own init sets sliders long before the labels exist.
        if (!advContext || !advDrawer || advDrawer.hidden) return;
        const changed = controls.getChanged();
        const preset = labelOf(presetSelect.value);
        const pct = Math.round(currentStrength() * 100);
        advContext.textContent = changed.length
            ? `${preset} · ${pct}% · ${changed.length} control${changed.length === 1 ? '' : 's'} overridden for this run`
            : `${preset} · ${pct}% · preset values. Move a slider to override it for this run.`;
        if (advResetAll) advResetAll.hidden = changed.length === 0;
        if (advLive) {
            const live = !!(previewState && previewState.active);
            advLive.textContent = live ? 'Live · you hear each change in about a second'
                : 'Live loop is off · turn it on under the player to hear changes as you move';
            advLive.classList.toggle('on', live);
        }
    }

    // Focus panel: the control under the pointer or keyboard, its meaning,
    // where it sits on the chain, and the preset value against the current one.
    function renderAdvFocus(spec, state) {
        if (!advFocus) return;
        advFocus.innerHTML = '';
        const chain = mkEl('div', 'af-chain');
        const phase = spec ? (ADV_GROUPS.find((g) => g.key === spec.group) || {}).phase : null;
        CHAIN_PHASES.forEach(([key, label, color]) => {
            const node = mkEl('span', `af-node${phase === key ? ' on' : ''}`);
            node.style.setProperty('--phase', color);
            node.title = label;
            chain.appendChild(node);
        });
        if (!spec) {
            const changed = controls.getChanged();
            advFocus.appendChild(mkEl('div', 'af-kicker', changed.length ? 'Overridden for this run' : 'How to read this pane'));
            if (changed.length) {
                const list = mkEl('div', 'af-changed');
                changed.forEach((c) => {
                    const row = mkEl('div', 'af-changed-row');
                    row.append(mkEl('span', 'af-changed-label', c.label),
                               mkEl('span', 'af-changed-vals', `${c.baselineText} → ${c.valueText}`));
                    list.appendChild(row);
                });
                advFocus.appendChild(list);
                advFocus.appendChild(mkEl('div', 'af-note', 'Double-click a slider to put it back on the preset. Reset all is at the top.'));
            } else {
                advFocus.appendChild(mkEl('div', 'af-title', 'Hover or tab to a control'));
                advFocus.appendChild(mkEl('div', 'af-short',
                    'This panel explains it: what it does, when to move it, and where it sits in the chain. ' +
                    'The tick under each slider is the preset\u2019s value at the current strength. ' +
                    'Double-click a slider to go back to it. Shift + arrow keys move ten steps.'));
            }
            advFocus.appendChild(mkEl('div', 'af-chain-label', 'The chain'));
            advFocus.appendChild(chain);
            return;
        }
        const g = ADV_GROUPS.find((x) => x.key === spec.group) || { title: spec.group };
        advFocus.appendChild(mkEl('div', 'af-kicker', `${g.title} · ${spec.module || ''}`));
        advFocus.appendChild(mkEl('div', 'af-title', spec.label));
        if (spec.gloss) advFocus.appendChild(mkEl('div', 'af-gloss', spec.gloss));
        if (spec.help && spec.help.short) advFocus.appendChild(mkEl('div', 'af-short', spec.help.short));
        if (spec.help) {
            const list = mkEl('div', 'af-list');
            const up = mkEl('div', 'af-item');
            up.append(mkEl('b', null, 'Move it right when'), mkEl('span', null, spec.help.when_up || ''));
            const dn = mkEl('div', 'af-item');
            dn.append(mkEl('b', null, 'Move it left when'), mkEl('span', null, spec.help.when_down || ''));
            list.append(up, dn);
            advFocus.appendChild(list);
            if (spec.help.typical) advFocus.appendChild(mkEl('div', 'af-typical', `Typical ${spec.help.typical}`));
        }
        if (state) {
            const vals = mkEl('div', 'af-values');
            vals.append(mkEl('span', 'af-val', `Now ${state.valueText}`));
            if (state.baselineText != null) {
                vals.append(mkEl('span', `af-val base${state.changed ? '' : ' same'}`,
                    state.changed ? `Preset ${state.baselineText}` : 'On the preset value'));
            }
            advFocus.appendChild(vals);
        }
        advFocus.appendChild(mkEl('div', 'af-chain-label', 'Where it acts on the chain'));
        advFocus.appendChild(chain);
    }

    // ── Preset description: collapsed to 2 lines, click to expand ────
    presetDesc.addEventListener('click', () => {
        presetDesc.classList.toggle('expanded');
    });
    document.addEventListener('click', (e) => {
        if (!presetDesc.contains(e.target)) {
            presetDesc.classList.remove('expanded');
        }
    });

    const previewToggle  = $('preview-toggle');
    const previewControls = $('preview-controls');
    const previewWindow  = $('preview-window');
    const previewHereBtn = $('preview-here-btn');
    const previewStatus  = $('preview-status');
    const previewExplainer = $('preview-explainer');
    const previewToggleRow = $('preview-toggle-row');

    // One-time discoverability nudge: the first time the user edits a
    // setting with Live off, point them at the toggle. Persisted so it
    // never fires again on any later visit.
    const NUDGE_KEY = 'shimmer.previewNudgeSeen';
    let previewNudged = false;  // this session, avoid repeat pulses
    let wantTrack = null;       // Processed / Removed, clicked before a render: play it when one lands
    const nudgeSeen = () => {
        try { return !!localStorage.getItem(NUDGE_KEY); } catch (_) { return false; }
    };
    const markNudgeSeen = () => {
        try { localStorage.setItem(NUDGE_KEY, '1'); } catch (_) {}
    };
    const DEFAULT_EXPLAINER =
        'Full-song live preview streams automatically — seek anywhere or switch to a loop.';

    // Explainer shows only while Live is off; when Live is on the status
    // pill (rendering / live / error) carries the state instead.
    function showPreviewExplainer(text, nudge) {
        if (!previewExplainer) return;
        previewExplainer.textContent = text;
        previewExplainer.classList.toggle('nudge', !!nudge);
        previewExplainer.hidden = false;
    }
    function syncPreviewExplainer() {
        if (!previewExplainer) return;
        if (previewState.active) {
            previewExplainer.hidden = true;          // status pill owns the row
        } else if (!previewExplainer.classList.contains('nudge')) {
            showPreviewExplainer(DEFAULT_EXPLAINER, false);
        } else {
            previewExplainer.hidden = false;         // keep the active nudge
        }
    }

    function maybePreviewNudge() {
        if (!currentFile || previewNudged || nudgeSeen()) return;
        previewNudged = true;
        markNudgeSeen();
        showPreviewExplainer('Hear that change instantly — turn on Live ↑', true);
        if (previewToggleRow) {
            previewToggleRow.classList.remove('nudge-pulse');
            void previewToggleRow.offsetWidth;       // restart the animation
            previewToggleRow.classList.add('nudge-pulse');
        }
    }

    let lastAnalysis = null;
    // Tone step (suggested EQ): the last plan, what it put into the EQ,
    // the family list from the server and the user's choices.
    let lastTonePlan = null;
    let toneAppliedBands = [];
    let toneApplied = false;
    let syncAnalysisChecklist = null;   // re-reads the Analysis checklist's rows
    const toneStrip = $('tone-strip');
    const stateEls = {
        eq: $('state-eq'), master: $('state-master'), output: $('state-output'), tags: $('state-tags'),
    };
    let toneFamilies = [];
    const toneState = { family: 'neutral', auto: true, amount: 1.0 };
    fetchToneFamilies().then((f) => { toneFamilies = f; });
    let lastFollowUp = null; // Analyze's second-pass suggestion, if any
    // Static-repair plan for the current file: the generator's fixed
    // tonal lines the server found, each with an `on` flag the user can
    // untick. Sent with every preview / process request; null = let the
    // server scan and decide.
    let lastRepair = null;
    let lastEdges = null;    // head/tail scan from the last upload
    let lastDips = [];       // level dips from the last upload (Trim snap points)
    let lastSmartTrim = null; // opt-in Smart Auto-Start / Auto-End plan from upload
    let lastMasteringReport = null;
    // Match deltas (processed LUFS minus original LUFS). Preview uses
    // per-render slice loudness; full uses whole-file metrics. `null`
    // means "no data yet for this state".
    let fullMatchDb = null;
    let previewMatchDb = null;
    // Analyze timeline (intensity bins over the whole file), kept so the
    // preview window can auto-anchor on the artifact-hot region.
    let lastTimeline = null;
    let player = null;

    const saveSettings = makeSettingsSaver();

    // ── Preview state ────────────────────────────────────────────────
    // Held across the entire single-tab lifetime; reset on file change.
    const previewState = {
        sessionId: null,
        durationS: 0,
        active: false,
        pausedForExport: false,  // true when Clean & Master paused Live Preview to play the export
        anchorS: 0,        // start of the loop window in source time
        anchorMode: 'auto',  // 'auto' = artifact-hot region; 'manual' = playhead
        windowS: 20,
        renderInflight: null,  // AbortController for the in-flight loop render
        renderPending: false,
        debounceTimer: null,
        originalBlobUrl: null,
        savedTime: 0,
        // Full-song progressive streaming state
        streamEpoch: 0,
        streamRunnerId: 0,      // unique ID per active pumpStreamQueue loop
        streamCtrl: null,       // AbortController for in-flight stream chunk
        streamRunning: false,
        streamQueue: [],        // [{start, end}]
        streamParamsKey: '',
        streamAudioKey: '',
        streamBasePayload: null,
        streamNeedTimer: null,  // debounce rapid scrubber drags
        needsRemoved: false,    // include_removed=true once user requests Removed track
        prepareJob: null,
        preparePromise: null,
        prepareFailed: false,
        lastToastedKey: '',     // audio paramsKey last toasted with "Your track has been Shimmered."
        renderedTilt: 'neutral',
        renderedEq: { enabled: false, bands: [] },
    };

    // Decoded render cache keyed by (window + params). Hits skip the
    // network and swap buffers instantly.
    const previewCache = new Map();  // key -> {processedBuf, removedBuf, meta}

    function currentStrength() {
        const v = parseFloat(strengthEl.value);
        return Number.isFinite(v) ? v : 1.0;
    }

    function renderStrengthBadge() {
        const v = currentStrength();
        strengthValEl.textContent = `${Math.round(v * 100)}%`;
    }
    renderStrengthBadge();

    // "What do you hear?": its picks go to the engine as fixes/auto. The
    // cards that live in Mastering (Loudness, Lack of air) set its controls.
    let quick = null;           // Quick master (quick-master.js), set just below
    const picker = await initFaultPicker({
        onChange: () => {
            pushSettings();
            schedulePreviewRender();
            if (syncAnalysisChecklist) syncAnalysisChecklist();
        },
        onUserEdit: () => { if (quick) quick.userEdit(); if (studioBoard) studioBoard.userEdit(); },
        // The card's Reset put Analyze's picks back: Quick master's
        // Clean-up follows them again.
        onResetToAnalyze: () => { if (quick) quick.useRecommended({ apply: false }); },
        onMasterCard: (key, on) => {
            if (!on && key === 'loudness') return;
            if (on && !masterEnabled.checked) {
                masterEnabled.checked = true;
                masterEnabled.dispatchEvent(new Event('change'));
            }
            if (key === 'loudness') {
                masterTarget.value = 'cd';
                masterTarget.dispatchEvent(new Event('change'));
            } else if (key === 'air') {
                masterTilt.value = on ? 'bright' : 'neutral';
                masterTilt.dispatchEvent(new Event('change'));
            }
        },
    });

    // Quick master: three sliders over the same settings (quick-master.js).
    quick = initQuickMaster({
        picker, masterEnabled, masterTarget, masterTilt,
        lufsOf: (key) => loudnessLufs(RULES, key),
        abMatched: () => abLoudnessMatch.checked,
        // What is on in Advanced that Quick does not show.
        advanced: () => {
            const out = [];
            let eq = null;
            try { eq = eqPanel.getPayload(); } catch (_) { return out; }   // not built yet at startup
            const bands = eq && eq.enabled ? (eq.bands || []).filter((b) => b.enabled !== false).length : 0;
            if (bands) out.push(`EQ ${bands} band${bands === 1 ? '' : 's'}`);
            if (refMatch && refMatch.mode() === 'reference') out.push('reference track');
            if (refMatch && refMatch.mode() === 'builtin') out.push('Built-in tone');
            if (masterEnabled.checked && masterIntensity.value !== 'med') {
                out.push(`Tone match ${masterIntensity.value === 'low' ? 'Low' : 'High'}`);
            }
            if (trimSilence.checked) out.push('silence trim');
            if (outputFormat.value !== 'wav') {
                out.push(outputFormat.options[outputFormat.selectedIndex].text.split(' \u2014')[0]);
            }
            return out;
        },
        // The first slider move on a song turns Live on, so you hear it
        // (respecting the 1.5 s grace window so quick adjustments settle first).
        firstMove: () => {
            if (currentFile && !previewState.active) {
                previewToggle.checked = true;
                applyPreviewToggle(true, { delayMs: PREVIEW_DEBOUNCE_MS });
            }
        },
        showAnalysis: () => {
            if (studioBoard) studioBoard.setStage('sweep');
            const card = $('analysis-card');
            if (card) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
        },
    });

    // ── Custom LUFS, Loudness Health & Key-4 Reference A/B Deck ──────
    const customLufsRange = $('custom-lufs-range');
    const customLufsVal   = $('custom-lufs-val');
    const customLufsGenres = $('custom-lufs-genres');
    const lhCard          = $('loudness-health');
    const lhBadge         = $('lh-badge');
    const lhHeadline      = $('lh-headline');
    const lhBarFill       = $('lh-bar-fill');
    const lhMetrics       = $('lh-metrics');
    const lhNote          = $('lh-note');
    const lhAutoFitBtn    = $('lh-autofit-btn');
    const lhTightenSubBtn = $('lh-tighten-sub-btn');
    const lhHearChorusBtn = $('lh-hear-chorus-btn');
    const lhUndoBtn       = $('lh-undo-btn');
    const refTrackTab     = $('ref-track-tab');
    let customLufs = null;
    let lastLoudnessHealth = null;
    let lhUndoState = null;  // { fileKey, targetKey, customLufs, eq }

    function fmtClockMinSec(sec) {
        if (!Number.isFinite(Number(sec)) || Number(sec) < 0) return '0:00';
        const total = Math.floor(Number(sec));
        return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
    }

    function captureLhUndo() {
        const fileKey = currentFile ? (currentFile.name || '') : '';
        if (lhUndoState && lhUndoState.fileKey === fileKey) return;
        const eq = eqPanel ? JSON.parse(JSON.stringify(eqPanel.getPayload())) : null;
        lhUndoState = {
            fileKey,
            targetKey: masterTarget ? masterTarget.value : '',
            customLufs,
            eq,
        };
    }

    function effectiveTargetLufs() {
        return customLufs != null ? customLufs : loudnessLufs(RULES, masterTarget.value);
    }

    function syncCustomLufsUI() {
        const val = effectiveTargetLufs();
        if (masterTarget) {
            if (customLufs != null) {
                masterTarget.dataset.custom = '1';
                masterTarget.dataset.customLufs = String(customLufs);
            } else {
                delete masterTarget.dataset.custom;
                delete masterTarget.dataset.customLufs;
            }
            masterTarget.dispatchEvent(new Event('loudness-custom-sync'));
        }
        if (customLufsRange) customLufsRange.value = String(Math.max(-16, Math.min(-6, val)));
        if (customLufsVal) {
            const num = Math.abs(val).toFixed(1);
            customLufsVal.textContent = customLufs != null ? `Custom −${num} LUFS` : `−${num} LUFS`;
        }
        if (customLufsGenres) {
            customLufsGenres.querySelectorAll('.cl-genre').forEach((btn) => {
                const gl = Number(btn.dataset.lufs);
                // Only highlight a genre pill when custom LUFS is active so a top preset
                // card and a genre pill never appear doubly selected at the same time.
                const inRange = customLufs != null && (
                    (gl === -11 && val >= -13.1 && val <= -10.0)
                    || (gl === -9 && val > -10.0 && val <= -8.0)
                    || (gl === -7.5 && val > -8.0)
                );
                btn.classList.toggle('active', inRange);
            });
        }
        if (player) player.setTargetLufs(val);
        if (typeof refDeck !== 'undefined' && refDeck) refDeck.applyGain();
        if (typeof studioBoard !== 'undefined' && studioBoard) studioBoard.sync();
        if (typeof syncDockStatus === 'function') syncDockStatus();
        if (typeof syncInspectorStates === 'function') syncInspectorStates();
    }

    function setCustomLufsValue(v, { notify = true } = {}) {
        const clamped = Math.round(Math.max(-16, Math.min(-6, Number(v))) * 10) / 10;
        if (!Number.isFinite(clamped)) return;
        // Snap cleanly to a preset card if it matches exactly, else keep custom
        const matchPreset = (RULES.loudness_targets || []).find((t) => Math.abs(t.lufs - clamped) < 0.05);
        if (matchPreset) {
            customLufs = null;
            if (masterTarget.value !== matchPreset.key) masterTarget.value = matchPreset.key;
        } else {
            customLufs = clamped;
        }
        if (!masterEnabled.checked) {
            masterEnabled.checked = true;
            updateMasteringUI();
        }
        syncCustomLufsUI();
        if (notify) {
            pushSettings();
            schedulePreviewRender();
        }
    }

    function renderLoudnessHealth(health) {
        lastLoudnessHealth = health || null;
        if (!lhCard) return;
        if (!health || !masterEnabled.checked) {
            lhCard.hidden = true;
            return;
        }
        const fileKey = currentFile ? (currentFile.name || '') : '';
        if (lhUndoState && lhUndoState.fileKey !== fileKey) {
            lhUndoState = null;
        }

        const stress = health.stress || 'clean';
        lhCard.dataset.stress = stress;
        lhCard.hidden = false;
        if (lhBadge) {
            lhBadge.textContent = stress === 'crushed' ? 'Squashed'
                : stress === 'pushed' ? 'Loud' : 'Punchy';
        }
        if (lhHeadline) {
            lhHeadline.textContent = health.headline || (
                stress === 'crushed' ? 'Peaks are getting squashed'
                : stress === 'pushed' ? 'Loud, with moderate limiting'
                : 'Open headroom and punch'
            );
        }
        if (lhBarFill) {
            const pct = typeof health.stress_pct === 'number'
                ? Math.max(8, Math.min(100, health.stress_pct))
                : (stress === 'crushed' ? 92 : stress === 'pushed' ? 62 : 28);
            lhBarFill.style.width = `${pct}%`;
        }

        const bits = [];
        if (typeof health.short_term_max_lufs === 'number') {
            bits.push(`Chorus −${Math.abs(health.short_term_max_lufs).toFixed(1)} LUFS`);
        }
        if (typeof health.total_peak_gr_db === 'number') {
            bits.push(`${health.total_peak_gr_db.toFixed(1)} dB cut`);
        }
        if (typeof health.plr_db === 'number') {
            bits.push(`PLR ${health.plr_db.toFixed(1)} dB`);
        }
        if (lhMetrics) lhMetrics.textContent = bits.join(' · ');

        const subExtra = (health.sub_heavy && health.cause !== 'sub_choking' && health.cause !== 'both')
            ? ` Sub-bass (25–60 Hz) is +${Number(health.sub_excess_db || 0).toFixed(1)} dB over bass body.`
            : '';
        if (lhNote) lhNote.textContent = (health.stress_note || '') + subExtra;

        // 1-click loudness ease-back button: shown when song is loud/squashed and a punchier target exists
        const curTarget = effectiveTargetLufs();
        const recLufs = (typeof health.recommended_lufs === 'number' && Number.isFinite(health.recommended_lufs))
            ? health.recommended_lufs : null;
        if (lhAutoFitBtn) {
            const showFit = stress !== 'clean' && recLufs !== null && recLufs <= curTarget - 0.35;
            lhAutoFitBtn.hidden = !showFit;
            if (showFit) {
                lhAutoFitBtn.textContent = `✦ Ease back to −${Math.abs(recLufs).toFixed(1)} LUFS`;
                lhAutoFitBtn.dataset.lufs = String(recLufs);
            }
        }

        if (lhTightenSubBtn) {
            const eq = eqPanel ? eqPanel.getPayload() : { enabled: false, bands: [] };
            const hasSubCut = eq.enabled && (eq.bands || []).some(
                (b) => b && b.enabled !== false && b.type === 'highpass' && Number(b.freq_hz) >= 30 && Number(b.freq_hz) <= 50
            );
            lhTightenSubBtn.hidden = hasSubCut || !(health.sub_heavy || stress === 'crushed');
        }

        if (lhHearChorusBtn) {
            const tLoud = typeof health.loudest_at_s === 'number' ? health.loudest_at_s : null;
            const showHear = Boolean(currentFile && tLoud !== null && Number.isFinite(tLoud));
            lhHearChorusBtn.hidden = !showHear;
            if (showHear) {
                lhHearChorusBtn.textContent = `Hear chorus (${fmtClockMinSec(tLoud)})`;
                lhHearChorusBtn.dataset.time = String(tLoud);
            }
        }

        if (lhUndoBtn) {
            lhUndoBtn.hidden = !(lhUndoState && lhUndoState.fileKey === fileKey);
        }
    }

    if (customLufsRange) {
        customLufsRange.addEventListener('input', () => {
            const v = Number(customLufsRange.value);
            customLufs = v;
            syncCustomLufsUI();
        });
        customLufsRange.addEventListener('change', () => {
            setCustomLufsValue(Number(customLufsRange.value), { notify: true });
        });
    }
    if (customLufsGenres) {
        customLufsGenres.querySelectorAll('.cl-genre').forEach((btn) => {
            btn.addEventListener('click', () => {
                setCustomLufsValue(Number(btn.dataset.lufs), { notify: true });
            });
        });
    }
    if (lhAutoFitBtn) {
        lhAutoFitBtn.addEventListener('click', () => {
            const rec = Number(lhAutoFitBtn.dataset.lufs);
            if (!Number.isFinite(rec)) return;
            captureLhUndo();
            setCustomLufsValue(rec, { notify: true });
            if (lhUndoBtn) lhUndoBtn.hidden = false;
        });
    }
    if (lhTightenSubBtn) {
        lhTightenSubBtn.addEventListener('click', () => {
            if (!eqPanel) return;
            captureLhUndo();
            const cur = eqPanel.getPayload();
            const bands = Array.isArray(cur.bands) ? [...cur.bands] : [];
            const already = bands.some((b) => b && b.type === 'highpass' && Number(b.freq_hz) >= 30 && Number(b.freq_hz) <= 50);
            if (!already) {
                bands.unshift({ type: 'highpass', freq_hz: 35, gain_db: 0, q: 0.707, enabled: true });
            }
            const next = { enabled: true, bands };
            eqPanel.setPayload(next);
            applyLiveEqPreview(next);
            lhTightenSubBtn.hidden = true;
            if (lhUndoBtn) lhUndoBtn.hidden = false;
            pushSettings();
            schedulePreviewRender();
        });
    }
    if (lhHearChorusBtn) {
        lhHearChorusBtn.addEventListener('click', () => {
            if (!player || !currentFile) return;
            const t = Number(lhHearChorusBtn.dataset.time);
            if (!Number.isFinite(t)) return;
            const seekT = Math.max(0, t - 0.5);
            wantTrack = 'processed';
            if (!previewState.active && previewToggle) {
                previewToggle.checked = true;
                applyPreviewToggle(true);
            } else if (player.activeTrack !== 'processed') {
                player.setTrack('processed');
            }
            jumpToTime(seekT);
            player.play();
        });
    }
    if (lhUndoBtn) {
        lhUndoBtn.addEventListener('click', () => {
            if (!lhUndoState) return;
            const prev = lhUndoState;
            lhUndoState = null;
            if (masterTarget && prev.targetKey) masterTarget.value = prev.targetKey;
            customLufs = prev.customLufs;
            syncCustomLufsUI();
            if (eqPanel && prev.eq) {
                eqPanel.setPayload(prev.eq);
                applyLiveEqPreview(prev.eq);
            }
            lhUndoBtn.hidden = true;
            pushSettings();
            schedulePreviewRender();
        });
    }

    // Dedicated Key-4 Reference A/B audio deck (independent timeline from your song).
    const refDeck = {
        active: false,
        loaded: false,
        info: null,
        audio: null,
        ctx: null,
        gainNode: null,
        needsSeek: true,
        ensureAudio() {
            if (this.audio) return;
            this.audio = new Audio();
            this.audio.crossOrigin = 'anonymous';
            this.audio.loop = true;
            this.audio.addEventListener('loadedmetadata', () => {
                if (this.needsSeek && Number.isFinite(this.audio.duration) && this.audio.duration > 10) {
                    this.audio.currentTime = Math.min(this.audio.duration * 0.30, 45);
                    this.needsSeek = false;
                }
            });
            const syncPlayBtn = () => {
                if (!this.active) return;
                const pBtn = $('player-play');
                if (pBtn) pBtn.textContent = this.audio.paused ? '▶' : '⏸';
            };
            this.audio.addEventListener('play', syncPlayBtn);
            this.audio.addEventListener('pause', syncPlayBtn);
        },
        applyGain() {
            if (!this.audio) return;
            let db = 0;
            if (abLoudnessMatch && abLoudnessMatch.checked && this.info && typeof this.info.lufs_i === 'number') {
                const target = effectiveTargetLufs();
                const diff = this.info.lufs_i - target;
                // Attenuate louder reference to match your master (never clip > 0 dB)
                if (diff > 0.1) db = -Math.min(12, diff);
            }
            const lin = Math.pow(10, db / 20);
            if (this.gainNode) this.gainNode.gain.value = lin;
            else this.audio.volume = Math.max(0, Math.min(1, lin));
        },
        load(info) {
            if (!info || !previewState.sessionId) { this.clear(); return; }
            this.ensureAudio();
            this.info = info;
            this.loaded = true;
            this.needsSeek = true;
            this.audio.pause();
            this.audio.src = `/api/reference-audio/${encodeURIComponent(previewState.sessionId)}?t=${Date.now()}`;
            this.audio.load();
            if (refTrackTab) {
                refTrackTab.hidden = false;
                refTrackTab.title = `Listen to reference: ${info.name} (key: 4)`;
            }
            this.applyGain();
        },
        clear() {
            this.deactivate();
            this.loaded = false;
            this.info = null;
            if (this.audio) {
                this.audio.pause();
                this.audio.removeAttribute('src');
                this.audio.load();
            }
            if (refTrackTab) refTrackTab.hidden = true;
        },
        activate() {
            if (!this.loaded || !this.audio) return;
            document.dispatchEvent(new CustomEvent('shimmer:audio-play', { detail: { source: 'ref' } }));
            if (player) player.pause();
            this.active = true;
            if (refTrackTab) refTrackTab.classList.add('active');
            document.querySelectorAll('#track-tabs .track-tab:not(#ref-track-tab)').forEach((b) => b.classList.remove('active'));
            this.applyGain();
            this.audio.play().catch(() => {});
        },
        deactivate() {
            if (!this.active) return;
            this.active = false;
            if (this.audio) this.audio.pause();
            if (refTrackTab) refTrackTab.classList.remove('active');
            const pBtn = $('player-play');
            if (pBtn && player) pBtn.textContent = player.isPlaying() ? '⏸' : '▶';
            if (player) {
                const activeBtn = document.querySelector(`#track-tabs .track-tab[data-track="${player.activeTrack}"]`);
                if (activeBtn) activeBtn.classList.add('active');
            }
        },
    };
    const mainPlayBtn = $('player-play');
    if (mainPlayBtn) {
        // Intercept Play/Pause in capture phase when Spectrogram Solo or Key-4 Reference
        // is active so the main transport Play/Pause button visibly controls it.
        mainPlayBtn.addEventListener('click', (ev) => {
            if (specSolo && specSolo.idx >= 0 && specSolo.audio) {
                ev.preventDefault();
                ev.stopImmediatePropagation();
                if (specSolo.audio.paused) {
                    document.dispatchEvent(new CustomEvent('shimmer:audio-play', { detail: { source: 'spec-solo', owner: 'spec-solo' } }));
                    specSolo.audio.play().then(() => { mainPlayBtn.textContent = '⏸'; }).catch(() => {});
                } else {
                    specSolo.audio.pause();
                    mainPlayBtn.textContent = '▶';
                }
                return;
            }
            if (!refDeck.active || !refDeck.audio) return;
            ev.preventDefault();
            ev.stopImmediatePropagation();
            if (refDeck.audio.paused) {
                document.dispatchEvent(new CustomEvent('shimmer:audio-play', { detail: { source: 'ref' } }));
                refDeck.audio.play().catch(() => {});
            }
            else refDeck.audio.pause();
        }, true);
    }
    document.addEventListener('shimmer:audio-play', (e) => {
        if (e.detail && e.detail.source === 'ref') return;
        if (refDeck.active && refDeck.audio && !refDeck.audio.paused) {
            refDeck.audio.pause();
        }
    });
    if (refTrackTab) {
        refTrackTab.addEventListener('click', () => {
            if (refDeck.active) {
                refDeck.deactivate();
                if (player) player.play();
            } else {
                refDeck.activate();
            }
        });
    }
    document.querySelectorAll('#track-tabs .track-tab:not(#ref-track-tab)').forEach((btn) => {
        btn.addEventListener('click', () => { if (refDeck.active) refDeck.deactivate(); });
    });
    document.addEventListener('keydown', (ev) => {
        const tag = (ev.target && ev.target.tagName || '').toLowerCase();
        if (['input', 'select', 'textarea', 'button'].includes(tag)) return;
        const singleTab = $('tab-single');
        if (singleTab && !singleTab.classList.contains('active')) return;
        if (ev.key === '4' && refDeck.loaded) {
            ev.preventDefault();
            refDeck.activate();
        } else if ((ev.key === '1' || ev.key === '2' || ev.key === '3') && refDeck.active) {
            refDeck.deactivate();
            if (player) player.play();
        } else if (ev.code === 'Space' && specSolo.idx >= 0 && specSolo.audio) {
            ev.preventDefault();
            ev.stopImmediatePropagation();
            if (specSolo.audio.paused) {
                document.dispatchEvent(new CustomEvent('shimmer:audio-play', { detail: { source: 'spec-solo', owner: 'spec-solo' } }));
                specSolo.audio.play().then(() => { if (mainPlayBtn) mainPlayBtn.textContent = '⏸'; }).catch(() => {});
            } else {
                specSolo.audio.pause();
                if (mainPlayBtn) mainPlayBtn.textContent = '▶';
            }
        } else if (ev.code === 'Space' && refDeck.active) {
            ev.preventDefault();
            ev.stopImmediatePropagation();
            if (refDeck.audio.paused) {
                document.dispatchEvent(new CustomEvent('shimmer:audio-play', { detail: { source: 'ref' } }));
                refDeck.audio.play().catch(() => {});
            }
            else refDeck.audio.pause();
        }
    }, true);

    // Tone target: Standard, built-in or a reference track. The view asks the engine
    // what the match will do, with the preview's settings.
    let studioBoard = null;
    refMatch = initReferenceMatch({
        getSessionId: () => previewState.sessionId,
        basePayload: () => ({
            session_id: previewState.sessionId,
            mastering: masteringPayload(),
            eq: eqPanel.getPayload(),
            ...picker.payload(),
        }),
        onChange: () => { pushSettings(); schedulePreviewRender(); if (studioBoard) studioBoard.sync(); },
        onReferenceChange: (info) => { if (info) refDeck.load(info); else refDeck.clear(); },
        onMatchRefLoudness: (lufs) => { setCustomLufsValue(lufs, { notify: true }); },
    });

    const {byName, defaultName} = await initPresetSelect(presetSelect, {
        descEl: presetDesc,
        onChange: (preset) => {
            controls.setValues(presetToSliderValues(preset, currentStrength()));
            controls.setBaseline(presetToSliderValues(preset, currentStrength()));
            pushSettings();
            schedulePreviewRender();
        },
    });

    const controls = renderControls(
        slidersHost,
        () => { pushSettings(); schedulePreviewRender(); },
        (specKey) => openHelp('controls', specKey),
        {
            onFocus: (spec, state) => renderAdvFocus(spec, state),
            onDirty: () => syncAdvancedHeader(),
        },
    );

    // ── Phase 2: 0 ms Live-Drag EQ & Tone Tilt Delta Preview ─────────
    function applyLiveTiltPreview() {
        if (!player || (!player.isStreaming() && !player.isPreviewing())) return;
        const want = TILT_DB[masterTilt.value] ?? 0;
        const cur = TILT_DB[previewState.renderedTilt] ?? 0;
        player.setLiveTiltDelta(want - cur);
    }

    function applyLiveEqPreview(eqPayload) {
        if (!player || (!player.isStreaming() && !player.isPreviewing())) return;
        const wantOn = !!(eqPayload && eqPayload.enabled);
        const wantBands = wantOn && Array.isArray(eqPayload.bands)
            ? eqPayload.bands.filter((b) => b && b.enabled !== false) : [];
        const oldEq = previewState.renderedEq || { enabled: false, bands: [] };
        const oldOn = !!oldEq.enabled;
        const oldBands = oldOn && Array.isArray(oldEq.bands)
            ? oldEq.bands.filter((b) => b && b.enabled !== false) : [];

        const delta = [];
        if (!oldBands.length) {
            for (const b of wantBands) delta.push(b);
        } else if (!wantBands.length) {
            // EQ turned off or cleared: invert previously baked gain bands immediately.
            for (const ob of oldBands) {
                if (ob.type === 'bell' || ob.type === 'low_shelf' || ob.type === 'high_shelf') {
                    delta.push({ ...ob, gain_db: -(Number(ob.gain_db) || 0) });
                }
            }
        } else {
            // Match bands in-place when same type & similar freq; otherwise undo old + apply new.
            const usedOld = new Set();
            for (const wb of wantBands) {
                let matchIdx = -1;
                for (let j = 0; j < oldBands.length; j++) {
                    if (usedOld.has(j)) continue;
                    const ob = oldBands[j];
                    if (ob.type === wb.type) {
                        const fRatio = Math.max(ob.freq_hz, wb.freq_hz) / Math.max(20, Math.min(ob.freq_hz, wb.freq_hz));
                        if (fRatio < 1.28) { matchIdx = j; break; }
                    }
                }
                if (matchIdx >= 0) {
                    usedOld.add(matchIdx);
                    const ob = oldBands[matchIdx];
                    const dg = (Number(wb.gain_db) || 0) - (Number(ob.gain_db) || 0);
                    if (Math.abs(dg) > 1e-3) delta.push({ ...wb, gain_db: dg });
                } else {
                    delta.push(wb);
                }
            }
            for (let j = 0; j < oldBands.length; j++) {
                if (usedOld.has(j)) continue;
                const ob = oldBands[j];
                if (ob.type === 'bell' || ob.type === 'low_shelf' || ob.type === 'high_shelf') {
                    delta.push({ ...ob, gain_db: -(Number(ob.gain_db) || 0) });
                }
            }
        }
        player.setLiveEqDelta(delta);
    }

    const eqPanel = initEqPanel($('eq-card'), {
        onLiveInput: (eq) => {
            applyLiveEqPreview(eq);
            if (typeof syncEqLaunchCard === 'function') syncEqLaunchCard();
        },
        onChange: () => {
            applyLiveEqPreview(eqPanel.getPayload());
            pushSettings();
            schedulePreviewRender(LIVE_SYNC_DEBOUNCE_MS);
        },
        getSpectrum: () => (lastAnalysis && lastAnalysis.spectrum) || null,
        getCutoffHz: () => (lastAnalysis && Number(lastAnalysis.cutoff_hz)) || 0,
        getActiveFixes: () => (picker ? picker.payload().fixes : {}),
        isAiFlagged: () => !!(lastCombAnalysis && lastCombAnalysis.detected),
    });

    // Top & tail. Live post-limiter Trim & Fades run at 0 ms in Web Audio
    // while auditioning Processed, and are baked cleanly on export.
    const trimPanel = initTrim({
        getPlayhead: () => (player ? player.getTime() : null),
        onChange: (tr) => {
            if (player) {
                // If user arms or edits a trim/fade while still on Original, switch
                // to Processed so Transport Play immediately reflects their fade.
                const hasEdit = tr && (tr.inS > 0 || tr.outS != null || tr.fadeInS > 0 || tr.fadeOutS > 0);
                if (hasEdit && previewState.active && player.activeTrack === 'original') {
                    wantTrack = 'processed';
                    player.setTrack('processed');
                }
                player.syncTrimGain();
                player.redraw();
            }
            if (reviewQueue) reviewQueue.scheduleCapture();
            scheduleDraftSave();
        },
        onSeek: (t) => { if (player) player.seek(t); },
        onPlayFrom: (t) => {
            if (!player || !currentFile) return;
            player.seek(t);
            player.play();
        },
        onAuditionProcessed: (fromS, { keepActiveTrack = false } = {}) => {
            if (!player || !currentFile) return false;
            if (previewState.active && (player.isStreaming() || player.isPreviewing())) {
                if (!keepActiveTrack && player.activeTrack !== 'processed') {
                    // Switch to Processed if ready; if not yet buffered, queue it.
                    wantTrack = 'processed';
                    player.setTrack('processed');
                }
                player.seek(fromS);
                player.play();
                return true;
            }
            if (keepActiveTrack) {
                player.seek(fromS);
                player.play();
                return true;
            }
            return false;
        },
        onStopAudition: () => { if (player && player.isPlaying()) player.pause(); },
        isPlayerPlaying: () => (player ? player.isPlaying() : false),
    });
    // Report stage: the "What changed" spectrum card (report.js draws,
    // shimmer/report.py measures).
    const report = initReport({
        card: $('spectrum-card'),
        canvas: $('spectrum-compare'),
        headline: $('spectrum-headline'),
        readout: $('spectrum-readout'),
    });

    // Transport scrubber (bridge): follows the playhead, shows streamed
    // buffer segments and any Live loop window; click or drag to seek.
    const seekEl = $('player-seek');
    const seekTrack = seekEl ? seekEl.querySelector('.tp-seek-track') : null;
    const seekBuf = $('player-seek-buf');
    const seekFill = $('player-seek-fill');
    const seekThumb = $('player-seek-thumb');
    const seekLoop = $('player-seek-loop');
    const tpCur = $('tp-cur');
    const tpTotal = $('tp-total');
    function updateSeekBuffer(ranges, dur) {
        if (!seekBuf) return;
        seekBuf.innerHTML = '';
        if (!Array.isArray(ranges) || !ranges.length || !(dur > 0)) return;
        for (const r of ranges) {
            const seg = document.createElement('div');
            seg.className = 'tp-buf-seg';
            const left = Math.max(0, Math.min(100, (r.start / dur) * 100));
            const width = Math.max(0.4, Math.min(100 - left, ((r.end - r.start) / dur) * 100));
            seg.style.left = `${left}%`;
            seg.style.width = `${width}%`;
            seekBuf.appendChild(seg);
        }
    }
    function updateSeek(t, d, loop) {
        if (tpCur) tpCur.textContent = fmtTime(t);
        if (tpTotal) tpTotal.textContent = fmtTime(d);
        if (trimPanel && trimPanel.setPlayhead) trimPanel.setPlayhead(t);
        if (!seekEl) return;
        const frac = d > 0 ? Math.max(0, Math.min(1, t / d)) : 0;
        seekFill.style.width = `${frac * 100}%`;
        seekThumb.style.left = `${frac * 100}%`;
        seekEl.setAttribute('aria-valuenow', String(Math.round(frac * 100)));
        seekEl.setAttribute('aria-valuetext', `${fmtTime(t)} of ${fmtTime(d)}`);
        if (loop && d > 0) {
            seekLoop.hidden = false;
            seekLoop.style.left = `${(loop.start / d) * 100}%`;
            seekLoop.style.width = `${Math.max(0.5, ((loop.end - loop.start) / d) * 100)}%`;
        } else {
            seekLoop.hidden = true;
        }
    }

    player = createUnifiedPlayer({
        onTimeUpdate: updateSeek,
        onBufferChange: updateSeekBuffer,
        getTrim: () => (trimPanel ? trimPanel.getTrim() : null),
        onInspectAiSignal: (sig) => {
            if (!sig) return;
            toggleSpecSoloSignal(sig);
        },
        els: { original: audioOrig, processed: audioProc, removed: audioDiff },
        canvas: $('player-canvas'),
        playBtn: $('player-play'),
        timeLabel: $('player-time'),
        tabsHost: $('track-tabs'),
        modeWaveBtn: $('viz-mode-wave'),
        modeOverlayBtn: $('viz-mode-overlay'),
        modeSpecBtn: $('viz-mode-spec'),
        spectrumCanvas: $('spectrum-live'),
        metersHost: $('player-meters'),
        lufsFillEl: $('viz-lufs-fill'),
        lufsTargetEl: $('viz-lufs-target'),
        getShimmerBand: () => {
            const v = controls.getValues();
            return { lo: v.start_hz || 5100, hi: v.end_hz || 7200 };
        },
        // Clicking Processed or Removed before buffered kicks off live stream immediately.
        onTrackUnavailable: (key) => {
            if (!currentFile) return;
            wantTrack = key;
            if (key === 'removed') previewState.needsRemoved = true;
            if (!previewState.active) {
                previewToggle.checked = true;
                applyPreviewToggle(true);
            } else if (isFullStreamMode()) {
                startFullSongStream(capturePlayheadTime(), { forceRestart: key === 'removed' });
            } else {
                doPreviewRender();
            }
        },
        onNeedStreamChunk: (t) => {
            if (!currentFile || !previewState.active || !isFullStreamMode()) return;
            prioritizeStreamAt(t);
        },
        onSeekOutsideLoop: (t) => {
            if (!currentFile || !previewState.active || isFullStreamMode()) return;
            previewState.anchorMode = 'manual';
            previewState.anchorS = t;
            doPreviewRender();
        },
    });
    player.attachKeyboard();
    const origTabBtn = document.querySelector('#track-tabs .track-tab[data-track="original"]');
    if (origTabBtn) origTabBtn.addEventListener('click', () => { wantTrack = null; });
    player.setTargetLufs(loudnessLufs(RULES, masterTarget.value));
    if (quick) quick.start();       // after the EQ and reference panels exist
    studioBoard = await initStudioBoard({
        picker, refMatch, masterEnabled, masterTarget, masterIntensity, masterTilt,
        onSettingsChange: () => { pushSettings(); schedulePreviewRender(); },
        onSelectTrack: (trackKey) => {
            const btn = document.querySelector(`#track-tabs .track-tab[data-track="${trackKey}"]`);
            if (btn) btn.click();
        },
        onRequestSweep: () => {
            if (currentFile && !autoBtn.disabled) autoBtn.click();
        },
        onJumpAndPlay: (t) => {
            if (!player || !Number.isFinite(Number(t))) return;
            if (previewState.active && player.activeTrack !== 'processed') {
                wantTrack = 'processed';
                player.setTrack('processed');
            }
            jumpToTime(Number(t));
            player.play();
        },
        getTonePlan: () => lastTonePlan,
        isToneApplied: () => toneApplied,
        onApplyTonePlan: () => applyTonePlan(),
        isAiFlagged: () => !!(lastCombAnalysis && lastCombAnalysis.detected),
        getCombInfo: () => {
            const c = lastCombAnalysis;
            const detected = !!(c && c.detected);
            const sigCount = c
                ? ((Array.isArray(c.signals) && c.signals.length) || Number(c.teeth_1_8k || 0))
                : 0;
            return {
                detected,
                enabled: combCleanEnabled(),
                score: c ? Number(c.score || 0) : 0,
                count: sigCount,
                verdict: c ? (c.verdict || 'none') : 'none',
            };
        },
        onToggleComb: () => {
            if (!combCleanToggle) return;
            combCleanToggle.checked = !combCleanToggle.checked;
            combCleanToggle.dispatchEvent(new Event('change'));
        },
    });

    // Transport buttons and scrubber.
    const SKIP_S = 5;
    const btnStart = $('player-start'), btnBack = $('player-back'), btnFwd = $('player-fwd');
    if (btnStart) btnStart.addEventListener('click', () => player.toStart());
    if (btnBack) btnBack.addEventListener('click', () => player.skip(-SKIP_S));
    if (btnFwd) btnFwd.addEventListener('click', () => player.skip(SKIP_S));
    if (seekEl && seekTrack) {
        let seeking = false;
        const seekAt = (clientX) => {
            const rect = seekTrack.getBoundingClientRect();
            if (rect.width <= 0) return;
            const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
            const d = player.duration;
            if (d > 0) player.seek(frac * d);
        };
        seekEl.addEventListener('pointerdown', (e) => {
            seeking = true;
            try { seekEl.setPointerCapture(e.pointerId); } catch (_) {}
            seekAt(e.clientX);
            e.preventDefault();
        });
        seekEl.addEventListener('pointermove', (e) => { if (seeking) seekAt(e.clientX); });
        const stop = (e) => { if (seeking) { seeking = false; if (e && e.clientX != null) seekAt(e.clientX); } };
        seekEl.addEventListener('pointerup', stop);
        seekEl.addEventListener('pointercancel', () => { seeking = false; });
    }

    const abMatchNote = $('ab-match-note');

    function applyLoudnessMatch() {
        // Delta = processed LUFS minus original LUFS, from the state we
        // are actually auditioning: per-render slice loudness while the
        // preview loop is live, whole-file metrics after a full run.
        const d = previewState.active ? previewMatchDb : fullMatchDb;
        // Clamp the match attenuation. A short preview slice can report a
        // LUFS delta far larger than the whole track's — e.g. when Analyze
        // re-anchors the loop onto an atypically quiet or loud region — which
        // would drop the monitored track to a fraction of its level ("volume
        // way down after applying a match"). Loudness differences that matter
        // for A/B sit within a few dB; past ~6 dB the slice estimate is
        // unreliable and a near-silent track defeats the point of matching.
        // Cap so playback is never attenuated by more than half.
        const MATCH_MAX_DB = 6;
        const raw = d == null ? 0 : d;
        const dd = Math.max(-MATCH_MAX_DB, Math.min(MATCH_MAX_DB, raw));
        // Say what the match is doing. A silent 6 dB cut on the Processed
        // monitor reads as "processed got quieter and won't come back".
        if (abMatchNote) {
            let txt = '';
            if (abLoudnessMatch.checked) {
                if (d == null) {
                    txt = !currentFile ? ''
                        : (previewState.active ? '(buffering preview)' : '(click Processed to render)');
                } else if (Math.abs(dd) >= 0.1) {
                    const side = dd > 0 ? 'Processed' : 'Original';
                    txt = `${side} −${Math.abs(dd).toFixed(1)} dB`;
                    if (Math.abs(raw) > MATCH_MAX_DB + 1e-6) txt += ' (capped)';
                }
            }
            abMatchNote.textContent = txt;
            abMatchNote.title = txt
                ? 'Monitoring gain only — the louder side is turned down so ' +
                  'you compare sound, not level. Never applied to your export.'
                : '';
        }
        // Attenuate whichever side is louder so the comparison is fair.
        // Removed is an audition track and stays out of the match.
        player.setLoudnessMatch(abLoudnessMatch.checked, {
            original:  dd < 0 ? dd : 0,
            processed: dd > 0 ? -dd : 0,
            removed:   0,
        });
        refDeck.applyGain();
    }

    // Defaults first; restore only when the user opted in last time.
    controls.setValues(presetToSliderValues(
        byName.get(defaultName), currentStrength()));
    controls.setBaseline(presetToSliderValues(
        byName.get(defaultName), currentStrength()));

    const saved = await loadSettings();
    const shouldRestore = !!(saved && saved.remember_settings);
    if (rememberSettings) rememberSettings.checked = shouldRestore;
    if (shouldRestore) {
        // Restore ONLY non-sound-shaping workflow & delivery defaults (loudness
        // target, export format, monitoring, fix mode preference). Anything
        // that shapes the sound (cleanup fixes, mastering style, tone tilt,
        // tone match, EQ, trim) always starts clean per track.
        if (saved.fix_modes) picker.restore({}, saved.fix_modes);
        if (typeof saved.preserve_volume === 'boolean') {
            preserveVol.checked = saved.preserve_volume;
        }
        if (typeof saved.comb_clean === 'boolean' && combCleanToggle) {
            combCleanToggle.checked = saved.comb_clean;
        }
        if (typeof saved.trim_silence === 'boolean') {
            trimSilence.checked = saved.trim_silence;
        }
        if (saved.output_format) outputFormat.value = saved.output_format;
        if (typeof saved.ab_loudness_match === 'boolean') {
            abLoudnessMatch.checked = saved.ab_loudness_match;
        }
        if (saved.mastering && saved.mastering.target) {
            masterTarget.value = saved.mastering.target;
            player.setTargetLufs(loudnessLufs(RULES, masterTarget.value));
        }
        if (studioBoard) studioBoard.sync();
    }

    if (saved && typeof saved.keep_generator_tags === 'boolean' && keepGenTags) {
        keepGenTags.checked = saved.keep_generator_tags;
    }
    if (keepGenTags) {
        keepGenTags.addEventListener('change', () => pushSettings());
    }
    if (sweepChimeToggle) {
        sweepChimeToggle.checked = !(saved && saved.sweep_chime === false);
        sweepChimeToggle.addEventListener('change', () => pushSettings());
    }
    if (testChimeBtn) {
        testChimeBtn.addEventListener('click', () => {
            playShimmerChime({ force: true });
        });
    }
    // Populate central Seed Archive folder path in Settings & Seed popover
    fetchRecipesInfo().then((info) => {
        centralRecipesDir = info.recipes_dir || '';
        if (settingsSeedsPath && centralRecipesDir) settingsSeedsPath.value = centralRecipesDir;
    }).catch(() => {});
    if (settingsOpenSeedsBtn) {
        settingsOpenSeedsBtn.addEventListener('click', async () => {
            if (!centralRecipesDir) {
                const info = await fetchRecipesInfo();
                centralRecipesDir = info.recipes_dir || '';
                if (settingsSeedsPath && centralRecipesDir) settingsSeedsPath.value = centralRecipesDir;
            }
            if (centralRecipesDir) {
                try { await revealPath(centralRecipesDir); } catch (_) {}
            }
        });
    }
    function triggerSeedDownload(seed) {
        if (!seed) return;
        const a = document.createElement('a');
        a.href = recipeDownloadUrl(seed);
        a.download = '';
        document.body.appendChild(a);
        a.click();
        a.remove();
    }
    if (doneSaveSeedBtn) {
        doneSaveSeedBtn.addEventListener('click', () => {
            if (lastRun && lastRun.seed) triggerSeedDownload(lastRun.seed);
        });
    }

    // Identity and preferences come back regardless of "remember
    // settings": the artist name and the Tone family are not run state.
    if (saved && saved.tags) restoreTagsDefaults(saved.tags);
    // The Download preferences (Settings tab) are preferences too, so
    // they come back with the tags: a folder set once stays set.
    if (saved && saved.downloads && typeof saved.downloads === 'object') {
        const d = saved.downloads;
        if (dlAuto) dlAuto.checked = !!d.auto;
        if (d.size_limit && typeof d.size_limit === 'object') {
            if (sizeLimitOn) sizeLimitOn.checked = !!d.size_limit.enabled;
            const n = Math.round(Number(d.size_limit.mb));
            if (sizeLimitMb && n >= 1) sizeLimitMb.value = String(n);
        }
        if (saveFolder && typeof d.folder === 'string') saveFolder.value = d.folder;
        if (Array.isArray(d.recent_folders)) {
            recentSaveFolders = d.recent_folders
                .map((p) => String(p || '').trim())
                .filter(Boolean)
                .slice(0, 3);
        }
        if (saveFolder && saveFolder.value.trim()) rememberSaveFolder(saveFolder.value.trim());
        const useFolder = d.location === 'folder' && !!(saveFolder && saveFolder.value.trim());
        if (dlLocFolder) dlLocFolder.checked = useFolder;
        if (dlLocBrowser) dlLocBrowser.checked = !useFolder;
        syncDownloadControls();
    }
    if (saved && saved.tone && typeof saved.tone.auto === 'boolean') {
        // Keep only the workflow checkbox ("Use on the final pass"); never
        // carry over a genre family or EQ amount from a previous track.
        toneState.auto = saved.tone.auto;
    }

    updateMasteringUI();
    applyLoudnessMatch();
    syncInspectorStates();

    // Live strength re-scaling: rebuild visible slider values from the
    // current preset every time the strength slider moves so the user
    // sees the effect.  The hidden keys (ceilings, FlickerTamer depth,
    // iterations, etc.) are scaled server-side by apply_preset_strength.
    strengthEl.addEventListener('input', () => {
        renderStrengthBadge();
        const preset = byName.get(presetSelect.value);
        if (preset) {
            controls.setValues(presetToSliderValues(preset, currentStrength()));
            controls.setBaseline(presetToSliderValues(preset, currentStrength()));
        }
        pushSettings();
        schedulePreviewRender();
    });

    function masteringPayload() {
        return {
            enabled: masterEnabled.checked,
            target: masterTarget.value,
            custom_lufs: customLufs,
            intensity: masterIntensity.value,
            tilt: masterTilt.value,
            // tone_target: "standard", "builtin", or "reference" with its Amount.
            ...(refMatch ? refMatch.payload() : {}),
        };
    }

    // Stage 3 is named by what it will do: "Clean & Master" with
    // mastering on, "Clean" with it off. Button and stepper together.
    function processLabel() {
        return masterEnabled.checked ? 'Clean & Master' : 'Clean';
    }
    function syncProcessLabel() {
        if (processBtn.textContent !== 'Processing…') processBtn.textContent = processLabel();
        const step = stepProcess && stepProcess.querySelector('.step-label');
        if (step) step.textContent = processLabel();
    }

    function updateMasteringUI() {
        const on = masterEnabled.checked;
        $('mastering-options').style.opacity = on ? '1' : '0.5';
        const clBox = $('custom-lufs-box');
        if (clBox) clBox.style.opacity = on ? '1' : '0.45';
        const lCards = masterTarget && masterTarget.previousElementSibling;
        if (lCards && lCards.classList && lCards.classList.contains('loud-cards')) {
            lCards.style.opacity = on ? '1' : '0.45';
        }
        if (!on) renderLoudnessHealth(null);
        syncProcessLabel();
        // Preserve volume only matters with mastering off. Keep the row in
        // view but greyed while mastering is on, so it can be found when a
        // tip mentions it; the loudness target sets the level meanwhile.
        preserveVolCard.classList.toggle('is-off', on);
        preserveVol.disabled = on;
        if (on) preserveVol.checked = false;
        const note = preserveVolCard.querySelector('.pv-note');
        if (note) {
            note.textContent = on
                ? 'not used while mastering is on; the loudness target sets the level'
                : 'keeps the level the same on a cleaning-only pass';
        }
    }

    function setWizardStep(step) {
        [stepUpload, stepAnalyze, stepProcess].forEach((el, i) => {
            if (el) el.classList.toggle('active', i <= step);
            if (el) el.classList.toggle('done', i < step);
        });
    }

    function renderAnalysisReadout(analysis) {
        if (!analysis || !analysis.loudness) return;
        const l = analysis.loudness;
        masteringReadout.hidden = false;
        masteringReadout.textContent =
            `Input: ${l.lufs_i?.toFixed?.(1) ?? '?'} LUFS · ` +
            `TP ${l.true_peak_dbtp?.toFixed?.(1) ?? '?'} dBTP · ` +
            `LRA ${l.lra?.toFixed?.(1) ?? '?'}`;
    }

    masterEnabled.addEventListener('change', () => {
        updateMasteringUI();
        pushSettings();
        schedulePreviewRender();
    });
    masterTarget.addEventListener('change', () => {
        customLufs = null;
        syncCustomLufsUI();
        pushSettings();
        schedulePreviewRender();
    });
    syncCustomLufsUI();
    masterIntensity.addEventListener('change', () => {
        pushSettings();
        schedulePreviewRender();
    });
    masterTilt.addEventListener('change', () => {
        applyLiveTiltPreview();
        pushSettings();
        schedulePreviewRender(LIVE_SYNC_DEBOUNCE_MS);
        // Tilt adds to the reference match too, so the chart changes.
        if (refMatch) refMatch.refresh();
    });
    abLoudnessMatch.addEventListener('change', () => {
        applyLoudnessMatch();
        pushSettings();
    });
    renderToneStrip();

    function hideDoneBanner() {
        doneBanner.hidden = true;
        doneBanner.classList.remove('flash');
        if (doneFixRow) doneFixRow.hidden = true;
        if (doneFixMsg) { doneFixMsg.hidden = true; doneFixMsg.textContent = ''; doneFixMsg.classList.remove('is-err'); }
        processBtn.classList.remove('btn-secondary');
        processBtn.classList.add('btn-primary');
    }

    function showDoneBanner(chips) {
        doneChips.innerHTML = '';
        for (const c of chips) {
            const span = document.createElement('span');
            span.className = 'done-chip';
            span.textContent = c;
            doneChips.appendChild(span);
        }
        doneBanner.hidden = false;
        // Restart the flash animation.
        doneBanner.classList.remove('flash');
        void doneBanner.offsetWidth;
        doneBanner.classList.add('flash');
        // Shift visual priority: Download becomes the primary action.
        processBtn.classList.remove('btn-primary');
        processBtn.classList.add('btn-secondary');
    }

    function adoptFile(file) {
        if (reviewQueue) reviewQueue.detachActiveTrack();
        currentFile = file;
        currentFileDigest = null;
        lastDraftSig = '';
        clearTimeout(draftSaveTimer);
        autoSweptSid = null;
        recipeRestoredSid = null;
        safeAirUndo = null;
        stopSpecSolo();
        hideRecipeBanner();
        exportedSig = null;
        lastRun = null;
        if (!keepPlanOnAdopt) passPlan = null;
        priorPassPreset = detectPriorPass(file.name);
        resetTagsForFile(file);
        lastTonePlan = null;
        toneAppliedBands = [];
        toneApplied = false;
        toneState.family = 'neutral';
        toneState.amount = 1.0;
        // Every new track starts with clean, neutral sound-shaping settings so
        // nothing from the previous song can silently color the next track:
        // EQ flat/off, Mastering Style = Standard Polish, Tilt = Neutral, Tone Match = Med.
        eqPanel.setPayload({ enabled: false, bands: [] });
        if (!keepPlanOnAdopt) {
            masterEnabled.checked = true;
            masterIntensity.value = 'med';
            masterTilt.value = 'neutral';
            customLufs = null;
            syncCustomLufsUI();
            if (refMatch) {
                refMatch.reset();
                refMatch.setStyle('standard', { notify: false });
                refMatch.setReferenceDynamics(false, { notify: false });
            }
            updateMasteringUI();
        }
        renderLoudnessHealth(null);
        syncAnalysisChecklist = null;
        // The previous track's analysis (and its suggested EQ) must not
        // sit under a new file.
        autoDetectResults.hidden = true;
        autoDetectResults.innerHTML = '';
        processBtn.classList.remove('is-next');
        renderToneStrip();
        syncInspectorStates();
        const priorNote = $('prior-pass-note');
        if (priorNote) {
            priorNote.hidden = !priorPassPreset;
            priorNote.textContent = priorPassPreset
                ? `Shimmer output · pass 1 was ${labelOf(priorPassPreset)}` : '';
        }
        selectedFile.hidden = false;
        selectedFile.textContent = `${file.name}  (${(file.size/1048576).toFixed(1)} MB)`;
        selectedFile.title = selectedFile.textContent;
        dropzone.classList.add('has-file');
        pickBtn.textContent = 'Change…';
        processBtn.disabled = false;
        if (analyzeDockBtn) analyzeDockBtn.disabled = false;
        closeAnalysisSheet(true);
        setAnalyzeDock('idle');
        syncDockStatus();
        setWizardStep(0);
        // Cleanup fixes & repair sliders are strictly per-song: always start fresh.
        picker.reset({keepPicks: false});
        presetSelect.value = defaultName;
        strengthEl.value = '1';
        renderStrengthBadge();
        controls.setValues(presetToSliderValues(byName.get(defaultName), 1.0));
        controls.setBaseline(presetToSliderValues(byName.get(defaultName), 1.0));
        lastAnalysis = null;
        lastTimeline = null;
        fullMatchDb = null;
        previewMatchDb = null;
        lastFollowUp = null;
        lastRepair = null;
        renderRepairList();
        previewState.anchorMode = 'auto';
        previewCache.clear();
        masteringReadout.hidden = true;
        setMetrics('');
        report.clear();
        hideDoneBanner();
        if (studioBoard) {
            studioBoard.newSong();
            if (studioBoard.getIntent() === 'regular') {
                studioBoard.setSweepStatus('regular', 'Regular Mix mode · AI artifact sweep skipped');
            } else {
                studioBoard.setSweepStatus('scanning', 'Uploading & scanning edges, tones & levels…');
            }
        }

        // Tear down any prior preview session and prepare Live Full-Song mode.
        teardownPreviewSession();
        previewState.needsRemoved = false;
        previewState.renderedTilt = masterTilt.value;
        previewState.renderedEq = eqPanel.getPayload();
        previewState.active = false;
        previewState.pausedForExport = false;
        // Default monitor to Processed as soon as chunk 1 of Live Full Song lands
        // so hitting Play immediately plays the mastered + trimmed/faded track.
        wantTrack = 'processed';
        previewToggle.checked = true;
        if (previewWindow) previewWindow.value = 'full';
        syncPreviewControlsUI();
        player.exitStream();
        player.exitPreview();

        if (previewState.originalBlobUrl) {
            try { URL.revokeObjectURL(previewState.originalBlobUrl); } catch (_) {}
        }
        previewState.originalBlobUrl = URL.createObjectURL(file);
        player.resetTracks();
        player.setSource('original', previewState.originalBlobUrl);
        setPreviewStatus('Preparing full-song live preview…', 'busy');

        // Scan the edges now rather than when preview is first switched on.
        // A head glitch has to surface while the user is still deciding what
        // to do with the track, not after they have exported it.
        trimPanel?.reset(previewState.originalBlobUrl);
        ensurePreviewSession({quiet: true}).then((sid) => {
            if (currentFile !== file) return;      // superseded by a newer drop
            if (sid) {
                const waitingForRecipeChoice = !!(recipeBanner && !recipeBanner.hidden && !recipeBanner.classList.contains('is-warn'));
                trimPanel?.setSession(sid, previewState.durationS, lastEdges, lastDips, lastSmartTrim, {
                    suppressNotice: waitingForRecipeChoice,
                });
                // Auto-start full-song live pre-buffering immediately for Regular Mix;
                // in AI Track mode, autoBtn kicks it off the moment AI Sweep finishes;
                // if a previous-master Restore/Start Fresh banner is up, wait for the choice.
                const waitingForAiSweep = !!(studioBoard && studioBoard.getIntent() === 'ai' && autoSweptSid === sid && autoBtn.disabled);
                if (waitingForRecipeChoice) {
                    setPreviewStatus('Previous recipe found — Restore Settings or Start Fresh');
                } else if (!waitingForAiSweep && previewToggle.checked) {
                    applyPreviewToggle(true);
                }
            } else {
                trimPanel?.setScanFailed();
            }
        });
    }

    // Load a track directly from a local Review Queue JSON entry (opened on the
    // server via /api/load-local), applying that track's pre-analyzed recipe
    // while keeping Trim, Fades, Live Full-Song Preview, and Export 100% live.
    function adoptLocalSession(r, track) {
        const file = {
            name: r.name,
            size: Number(r.size_bytes) || 0,
            isLocalQueue: true,
            localPath: track.source_path,
        };
        currentFile = file;
        currentFileDigest = r.digest || null;
        lastDraftSig = '';
        clearTimeout(draftSaveTimer);
        autoSweptSid = r.session_id;
        recipeRestoredSid = r.session_id;
        hideRecipeBanner();
        exportedSig = null;
        lastRun = null;
        passPlan = null;
        priorPassPreset = detectPriorPass(file.name);
        resetTagsForFile(file);
        lastTonePlan = null;
        toneAppliedBands = [];
        toneApplied = false;
        toneState.family = 'neutral';
        toneState.amount = 1.0;
        eqPanel.setPayload({ enabled: false, bands: [] });
        masterEnabled.checked = true;
        masterIntensity.value = 'med';
        masterTilt.value = 'neutral';
        customLufs = null;
        syncCustomLufsUI();
        if (refMatch) {
            refMatch.reset();
            refMatch.setStyle('standard', { notify: false });
            refMatch.setReferenceDynamics(false, { notify: false });
        }
        updateMasteringUI();
        syncAnalysisChecklist = null;
        autoDetectResults.hidden = true;
        autoDetectResults.innerHTML = '';
        processBtn.classList.remove('is-next');
        renderToneStrip();
        syncInspectorStates();
        const priorNote = $('prior-pass-note');
        if (priorNote) {
            priorNote.hidden = !priorPassPreset;
            priorNote.textContent = priorPassPreset
                ? `Shimmer output · pass 1 was ${labelOf(priorPassPreset)}` : '';
        }
        selectedFile.hidden = false;
        selectedFile.textContent = `${file.name}  (${(file.size / 1048576).toFixed(1)} MB)`;
        selectedFile.title = track.source_path || selectedFile.textContent;
        dropzone.classList.add('has-file');
        pickBtn.textContent = 'Change…';
        processBtn.disabled = false;
        if (analyzeDockBtn) analyzeDockBtn.disabled = false;
        closeAnalysisSheet(true);
        setAnalyzeDock('done', 'Queue recipe');
        syncDockStatus();
        setWizardStep(1);
        picker.reset({ keepPicks: false });
        presetSelect.value = defaultName;
        strengthEl.value = '1';
        renderStrengthBadge();
        controls.setValues(presetToSliderValues(byName.get(defaultName), 1.0));
        controls.setBaseline(presetToSliderValues(byName.get(defaultName), 1.0));
        lastAnalysis = null;
        lastTimeline = null;
        fullMatchDb = null;
        previewMatchDb = null;
        lastFollowUp = null;
        lastRepair = null;
        renderRepairList();
        previewState.anchorMode = 'auto';
        previewCache.clear();
        masteringReadout.hidden = true;
        setMetrics('');
        report.clear();
        hideDoneBanner();

        // Tear down prior session, then bind the already-opened local session.
        teardownPreviewSession();
        previewState.sessionId = r.session_id;
        previewState.durationS = r.duration_s;
        previewState.sampleRate = r.sample_rate || 0;
        previewState.needsRemoved = false;
        previewState.renderedTilt = masterTilt.value;
        previewState.renderedEq = eqPanel.getPayload();
        previewState.active = false;
        previewState.pausedForExport = false;
        wantTrack = 'processed';
        previewToggle.checked = true;
        if (previewWindow) previewWindow.value = 'full';
        syncPreviewControlsUI();
        player.exitStream();
        player.exitPreview();

        if (previewState.originalBlobUrl) {
            try { URL.revokeObjectURL(previewState.originalBlobUrl); } catch (_) {}
            previewState.originalBlobUrl = null;
        }
        const audioUrl = r.audio_url || `/api/original/${encodeURIComponent(r.session_id)}`;
        player.resetTracks();
        player.setSource('original', audioUrl);
        setPreviewStatus('Preparing full-song live preview…', 'busy');

        lastEdges = r.edges || null;
        lastDips = r.level_dips || [];
        lastSmartTrim = r.smart_trim || null;
        const queueHasTrim = !!(track && track.recipe && track.recipe.trim && (
            track.recipe.trim.edges_reviewed
            || Number(track.recipe.trim.in_s) > 0.001
            || track.recipe.trim.out_s != null
            || Number(track.recipe.trim.fade_in_s) > 0.001
            || Number(track.recipe.trim.fade_out_s) > 0.001
        ));
        trimPanel?.reset(audioUrl);
        trimPanel?.setSession(r.session_id, r.duration_s, lastEdges, lastDips, lastSmartTrim, {
            suppressNotice: queueHasTrim,
        });

        if (r.repair && r.repair.plan) setRepairPlan(r.repair.plan);
        setCombAnalysis(r.comb || null);
        uploadFindings = r.findings || [];
        if (quick) quick.newSong();
        picker.setFindings(uploadFindings);
        if (quick) quick.setFindings(uploadFindings);
        if (studioBoard) {
            studioBoard.newSong();
            studioBoard.setFindings(uploadFindings);
        }
        if (r.analysis) {
            lastAnalysis = r.analysis;
            renderAnalysisReadout(r.analysis);
            eqPanel.refreshSpectrum();
        }
        prefillTags(r.source_tags || {}, track.title || r.title_hint || null, { preferHint: !!track.title });

        // Apply this queue track's unique pre-analyzed recipe (fixes, Heavy sheen,
        // Balanced -11 LUFS, format, etc.) without letting auto-sweep overwrite it.
        // Preserve newly detected Fixed Tones carrier whistles unless the recipe
        // explicitly disabled them (fixes.tones === 0).
        if (track.recipe) {
            const hasNotches = !!(r.repair && r.repair.plan && Array.isArray(r.repair.plan.notches) && r.repair.plan.notches.length);
            const rawFixes = (track.recipe.fixes && typeof track.recipe.fixes === 'object') ? track.recipe.fixes : {};
            const mergedRecipe = (hasNotches && !('tones' in rawFixes))
                ? { ...track.recipe, fixes: { ...rawFixes, tones: 1.0 } }
                : track.recipe;
            applyRecipe(mergedRecipe, { includeTrim: true });
        }
        if (studioBoard) {
            studioBoard.setSweepStatus('done', 'Loaded from Review Queue · trim & tweak before exporting');
        }
        forgetSizes();
        scheduleSizeCheck(0);
        if (previewToggle.checked) {
            applyPreviewToggle(true);
        }
    }

    // ── Recipe Seed Restore Banner & Load Seed Popover ────────────────
    const recipeBanner = $('recipe-banner');
    const recipeBannerIco = $('recipe-banner-ico');
    const recipeBannerTitle = $('recipe-banner-title');
    const recipeBannerSub = $('recipe-banner-sub');
    const recipeBannerActions = $('recipe-banner-actions');
    const seedWrap = $('seed-wrap');
    const seedBtn = $('seed-btn');
    const seedPopover = $('seed-popover');
    const seedInput = $('seed-input');
    const seedApplyBtn = $('seed-apply-btn');
    const seedIncludeTrim = $('seed-include-trim');
    const seedMsg = $('seed-msg');
    const seedRecent = $('seed-recent');
    const seedRecentList = $('seed-recent-list');

    function hideRecipeBanner() {
        if (recipeBanner) {
            recipeBanner.hidden = true;
            recipeBanner.classList.remove('is-warn');
        }
    }

    async function copySeedText(seed, btn) {
        const txt = String(seed || '').replace(/^#/, '').trim();
        if (!txt) return;
        try { await navigator.clipboard.writeText(txt); } catch (_) {}
        if (btn) {
            const was = btn.textContent;
            btn.textContent = 'Copied!';
            setTimeout(() => { btn.textContent = was; }, 1400);
        }
    }

    function applyRecipe(recipe, { includeTrim = true } = {}) {
        if (!recipe || typeof recipe !== 'object') return;
        recipeRestoredSid = previewState.sessionId || 'manual';
        autoSweptSid = previewState.sessionId || 'manual';

        // 1. Cleanup fixes & modes
        picker.reset({ keepPicks: false });
        if (recipe.fix_modes && typeof recipe.fix_modes === 'object') {
            picker.restore({}, recipe.fix_modes);
        }
        if (recipe.fixes && typeof recipe.fixes === 'object') {
            const pctMap = {};
            Object.entries(recipe.fixes).forEach(([k, v]) => {
                const n = Number(v);
                if (Number.isFinite(n) && n > 0) pctMap[k] = Math.round(n * 100);
            });
            if (Object.keys(pctMap).length) picker.setAmounts(pctMap, 'you');
        }

        // 2. Mastering style, tilt, tone match, target
        const m = recipe.mastering && typeof recipe.mastering === 'object' ? recipe.mastering : null;
        if (m) {
            if (typeof m.enabled === 'boolean') masterEnabled.checked = m.enabled;
            if (m.target && Array.from(masterTarget.options).some((o) => o.value === m.target)) {
                masterTarget.value = m.target;
            }
            customLufs = (typeof m.custom_lufs === 'number' && Number.isFinite(m.custom_lufs))
                ? m.custom_lufs : null;
            syncCustomLufsUI();
            if (m.intensity) masterIntensity.value = m.intensity;
            if (m.tilt) masterTilt.value = m.tilt;
            if (refMatch) {
                const style = m.style && m.style !== 'reference' ? m.style : 'standard';
                refMatch.setStyle(style, { notify: false });
                if (m.tone_target === 'builtin' && (!m.style || m.style === 'standard')) {
                    refMatch.setMode('builtin');
                }
                if (typeof m.match_amount === 'number' && Number.isFinite(m.match_amount)) {
                    refMatch.setAmount(Math.round(m.match_amount * 100), { notify: false });
                }
                if (typeof m.reference_dynamics === 'boolean') {
                    refMatch.setReferenceDynamics(m.reference_dynamics, { notify: false });
                }
            }
            updateMasteringUI();
        }

        // 3. 12-Band Parametric EQ (sync both drawer UI and live Web Audio EQ overlay)
        if (recipe.eq && typeof recipe.eq === 'object') {
            const bands = Array.isArray(recipe.eq.bands) ? recipe.eq.bands : [];
            const eqNext = { enabled: !!recipe.eq.enabled && bands.length > 0, bands };
            eqPanel.setPayload(eqNext);
            applyLiveEqPreview(eqNext);
            toneApplied = false;
            toneAppliedBands = [];
            syncToneCards();
        }

        // 4. Suggested EQ family, export options & per-notch overrides
        if (typeof recipe.tone_family === 'string' && recipe.tone_family) {
            toneState.family = recipe.tone_family;
        }
        if (recipe.output_format && Array.from(outputFormat.options).some((o) => o.value === recipe.output_format)) {
            outputFormat.value = recipe.output_format;
        }
        if (typeof recipe.preserve_volume === 'boolean') preserveVol.checked = recipe.preserve_volume;
        if (typeof recipe.trim_silence === 'boolean') trimSilence.checked = recipe.trim_silence;
        if (typeof recipe.comb_clean === 'boolean' && combCleanToggle) {
            combCleanToggle.checked = recipe.comb_clean;
            renderCombBadge();
        }
        if (Array.isArray(recipe.disabled_notches) && lastRepair && Array.isArray(lastRepair.notches)) {
            const disabled = recipe.disabled_notches.map(Number).filter(Number.isFinite);
            if (disabled.length) {
                lastRepair.notches.forEach((n) => {
                    if (disabled.some((hz) => Math.abs(n.hz - hz) <= 10)) n.on = false;
                });
                renderRepairList();
            }
        }

        // 5. Trim & Fades + Track Tags (opt-in when borrowing a seed from another song, ON when restoring same song)
        if (includeTrim && recipe.trim && trimPanel && typeof trimPanel.setTrim === 'function') {
            trimPanel.setTrim(recipe.trim);
        }
        if (includeTrim && recipe.tags && typeof recipe.tags === 'object') {
            const rt = recipe.tags;
            if (tagTitle && typeof rt.title === 'string' && rt.title.trim()) {
                tagTitle.value = rt.title.trim();
                tagTitle.dataset.user = '1';
                if (tagTitleHint) {
                    tagTitleHint.textContent = 'Restored saved title.';
                    tagTitleHint.classList.remove('warn');
                }
            }
            for (const key of ['track', 'artist', 'album_artist', 'album', 'genre', 'year', 'copyright', 'isrc']) {
                if (tagFields[key] && typeof rt[key] === 'string' && rt[key].trim()) {
                    tagFields[key].value = rt[key].trim();
                }
            }
        }

        if (studioBoard) {
            studioBoard.userEdit();
            studioBoard.sync();
            const tag = recipe.seed ? ` #${recipe.seed}` : '';
            studioBoard.setSweepStatus('done', `Restored recipe${tag} · skipped AI Sweep`);
        }
        pushSettings();
        previewCache.clear();
        if (previewState.active) {
            schedulePreviewRender(0);
        } else if (previewToggle && previewToggle.checked && currentFile) {
            applyPreviewToggle(true);
        }
    }

    function showRecipeBanner(match) {
        if (!recipeBanner || !match || !match.recipe) { hideRecipeBanner(); return; }
        const rec = match.recipe;
        const seed = match.seed || rec.seed || '';
        const isExport = match.kind === 'export_seed';
        const isDraft = match.kind === 'draft';
        recipeBanner.classList.toggle('is-warn', isExport);
        if (recipeBannerIco) recipeBannerIco.textContent = isExport ? 'warning' : (isDraft ? 'edit_note' : 'history');
        if (recipeBannerTitle) {
            recipeBannerTitle.innerHTML = isExport
                ? `Shimmer export detected <span class="rb-seed-tag">#${seed}</span>`
                : isDraft
                    ? 'Unsaved draft found for this track'
                    : `Previous master found for this track <span class="rb-seed-tag">#${seed}</span>`;
        }
        if (recipeBannerSub) {
            const sum = rec.summary ? `Recipe: ${rec.summary}` : '';
            recipeBannerSub.textContent = isExport
                ? `Re-mastering an already-mastered file can hurt sound quality. Drop the original file to re-tweak${sum ? ` · ${sum}` : ''}.`
                : isDraft
                    ? 'Restore the trim, fades, EQ, title, and settings you edited last time before exporting.'
                    : (sum || 'Restore the exact cleanup, style, EQ, title & fades you exported last time.');
        }
        if (recipeBannerActions) {
            recipeBannerActions.innerHTML = '';
            if (isExport) {
                const copyBtn = document.createElement('button');
                copyBtn.type = 'button';
                copyBtn.className = 'btn btn-primary btn-sm';
                copyBtn.textContent = `Copy Seed #${seed}`;
                copyBtn.addEventListener('click', () => copySeedText(seed, copyBtn));

                const loadBtn = document.createElement('button');
                loadBtn.type = 'button';
                loadBtn.className = 'btn btn-ghost btn-sm';
                loadBtn.textContent = 'Load Settings Anyway';
                loadBtn.addEventListener('click', () => {
                    applyRecipe(rec, { includeTrim: false });
                    hideRecipeBanner();
                });

                const dismissBtn = document.createElement('button');
                dismissBtn.type = 'button';
                dismissBtn.className = 'btn btn-ghost btn-sm';
                dismissBtn.textContent = 'Dismiss';
                dismissBtn.addEventListener('click', hideRecipeBanner);
                recipeBannerActions.append(copyBtn, loadBtn, dismissBtn);
            } else {
                const restoreBtn = document.createElement('button');
                restoreBtn.type = 'button';
                restoreBtn.className = 'btn btn-primary btn-sm';
                restoreBtn.textContent = isDraft ? 'Restore Draft' : 'Restore Settings';
                restoreBtn.addEventListener('click', () => {
                    applyRecipe(rec, { includeTrim: true });
                    hideRecipeBanner();
                });

                const dismissBtn = document.createElement('button');
                dismissBtn.type = 'button';
                dismissBtn.className = 'btn btn-ghost btn-sm';
                dismissBtn.textContent = 'Start Fresh';
                dismissBtn.addEventListener('click', () => {
                    hideRecipeBanner();
                    if (trimPanel && trimPanel.revealPendingEdgeNotice) trimPanel.revealPendingEdgeNotice();
                    const sid = previewState.sessionId;
                    if (studioBoard && studioBoard.getIntent() === 'ai' && sid && autoSweptSid !== sid && !autoBtn.disabled) {
                        autoSweptSid = sid;
                        autoBtn.click();
                    } else if (previewToggle && previewToggle.checked && !previewState.active && currentFile) {
                        applyPreviewToggle(true);
                    }
                });
                recipeBannerActions.append(restoreBtn, dismissBtn);
            }
        }
        recipeBanner.hidden = false;
    }

    function setSeedMsg(text, isErr = false) {
        if (!seedMsg) return;
        seedMsg.hidden = !text;
        seedMsg.classList.toggle('err', !!isErr);
        seedMsg.textContent = text || '';
    }

    async function loadSeedByCode(rawCode) {
        setSeedMsg('');
        try {
            const { recipe } = await fetchRecipe(rawCode);
            applyRecipe(recipe, { includeTrim: !!(seedIncludeTrim && seedIncludeTrim.checked) });
            setSeedMsg(`Loaded #${recipe.seed}${recipe.summary ? ` · ${recipe.summary}` : ''}`, false);
            setTimeout(() => { if (seedPopover) seedPopover.hidden = true; }, 900);
        } catch (e) {
            setSeedMsg(e.message || 'Seed not found', true);
        }
    }

    async function openSeedPopover() {
        if (!seedPopover) return;
        const willOpen = seedPopover.hidden;
        seedPopover.hidden = !willOpen;
        if (!willOpen) return;
        setSeedMsg('');
        if (seedInput) { seedInput.focus(); seedInput.select(); }
        if (seedRecent && seedRecentList) {
            const list = await fetchRecipes();
            seedRecentList.innerHTML = '';
            seedRecent.hidden = list.length === 0;
            list.slice(0, 8).forEach((item) => {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'sp-pop-item';
                btn.innerHTML = `<div class="sp-pop-item-top">`
                    + `<span class="sp-pop-item-name">${item.source_name || 'Track'}</span>`
                    + `<span class="sp-pop-item-seed">#${item.seed}</span></div>`
                    + `<div class="sp-pop-item-sum">${item.summary || 'Saved recipe'}</div>`;
                btn.addEventListener('click', () => {
                    if (seedInput) seedInput.value = item.seed;
                    loadSeedByCode(item.seed);
                });
                seedRecentList.appendChild(btn);
            });
        }
    }

    const seedImportBtn = $('seed-import-btn');
    const seedImportInput = $('seed-import-input');
    const seedExportBtn = $('seed-export-btn');
    const seedOpenArchiveBtn = $('seed-open-archive-btn');

    async function importSeedJsonFile(file) {
        if (!file) return;
        try {
            const text = await file.text();
            const parsed = JSON.parse(text);
            const rec = (parsed && parsed.recipe && typeof parsed.recipe === 'object') ? parsed.recipe : parsed;
            if (!rec || typeof rec !== 'object' || (!rec.mastering && !rec.fixes && !rec.eq && !rec.trim)) {
                throw new Error('This JSON does not look like a Shimmer Seed recipe.');
            }
            applyRecipe(rec, { includeTrim: !!(seedIncludeTrim && seedIncludeTrim.checked) });
            const tag = rec.seed ? `#${rec.seed}` : file.name;
            setSeedMsg(`Loaded ${tag}${rec.summary ? ` · ${rec.summary}` : ''}`, false);
            setTimeout(() => { if (seedPopover) seedPopover.hidden = true; }, 900);
        } catch (err) {
            setSeedMsg(err.message || 'Could not read Seed JSON file.', true);
        }
    }

    function downloadLiveSeedJson() {
        if (lastRun && lastRun.seed) {
            triggerSeedDownload(lastRun.seed);
            setSeedMsg(`Saved seed #${lastRun.seed} JSON`, false);
            return;
        }
        const rec = captureCurrentRecipe();
        const stem = ((currentFile && currentFile.name) || 'track').replace(/\.[^.]+$/, '').replace(/\s+/g, '_');
        const payload = {
            schema_version: 2,
            seed: 'draft',
            source_name: (currentFile && currentFile.name) || '',
            created_at_iso: new Date().toISOString(),
            ...rec,
        };
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${stem}_seed-draft.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        setSeedMsg(`Saved ${stem}_seed-draft.json`, false);
    }

    if (seedImportBtn && seedImportInput) {
        seedImportBtn.addEventListener('click', () => seedImportInput.click());
        seedImportInput.addEventListener('change', () => {
            if (seedImportInput.files && seedImportInput.files[0]) {
                importSeedJsonFile(seedImportInput.files[0]);
                seedImportInput.value = '';
            }
        });
    }
    if (seedExportBtn) seedExportBtn.addEventListener('click', downloadLiveSeedJson);
    if (seedOpenArchiveBtn) {
        seedOpenArchiveBtn.addEventListener('click', async () => {
            if (!centralRecipesDir) {
                const info = await fetchRecipesInfo();
                centralRecipesDir = info.recipes_dir || '';
            }
            if (centralRecipesDir) {
                try { await revealPath(centralRecipesDir); } catch (_) {}
            }
        });
    }

    if (seedBtn) seedBtn.addEventListener('click', (e) => { e.stopPropagation(); openSeedPopover(); });
    if (seedApplyBtn) seedApplyBtn.addEventListener('click', () => loadSeedByCode(seedInput ? seedInput.value : ''));
    if (seedInput) {
        seedInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') { e.preventDefault(); loadSeedByCode(seedInput.value); }
            else if (e.key === 'Escape' && seedPopover) seedPopover.hidden = true;
        });
    }
    document.addEventListener('click', (e) => {
        if (seedPopover && !seedPopover.hidden && seedWrap && !seedWrap.contains(e.target)) {
            seedPopover.hidden = true;
        }
    });

    async function handleDroppedOrPickedFile(file) {
        if (!file) return;
        if (/\.json$/i.test(file.name || '')) {
            try {
                const parsed = JSON.parse(await file.text());
                const rec = (parsed && parsed.recipe && typeof parsed.recipe === 'object') ? parsed.recipe : parsed;
                // Seed recipe JSON (no `tracks` array) -> apply directly to current track!
                if (rec && typeof rec === 'object' && !Array.isArray(parsed.tracks)
                    && (rec.mastering || rec.fixes || rec.eq || rec.trim)) {
                    applyRecipe(rec, { includeTrim: true });
                    showRecipeBanner({
                        kind: 'filename',
                        seed: rec.seed || 'json',
                        recipe: rec,
                        label: `Loaded Seed JSON (${file.name})`,
                    });
                    return;
                }
            } catch (_) { /* fall through to Review Queue importer */ }
            if (reviewQueue) {
                reviewQueue.importFile(file);
                return;
            }
        }
        adoptFile(file);
    }

    pickBtn.addEventListener('click', () => fileInput.click());
    dropzone.addEventListener('click', (e) => {
        if (e.target === pickBtn || e.target === fileInput) return;
        if (e.target && e.target.closest && e.target.closest('#import-queue-btn')) return;
        fileInput.click();
    });
    fileInput.addEventListener('change', () => {
        if (fileInput.files && fileInput.files[0]) {
            handleDroppedOrPickedFile(fileInput.files[0]);
            fileInput.value = '';
        }
    });

    const stopDefault = (e) => { e.preventDefault(); e.stopPropagation(); };
    ['dragenter', 'dragover'].forEach(ev =>
        dropzone.addEventListener(ev, (e) => {
            stopDefault(e); dropzone.classList.add('drag-over');
        }));
    ['dragleave', 'drop'].forEach(ev =>
        dropzone.addEventListener(ev, (e) => {
            stopDefault(e); dropzone.classList.remove('drag-over');
        }));
    dropzone.addEventListener('drop', (e) => {
        if (e.dataTransfer && e.dataTransfer.files[0]) {
            handleDroppedOrPickedFile(e.dataTransfer.files[0]);
        }
    });

    // The whole window is a drop target once the dropzone has collapsed
    // to its compact chip. (Dropzone drops stop propagation above.)
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', (e) => {
        e.preventDefault();
        const singleActive = document.getElementById('tab-single')
            .classList.contains('active');
        if (singleActive && e.dataTransfer && e.dataTransfer.files[0]) {
            handleDroppedOrPickedFile(e.dataTransfer.files[0]);
        }
    });

    function flushDraftSave({ keepalive = false } = {}) {
        clearTimeout(draftSaveTimer);
        draftSaveTimer = null;
        if (!currentFileDigest || !currentFile || currentFile.isLocalQueue) return;
        // Never clobber an existing recipe/draft while the Restore/Start Fresh prompt is still open
        if (recipeBanner && !recipeBanner.hidden && !recipeBanner.classList.contains('is-warn')) return;
        const recipe = captureCurrentRecipe();
        const sig = JSON.stringify(recipe);
        if (sig === lastDraftSig) return;
        lastDraftSig = sig;
        try {
            fetch(`/api/project/${encodeURIComponent(currentFileDigest)}/draft`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ recipe, name: currentFile.name || '' }),
                keepalive: !!keepalive,
            }).catch(() => {});
        } catch (_) {}
    }

    function scheduleDraftSave() {
        if (!currentFileDigest || !currentFile || currentFile.isLocalQueue) return;
        if (recipeBanner && !recipeBanner.hidden && !recipeBanner.classList.contains('is-warn')) return;
        clearTimeout(draftSaveTimer);
        draftSaveTimer = setTimeout(() => flushDraftSave({ keepalive: false }), 1500);
    }

    window.addEventListener('pagehide', () => flushDraftSave({ keepalive: true }));

    function captureCurrentRecipe() {
        const p = picker.payload();
        const fixes = {};
        if (p && p.fixes && typeof p.fixes === 'object') {
            for (const [k, v] of Object.entries(p.fixes)) {
                const n = Number(v);
                if (Number.isFinite(n) && n > 0) fixes[k] = Number(n.toFixed(4));
            }
        }
        const m = masteringPayload();
        const mastering = {
            enabled: !!m.enabled,
            target: m.target || 'loud',
            custom_lufs: (typeof m.custom_lufs === 'number' && Number.isFinite(m.custom_lufs))
                ? Number(m.custom_lufs.toFixed(1)) : null,
            intensity: m.intensity || 'med',
            tilt: m.tilt || 'neutral',
            style: m.style && m.style !== 'reference' ? m.style : 'standard',
            tone_target: m.tone_target || 'standard',
            match_amount: (typeof m.match_amount === 'number' && Number.isFinite(m.match_amount))
                ? Number(m.match_amount.toFixed(3)) : 0.5,
            reference_dynamics: !!m.reference_dynamics,
        };
        const tr = trimPanel ? trimPanel.getTrim() : null;
        const trim = tr ? {
            in_s: Number((tr.inS || 0).toFixed(4)),
            out_s: tr.outS != null ? Number(tr.outS.toFixed(4)) : null,
            fade_in_s: Number((tr.fadeInS || 0).toFixed(4)),
            fade_out_s: Number((tr.fadeOutS || 0).toFixed(4)),
            fade_in_shape: tr.fadeInShape || 'smooth',
            fade_out_shape: tr.fadeOutShape || 'scurve',
            fade_in_tension: Number((tr.fadeInTension || 0).toFixed(4)),
            fade_out_tension: Number((tr.fadeOutTension || 0).toFixed(4)),
            edges_reviewed: !!tr.edgesReviewed,
        } : null;
        const eq = eqPanel ? eqPanel.getPayload() : { enabled: false, bands: [] };
        const tp = tagsPayload();
        const tags = {};
        for (const key of ['title', 'track', 'artist', 'album_artist', 'album', 'genre', 'year', 'copyright', 'isrc']) {
            if (typeof tp[key] === 'string' && tp[key].trim()) tags[key] = tp[key].trim();
        }
        const disabledNotches = (lastRepair && Array.isArray(lastRepair.notches))
            ? lastRepair.notches.filter((n) => !n.on).map((n) => Math.round(n.hz))
            : [];
        const out = {
            fixes,
            fix_modes: (p && p.fix_modes) ? { ...p.fix_modes } : {},
            mastering,
            eq,
            output_format: outputFormat ? outputFormat.value : 'wav',
            preserve_volume: !!(preserveVol && preserveVol.checked),
            trim_silence: !!(trimSilence && trimSilence.checked),
            comb_clean: combCleanEnabled(),
            tone_family: toneState.family || 'neutral',
        };
        if (trim) out.trim = trim;
        if (Object.keys(tags).length) out.tags = tags;
        if (disabledNotches.length) out.disabled_notches = disabledNotches;
        return out;
    }

    let tagEditor = null;

    reviewQueue = initReviewQueue({
        onLoadTrack: async (track) => {
            const r = await loadLocalFile(track.source_path);
            adoptLocalSession(r, track);
        },
        onSeek: (sec) => {
            if (Number.isFinite(sec)) player.seek(sec);
        },
        onStateChange: () => {
            syncInspectorStates();
            if (typeof syncDownloadControls === 'function') syncDownloadControls();
        },
        getCurrentRecipe: captureCurrentRecipe,
        onOpenTagFolder: (folder) => {
            if (tagEditor) tagEditor.open({ folder });
        },
    });

    // Allow the AI Detector tab (or other tabs) to open a local file directly in Master.
    document.addEventListener('shimmer:open-local-path', async (ev) => {
        const path = ev && ev.detail && ev.detail.path;
        if (!path) return;
        document.querySelector('.tab[data-tab="single"]')?.click();
        try {
            const r = await loadLocalFile(path);
            adoptLocalSession(r, { source_path: path, title: ev.detail.name || r.name });
        } catch (err) {
            setMetrics((err && err.message) || 'Could not open track in Master.');
        }
    });

    tagEditor = initTagEditor({
        getQueue: () => (reviewQueue ? reviewQueue.getQueue() : null),
        getDefaultFolder: () => (
            (lastRun && lastRun.savedFolder)
            || (typeof activeSaveFolder === 'function' ? activeSaveFolder() : '')
        ),
    });

    $('tag-editor-launch-btn')?.addEventListener('click', () => {
        if (tagEditor) tagEditor.open();
    });
    $('zone-tag-editor-link')?.addEventListener('click', () => {
        if (tagEditor) tagEditor.open();
    });

    if (doneFixBtn && doneFixRow) {
        doneFixBtn.addEventListener('click', () => {
            doneFixRow.hidden = !doneFixRow.hidden;
            if (!doneFixRow.hidden) {
                if (doneFixInput) {
                    doneFixInput.value = (tagTitle && tagTitle.value.trim()) || '';
                    doneFixInput.focus();
                    doneFixInput.select();
                }
                if (doneFixMsg) { doneFixMsg.hidden = true; doneFixMsg.textContent = ''; }
                if (doneFixFolderBtn) doneFixFolderBtn.hidden = !(lastRun && lastRun.savedFolder);
            }
        });
    }
    if (doneFixFolderBtn) {
        doneFixFolderBtn.addEventListener('click', () => {
            if (tagEditor && lastRun && lastRun.savedFolder) {
                tagEditor.open({ folder: lastRun.savedFolder, highlight: lastRun.savedPath || '' });
            }
        });
    }
    async function saveDoneBannerTitle() {
        if (!lastRun || !lastRun.jobId || !doneFixInput) return;
        const nextTitle = doneFixInput.value.trim();
        if (!nextTitle) return;
        if (doneFixSaveBtn) { doneFixSaveBtn.disabled = true; doneFixSaveBtn.textContent = 'Saving…'; }
        if (doneFixMsg) { doneFixMsg.hidden = true; doneFixMsg.classList.remove('is-err'); }
        try {
            const wantRename = !!(doneFixRenameChk && doneFixRenameChk.checked);
            const res = await updateJobTags(lastRun.jobId, {
                tags: { title: nextTitle },
                renameTo: wantRename ? nextTitle : null,
            });
            if (res && res.saved_path) lastRun.savedPath = res.saved_path;
            if (tagTitle) {
                tagTitle.value = nextTitle;
                tagTitle.dataset.user = '1';
                if (tagTitleHint) {
                    tagTitleHint.textContent = 'Your title.';
                    tagTitleHint.classList.remove('warn');
                }
            }
            if (doneFixMsg) {
                doneFixMsg.textContent = res && res.saved_name
                    ? `✓ Updated title & saved as ${res.saved_name}`
                    : '✓ Title tag updated (audio untouched — click Download for updated file)';
                doneFixMsg.classList.remove('is-err');
                doneFixMsg.hidden = false;
            }
        } catch (e) {
            if (doneFixMsg) {
                doneFixMsg.textContent = e.message || 'Could not update title';
                doneFixMsg.classList.add('is-err');
                doneFixMsg.hidden = false;
            }
        } finally {
            if (doneFixSaveBtn) { doneFixSaveBtn.disabled = false; doneFixSaveBtn.textContent = 'Save title'; }
        }
    }
    if (doneFixSaveBtn) doneFixSaveBtn.addEventListener('click', saveDoneBannerTitle);
    if (doneFixInput) {
        doneFixInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                saveDoneBannerTitle();
            }
        });
    }

    // ── Auto-detect ──────────────────────────────────────────────────
    const labelOf = (key) => {
        const p = byName.get(key);
        return (p && p.label) || key;
    };

    // Apply a detected preset together with the strength the analysis
    // verified for it.  Strength is set first so the preset's change
    // handler builds the visible sliders at that strength; the server
    // scales the hidden keys from the same `preset_strength` value.
    function applyDetectedPreset(presetName, strength) {
        if (!presetName || !byName.has(presetName)) return;
        if (Number.isFinite(strength)) {
            const s = Math.max(0, Math.min(2, strength));
            strengthEl.value = String(s);
            renderStrengthBadge();
        }
        presetSelect.value = presetName;
        presetSelect.dispatchEvent(new Event('change'));
    }

    // ── Static repair (fixed lines) ─────────────────────────────────────
    const repairListEl = $('repair-list');

    const combGuardBadge  = $('comb-guard-badge');
    const aiShieldCard    = $('ai-shield-card');
    const aisIco          = $('ais-ico');
    const aisSub          = $('ais-sub');
    const aisSwitchTxt    = $('ais-switch-txt');
    const aisSignals      = $('ais-signals');
    const aisFoot         = $('ais-foot');
    const aisFootNote     = $('ais-foot-note');
    const aisSpecBtn      = $('ais-spec-btn');
    const aisSoloBtn      = $('ais-solo-btn');
    const specAiToggle    = $('spec-ai-toggle');
    const specAiToggleLbl = $('spec-ai-toggle-lbl');
    // (specSolo, specSoloPill, specSoloLbl hoisted above for Transport Play/Spacebar integration)

    function stopSpecSoloRaf() {
        if (specSolo.rafId) {
            cancelAnimationFrame(specSolo.rafId);
            specSolo.rafId = 0;
        }
    }

    function startSpecSoloRaf() {
        stopSpecSoloRaf();
        const step = () => {
            if (specSolo.idx < 0 || !specSolo.audio) {
                specSolo.rafId = 0;
                return;
            }
            if (!specSolo.audio.paused && player && player.setExternalPlayhead) {
                player.setExternalPlayhead(specSolo.startS + (Number(specSolo.audio.currentTime) || 0));
            }
            specSolo.rafId = requestAnimationFrame(step);
        };
        specSolo.rafId = requestAnimationFrame(step);
    }

    function stopSpecSolo({ resumeSong = false, resumeIfPlaying = false } = {}) {
        const soloPlayingNow = !!(specSolo.audio && !specSolo.audio.paused);
        const soloLoading = !!(specSolo.idx >= 0 && !specSolo.audio);
        const shouldResume = (resumeSong && specSolo.resumeSongOnStop)
            || (resumeIfPlaying && (soloPlayingNow || (soloLoading && specSolo.resumeSongOnStop)));
        const curT = (specSolo.audio && specSolo.idx >= 0)
            ? specSolo.startS + (Number(specSolo.audio.currentTime) || 0)
            : null;
        stopSpecSoloRaf();
        specSolo.seq += 1;
        specSolo.idx = -1;
        specSolo.sig = null;
        specSolo.resumeSongOnStop = false;
        if (specSolo.audio) {
            try { specSolo.audio.pause(); } catch (_) {}
            specSolo.audio.src = '';
            specSolo.audio = null;
        }
        if (specSolo.url) {
            try { URL.revokeObjectURL(specSolo.url); } catch (_) {}
            specSolo.url = '';
        }
        if (specSoloPill) specSoloPill.hidden = true;
        if (player && player.setActiveSoloIdx) player.setActiveSoloIdx(-1);
        if (curT !== null && player && player.seek) player.seek(curT);
        if (shouldResume && player) {
            player.play();
        } else if (mainPlayBtn && player) {
            mainPlayBtn.textContent = player.isPlaying() ? '⏸' : '▶';
        }
    }

    document.addEventListener('shimmer:stage-change', (ev) => {
        const hasSpec = !!(ev && ev.detail && ev.detail.hasSpectrogram);
        if (!hasSpec && specSolo.idx >= 0) {
            stopSpecSolo({ resumeIfPlaying: true });
        }
    });

    document.addEventListener('shimmer:audio-play', (ev) => {
        const src = ev && ev.detail ? (ev.detail.source || ev.detail.owner) : null;
        if (src !== 'spec-solo' && specSolo.idx >= 0) {
            stopSpecSolo({ resumeSong: false });
        }
    });
    document.addEventListener('shimmer:monitor-switch', () => {
        if (specSolo.idx >= 0) {
            const shouldResume = specSolo.resumeSongOnStop;
            const curT = specSolo.audio ? specSolo.startS + (Number(specSolo.audio.currentTime) || 0) : null;
            stopSpecSolo({ resumeSong: false });
            if (shouldResume && player) {
                queueMicrotask(() => {
                    if (curT !== null && player.seek) player.seek(curT);
                    player.play();
                });
            }
        }
    });
    document.addEventListener('shimmer:timeline-seek', (ev) => {
        if (specSolo.idx >= 0 && specSolo.sig && ev && ev.detail && Number.isFinite(ev.detail.timeS)) {
            toggleSpecSoloSignal(specSolo.sig, { forceRestartAtS: ev.detail.timeS });
        }
    });
    if (specSoloPill) specSoloPill.addEventListener('click', () => stopSpecSolo({ resumeSong: true }));

    async function toggleSpecSoloSignal(sig, { forceRestartAtS = null } = {}) {
        const sigs = (lastCombAnalysis && Array.isArray(lastCombAnalysis.signals)) ? lastCombAnalysis.signals : [];
        const idx = typeof sig.index === 'number'
            ? sig.index
            : sigs.findIndex((s) => Math.abs(Number(s.hz) - Number(sig.hz)) < 2);
        if (idx < 0) return;

        // Clicking the currently-soloing tag toggles it OFF and resumes the song seamlessly
        if (forceRestartAtS === null && specSolo.idx === idx) {
            stopSpecSolo({ resumeSong: true });
            return;
        }

        // Preserve whether the user had playback running before entering solo
        const wasPlaying = (specSolo.idx >= 0)
            ? specSolo.resumeSongOnStop
            : !!(player && player.isPlaying());
        const atS = forceRestartAtS !== null
            ? Math.max(0, Number(forceRestartAtS) || 0)
            : (specSolo.idx >= 0 && specSolo.audio
                ? specSolo.startS + (Number(specSolo.audio.currentTime) || 0)
                : (player && typeof player.getTime === 'function' ? Math.max(0, Number(player.getTime()) || 0) : 0));

        const mySeq = ++specSolo.seq;
        specSolo.idx = idx;
        specSolo.sig = sig;
        specSolo.resumeSongOnStop = wasPlaying;
        if (player && player.setActiveSoloIdx) player.setActiveSoloIdx(idx);
        if (specSoloLbl) specSoloLbl.textContent = `Isolating ${sig.label}…`;
        if (specSoloPill) specSoloPill.hidden = false;

        try {
            const sid = await ensurePreviewSession();
            if (!sid || mySeq !== specSolo.seq) return;
            const url = `/api/session/${encodeURIComponent(sid)}/comb-signal/${idx}?start_s=${atS.toFixed(1)}&dur_s=16`;
            const res = await fetch(url);
            if (!res.ok) {
                let msg = `Could not isolate ${sig.label} (${res.status})`;
                if (res.status === 404) {
                    const txt = await res.text().catch(() => '');
                    if (!/Unknown session_id|Signal index/i.test(txt)) {
                        msg = 'Restart Shimmer (close the server window and run start.bat) so the local server loads the new per-signal solo endpoint, then refresh.';
                    }
                }
                const err = new Error(msg);
                err.status = res.status;
                err.endpoint = url;
                throw err;
            }
            const blob = await res.blob();
            if (mySeq !== specSolo.seq) return;

            // Swap cleanly once audio is ready — zero dead gap between tags or from the song
            const prevAudio = specSolo.audio;
            const prevUrl = specSolo.url;
            const a = new Audio();
            a.loop = true;
            const objUrl = URL.createObjectURL(blob);
            a.src = objUrl;
            specSolo.audio = a;
            specSolo.url = objUrl;
            specSolo.startS = atS;

            document.dispatchEvent(new CustomEvent('shimmer:audio-play', { detail: { source: 'spec-solo', owner: 'spec-solo' } }));
            if (prevAudio) {
                try { prevAudio.pause(); } catch (_) {}
                prevAudio.src = '';
            }
            if (prevUrl) {
                try { URL.revokeObjectURL(prevUrl); } catch (_) {}
            }

            await a.play();
            if (mySeq !== specSolo.seq) {
                try { a.pause(); } catch (_) {}
                return;
            }
            if (mainPlayBtn) mainPlayBtn.textContent = '⏸';
            if (specSoloLbl) specSoloLbl.textContent = `Soloing ${sig.label} (+${Number(sig.excess_db || 0).toFixed(0)} dB)`;
            startSpecSoloRaf();
        } catch (err) {
            if (mySeq !== specSolo.seq) return;
            stopSpecSolo({ resumeSong: false });
            reportError(err, { where: 'Spectrogram Signal Solo' });
        }
    }
    function syncPlayerAiSignals() {
        const c = lastCombAnalysis;
        const detected = !!(c && c.detected);
        const sigs = detected && Array.isArray(c.signals) ? c.signals : [];
        if (player && player.setAiSignals) {
            player.setAiSignals({
                detected,
                shieldOn: combCleanEnabled(),
                signals: sigs,
            });
        }
        const lbl = $('spec-ai-toggle-lbl');
        if (lbl) {
            lbl.textContent = sigs.length ? `AI Signals (${sigs.length})` : 'AI Signals';
        }
    }
    if (aisSpecBtn) {
        aisSpecBtn.addEventListener('click', () => {
            if (player && player.setShowAiSignals) player.setShowAiSignals(true);
            if (specAiToggle) specAiToggle.classList.add('active');
            if (studioBoard && studioBoard.setStage) studioBoard.setStage('spec', { expand: true });
        });
    }
    if (specAiToggle) {
        specAiToggle.addEventListener('click', () => {
            if (!player || !player.setShowAiSignals) return;
            const next = !player.getShowAiSignals();
            player.setShowAiSignals(next);
            specAiToggle.classList.toggle('active', next);
            if (!next && specSolo.idx >= 0) {
                stopSpecSolo({ resumeIfPlaying: true });
            }
        });
    }
    function combCleanEnabled() {
        return !combCleanToggle || !!combCleanToggle.checked;
    }
    function renderCombBadge() {
        const on = combCleanEnabled();
        const c = lastCombAnalysis;
        if (aisSwitchTxt) aisSwitchTxt.textContent = on ? 'ON' : 'OFF';
        if (!aiShieldCard) {
            if (combGuardBadge) combGuardBadge.textContent = on ? 'Armed' : 'Off';
            return;
        }
        if (!c) {
            aiShieldCard.dataset.state = on ? 'ready' : 'off';
            delete aiShieldCard.dataset.sev;
            if (aisIco) aisIco.textContent = on ? 'shield' : 'gpp_maybe';
            if (combGuardBadge) {
                combGuardBadge.textContent = on ? 'Ready' : 'Off';
                combGuardBadge.title = 'AI Fingerprint Score (0–100). Strong (60–100) or Moderate (35–59) means hidden AI tones were found. Clean (0–34) bypasses bit-exact.';
            }
            if (aisSub) {
                aisSub.textContent = on
                    ? 'Scans every track for hidden AI fingerprints automatically.'
                    : 'Shield is turned off — hidden AI fingerprints will not be cleaned.';
            }
            if (aisSignals) { aisSignals.hidden = true; aisSignals.innerHTML = ''; }
            if (aisFoot) aisFoot.hidden = true;
            return;
        }
        const sigs = Array.isArray(c.signals) ? c.signals : [];
        const hasLocal = !!(currentFile && currentFile.localPath);
        if (c.detected) {
            const score = Number(c.score ?? 0).toFixed(1);
            const sp = c.spacing_hz ? `${Math.round(c.spacing_hz)} Hz grid` : 'AI comb grid';
            const sev = c.verdict === 'strong' ? 'strong' : 'moderate';
            const vLbl = c.verdict === 'strong' ? 'Strong fingerprint' : 'Moderate fingerprint';
            aiShieldCard.dataset.state = on ? 'armed' : 'off';
            aiShieldCard.dataset.sev = sev;
            if (aisIco) aisIco.textContent = on ? 'gpp_maybe' : 'shield';
            if (combGuardBadge) {
                combGuardBadge.textContent = on ? `${vLbl} · ${score}` : `Off (${score})`;
                combGuardBadge.title = on
                    ? `AI Fingerprint Score ${score}/100 (${vLbl}). Hidden repeating high-pitched tones (a neural-vocoder comb) were found in this track. Because Shield is ON, Shimmer will remove them automatically before mastering and verify the score drops to Clean.`
                    : `AI Fingerprint Score ${score}/100 (${vLbl}). Shield is currently OFF, so these hidden AI tones will stay in your export. Turn Shield ON to remove them cleanly.`;
            }
            if (aisSub) {
                const nSig = sigs.length || Number(c.teeth_1_8k || 0);
                aisSub.textContent = on
                    ? `${sp} · ${nSig} hidden high-pitched AI tone${nSig === 1 ? '' : 's'} found — Shield will remove them.`
                    : `AI fingerprint (${score}/100) found — turn Shield ON to remove before mastering.`;
            }
            if (aisSignals) {
                if (sigs.length) {
                    const shown = sigs.slice(0, 5);
                    const more = sigs.length - shown.length;
                    aisSignals.innerHTML = shown.map(
                        (s) => `<span class="ais-sig-tag" title="Hidden high-pitched AI tone at ${s.label} (${s.kind_label || 'AI fingerprint'}, +${s.excess_db} dB above mix, ${s.channel}) — removed cleanly before mastering.">${s.label}</span>`
                    ).join('') + (more > 0 ? `<span class="ais-sig-tag is-more" title="${more} more high-pitched AI tones will also be removed automatically.">+${more} more</span>` : '');
                    aisSignals.hidden = false;
                } else {
                    aisSignals.hidden = true;
                    aisSignals.innerHTML = '';
                }
            }
            if (aisFoot) {
                aisFoot.hidden = false;
                if (aisFootNote) {
                    aisFootNote.textContent = on
                        ? 'Strips generator tags · zero harm to clean audio'
                        : 'Export will leave hidden AI fingerprints intact';
                }
                if (aisSoloBtn) aisSoloBtn.hidden = !hasLocal;
            }
        } else {
            aiShieldCard.dataset.state = on ? 'clean' : 'off';
            delete aiShieldCard.dataset.sev;
            if (aisIco) aisIco.textContent = 'verified_user';
            if (combGuardBadge) {
                combGuardBadge.textContent = on ? 'Clean · 0 found' : 'Off';
                combGuardBadge.title = 'No hidden AI fingerprints were found in this track. Shield automatically bypasses with 0.00 dB change so clean music stays bit-exact.';
            }
            if (aisSub) {
                aisSub.textContent = on
                    ? 'No hidden AI fingerprints found — bypassed bit-exact (0.00 dB).'
                    : 'Track is clean (Shield is off).';
            }
            if (aisSignals) { aisSignals.hidden = true; aisSignals.innerHTML = ''; }
            if (aisFoot) aisFoot.hidden = true;
        }
    }
    function setCombAnalysis(info) {
        lastCombAnalysis = info || null;
        renderCombBadge();
        syncPlayerAiSignals();
        syncAiTrebleGuard();
        if (studioBoard) studioBoard.sync();
        if (eqPanel && eqPanel.refreshNotices) eqPanel.refreshNotices();
    }

    // ── Inline AI High-End Guard & 1-Click Safe Air (Zone 2) ──────────
    function findHighEqBoosts(eqPayload, minGainDb = 2.0) {
        if (!eqPayload || !eqPayload.enabled || !Array.isArray(eqPayload.bands)) return [];
        return eqPayload.bands.filter((b) => {
            if (b.enabled === false) return false;
            const g = Number(b.gain_db) || 0;
            const f = Number(b.freq_hz) || 0;
            if (g < minGainDb) return false;
            return (b.type === 'bell' && f >= 4000) || (b.type === 'high_shelf' && f >= 3500);
        });
    }

    function fmtKhzShort(hz) {
        return hz >= 1000 ? `${(hz / 1000).toFixed(hz >= 10000 ? 0 : 1)} kHz` : `${Math.round(hz)} Hz`;
    }

    function applySafeAir() {
        const prevTilt = masterTilt ? masterTilt.value : 'neutral';
        const prevSheen = picker ? Number((picker.amounts() || {}).sheen || 0) : 0;
        const prevEq = eqPanel ? eqPanel.getPayload() : null;
        const prevEqClone = prevEq ? JSON.parse(JSON.stringify(prevEq)) : null;

        applyingSafeAir = true;
        try {
            if (masterTilt && (masterTilt.value === 'bright' || masterTilt.value === 'brightest')) {
                masterTilt.value = 'neutral';
                masterTilt.dispatchEvent(new Event('change'));
            }
            if (picker && prevSheen < 35) {
                picker.setAmounts({ sheen: 35 }, 'you');
            }
            if (eqPanel && prevEq && prevEq.enabled && Array.isArray(prevEq.bands)) {
                const highHits = findHighEqBoosts(prevEq, 1.05);
                if (highHits.length) {
                    const nextBands = prevEq.bands.map((b) => {
                        const f = Number(b.freq_hz) || 0;
                        const g = Number(b.gain_db) || 0;
                        const isHi = b.enabled !== false && ((b.type === 'bell' && f >= 4000) || (b.type === 'high_shelf' && f >= 3500));
                        return (isHi && g > 1.0) ? { ...b, gain_db: 1.0 } : b;
                    });
                    eqPanel.setPayload({ ...prevEq, bands: nextBands });
                }
            }
            safeAirUndo = { tilt: prevTilt, sheen: prevSheen, eq: prevEqClone };
        } finally {
            applyingSafeAir = false;
        }
        syncAiTrebleGuard();
    }

    function undoSafeAir() {
        if (!safeAirUndo) return;
        const snap = safeAirUndo;
        safeAirUndo = null;
        applyingSafeAir = true;
        try {
            if (masterTilt && snap.tilt && masterTilt.value !== snap.tilt) {
                masterTilt.value = snap.tilt;
                masterTilt.dispatchEvent(new Event('change'));
            }
            if (picker) {
                picker.setAmounts({ sheen: snap.sheen }, 'you');
            }
            if (eqPanel && snap.eq) {
                eqPanel.setPayload(snap.eq);
            }
        } finally {
            applyingSafeAir = false;
        }
        syncAiTrebleGuard();
    }

    function softenHighEqBoosts() {
        if (!eqPanel) return;
        const eq = eqPanel.getPayload();
        if (!eq || !eq.enabled || !Array.isArray(eq.bands)) return;
        const nextBands = eq.bands.map((b) => {
            const f = Number(b.freq_hz) || 0;
            const g = Number(b.gain_db) || 0;
            const isHi = b.enabled !== false && ((b.type === 'bell' && f >= 4000) || (b.type === 'high_shelf' && f >= 3500));
            return (isHi && g > 1.0) ? { ...b, gain_db: 1.0 } : b;
        });
        eqPanel.setPayload({ ...eq, bands: nextBands });
    }

    function syncAiTrebleGuard() {
        if (!aiTrebleGuard) return;
        const flagged = !!(lastCombAnalysis && lastCombAnalysis.detected);
        if (!flagged) {
            aiTrebleGuard.hidden = true;
            return;
        }
        const mOn = !!(masterEnabled && masterEnabled.checked);
        const shieldOn = combCleanEnabled();
        const tilt = masterTilt ? masterTilt.value : 'neutral';
        const isBrightTilt = mOn && (tilt === 'bright' || tilt === 'brightest');
        const eqPayload = eqPanel ? eqPanel.getPayload() : null;
        const hiBoosts = findHighEqBoosts(eqPayload, 2.0);
        const mPay = masteringPayload();
        const effLufs = mPay.custom_lufs != null ? Number(mPay.custom_lufs) : loudnessLufs(RULES, mPay.target);
        const isHotLufs = mOn && Number.isFinite(effLufs) && effLufs > -8.5;

        const renderGuard = (state, ico, title, sub, buttons) => {
            aiTrebleGuard.dataset.state = state;
            if (atgIco) atgIco.textContent = ico;
            if (atgTitle) atgTitle.textContent = title;
            if (atgSub) atgSub.textContent = sub;
            if (atgActions) {
                atgActions.innerHTML = '';
                for (const spec of buttons) {
                    const btn = document.createElement('button');
                    btn.type = 'button';
                    btn.className = `atg-btn${spec.cls ? ' ' + spec.cls : ''}`;
                    btn.textContent = spec.label;
                    if (spec.title) btn.title = spec.title;
                    btn.addEventListener('click', spec.onClick);
                    atgActions.appendChild(btn);
                }
            }
            aiTrebleGuard.hidden = false;
        };

        // Trigger 1: AI Fingerprint Shield turned OFF while mastering an AI-flagged track
        if (mOn && !shieldOn) {
            safeAirUndo = null;
            renderGuard(
                'warn',
                'gpp_maybe',
                'AI Fingerprint Shield is off while mastering',
                'Mastering gain will lift the hidden high-pitched AI tones in this track by 5+ dB.',
                [
                    {
                        label: 'Turn Shield ON',
                        cls: 'is-primary',
                        onClick: () => {
                            if (combCleanToggle) {
                                combCleanToggle.checked = true;
                                combCleanToggle.dispatchEvent(new Event('change'));
                            }
                        },
                    },
                ],
            );
            return;
        }

        // Trigger 2: Bright or Brighter Tone Tilt on an AI-flagged track
        if (isBrightTilt) {
            if (!applyingSafeAir) safeAirUndo = null;
            const hotNote = isHotLufs
                ? ` Pushing loudness (${effLufs.toFixed(1)} LUFS) + Bright tilt stacks even more edge up top.`
                : ' Stereo sides stay guarded above 4 kHz, but high center harmonics still jump forward.';
            renderGuard(
                'warn',
                'warning',
                `${tilt === 'brightest' ? 'Brighter' : 'Bright'} tilt lifts 4–16 kHz on this AI track`,
                `Boosting highs on AI tracks can bring back sharp high-pitched tones.${hotNote}`,
                [
                    {
                        label: 'Switch to Neutral',
                        cls: 'is-primary',
                        onClick: () => {
                            if (masterTilt) {
                                masterTilt.value = 'neutral';
                                masterTilt.dispatchEvent(new Event('change'));
                            }
                        },
                    },
                    {
                        label: 'Safe Air',
                        cls: 'is-safe',
                        title: 'Keep Tilt Neutral, turn on Gentle High Sheen (35%), and soften high EQ boosts above 4 kHz',
                        onClick: applySafeAir,
                    },
                ],
            );
            return;
        }

        // Trigger 3: 12-Band EQ boosting >= 4 kHz by >= +2.0 dB on an AI-flagged track
        if (hiBoosts.length) {
            if (!applyingSafeAir) safeAirUndo = null;
            const top = hiBoosts.reduce((a, b) => (Number(b.gain_db) > Number(a.gain_db) ? b : a), hiBoosts[0]);
            const hotNote = isHotLufs
                ? ` Combined with ${effLufs.toFixed(1)} LUFS limiting, top-end ringing gets pushed forward.`
                : '';
            renderGuard(
                'warn',
                'warning',
                `EQ boosts +${Number(top.gain_db).toFixed(1)} dB at ${fmtKhzShort(Number(top.freq_hz))} on an AI track`,
                `Big boosts above 4 kHz can expose leftover high-pitched metallic edge.${hotNote}`,
                [
                    {
                        label: 'Soften highs (≤ +1 dB)',
                        cls: 'is-primary',
                        onClick: softenHighEqBoosts,
                    },
                    {
                        label: 'Safe Air',
                        cls: 'is-safe',
                        title: 'Soften high EQ boosts to ≤ +1 dB and add Gentle High Sheen (35%)',
                        onClick: applySafeAir,
                    },
                ],
            );
            return;
        }

        // Calm confirmation pill right after clicking Safe Air (with 1-click Undo)
        if (safeAirUndo) {
            renderGuard(
                'safe',
                'verified_user',
                'Safe Air active · smooth top end protected',
                'Tilt is Neutral, High Sheen is Gentle (35%), and stereo sides above 4 kHz stay clean.',
                [
                    { label: 'Undo', onClick: undoSafeAir },
                    { label: 'Dismiss', onClick: () => { safeAirUndo = null; syncAiTrebleGuard(); } },
                ],
            );
            return;
        }

        aiTrebleGuard.hidden = true;
    }
    if (aisSoloBtn) {
        aisSoloBtn.addEventListener('click', () => {
            if (!currentFile || !currentFile.localPath) return;
            document.dispatchEvent(new CustomEvent('shimmer:inspect-comb-path', {
                detail: {
                    path: currentFile.localPath,
                    name: currentFile.name,
                    analysis: lastCombAnalysis,
                },
            }));
        });
    }
    if (combCleanToggle) {
        combCleanToggle.addEventListener('change', () => {
            renderCombBadge();
            pushSettings();
            previewCache.clear();
            schedulePreviewRender();
        });
    }

    function setRepairPlan(plan) {
        const notches = Array.isArray(plan && plan.notches) ? plan.notches : [];
        // Keep the user's unticks when the same line comes back from a
        // later scan (upload, then Analyze).
        const prev = new Map((lastRepair ? lastRepair.notches : [])
            .map(n => [Math.round(n.hz), n.on]));
        lastRepair = {
            enabled: true,
            notches: notches.map(n => ({
                hz: n.hz, depth_db: n.depth_db, bw_hz: n.bw_hz, kind: n.kind || 'line',
                excess_db: n.excess_db, duty: n.duty,
                on: prev.has(Math.round(n.hz)) ? prev.get(Math.round(n.hz)) : true,
            })),
        };
        renderRepairList();
    }

    // What the server should notch: an explicit list once we have one
    // (so unticks are honoured), otherwise null = scan and decide.
    function repairPayload() {
        if (!lastRepair) return { enabled: true, notches: null, disabled_notches: [] };
        return {
            enabled: true,
            notches: lastRepair.notches.filter(n => n.on).map(n => ({
                hz: n.hz, depth_db: n.depth_db, bw_hz: n.bw_hz, kind: n.kind,
                excess_db: n.excess_db, duty: n.duty,
            })),
            disabled_notches: lastRepair.notches.filter(n => !n.on).map(n => Math.round(n.hz)),
        };
    }

    function renderRepairList() {
        if (!repairListEl) return;
        repairListEl.innerHTML = '';
        if (!lastRepair) { repairListEl.hidden = true; return; }
        repairListEl.hidden = false;
        const head = document.createElement('div');
        head.className = 'ad-cards-label';
        head.textContent = lastRepair.notches.length
            ? 'Fixed tones notched first in the chain'
            : 'Fixed tones';
        repairListEl.appendChild(head);
        if (!lastRepair.notches.length) {
            const e = document.createElement('div');
            e.className = 'repair-empty';
            e.textContent = 'No fixed generator tones found in this file.';
            repairListEl.appendChild(e);
            return;
        }
        lastRepair.notches.forEach((n, i) => {
            const row = document.createElement('label');
            row.className = 'repair-row' + (n.on ? '' : ' off');
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = !!n.on;
            cb.title = 'Untick to keep this tone';
            cb.addEventListener('change', () => {
                lastRepair.notches[i].on = cb.checked;
                row.classList.toggle('off', !cb.checked);
                pushSettings();
                schedulePreviewRender();
            });
            const hz = document.createElement('span');
            hz.className = 'r-hz';
            hz.textContent = `${(n.hz / 1000).toFixed(2)} kHz`;
            const depth = document.createElement('span');
            depth.className = 'r-depth';
            depth.textContent = `−${Math.round(n.depth_db)} dB`;
            const kind = document.createElement('span');
            kind.className = 'r-kind';
            kind.textContent = n.kind === 'comb' ? 'comb tooth' : 'line';
            row.append(cb, hz, depth, kind);
            repairListEl.appendChild(row);
        });
    }

    // Three-way dialog for the master-once reminder. Resolves to 'off'
    // (turn mastering off for this pass), 'master' (master anyway) or
    // 'cancel' (run nothing). A browser confirm() only has two buttons,
    // and "Cancel = master anyway" surprised people.
    const secondPassModal = $('second-pass-modal');
    function askSecondPass(label) {
        return new Promise((resolve) => {
            if (!secondPassModal) { resolve('master'); return; }
            const presetEl = $('second-pass-preset');
            if (presetEl) presetEl.textContent = label;
            const btnOff = $('second-pass-off');
            const btnMaster = $('second-pass-master');
            const btnCancel = $('second-pass-cancel');
            const finish = (choice) => {
                secondPassModal.hidden = true;
                btnOff.removeEventListener('click', onOff);
                btnMaster.removeEventListener('click', onMaster);
                btnCancel.removeEventListener('click', onCancel);
                document.removeEventListener('keydown', onKey);
                resolve(choice);
            };
            const onOff = () => finish('off');
            const onMaster = () => finish('master');
            const onCancel = () => finish('cancel');
            const onKey = (e) => { if (e.key === 'Escape') finish('cancel'); };
            btnOff.addEventListener('click', onOff);
            btnMaster.addEventListener('click', onMaster);
            btnCancel.addEventListener('click', onCancel);
            document.addEventListener('keydown', onKey);
            secondPassModal.hidden = false;
            btnOff.focus();
        });
    }

    // Plain-language advice shown whenever Analyze suggests a second pass
    // and mastering is on. Mastering limits the sound and sets its
    // loudness; cleaning a mastered file and mastering it again hurts it.

    function showAutoDetectError(errOrMsg) {
        if (!autoDetectResults) return;
        renderInlineError(autoDetectResults, errOrMsg, { where: 'AI Sweep' });
    }

    // Verdict first. The applied match is the hero; the other matches are
    // a quiet table; the second pass is a call to action with a button;
    // notes are a Details list. Four status tiles render too, shown only
    // in the workspace sheet (CSS). Amber marks exactly two things: the
    // applied choice and the next action.
    let syncNextStep = null;   // re-checks the second-pass callout when mastering toggles
    // Two-pass bookkeeping. `priorPassPreset` is set when the loaded file
    // is one of Shimmer's own exports (recognised by the export name
    // {stem}_{preset}_processed_{id}.ext), so the card knows pass 1 is
    // already done. `lastRun` remembers the last finished run so pass 2
    // can load its result without a download and re-upload.
    let priorPassPreset = null;
    let lastRun = null;
    function detectPriorPass(name) {
        const m = /^(.*)_(processed|trimmed)_[0-9a-f]{8}\.[a-z0-9]+$/i.exec(name || '');
        if (!m) return null;
        const before = m[1].toLowerCase();
        let best = null;
        for (const key of byName.keys()) {
            if (before.endsWith('_' + key) && (!best || key.length > best.length)) best = key;
        }
        return best;
    }
    masterEnabled.addEventListener('change', () => {
        if (syncNextStep) syncNextStep();
        if (syncAnalysisChecklist) syncAnalysisChecklist();
    });
    masterTarget.addEventListener('change', () => { if (syncAnalysisChecklist) syncAnalysisChecklist(); });
    preserveVol.addEventListener('change', () => { if (syncNextStep) syncNextStep(); });

    function mkEl(tag, cls, text) {
        const e = document.createElement(tag);
        if (cls) e.className = cls;
        if (text != null) e.textContent = text;
        return e;
    }

    // ── Two-pass plan ────────────────────────────────────────────────
    // Built when Analyze suggests a follow-up. It survives the file swap
    // that Continue does and dies on a new upload. It drives the Passes
    // card and the one-click automation. Status walks: idle → running1 →
    // done1 → loading → loaded2 → running2 → done2.
    let passPlan = null;
    let keepPlanOnAdopt = false;

    function ensurePlan(followUp) {
        const p2 = {
            name: followUp.name,
            label: followUp.label || labelOf(followUp.name),
            strength: Number.isFinite(followUp.strength) ? followUp.strength : 1.0,
        };
        if (passPlan && passPlan.status !== 'idle') {
            passPlan.pass2 = p2;
            return;
        }
        if (priorPassPreset && byName.has(priorPassPreset)) {
            // A re-uploaded pass-1 output: pass 1 is history.
            passPlan = {
                pass1: { name: priorPassPreset, label: labelOf(priorPassPreset), strength: null, external: true },
                pass2: p2, status: 'loaded2', jobs: {}, loud: {}, auto: false,
            };
            return;
        }
        passPlan = {
            pass1: { name: presetSelect.value, label: labelOf(presetSelect.value), strength: currentStrength() },
            pass2: p2, status: 'idle', jobs: {}, loud: {}, auto: false,
        };
    }

    function waitForRun() {
        return new Promise((resolve) => {
            const h = (e) => {
                document.removeEventListener('shimmer:run-complete', h);
                resolve(e.detail || {});
            };
            document.addEventListener('shimmer:run-complete', h);
        });
    }

    async function runPass(n) {
        if (!passPlan) return false;
        if (n === 1) {
            masterEnabled.checked = false;
            masterEnabled.dispatchEvent(new Event('change'));
            preserveVol.checked = true;
            preserveVol.dispatchEvent(new Event('change'));
            passPlan.pass1 = { name: presetSelect.value, label: labelOf(presetSelect.value), strength: currentStrength() };
            // Pass 1 cleans only: no suggested EQ yet (it is planned for
            // pass 2 on the cleaned file).
            removeTonePlan();
            passPlan.status = 'running1';
        } else {
            applyDetectedPreset(passPlan.pass2.name, passPlan.pass2.strength);
            masterEnabled.checked = true;
            masterEnabled.dispatchEvent(new Event('change'));
            passPlan.status = 'running2';
        }
        renderPassPlan();
        closeAnalysisSheet(true);
        const done = waitForRun();
        processBtn.click();
        const r = await done;
        if (!r.ok) {
            passPlan.status = n === 1 ? 'idle' : 'loaded2';
            renderPassPlan();
            return false;
        }
        passPlan.jobs[n] = r.jobId;
        passPlan.loud[n] = r.loudness || null;
        passPlan.status = n === 1 ? 'done1' : 'done2';
        renderPassPlan();
        return true;
    }

    // Continue: pass 1's result becomes the source, pass 2 is set up.
    // `onStep(text)` hears each step by name (the processing window
    // shows it while the hand-off runs).
    async function loadPass1Result(onStep) {
        if (!passPlan || !passPlan.jobs[1]) return false;
        const step = (text) => { if (onStep) onStep(text); };
        passPlan.status = 'loading';
        renderPassPlan();
        try {
            step('loading the cleaned file…');
            const res = await fetch(resultUrl(passPlan.jobs[1], 'processed'));
            if (!res.ok) {
                throw new Error('The pass 1 result is no longer on the server. Download it and upload it instead.');
            }
            const blob = await res.blob();
            const stem = (currentFile && currentFile.name.replace(/\.[^.]+$/, '')) || 'track';
            const name = `${stem}_${passPlan.pass1.name}_processed_${passPlan.jobs[1].slice(0, 8)}.wav`;
            keepPlanOnAdopt = true;
            try { adoptFile(new File([blob], name, { type: blob.type || 'audio/wav' })); }
            finally { keepPlanOnAdopt = false; }
            applyDetectedPreset(passPlan.pass2.name, passPlan.pass2.strength);
            masterEnabled.checked = true;
            masterEnabled.dispatchEvent(new Event('change'));
            lastFollowUp = { name: passPlan.pass2.name, label: passPlan.pass2.label, strength: passPlan.pass2.strength };
            passPlan.status = 'loaded2';
            autoDetectResults.hidden = false;
            autoDetectResults.innerHTML = '';
            const side = mkEl('div', 'ad-side');
            autoDetectResults.appendChild(side);
            renderPassPlan(side);
            // Pass 2 gets its own Tone plan, judged on the cleaned file
            // with the pass-2 preset and mastering on. Applied when the
            // switch is on, before pass 2 can start.
            const main = mkEl('div', 'ad-main');
            main.appendChild(mkEl('div', 'tone-card busy tone-placeholder', 'Planning the EQ for pass 2…'));
            autoDetectResults.insertBefore(main, side);
            jumpToAnalysis();
            step(`planning the EQ for pass 2 · ${passPlan.pass2.label}…`);
            const plan = await replanTone();
            if (plan && toneState.auto) applyTonePlan();
            renderPassPlan();
            return true;
        } catch (e) {
            passPlan.status = 'done1';
            renderPassPlan();
            showAutoDetectError(e.message);
            return false;
        }
    }

    // ── Between the passes ───────────────────────────────────────────
    // Run both passes (and Continue) hand off to pass 2 by themselves.
    // That hand-off used to look like the end: the window closed on
    // pass 1, its result rendered with a Download button, and pass 2
    // opened the window again a few seconds later. Now the window stays
    // up the whole way: "Pass 1 done" over a busy bar while the cleaned
    // file loads and the EQ is planned, then a big 3-2-1 in front of the
    // pass-2 chain. Stop here (or Esc) keeps the loaded result in place
    // and runs nothing. Resolves true when pass 2 should run now.
    async function bridgeToPass2() {
        if (!passPlan) return false;
        const p2 = passPlan.pass2;
        // Continue after the window has closed: draw pass 1's chain as
        // done above the held line. Run both passes finds it still open,
        // packet leaving through Out, and keeps it as it is.
        const reopen = !processModal.isOpen();
        processModal.hold({
            stage: 'Pass 1 done',
            detail: 'loading the cleaned file…',
            ...(reopen ? { title: 'Cleaning · pass 1 of 2', phases: chainPhases(), planned: plannedPhases() } : {}),
        });
        if (!(await loadPass1Result((text) => processModal.detail(text)))) {
            // The error is on the Analysis card.
            processModal.close();
            return false;
        }
        // Pass 2's settings are in place now (preset, mastering on):
        // draw its chain, pending, and count it in.
        const target = (masterTarget.options[masterTarget.selectedIndex] || {}).text || '';
        const targetShort = target.includes(')') ? target.slice(0, target.indexOf(')') + 1) : target;
        const go = await processModal.countdown({
            seconds: 3,
            modalTitle: 'Cleaning & mastering · pass 2 of 2',
            kicker: 'Pass 2 of 2 · clean & master',
            title: `${p2.label}${targetShort ? ` · ${targetShort}` : ''}`,
            phases: chainPhases(),
            planned: plannedPhases(),
            stopLabel: 'Stop here',
        });
        if (!go) {
            passPlan.auto = false;
            processModal.close();
            renderPassPlan();
            return false;
        }
        return true;
    }

    async function runBothPasses() {
        if (!passPlan) return;
        passPlan.auto = true;
        try {
            if (passPlan.status === 'idle' && !(await runPass(1))) return;
            if (!passPlan.auto) return;
            if (passPlan.status === 'done1' && !(await bridgeToPass2())) return;
            if (!passPlan.auto) return;
            if (passPlan.status === 'loaded2') await runPass(2);
        } finally {
            passPlan.auto = false;
            renderPassPlan();
        }
    }

    // The Passes card. `host` is remembered so state changes re-render in
    // place; a new host (a fresh results render) replaces it.
    let planHost = null;
    function renderPassPlan(host) {
        if (host) planHost = host;
        // The host may not be attached yet (renderAutoDetect appends its
        // side column after filling it), so only require that it exists.
        if (!passPlan || !planHost) return;
        const p = passPlan;
        const st = p.status;
        const p1 = st === 'idle'
            ? { name: presetSelect.value, label: labelOf(presetSelect.value), strength: currentStrength() }
            : p.pass1;
        const p2 = p.pass2;
        const masterOn = masterEnabled.checked;
        const preserveOn = !!preserveVol.checked;
        const old = planHost.querySelector('.ad-next');
        const card = mkEl('div', 'ad-next plan');

        const kickers = {
            idle: 'Two-pass plan', running1: 'Two-pass plan · running pass 1',
            done1: 'Two-pass plan · pass 1 done', loading: 'Two-pass plan · loading the result',
            loaded2: 'Two-pass plan · pass 2 ready', running2: 'Two-pass plan · running pass 2',
            done2: 'Done · both passes',
        };
        card.appendChild(mkEl('div', 'ad-next-kicker', kickers[st] || 'Two-pass plan'));
        const titles = {
            idle: `Pass 1: ${p1.label} now · Pass 2: ${p2.label}`,
            running1: `Running pass 1: ${p1.label}`,
            done1: `Pass 1 done · next: pass 2 with ${p2.label}`,
            loading: 'Loading pass 1\u2019s result…',
            loaded2: `Pass 2: ${p2.label}`,
            running2: `Running pass 2: ${p2.label}`,
            done2: `${p1.label}, then ${p2.label}: finished`,
        };
        card.appendChild(mkEl('div', 'ad-next-title', titles[st] || ''));
        if (st === 'loaded2' && p1.external) {
            card.appendChild(mkEl('div', 'ad-next-prior',
                `This file is Shimmer's output from ${p1.label} (pass 1). ` +
                `The next step is ${p2.label}, not ${p1.label} again.`));
        }
        if ((st === 'idle' || st === 'loaded2') && lastFollowUp && lastFollowUp.reason) {
            card.appendChild(mkEl('div', 'ad-next-reason', lastFollowUp.reason));
        }

        // The three steps.
        const steps = mkEl('ol', 'plan-steps');
        const lufs = (n) => {
            const l = p.loud[n];
            const v = l && Number.isFinite(l.output_lufs_i) ? l.output_lufs_i : null;
            return v == null ? '' : ` · ${v.toFixed(1)} LUFS`;
        };
        const step = (num, name, sub, state, cls) => {
            const li = mkEl('li', `plan-step ${cls}`);
            li.append(mkEl('span', 'ps-num', num));
            const body = mkEl('div', 'ps-body');
            body.append(mkEl('div', 'ps-name', name), mkEl('div', 'ps-sub', sub));
            li.append(body, mkEl('span', 'ps-state', state));
            steps.appendChild(li);
        };
        const s1 = st === 'idle' ? ['next', 'active'] : st === 'running1' ? ['running…', 'active running']
            : [`✓ done${p1.external ? '' : lufs(1)}`, 'done'];
        step(p1.external ? '✓' : '1', `Pass 1 · ${p1.label}`,
             p1.external ? 'already done (this file is its output)' : 'clean only · keeps the level',
             s1[0], s1[1]);
        const target = (masterTarget.options[masterTarget.selectedIndex] || {}).text || '';
        const s2 = st === 'loaded2' ? ['next', 'active'] : st === 'running2' ? ['running…', 'active running']
            : st === 'done2' ? [`✓ done${lufs(2)}`, 'done'] : st === 'loading' ? ['loading…', 'active'] : ['waiting', ''];
        step('2', `Pass 2 · ${p2.label}`, `clean & master${toneState.auto ? ' · suggested EQ' : ''} · ${target.includes(')') ? target.slice(0, target.indexOf(')') + 1) : target}`, s2[0], s2[1]);
        const savingTo = activeSaveFolder();
        step('3', savingTo ? 'Saved & download' : 'Download',
             savingTo ? `the mastered file, saved to ${folderLabel(savingTo)}` : 'the mastered file',
             st === 'done2' ? 'ready' : 'after pass 2', st === 'done2' ? 'active' : '');
        card.appendChild(steps);

        // Settings for the pass about to run, shown as state (the run
        // buttons set them; nothing to click here).
        if (st === 'idle' || st === 'loaded2') {
            const checks = mkEl('div', 'ad-next-checks');
            const row = (label, ok, text) => {
                const r = mkEl('div', `ad-check ${ok ? 'ok' : ''}`);
                const glyph = mkEl('span', 'ad-check-glyph');
                glyph.setAttribute('aria-hidden', 'true');
                glyph.innerHTML = ok
                    ? '<svg viewBox="0 0 14 14" width="12" height="12" fill="none" focusable="false"><path d="M7 1.2 L12.8 7 L7 12.8 L1.2 7 Z" stroke="currentColor" stroke-width="1.35"/><path d="M4.6 7.2 L6.3 8.9 L9.5 5.4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>'
                    : '<svg viewBox="0 0 14 14" width="12" height="12" fill="none" focusable="false"><path d="M7 1.2 L12.8 7 L7 12.8 L1.2 7 Z" stroke="currentColor" stroke-width="1.35"/><path d="M7 4.4 V7.6 M7 9.6 V9.9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
                r.append(glyph, mkEl('span', 'ad-check-label', label),
                         mkEl('span', 'ad-check-state', ok ? `✓ ${text}` : text));
                checks.appendChild(r);
            };
            if (st === 'idle') {
                row('Mastering off for pass 1 (set when it runs)', !masterOn, masterOn ? 'On' : 'Off');
                row('Preserve volume on', preserveOn, preserveOn ? 'On' : 'Off');
                row('Suggested EQ planned for pass 2', toneState.auto, toneState.auto ? 'On' : 'Off');
            } else {
                row('Mastering on for the final pass', masterOn, masterOn ? 'On' : 'Off');
                row('Preserve volume off', !preserveOn, preserveOn ? 'On' : 'Off');
                const nMoves = lastTonePlan && Array.isArray(lastTonePlan.moves) ? lastTonePlan.moves.length : 0;
                row('Suggested EQ (Tone)', toneState.auto && (toneAppliedBands.length > 0 || nMoves === 0),
                    !toneState.auto ? 'Off' : nMoves === 0 ? 'None needed'
                        : toneAppliedBands.length ? `${toneAppliedBands.length} move${toneAppliedBands.length === 1 ? '' : 's'} in the EQ` : 'Planning…');
            }
            card.appendChild(checks);
            card.appendChild(mkEl('div', 'ad-next-why', st === 'idle'
                ? 'Master only once, at the end. Cleaning a mastered file and mastering it again hurts the sound.'
                : 'This is the last pass, so it masters.'));
        }

        // Actions.
        const actions = mkEl('div', 'plan-actions');
        const button = (text, cls, onClick, disabled = false) => {
            const b = mkEl('button', `btn ad-next-btn ${cls}`, text);
            b.type = 'button';
            b.disabled = disabled;
            if (onClick) b.addEventListener('click', onClick);
            actions.appendChild(b);
            return b;
        };
        let hint = '';
        if (st === 'idle') {
            button('Run both passes', 'ready', () => runBothPasses());
            button('Run pass 1 only', 'again', () => runPass(1));
            hint = 'Run both passes sets the settings, cleans, loads the result, applies ' +
                   `${p2.label}${toneState.auto ? ' and the suggested EQ' : ''}, masters, and stops at Download` +
                   (savingTo ? ` (the mastered file is saved to ${folderLabel(savingTo)} as well; pass 1 is not).` : '.');
        } else if (st === 'running1' || st === 'running2' || st === 'loading') {
            button(st === 'loading' ? 'Loading…' : `Running pass ${st === 'running1' ? 1 : 2}…`, 'ready', null, true);
            if (p.auto) button('Stop after this pass', 'again', () => { p.auto = false; renderPassPlan(); });
            hint = p.auto ? 'Running on its own. The processing window stays up between the passes and counts pass 2 in.' : '';
        } else if (st === 'done1') {
            button(`Continue: run pass 2 with ${p2.label}`, 'ready', async () => {
                if (await bridgeToPass2()) await runPass(2);
            });
            button('Load the result, don\u2019t run yet', 'again', () => loadPass1Result());
            button('Run pass 1 again', 'again', () => runPass(1));
            hint = 'Continue loads pass 1\u2019s result here, applies the pass-2 preset, turns mastering on, counts 3-2-1 and runs it.';
        } else if (st === 'loaded2') {
            button(`Run pass 2: ${p2.label} (Clean & Master)`, 'ready', () => runPass(2));
            button('Analyze this result first', 'again', () => autoBtn.click());
            hint = 'This applies the preset and runs the final pass on this file.';
        } else if (st === 'done2') {
            button('Download the mastered file', 'ready', () => downloadLink.click());
            button('Run pass 2 again', 'again', () => runPass(2));
            hint = 'Both passes are done. The What changed chart and the numbers below cover pass 2.';
        }
        card.appendChild(actions);
        if (hint) card.appendChild(mkEl('div', 'ad-next-after', hint));

        if (old) old.replaceWith(card); else planHost.appendChild(card);
        syncNextStep = () => renderPassPlan();
    }

    // ═══════════════════════════════════════════════════════════════════
    // Tone step: the suggested EQ. The server measures the track, judges
    // it after the chosen preset's cleaning (and after the mastering tone
    // match when mastering is on), and returns a short plan. Here it is
    // shown verdict first, applied to the EQ on request or automatically
    // on the final pass, and re-planned when the family changes.
    // ═══════════════════════════════════════════════════════════════════
    const TYPE_LABELS = {
        bell: 'Bell', low_shelf: 'Low shelf', high_shelf: 'High shelf',
        highpass: 'High-pass', lowpass: 'Low-pass', notch: 'Notch',
    };
    const fmtHz = (f) => (f >= 1000
        ? `${(f / 1000).toFixed(f % 1000 ? 1 : 0)} kHz`
        : `${Math.round(f)} Hz`);
    const signed = (v, digits = 1) => `${v > 0 ? '+' : ''}${v.toFixed(digits)}`;

    function analyzeExtras() {
        return {
            session_id: previewState.sessionId || undefined,
            tone_family: toneState.family,
            mastering: JSON.stringify(masteringPayload()),
            overrides: JSON.stringify(controls.getValues()),
        };
    }

    function toneTileText(plan) {
        if (!plan || plan.error) return 'Not planned';
        const n = (plan.moves || []).length;
        return n ? `${n} move${n === 1 ? '' : 's'} · ${plan.family_label}` : `Inside ${plan.family_label}`;
    }
    function toneTileTone(plan) {
        if (!plan || plan.error) return 'grey';
        return (plan.moves || []).length ? 'cyan' : 'green';
    }
    function updateToneTile(plan) {
        const t = document.querySelector('.ad-tile.tone');
        if (!t) return;
        t.className = `ad-tile tone ${toneTileTone(plan)}`;
        t.querySelector('.t-value').textContent = toneTileText(plan);
    }

    function fillFamilySelect(sel, current) {
        sel.innerHTML = '';
        const list = toneFamilies.length ? toneFamilies : [{ key: 'neutral', label: 'Neutral' }];
        list.forEach((f) => {
            const o = mkEl('option', null, f.label);
            o.value = f.key;
            if (f.blurb) o.title = f.blurb;
            sel.appendChild(o);
        });
        sel.value = current || 'neutral';
        if (sel.value !== (current || 'neutral')) sel.value = 'neutral';
    }

    function renderTonePlan(plan, ctx = {}) {
        lastTonePlan = plan;
        renderToneStrip();
        const moves = Array.isArray(plan.moves) ? plan.moves : [];
        const card = mkEl('div', 'tone-card');

        const head = mkEl('div', 'tone-head');
        head.appendChild(mkEl('div', 'ad-next-kicker', 'Suggested EQ'));
        const famWrap = mkEl('label', 'tone-family-wrap');
        famWrap.append(mkEl('span', 'tf-label', 'Family'));
        const fam = mkEl('select', 'select tone-family');
        fam.title = 'Genre family: how far from neutral the balance may sit before a move is worth making. A tolerance, not a target. Nothing is guessed.';
        fillFamilySelect(fam, plan.family);
        fam.addEventListener('change', () => {
            toneState.family = fam.value;
            pushSettings();
            replanTone();
        });
        famWrap.appendChild(fam);
        const autoWrap = mkEl('label', 'tone-auto');
        const autoIn = mkEl('input');
        autoIn.type = 'checkbox';
        autoIn.checked = toneState.auto;
        autoIn.title = 'On: the plan goes into the EQ on the final pass by itself (single pass now, pass 2 of a two-pass plan). Off: use Apply to EQ when you want it.';
        autoIn.addEventListener('change', () => {
            toneState.auto = autoIn.checked;
            pushSettings();
            if (autoIn.checked && !ctx.followUp && moves.length) applyTonePlan();
            syncToneCards();
        });
        autoWrap.append(autoIn, mkEl('span', null, 'Use on the final pass'));
        head.append(famWrap, autoWrap);
        card.appendChild(head);

        const verdict = (plan.verdict || (moves.length
            ? `${moves.length} move${moves.length === 1 ? '' : 's'} suggested`
            : 'No EQ needed')).replace(/\.$/, '');
        card.appendChild(mkEl('div', 'tone-title', verdict));
        const why = plan.why || (moves.length ? (plan.summary || '') : `Every region sits inside the ${plan.family_label} range.`);
        card.appendChild(mkEl('div', 'tone-summary', why));
        const stateLine = mkEl('div', 'tone-applied-state');
        card.appendChild(stateLine);
        const syncStateLine = () => {
            const st = toneApplyState(moves, ctx);
            stateLine.textContent = st.text;
            stateLine.className = `tone-applied-state ${st.kind}`;
            stateLine.hidden = !st.text;
        };
        card._syncToneState = syncStateLine;
        syncStateLine();

        // Six regions: where the track sits against the family range.
        const regions = mkEl('div', 'tone-regions');
        (plan.regions || []).forEach((r) => {
            const reg = mkEl('div', `tone-region ${r.status}`);
            reg.appendChild(mkEl('div', 'tr-label', r.label));
            const bar = mkEl('div', 'tr-bar');
            const span = Math.max((r.tol_db || 0) + 4, 6);
            const pct = (v) => 50 + 50 * Math.max(-1, Math.min(1, v / span));
            const band = mkEl('div', 'tr-band');
            band.style.left = `${pct(-r.tol_db)}%`;
            band.style.right = `${100 - pct(r.tol_db)}%`;
            bar.appendChild(band);
            bar.appendChild(mkEl('div', 'tr-center'));
            if (r.status !== 'n/a') {
                const mark = mkEl('div', 'tr-mark');
                mark.style.left = `${pct(r.dev_db)}%`;
                bar.appendChild(mark);
                if (r.dev_after_db != null && Math.abs(r.dev_after_db - r.dev_db) > 0.05) {
                    const after = mkEl('div', 'tr-mark after');
                    after.style.left = `${pct(r.dev_after_db)}%`;
                    bar.appendChild(after);
                }
            }
            reg.appendChild(bar);
            const val = r.status === 'n/a' ? 'above cutoff' : `${signed(r.dev_db)} dB`;
            reg.appendChild(mkEl('div', 'tr-val', val));
            const lo = fmtHz(r.lo_hz), hi = fmtHz(r.hi_hz);
            reg.title = r.status === 'n/a'
                ? `${r.label} (${lo}–${hi}): nothing real above the render's cutoff`
                : `${r.label} (${lo}–${hi}): ${val} from the ${plan.family_label} center · range ±${r.tol_db} dB` +
                  (r.dev_after_db != null ? ` · after the plan ${signed(r.dev_after_db)} dB` : '');
            regions.appendChild(reg);
        });
        card.appendChild(regions);

        if (moves.length) {
            const list = mkEl('div', 'tone-moves');
            moves.forEach((m) => {
                const row = mkEl('label', `tone-move ${m.layer}${m.enabled === false ? ' off' : ''}`);
                const cb = mkEl('input');
                cb.type = 'checkbox';
                cb.checked = m.enabled !== false;
                cb.addEventListener('change', () => {
                    m.enabled = cb.checked;
                    row.classList.toggle('off', !cb.checked);
                    if (toneApplied) applyTonePlan(); else renderToneStrip();
                });
                row.append(cb,
                    mkEl('span', 'tm-pill', m.layer === 'fix' ? 'Fix' : 'Shape'),
                    mkEl('span', 'tm-spec', `${TYPE_LABELS[m.type] || m.type} ${fmtHz(m.freq_hz)}`),
                    mkEl('span', `tm-gain ${m.gain_db < 0 ? 'cut' : 'boost'}`, `${signed(m.gain_db)} dB`),
                    mkEl('span', 'tm-q', `Q ${m.q}`),
                    mkEl('div', 'tm-reason', m.reason || ''));
                list.appendChild(row);
            });
            card.appendChild(list);
        }

        const foot = mkEl('div', 'tone-foot');
        if (moves.length) {
            const amountWrap = mkEl('label', 'tone-amount');
            const amount = mkEl('input');
            amount.type = 'range';
            amount.min = '25'; amount.max = '125'; amount.step = '5';
            amount.value = String(Math.round(toneState.amount * 100));
            const amountVal = mkEl('span', 'tone-amount-val', `${amount.value}%`);
            amount.addEventListener('input', () => {
                toneState.amount = Number(amount.value) / 100;
                amountVal.textContent = `${amount.value}%`;
                if (toneApplied) applyTonePlan(); else renderToneStrip();
            });
            amount.addEventListener('change', () => pushSettings());
            amountWrap.append(mkEl('span', 'ta-label', 'Amount'), amount, amountVal);
            const apply = mkEl('button', 'btn ad-next-btn tone-apply',
                ctx.followUp && toneState.auto ? 'Apply to EQ now, for this pass' : 'Apply to EQ');
            apply.type = 'button';
            const remove = mkEl('button', 'btn btn-ghost btn-sm tone-remove', 'Remove from EQ');
            remove.type = 'button';
            const state = mkEl('span', 'tone-state');
            const syncBtns = () => {
                const on = toneApplied;
                apply.hidden = on;
                remove.hidden = !on;
                state.textContent = on ? '✓ In the EQ · fine-tune it in the EQ panel' : '';
            };
            apply.addEventListener('click', () => applyTonePlan());
            remove.addEventListener('click', () => removeTonePlan());
            card._syncTone = syncBtns;
            syncBtns();
            foot.append(amountWrap, apply, remove, state);
        }
        const v = plan.verify || {};
        if (v.lufs_before != null && v.lufs_after != null && moves.length) {
            const dl = v.lufs_after - v.lufs_before;
            const dp = (v.tp_after ?? 0) - (v.tp_before ?? 0);
            const tail = v.limiter_safe
                ? 'limiter safe'
                : `the limiter works about ${(v.plr_shift_db ?? 0).toFixed(1)} dB harder`;
            foot.appendChild(mkEl('div', 'tone-verify',
                `Checked on the loudest ${Math.round(v.excerpt_s || 20)} s at ${fmtTime(v.excerpt_start_s || 0)}: ` +
                `loudness ${signed(dl)} dB, peaks ${signed(dp)} dB, ${tail}.` +
                (v.boosts_dropped ? ' Boosts were dropped to keep peaks in check.'
                    : v.boosts_scaled ? ' Boosts were halved to keep peaks in check.' : '')));
        }
        const basis = [];
        if (plan.analysis && plan.analysis.cleaning_applied) {
            basis.push('judged after the fixes on the loudest part');
        }
        if (plan.mastering_on) basis.push('mastering tone match taken into account');
        if (basis.length) foot.appendChild(mkEl('div', 'tone-basis', basis.join(' · ')));
        const stale = mkEl('div', 'tone-stale');
        stale.hidden = true;
        const replan = mkEl('button', 'btn btn-ghost btn-sm', 'Re-plan for the current settings');
        replan.type = 'button';
        replan.addEventListener('click', () => replanTone());
        stale.append(mkEl('span', null, 'Settings changed since this plan. '), replan);
        foot.appendChild(stale);
        card.appendChild(foot);
        return card;
    }

    // What the plan's status is, in one sentence. `ctx.followUp` means a
    // second pass is planned, so this run is pass 1 and stays EQ-free.
    function toneApplyState(moves, ctx = {}) {
        if (!moves || !moves.length) return { kind: 'none', text: '' };
        if (toneApplied) return { kind: 'on', text: '\u2713 Active in 12-Band EQ. Fine-tune it in the 12-Band Parametric EQ.' };
        if (toneState.auto && ctx.followUp) {
            return { kind: 'held', text: 'Held for pass 2. This run is pass 1, cleaning only; the plan is ' +
                'made again on the cleaned file and goes into the EQ by itself when pass 2 runs. ' +
                'Running only this one pass? Use Apply.' };
        }
        if (toneState.auto) return { kind: 'pending', text: 'Goes into the EQ on the final pass by itself.' };
        return { kind: 'off', text: 'Not in the EQ. Use Apply, or turn on Use on the final pass.' };
    }
    function toneStripState(moves) {
        if (!moves.length) return null;
        if (toneApplied) return { text: '\u2713 Active in 12-Band EQ', cls: 'on' };
        const held = toneState.auto && !!(lastFollowUp && !priorPassPreset && !(passPlan && passPlan.status === 'loaded2'));
        if (held) return { text: 'Held for pass 2 \u00b7 applied by itself when it runs', cls: 'held' };
        if (toneState.auto) return { text: 'Applied on the final pass', cls: 'pending' };
        return { text: 'Not in the EQ', cls: 'off' };
    }

    function maybeAutoApplyTone(plan, followUp) {
        // Auto-apply only on a final pass, and never overwrite a user-restored recipe.
        if (recipeRestoredSid && recipeRestoredSid === previewState.sessionId) return;
        if (!toneState.auto || followUp) return;
        if (plan && Array.isArray(plan.moves) && plan.moves.length) applyTonePlan();
    }

    function toneBandsNow() {
        if (!lastTonePlan || !Array.isArray(lastTonePlan.moves)) return [];
        return lastTonePlan.moves.filter((m) => m.enabled !== false).map((m) => ({
            type: m.type,
            freq_hz: Math.round(m.freq_hz * 100) / 100,
            gain_db: Math.round(m.gain_db * toneState.amount * 100) / 100,
            q: Math.round(m.q * 1000) / 1000,
            enabled: true,
            source: 'tone',
        }));
    }
    function userEqBands() {
        const cur = eqPanel.getPayload();
        return { enabled: cur.enabled, bands: cur.bands.filter((b) => b.source !== 'tone') };
    }
    function syncToneCards() {
        document.querySelectorAll('.tone-card').forEach((c) => {
            if (c._syncTone) c._syncTone();
            if (c._syncToneState) c._syncToneState();
        });
        renderToneStrip();
        if (syncNextStep) syncNextStep();
        if (syncAnalysisChecklist) syncAnalysisChecklist();
    }
    function applyTonePlan() {
        const bands = toneBandsNow();
        const user = userEqBands();
        eqPanel.setPayload({
            enabled: bands.length > 0 || (user.enabled && user.bands.length > 0),
            bands: user.bands.concat(bands).slice(0, 12),
        });
        toneAppliedBands = bands;
        toneApplied = true;
        afterEqChange();
        syncToneCards();
    }
    function removeTonePlan() {
        if (!toneApplied) return;
        const user = userEqBands();
        eqPanel.setPayload({ enabled: user.enabled && user.bands.length > 0, bands: user.bands });
        toneAppliedBands = [];
        toneApplied = false;
        afterEqChange();
        syncToneCards();
    }

    // The strip in the EQ card: the plan's verdict, apply/remove, family
    // and the final-pass switch, next to the editor the bands land in.
    function renderToneStrip() {
        if (!toneStrip) return;
        toneStrip.innerHTML = '';
        const plan = lastTonePlan;
        const moves = plan && Array.isArray(plan.moves) ? plan.moves : [];
        const head = mkEl('div', 'ts-head');
        head.appendChild(mkEl('span', 'ts-kicker', 'Suggested EQ'));
        if (!plan) {
            head.appendChild(mkEl('span', 'ts-text muted', currentFile
                ? 'AI Sweep plans this automatically (or click Re-scan).'
                : 'Planned by AI Sweep for each track.'));
            toneStrip.appendChild(head);
            toneStrip.classList.toggle('empty', true);
            return;
        }
        toneStrip.classList.toggle('empty', false);
        const on = moves.filter((m) => m.enabled !== false).length;
        const text = moves.length
            ? `${on} of ${moves.length} move${moves.length === 1 ? '' : 's'} · ${plan.family_label}`
            : `None needed · inside the ${plan.family_label} range`;
        head.appendChild(mkEl('span', 'ts-text', text));
        if (moves.length) {
            const brief = moves.filter((m) => m.enabled !== false).map((m) =>
                `${TYPE_LABELS[m.type] || m.type} ${fmtHz(m.freq_hz)} ${signed(m.gain_db * toneState.amount)}`).join(' · ');
            head.appendChild(mkEl('span', 'ts-brief', brief));
        }
        toneStrip.appendChild(head);
        const row = mkEl('div', 'ts-row');
        if (moves.length) {
            const st = toneStripState(moves);
            if (st) row.appendChild(mkEl('span', `ts-state ${st.cls}`, st.text));
            if (toneApplied) {
                const remove = mkEl('button', 'btn btn-ghost btn-sm', 'Remove');
                remove.type = 'button';
                remove.addEventListener('click', () => removeTonePlan());
                row.appendChild(remove);
            } else {
                const apply = mkEl('button', 'btn btn-sm ts-apply', st && st.cls === 'held' ? 'Apply now' : 'Apply to EQ');
                apply.type = 'button';
                apply.addEventListener('click', () => applyTonePlan());
                row.appendChild(apply);
            }
        }
        const famWrap = mkEl('label', 'tone-family-wrap');
        famWrap.append(mkEl('span', 'tf-label', 'Family'));
        const fam = mkEl('select', 'select tone-family');
        fillFamilySelect(fam, toneState.family);
        fam.addEventListener('change', () => {
            toneState.family = fam.value;
            pushSettings();
            replanTone();
        });
        famWrap.appendChild(fam);
        const autoWrap = mkEl('label', 'tone-auto');
        const autoIn = mkEl('input');
        autoIn.type = 'checkbox';
        autoIn.checked = toneState.auto;
        autoIn.title = 'On: the plan goes into the EQ on the final pass by itself. Off: use Apply when you want it.';
        autoIn.addEventListener('change', () => {
            toneState.auto = autoIn.checked;
            pushSettings();
            syncToneCards();
        });
        autoWrap.append(autoIn, mkEl('span', null, 'Use on the final pass'));
        row.append(famWrap, autoWrap);
        toneStrip.appendChild(row);
        const seeIt = mkEl('button', 'btn btn-ghost btn-sm ts-jump', 'See why');
        seeIt.type = 'button';
        seeIt.title = 'Open the full tone plan in the AI Sweep tab.';
        seeIt.addEventListener('click', () => {
            if (studioBoard) studioBoard.setStage('sweep');
            const card = document.querySelector('.tone-card');
            if (card) { card.scrollIntoView({ behavior: 'smooth', block: 'center' }); card.classList.add('flash'); setTimeout(() => card.classList.remove('flash'), 1200); }
        });
        row.appendChild(seeIt);
    }

    function syncEqLaunchCard() {
        const card = $('eq-launch-card');
        if (!card || !eqPanel || typeof eqPanel.getSummary !== 'function') return;
        const s = eqPanel.getSummary();
        const isActive = !!(s.enabled && s.activeCount > 0);
        const isBypassed = !!(!s.enabled && s.totalCount > 0);
        card.classList.toggle('is-active', isActive);
        card.classList.toggle('is-bypassed', isBypassed);

        eqPanel.renderMiniCurve($('eq-mini-svg'));

        const scopeTag = $('eq-lc-scope-tag');
        if (scopeTag) {
            scopeTag.textContent = isActive ? 'LIVE' : (isBypassed ? 'BYPASS' : 'PREVIEW');
        }
        const badge = $('eq-lc-badge');
        if (badge) {
            if (isActive) {
                badge.textContent = `${s.activeCount} Band${s.activeCount === 1 ? '' : 's'} · ON`;
            } else if (isBypassed) {
                badge.textContent = `${s.totalCount} Band${s.totalCount === 1 ? '' : 's'} · Bypassed`;
            } else {
                badge.textContent = `${s.presetCount} Presets`;
            }
        }
        const sub = $('eq-lc-sub');
        if (sub) {
            if (isActive) {
                if (s.presetLabel) {
                    sub.textContent = `${s.presetLabel} — click to fine-tune curve`;
                } else if (toneApplied) {
                    sub.textContent = `Suggested EQ active${s.brief ? ` · ${s.brief}` : ''} — click to fine-tune`;
                } else {
                    sub.textContent = s.brief
                        ? `Custom curve · ${s.brief}`
                        : 'Custom curve active — click to fine-tune';
                }
            } else if (isBypassed) {
                sub.textContent = s.brief
                    ? `Saved (${s.brief}) — click to turn on or edit`
                    : 'Curve saved (bypassed) — click to turn on or edit';
            } else {
                sub.textContent = 'Shape vocals, bass & highs · drag bands or pick a goal preset';
            }
        }
        const ctaLbl = $('eq-lc-cta-lbl');
        if (ctaLbl) {
            ctaLbl.textContent = (isActive || isBypassed) ? 'Edit EQ' : 'Open EQ';
        }
    }

    // Each right-pane section says its state in the summary line, so the
    // pane reads at a glance even when the sections are closed.
    function syncInspectorStates() {
        const eq = eqPanel.getPayload();
        const eqCount = eq.bands.filter((b) => b.enabled !== false).length;
        const eqActive = !!(eq.enabled && eqCount > 0);
        if (stateEls.eq) {
            stateEls.eq.textContent = !eqActive ? 'off'
                : `${eqCount} band${eqCount === 1 ? '' : 's'}${toneApplied ? ' · suggested' : ''}`;
        }
        const zEqBtn = $('zone-open-eq-btn');
        const zEqLbl = $('zone-eq-lbl');
        if (zEqBtn) zEqBtn.classList.toggle('is-active', eqActive);
        if (zEqLbl) zEqLbl.textContent = eqActive ? `EQ · ${eqCount}` : '12-Band EQ';
        syncEqLaunchCard();
        if (stateEls.master) {
            if (!masterEnabled.checked) {
                stateEls.master.textContent = 'off';
            } else {
                const isCustom = masterTarget && masterTarget.dataset.custom === '1' && masterTarget.dataset.customLufs;
                const opt = masterTarget.options[masterTarget.selectedIndex];
                const t = opt ? opt.text : '';
                const short = isCustom
                    ? `−${Math.abs(Number(masterTarget.dataset.customLufs)).toFixed(1)} LUFS`
                    : (t.includes('(') ? t.slice(t.indexOf('(') + 1, t.indexOf(')')) : t);
                const iOpt = masterIntensity.options[masterIntensity.selectedIndex];
                const intensity = iOpt ? iOpt.text.split(' ')[0] : '';
                const mode = refMatch ? refMatch.mode() : 'standard';
                const styleKey = refMatch ? refMatch.style() : 'standard';
                const styleMeta = ((RULES && RULES.master_styles) || []).find((m) => m.key === styleKey);
                const styleName = styleMeta ? styleMeta.label : (mode === 'builtin' ? 'built-in' : 'standard');
                stateEls.master.textContent = mode === 'reference' ? `${short} · reference`
                    : `${short} · ${styleName} ${intensity.toLowerCase()}`;
            }
        }
        if (stateEls.output) {
            const fv = outputFormat.value;
            const f = fv === 'wav16' ? 'WAV 16-bit · 44.1 kHz'
                : fv === 'flac16' ? 'FLAC 16-bit · 44.1 kHz' : fv.toUpperCase();
            const bits = fv === 'wav' || fv === 'flac' ? ' 24-bit' : '';
            const saving = activeSaveFolder() ? ' · saves to folder' : '';
            // Over the size limit, the summary says so even with Output closed.
            const j = sizeState.judged;
            const over = !!(j && !j.fits);
            stateEls.output.classList.toggle('sl-over', over);
            stateEls.output.textContent = over ? `over ${j.limitMb} MB`
                : `${f}${bits}${trimSilence.checked ? ' · trim' : ''}${saving}`;
        }
        if (stateEls.tags) {
            const t = tagsDefaults();
            stateEls.tags.textContent = !t.enabled ? 'off' : (t.artist || 'on');
        }
    }
    function afterEqChange() {
        pushSettings();
        previewCache.clear();
        if (previewState.active) schedulePreviewRender();
    }

    async function replanTone() {
        if (!currentFile) return null;
        const cards = Array.from(document.querySelectorAll('.tone-card'));
        cards.forEach((c) => c.classList.add('busy'));
        try {
            const r = await fetchTonePlan(currentFile, {
                session_id: previewState.sessionId || undefined,
                preset: presetSelect.value,
                preset_strength: currentStrength(),
                tone_family: toneState.family,
                mastering: JSON.stringify(masteringPayload()),
                repair: JSON.stringify(repairPayload() || {}),
                overrides: JSON.stringify(controls.getValues()),
            });
            const plan = r.tone_plan;
            const wasApplied = toneApplied;
            const ctx = { followUp: (lastFollowUp && !priorPassPreset && !(passPlan && passPlan.status === 'loaded2')) ? lastFollowUp : null };
            const fresh = renderTonePlan(plan, ctx);
            const live = Array.from(document.querySelectorAll('.tone-card'));
            if (live.length) {
                live[0].replaceWith(fresh);
                live.slice(1).forEach((c) => c.remove());
            }
            if (wasApplied) applyTonePlan();
            updateToneTile(plan);
            return plan;
        } catch (e) {
            document.querySelectorAll('.tone-card.busy').forEach((c) => c.classList.remove('busy'));
            showAutoDetectError(`Tone plan failed: ${e.message}`);
            reportError(e, { where: 'Suggested EQ' });
            return null;
        }
    }
    function markToneStale() {
        document.querySelectorAll('.tone-card .tone-stale').forEach((el) => { el.hidden = false; });
    }
    [masterEnabled, masterIntensity, masterTilt, presetSelect].forEach((el) => {
        el.addEventListener('change', markToneStale);
    });
    [masterEnabled, masterTarget, masterIntensity, outputFormat, trimSilence].forEach((el) => {
        el.addEventListener('change', syncInspectorStates);
    });
    strengthEl.addEventListener('change', markToneStale);

    // ── Tags: title from the file, defaults from the user ─────────────
    function titleFromName(name) {
        let stem = (name || '').replace(/\.[^.]+$/, '');
        for (let guard = 0; guard < 6; guard++) {
            const m = /^(.*)_(processed|trimmed)_[0-9a-f]{8}$/i.exec(stem);
            if (!m) break;
            const before = m[1];
            let best = null;
            for (const key of byName.keys()) {
                if (before.toLowerCase().endsWith('_' + key) && (!best || key.length > best.length)) best = key;
            }
            stem = best ? before.slice(0, before.length - key_len(best) - 1) : before;
        }
        return stem.replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
    }
    const key_len = (k) => k.length;
    function resetTagsForFile(file) {
        if (!tagTitle) return;
        tagTitle.dataset.user = '0';
        tagTitle.value = titleFromName(file.name);
        setTitleHint(false);
        if (tagFields.track) tagFields.track.value = '';
        Object.values(tagFields).forEach((el) => { if (el) el.placeholder = ''; });
    }
    function prefillTags(source, hint, { preferHint = false } = {}) {
        if (!tagTitle) return;
        const src = source || {};
        if (tagTitle.dataset.user !== '1') {
            const auto = preferHint
                ? (hint || src.title || (currentFile ? titleFromName(currentFile.name) : ''))
                : (src.title || hint || (currentFile ? titleFromName(currentFile.name) : ''));
            if (auto) tagTitle.value = auto;
            setTitleHint(preferHint ? !!hint : !!src.title);
        }
        for (const [key, el] of Object.entries(tagFields)) {
            if (!el) continue;
            if (src[key]) el.placeholder = `${src[key]} (from the file)`;
        }
        if (tagFields.track && !tagFields.track.value && src.track) tagFields.track.value = src.track;
    }
    // A title from the file name is often messy ("alive-again_v3"), so its
    // hint turns amber until the title is edited.
    function setTitleHint(fromTags) {
        if (!tagTitleHint) return;
        tagTitleHint.textContent = fromTags
            ? "From the file's own tags."
            : 'From the file name. Check the title before export.';
        tagTitleHint.classList.toggle('warn', !fromTags);
    }
    if (tagTitle) {
        tagTitle.addEventListener('input', () => {
            tagTitle.dataset.user = tagTitle.value.trim() ? '1' : '0';
            if (tagTitleHint && tagTitle.dataset.user === '1') {
                tagTitleHint.textContent = 'Your title.';
                tagTitleHint.classList.remove('warn');
            }
            if (reviewQueue) reviewQueue.scheduleCapture();
            scheduleDraftSave();
        });
    }
    // With tags off, the title box dims: nothing is written.
    function syncTagsOff() {
        if (tagsCard && tagsEnabled) tagsCard.classList.toggle('tags-off', !tagsEnabled.checked);
    }
    if (tagsEnabled) tagsEnabled.addEventListener('change', syncTagsOff);
    function tagsDefaults() {
        const g = (el) => (el ? el.value.trim() : '');
        return {
            enabled: !tagsEnabled || tagsEnabled.checked,
            artist: g(tagFields.artist), album_artist: g(tagFields.album_artist),
            album: g(tagFields.album), genre: g(tagFields.genre), year: g(tagFields.year),
            copyright: g(tagFields.copyright), isrc: g(tagFields.isrc),
            keep: !tagsKeep || tagsKeep.checked,
            notes: !tagsNotes || tagsNotes.checked,
        };
    }
    function tagsPayload() {
        const d = tagsDefaults();
        return {
            enabled: d.enabled,
            title: tagTitle ? tagTitle.value.trim() : '',
            track: tagFields.track ? tagFields.track.value.trim() : '',
            artist: d.artist, album_artist: d.album_artist, album: d.album,
            genre: d.genre, year: d.year, copyright: d.copyright, isrc: d.isrc,
            mode: d.keep ? 'fill' : 'overwrite',
            notes: d.notes,
            keep_generator_tags: !!(keepGenTags && keepGenTags.checked),
            sweep_chime: sweepChimeEnabled(),
        };
    }
    function restoreTagsDefaults(t) {
        if (!t) return;
        if (tagsEnabled && typeof t.enabled === 'boolean') tagsEnabled.checked = t.enabled;
        for (const key of ['artist', 'album_artist', 'album', 'genre', 'year', 'copyright', 'isrc']) {
            if (tagFields[key] && typeof t[key] === 'string') tagFields[key].value = t[key];
        }
        if (tagsKeep && typeof t.keep === 'boolean') tagsKeep.checked = t.keep;
        if (tagsNotes && typeof t.notes === 'boolean') tagsNotes.checked = t.notes;
        syncTagsOff();
    }
    [tagsEnabled, tagsKeep, tagsNotes, ...Object.values(tagFields)].forEach((el) => {
        if (!el) return;
        el.addEventListener('change', () => pushSettings());
    });

    // The Analysis card as a checklist (approved 2026-09-24, option 2): what
    // Analyze found, one row each, with a box to tick, what ticking it does,
    // and whether it is on now. "Apply" makes the sound match the ticks.
    // Rows follow changes made elsewhere (a card on the left, the Loudness
    // menu, the EQ), so the list never says something the sound is not.
    function renderFindings(r) {
        const el = (tag, cls, html) => {
            const e = document.createElement(tag);
            if (cls) e.className = cls;
            if (html != null) e.innerHTML = html;
            return e;
        };
        const found = r.findings || [];
        const tones = found.filter((f) => f.card === 'tones');
        const loud = found.find((f) => f.card === 'loudness');
        const plan = r.tone_plan && !r.tone_plan.error ? r.tone_plan : null;
        const moves = plan && Array.isArray(plan.moves) ? plan.moves.length : 0;
        let loudBefore = null;          // the target Loudness replaced, to undo it

        // Each row: what it is, what ticking it does, how to read and set it.
        const items = [];
        if (tones.length) {
            const hz = tones.map((f) => `${(f.value / 1000).toFixed(2)} kHz`).join(', ');
            items.push({
                key: 'tones', icon: 'sports', title: tones.length > 1 ? 'Fixed tones' : 'Fixed tone',
                detail: `A steady whistle at ${hz}, all through the song`, action: 'Notch it',
                recommended: true,
                isOn: () => picker.isOn('tones'),
                set: (on) => picker.setOn('tones', on),
            });
        }
        if (loud) {
            items.push({
                key: 'loudness', icon: 'volume_down', title: 'Loudness', detail: loud.detail,
                action: 'Set to Commercial', recommended: true,
                isOn: () => masterEnabled.checked && masterTarget.value === 'cd',
                set: (on) => {
                    if (on) {
                        loudBefore = masterTarget.value;
                        picker.setOn('loudness', true);
                        picker.setMasterCard('loudness', true);
                    } else if (loudBefore && loudBefore !== 'cd') {
                        masterTarget.value = loudBefore;
                        masterTarget.dispatchEvent(new Event('change'));
                        picker.setMasterCard('loudness', false);
                    }
                },
            });
        }
        // The detectors' findings for the fix cards: ticking one turns its
        // card on at the Amount Analyze recommends (the card is already on
        // at it, set by the finding).
        const FIX_ROWS = {
            grain: {icon: 'noise_aware', title: 'Vocal grain'},
            sibilance: {icon: 'record_voice_over', title: 'Sibilance'},
            harshness: {icon: 'graphic_eq', title: 'Harshness'},
            mud: {icon: 'foggy', title: 'Low-mid build-up'},
        };
        found.filter((f) => FIX_ROWS[f.card]).forEach((f) => {
            const pct = Math.round((f.amount != null ? f.amount : 0.5) * 100);
            items.push({
                key: f.card, icon: FIX_ROWS[f.card].icon, title: FIX_ROWS[f.card].title,
                detail: `${f.detail} (${f.level})`, action: `Fix it at ${pct}%`,
                recommended: true,
                isOn: () => picker.isOn(f.card),
                set: (on) => picker.setOn(f.card, on),
            });
        });
        const air = found.find((f) => f.card === 'air');
        if (air) {
            const aiFlagged = !!(lastCombAnalysis && lastCombAnalysis.detected);
            const want = air.level === 'a lot' ? 'brightest' : 'bright';
            let tiltBefore = null;
            items.push({
                key: 'air', icon: 'brightness_low', title: 'Lack of air',
                detail: aiFlagged
                    ? `${air.detail}. AI track detected — staying Neutral avoids lifting brittle highs.`
                    : `${air.detail}. Mastering lifts any band by 5 dB at most.`,
                action: aiFlagged ? 'Keep Neutral (safer)' : (want === 'brightest' ? 'Tilt: Brightest' : 'Tilt: Bright'),
                recommended: false,
                isOn: () => masterEnabled.checked && (masterTilt.value === 'bright'
                                                      || masterTilt.value === 'brightest'),
                set: (on) => {
                    if (on) {
                        tiltBefore = masterTilt.value;
                        picker.setOn('air', true);
                        masterTilt.value = want;
                        masterTilt.dispatchEvent(new Event('change'));
                    } else {
                        masterTilt.value = tiltBefore && tiltBefore !== want ? tiltBefore : 'neutral';
                        masterTilt.dispatchEvent(new Event('change'));
                        picker.setMasterCard('air', false);
                    }
                },
            });
        }
        if (moves) {
            items.push({
                key: 'eq', icon: 'tune', title: 'Suggested EQ',
                detail: `${moves} move${moves === 1 ? '' : 's'} toward the tone of released songs`,
                action: 'Add to the EQ', recommended: false,
                isOn: () => toneApplied,
                set: (on) => (on ? applyTonePlan() : removeTonePlan()),
            });
        }
        const fixes = items.filter((i) => i.key !== 'eq').length;
        // The Suggested EQ is not a problem Analyze found: it is planned for
        // every song. Counted and labelled apart, so "1 thing to fix" is not
        // read against two rows.
        const suggestions = items.length - fixes;
        const sugText = suggestions ? ` \u00b7 ${suggestions} suggestion${suggestions === 1 ? '' : 's'}` : '';
        let eqDetail = null;            // the Suggested EQ panel further down

        const card = el('div', 'an-findings an-check');
        const head = el('div', 'an-head');
        head.appendChild(el('div', 'an-verdict', fixes
            ? `Analysis \u00b7 ${fixes} thing${fixes === 1 ? '' : 's'} to fix${sugText}`
            : `Nothing found that Shimmer can fix yet${sugText}`));
        const apply = el('button', 'btn btn-primary btn-sm an-apply');
        apply.type = 'button';
        const done = el('span', 'an-done');
        head.append(apply, done);
        card.appendChild(head);

        const rows = items.map((it) => {
            const want = it.isOn() || it.recommended;
            const row = el('label', 'an-row');
            const box = el('input');
            box.type = 'checkbox';
            box.checked = want;
            box.addEventListener('change', () => sync());
            const what = el('div', 'an-what',
                `<b><span class="ms" aria-hidden="true">${it.icon}</span>${it.title}</b>`
                + `<span>${it.detail}</span>`);
            if (it.key === 'eq') {
                // A way down to the moves, which sit under the Next bar.
                const jump = el('button', 'an-jump', `See the ${moves} move${moves === 1 ? '' : 's'} ↓`);
                jump.type = 'button';
                jump.addEventListener('click', (e) => {
                    e.preventDefault();
                    if (!eqDetail) return;
                    const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
                    eqDetail.scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'start' });
                    eqDetail.classList.remove('an-flash');
                    void eqDetail.offsetWidth;   // restart the outline
                    eqDetail.classList.add('an-flash');
                    setTimeout(() => eqDetail.classList.remove('an-flash'), 2000);
                });
                what.appendChild(jump);
                card.appendChild(el('div', 'an-group', 'Suggestion'));
            }
            const side = el('div', 'an-side');
            const act = el('span', 'an-action', it.action);
            const state = el('span', 'an-state');
            side.append(act, state);
            row.append(box, what, side);
            card.appendChild(row);
            return { it, box, state, lastOn: it.isOn() };
        });

        function sync() {
            let pending = 0;
            let turnOn = 0;
            rows.forEach((rw) => {
                const on = rw.it.isOn();
                // Changed elsewhere: the tick follows, so nothing is pending
                // that the user did not ask for here.
                if (on !== rw.lastOn) rw.box.checked = on;
                rw.lastOn = on;
                rw.state.textContent = on ? 'On' : (rw.it.recommended ? 'Not on yet' : 'Optional');
                rw.state.className = 'an-state ' + (on ? 'on' : 'off');
                if (rw.box.checked !== on) {
                    pending += 1;
                    if (rw.box.checked) turnOn += 1;
                }
            });
            apply.hidden = pending === 0;
            apply.textContent = pending === turnOn
                ? `Apply ${pending} fix${pending === 1 ? '' : 'es'}`
                : `Apply ${pending} change${pending === 1 ? '' : 's'}`;
            done.hidden = pending > 0 || !rows.length;
            done.textContent = rows.some((rw) => rw.box.checked)
                ? '\u2713 Everything you ticked is on'
                : 'None of these are on. Tick one to add it.';
        }
        apply.addEventListener('click', () => {
            rows.forEach((rw) => {
                if (rw.box.checked !== rw.it.isOn()) rw.it.set(rw.box.checked);
            });
            sync();
        });
        syncAnalysisChecklist = sync;

        card.appendChild(el('div', 'an-foot',
            'Hear something Analyze missed? Pick it under <b>What do you hear?</b> on the left.'));
        autoDetectResults.appendChild(card);

        // The next step, between the checklist and the detail, so a new user
        // is not left reading a wall of text. Its button runs the real Clean
        // & Master button, which glows until it is pressed, so they learn
        // where it lives.
        const next = el('div', 'an-next',
            '<div class="an-next-what"><b>Next: Clean &amp; Master</b>'
            + '<span>The detail below is optional. The same button is at the top of the right-hand panel.</span></div>');
        const go = el('button', 'btn btn-primary process-btn step-btn an-next-btn', 'Clean &amp; Master');
        go.type = 'button';
        go.dataset.step = '3';
        go.addEventListener('click', () => { if (!processBtn.disabled) processBtn.click(); });
        next.appendChild(go);
        autoDetectResults.appendChild(next);
        processBtn.classList.add('is-next');

        if (r.tone_plan && !r.tone_plan.error) {
            const main = el('div', 'ad-main');
            main.appendChild(renderTonePlan(r.tone_plan, { followUp: null }));
            autoDetectResults.appendChild(main);
            eqDetail = main;
            maybeAutoApplyTone(r.tone_plan, null);
        } else if (r.tone_plan && r.tone_plan.error) {
            autoDetectResults.appendChild(el('div', 'ad-reason', `Tone plan skipped: ${r.tone_plan.error}`));
        }
        sync();
    }

    function renderAutoDetect(r) {
        autoDetectResults.hidden = false;
        autoDetectResults.innerHTML = '';
        syncNextStep = null;

        if (Array.isArray(r.findings)) {
            renderFindings(r);
            appendTimeline(r);
            return;
        }

        const ranked = Array.isArray(r.ranked) ? r.ranked : [];
        if (ranked.length === 0) {
            const note = document.createElement('div');
            note.className = 'ad-reason';
            note.textContent = 'No artifact detected; safe defaults will do.';
            autoDetectResults.appendChild(note);
            if (r.tone_plan && !r.tone_plan.error) {
                const main = document.createElement('div');
                main.className = 'ad-main';
                main.appendChild(renderTonePlan(r.tone_plan, { followUp: null }));
                autoDetectResults.appendChild(main);
                maybeAutoApplyTone(r.tone_plan, null);
            }
            return;
        }

        const el = (tag, cls, text) => {
            const e = document.createElement(tag);
            if (cls) e.className = cls;
            if (text != null) e.textContent = text;
            return e;
        };
        const matches = ranked.slice(0, 6);
        const followUp = (r.follow_up && r.follow_up.name) ? r.follow_up : null;
        const notches = (r.repair_plan && Array.isArray(r.repair_plan.notches))
            ? r.repair_plan.notches.length : 0;
        const cutoffHz = Number(r.evidence && r.evidence.cutoff_hz) || 0;
        const pctOf = (v) => `${Math.round((Number.isFinite(v) ? v : 1) * 100)}%`;
        const nameOf = (m) => m.label || labelOf(m.name);

        // Status tiles (workspace only).
        const tiles = el('div', 'ad-tiles');
        const tile = (label, value, tone) => {
            const t = el('div', `ad-tile ${tone}`);
            t.append(el('div', 't-label', label), el('div', 't-value', value));
            tiles.appendChild(t);
            return t;
        };
        const appliedTile = tile('Applied', '', 'amber');
        tile('Second pass',
            followUp ? `Recommended · ${nameOf(followUp)}` : 'Not needed',
            followUp ? 'orange' : 'green');
        tile('Fixed tones',
            notches ? `${notches} notched first` : 'None found',
            notches ? 'cyan' : 'green');
        tile('Top end',
            cutoffHz > 0 ? `Stops at ${(cutoffHz / 1000).toFixed(1)} kHz` : 'Full range',
            'grey');
        const toneTile = tile('Suggested EQ', toneTileText(r.tone_plan), toneTileTone(r.tone_plan));
        toneTile.classList.add('tone');

        // Hero + table. Re-rendered whenever Apply moves the choice, so
        // the highlight follows the state, never the position.
        const main = el('div', 'ad-main');
        const hero = el('div', 'ad-hero');
        const othersLabel = el('div', 'ad-others-label', 'Other matches');
        const table = el('div', 'ad-table');
        main.append(hero, othersLabel, table);

        let applied = 0;
        const renderMain = () => {
            const m = matches[applied];
            hero.innerHTML = '';
            const top = el('div', 'ad-hero-top');
            const strength = el('div', 'ad-hero-strength');
            strength.append(el('span', 'v', pctOf(m.strength)), el('span', 'k', 'strength'));
            top.append(el('div', 'ad-hero-name', nameOf(m)),
                       el('span', 'ad-hero-pill', 'Applied'), strength);
            const conf = el('div', 'ad-hero-conf');
            const bar = el('div', 'ad-confidence');
            const fill = el('div', 'ad-confidence-fill');
            fill.style.width = pctOf(m.confidence || 0);
            bar.appendChild(fill);
            conf.append(bar, el('span', 'ad-confidence-pct', `${pctOf(m.confidence || 0)} match`));
            hero.append(top, conf);
            if (m.reason) hero.appendChild(el('div', 'ad-hero-reason', m.reason));
            appliedTile.querySelector('.t-value').textContent =
                `${nameOf(m)} · ${pctOf(m.strength)}`;

            table.innerHTML = '';
            matches.forEach((entry, i) => {
                if (i === applied) return;
                const row = el('div', 'ad-row');
                row.title = entry.reason || '';
                const bar2 = el('div', 'ad-confidence');
                const fill2 = el('div', 'ad-confidence-fill');
                fill2.style.width = pctOf(entry.confidence || 0);
                bar2.appendChild(fill2);
                const btn = el('button', 'btn btn-ghost ad-apply-btn', 'Apply');
                btn.type = 'button';
                btn.addEventListener('click', () => {
                    applied = i;
                    applyDetectedPreset(entry.name,
                        Number.isFinite(entry.strength) ? entry.strength : 1.0);
                    renderMain();
                    setAnalyzeDock('done', `${nameOf(entry)} ${pctOf(entry.strength)}`);
                    syncDockStatus();
                });
                row.append(el('span', 'ad-row-rank', String(i + 1)),
                           el('span', 'ad-row-name', nameOf(entry)),
                           bar2, el('span', 'ad-row-strength', pctOf(entry.strength)), btn);
                table.appendChild(row);
            });
            const none = table.childElementCount === 0;
            othersLabel.hidden = none;
            table.hidden = none;
            if (syncNextStep) syncNextStep();
        };
        renderMain();

        // Tone: the suggested EQ, judged after this preset's cleaning.
        if (r.tone_plan && !r.tone_plan.error) {
            main.appendChild(renderTonePlan(r.tone_plan, { followUp }));
            maybeAutoApplyTone(r.tone_plan, followUp);
        } else if (r.tone_plan && r.tone_plan.error) {
            main.appendChild(el('div', 'ad-reason', `Tone plan skipped: ${r.tone_plan.error}`));
        }

        // Side: next step (second pass) and details.
        const side = el('div', 'ad-side');
        if (followUp) {
            ensurePlan(followUp);
            renderPassPlan(side);
        } else if (passPlan && passPlan.status !== 'idle') {
            // Mid-plan (a loaded pass-1 result) and Analyze found nothing
            // further: keep the plan card so the flow can finish.
            renderPassPlan(side);
        } else {
            // Say so, rather than leaving a gap where the plan would be.
            const one = el('div', 'ad-single');
            one.append(el('div', 'ad-next-kicker', 'One pass'),
                       el('div', 'ad-single-text',
                          'One pass is enough. Analyze tried the runner-ups on the cleaned ' +
                          'result and none of them found more worth removing. Clean & Master ' +
                          'runs the applied preset and masters in one go.'));
            side.appendChild(one);
        }
        const notes = Array.isArray(r.notes) ? r.notes : [];
        if (notes.length) {
            const details = el('div', 'ad-details');
            details.appendChild(el('div', 'ad-details-label', 'Details'));
            notes.forEach((t) => details.appendChild(el('div', 'ad-detail', t)));
            side.appendChild(details);
        }

        autoDetectResults.append(tiles, main);
        if (side.childElementCount > 0) autoDetectResults.appendChild(side);
        appendTimeline(r);
    }

    // "Top end over time": where the preview loop starts; click to jump.
    function appendTimeline(r) {
        const tl = r.timeline && Array.isArray(r.timeline.intensity)
            ? r.timeline.intensity : [];
        if (tl.length > 0) {
            const stepS = (r.timeline.step_s > 0) ? r.timeline.step_s : 1;
            const totalS = tl.length * stepS;
            const wrap = document.createElement('div');
            wrap.className = 'ad-timeline-wrap';

            // Caption row: title left, colour key right. Sits above the
            // strip so it never runs through the bars.
            const head = document.createElement('div');
            head.className = 'ad-timeline-head';
            const title = document.createElement('span');
            title.className = 'ad-timeline-title';
            title.textContent = 'Top end over time';
            const key = document.createElement('span');
            key.className = 'ad-timeline-key';
            const hotSw = document.createElement('i'); hotSw.className = 'sw hot';
            const coolSw = document.createElement('i'); coolSw.className = 'sw cool';
            key.append(hotSw, ' busiest stretches ', coolSw,
                ' quieter · Live loop starts at the busiest stretch · click to jump');
            head.append(title, key);

            const strip = document.createElement('div');
            strip.className = 'ad-timeline';
            for (let i = 0; i < tl.length; i++) {
                const v = tl[i];
                const bar = document.createElement('div');
                bar.className = 'ad-timeline-bar';
                if (v >= 0.4) bar.classList.add('hot');
                bar.style.height = `${Math.max(4, Math.round(v * 100))}%`;
                bar.title = `${fmtTime(i * stepS)} · top end ${(v * 100).toFixed(0)}%`;
                strip.appendChild(bar);
            }
            // One listener for the whole strip: the click position maps
            // to a time on the track.
            strip.addEventListener('click', (ev) => {
                const rect = strip.getBoundingClientRect();
                if (rect.width <= 0) return;
                const frac = (ev.clientX - rect.left) / rect.width;
                jumpToTime(Math.max(0, Math.min(totalS, frac * totalS)));
            });

            // Time axis: start, quarter marks, end.
            const axis = document.createElement('div');
            axis.className = 'ad-timeline-axis';
            for (let q = 0; q <= 4; q++) {
                const tick = document.createElement('span');
                tick.textContent = fmtTime(totalS * q / 4);
                axis.appendChild(tick);
            }

            wrap.append(head, strip, axis);
            autoDetectResults.appendChild(wrap);
        }
    }

    // Timeline click: in Full-Song stream mode just seek freely (prioritizes
    // that timestamp automatically); in explicit Loop mode move the loop window.
    function jumpToTime(t) {
        if (previewState.active && !isFullStreamMode()) {
            previewState.anchorMode = 'manual';
            previewState.anchorS = t;
            doPreviewRender();
        } else {
            player.seek(t);
        }
    }

    autoBtn.addEventListener('click', async () => {
        if (!currentFile) {
            showAutoDetectError('Select a file first.');
            return;
        }
        const fileAtStart = currentFile;
        const originalLabel = autoBtn.textContent;
        autoBtn.textContent = 'Scanning…';
        autoBtn.disabled = true;
        setAnalyzeDock('busy');
        setBgActivity('sweep', 'AI Sweep', 'Scanning shimmer, fixed tones, vocal grain, sibilance & harshness…');
        if (studioBoard) studioBoard.setSweepStatus('scanning', 'Scanning shimmer, fixed tones, vocal grain, sibilance & harshness…');
        const busyEl = $('analysis-busy');
        const hintEl = $('analysis-hint');
        if (busyEl) busyEl.hidden = false;
        if (hintEl) hintEl.hidden = true;
        let done = false;
        try {
            const r = await runAutoDetect(fileAtStart, analyzeExtras());
            if (currentFile !== fileAtStart) return;
            if (Array.isArray(r.findings)) {
                const busyText = busyEl && busyEl.querySelector('.ab-text');
                const busyWas = busyText ? busyText.innerHTML : '';
                slowDetectStatus = (detail) => {
                    if (currentFile !== fileAtStart) return;
                    if (busyText) busyText.innerHTML = `<b>Listening…</b> ${detail}`;
                    setBgActivity('sweep', 'AI Sweep', `Listening · ${detail}`);
                    if (studioBoard) studioBoard.setSweepStatus('scanning', `Listening · ${detail}`);
                };
                const slow = await slowDetect(previewState.sessionId);
                slowDetectStatus = () => {};
                if (busyText) busyText.innerHTML = busyWas;
                if (currentFile !== fileAtStart) return;
                r.findings = [...r.findings, ...slow];
            }
            lastFollowUp = (r.follow_up && r.follow_up.name) ? r.follow_up : null;
            if (r.repair_plan) setRepairPlan(r.repair_plan);
            if (r.findings) {
                const keptRecipe = !!(recipeRestoredSid && recipeRestoredSid === previewState.sessionId);
                if (!keptRecipe) {
                    picker.setFindings(r.findings);
                    if (quick) quick.setFindings(r.findings);
                    if (studioBoard) studioBoard.setFindings(r.findings);
                }
            } else applyDetectedPreset(r.preset, r.strength);
            renderAutoDetect(r);
            const pct = Math.round((Number(r.strength) || 1) * 100);
            setAnalyzeDock('done', r.findings
                ? `${r.findings.length} found`
                : `${labelOf(r.preset)} ${pct}%`);
            done = true;
            if (studioBoard) studioBoard.setSweepStatus('done', '');
            clearBgActivity('sweep', { flashKicker: (!previewToggle || !previewToggle.checked) ? 'AI SWEEP COMPLETE' : '' });
            if (sweepChimeEnabled() && currentFile === fileAtStart
                && !(player && player.isPlaying()) && !(refDeck && refDeck.active)) {
                playShimmerChime();
            }
            if (r.timeline && Array.isArray(r.timeline.intensity) &&
                r.timeline.intensity.length > 0) {
                lastTimeline = r.timeline.intensity;
                // Re-anchor a live loop onto the newly-found hot region.
                if (previewState.active && previewState.anchorMode === 'auto') {
                    schedulePreviewRender();
                }
            }
            if (r.analysis) {
                lastAnalysis = r.analysis;
                renderAnalysisReadout(r.analysis);
                eqPanel.refreshSpectrum();
            }
            if (r.source_tags) prefillTags(r.source_tags, null);
            setWizardStep(1);
            // AI Sweep finished with finalized picks & repair plan: kick off
            // full-song live pre-buffering automatically if Live is armed.
            if (previewToggle.checked && currentFile === fileAtStart) {
                if (!previewState.active) applyPreviewToggle(true);
                else schedulePreviewRender(0);
            }
        } catch (e) {
            showAutoDetectError(`Analyze failed: ${e.message}`);
            if (studioBoard) studioBoard.setSweepStatus('error', e.message);
            reportError(e, { where: 'AI Sweep' });
        } finally {
            autoBtn.textContent = originalLabel;
            autoBtn.disabled = false;
            if (busyEl) busyEl.hidden = true;
            if (hintEl && !done) hintEl.hidden = false;
            if (!done) {
                setAnalyzeDock('idle');
                clearBgActivity('sweep');
            }
        }
    });

    // ── Persistence wiring ────────────────────────────────────────────
    // Always write the current UI (Batch reuses EQ in-session). Restore
    // on next visit only when remember_settings is true.
    // Signal Chain bridge: the chain view asks for the settings a run
    // would send, plus the cards picked, the trim and the tags switch, so
    // the server describes the chain the run would take.
    window.shimmerChainState = () => {
        const t = trimPanel ? trimPanel.getTrim() : null;
        return {
            session_id: previewState.sessionId || '',
            ...picker.payload(),
            cards: picker.state(),
            mastering: masteringPayload(),
            eq: eqPanel.getPayload(),
            preserve_volume: preserveVol.checked && !masterEnabled.checked,
            trim_silence: trimSilence.checked,
            output_format: outputFormat.value,
            save_folder: activeSaveFolder(),
            trim: t && (t.inS > 0 || t.outS != null || t.fadeInS > 0 || t.fadeOutS > 0)
                ? { in_s: t.inS || 0, out_s: t.outS ?? null,
                    fade_in_s: t.fadeInS || 0, fade_out_s: t.fadeOutS || 0,
                    fade_in_shape: t.fadeInShape || 'smooth',
                    fade_out_shape: t.fadeOutShape || 'scurve',
                    fade_in_tension: t.fadeInTension || 0,
                    fade_out_tension: t.fadeOutTension || 0 }
                : null,
            tags_enabled: !tagsEnabled || tagsEnabled.checked,
            repair: repairPayload(),
            comb_clean: combCleanEnabled(),
        };
    };

    // The Processed track is the last export: a file that does not change
    // when a setting does. Once a setting differs from the one that export
    // used, the Processed tab says it is out of date and Clean & Master
    // glows until it is run again. (The Live loop is always current.)
    let exportedSig = null;
    function settingsSig() {
        const s = window.shimmerChainState ? { ...window.shimmerChainState() } : {};
        delete s.session_id;
        delete s.save_folder;
        delete s.cards;          // noted cards change nothing
        return JSON.stringify(s);
    }
    function syncStale() {
        const tabEl = document.querySelector('#track-tabs .track-tab[data-track="processed"]');
        if (!tabEl) return;
        const stale = !!(exportedSig && currentFile && settingsSig() !== exportedSig);
        tabEl.classList.toggle('stale', stale);
        let tag = tabEl.querySelector('.stale-tag');
        if (stale && !tag) {
            tag = document.createElement('span');
            tag.className = 'hint stale-tag';
            tag.textContent = 'out of date';
            tabEl.appendChild(tag);
        } else if (!stale && tag) {
            tag.remove();
        }
        tabEl.title = stale
            ? 'The last Clean & Master, with the settings it had. A setting has changed since: run Clean & Master again, or listen with Live full-song preview (key: 2)'
            : (tabEl.getAttribute('aria-disabled') === 'true' ? tabEl.dataset.titleDisabled : tabEl.dataset.titleReady);
        if (stale) processBtn.classList.add('is-next');
        else if (exportedSig) processBtn.classList.remove('is-next');
    }

    function pushSettings() {
        if (quick) quick.render();
        if (studioBoard) studioBoard.sync();
        syncStale();
        if (advDrawer && !advDrawer.hidden) syncAdvancedHeader();
        // The Signal Chain view re-renders from live settings on this.
        document.dispatchEvent(new CustomEvent('shimmer:settings-changed'));
        syncDockStatus();
        syncInspectorStates();
        syncPlayerAiSignals();
        syncAiTrebleGuard();
        if (eqPanel && eqPanel.refreshNotices) eqPanel.refreshNotices();
        scheduleSizeCheck();
        saveSettings({
            remember_settings: !!(rememberSettings && rememberSettings.checked),
            preset: presetSelect.value,
            preset_strength: currentStrength(),
            fixes: picker.picks(),
            fix_modes: picker.modes(),
            sliders: controls.getValues(),
            preserve_volume: preserveVol.checked,
            trim_silence: trimSilence.checked,
            comb_clean: combCleanEnabled(),
            output_format: outputFormat.value,
            mastering: masteringPayload(),
            eq: eqPanel.getPayload(),
            ab_loudness_match: abLoudnessMatch.checked,
            downloads: downloadPrefs(),
            keep_generator_tags: !!(keepGenTags && keepGenTags.checked),
            sweep_chime: sweepChimeEnabled(),
            tags: tagsDefaults(),
            tone: { family: toneState.family, auto: toneState.auto, amount: toneState.amount },
        });
        if (reviewQueue) reviewQueue.scheduleCapture();
        scheduleDraftSave();
    }
    preserveVol.addEventListener('change', () => {
        pushSettings();
        schedulePreviewRender();
    });
    trimSilence.addEventListener('change', pushSettings);
    // The Trim card mirrors the export silence-trim setting, so the
    // artifact cut and the floor trim sit together. Two-way sync with
    // the checkbox in Output; one source of truth (#trim-silence).
    const trimSilenceMirror = $('trim-silence-mirror');
    if (trimSilenceMirror) {
        trimSilenceMirror.checked = trimSilence.checked;
        trimSilenceMirror.addEventListener('change', () => {
            trimSilence.checked = trimSilenceMirror.checked;
            trimSilence.dispatchEvent(new Event('change'));
        });
        trimSilence.addEventListener('change', () => {
            trimSilenceMirror.checked = trimSilence.checked;
        });
    }
    if (rememberSettings) {
        rememberSettings.addEventListener('change', pushSettings);
    }
    outputFormat.addEventListener('change', pushSettings);

    // ── Settings · Downloads ──────────────────────────────────────────
    // What the Download step at the end of a run does: start the browser
    // download by itself, or have the server write the file into a
    // folder. Saved with the tags (a preference, not run state).
    function rememberSaveFolder(path) {
        const clean = String(path || '').trim();
        if (!clean) return;
        recentSaveFolders = [clean, ...recentSaveFolders.filter((p) => p.toLowerCase() !== clean.toLowerCase())].slice(0, 3);
    }
    function downloadPrefs() {
        return {
            auto: !!(dlAuto && dlAuto.checked),
            location: (dlLocFolder && dlLocFolder.checked) ? 'folder' : 'browser',
            folder: saveFolder ? saveFolder.value.trim() : '',
            recent_folders: recentSaveFolders.slice(0, 3),
            size_limit: sizeLimit(),
        };
    }
    // The folder a run saves into, or '' when the location is the
    // browser or no folder is set yet. Everything that mentions saving
    // reads this.
    function activeSaveFolder() {
        const qDir = reviewQueue ? reviewQueue.activeOutputDir() : '';
        if (qDir) return qDir;
        const d = downloadPrefs();
        return (d.location === 'folder' && d.folder) ? d.folder : '';
    }
    function folderLabel(path) {
        const p = String(path || '').replace(/[\\/]+$/, '');
        const parts = p.split(/[\\/]/);
        return parts[parts.length - 1] || p;
    }
    function syncZoneSaveSelect() {
        if (!zoneSaveDest) return;
        const d = downloadPrefs();
        const curFolder = (d.location === 'folder' && d.folder) ? d.folder : '';
        if (curFolder) rememberSaveFolder(curFolder);

        zoneSaveDest.innerHTML = '';
        const addOpt = (val, text, title = '') => {
            const o = document.createElement('option');
            o.value = val;
            o.textContent = text;
            if (title) o.title = title;
            zoneSaveDest.appendChild(o);
        };
        addOpt('ask', 'Ask when ready (Download or Save to folder…)');
        addOpt('auto', 'Browser Downloads (auto)');
        if (recentSaveFolders.length) {
            const grp = document.createElement('optgroup');
            grp.label = 'Save directly to folder';
            recentSaveFolders.forEach((fp) => {
                const o = document.createElement('option');
                o.value = `folder:${fp}`;
                o.textContent = `Folder: ${folderLabel(fp)}`;
                o.title = fp;
                grp.appendChild(o);
            });
            zoneSaveDest.appendChild(grp);
        }
        addOpt('pick', 'Choose a folder…');

        if (curFolder) {
            zoneSaveDest.value = `folder:${curFolder}`;
            zoneSaveDest.title = `Saves directly into ${curFolder}`;
        } else if (d.auto) {
            zoneSaveDest.value = 'auto';
            zoneSaveDest.title = 'Automatically downloads to your browser’s Downloads folder when mastering finishes.';
        } else {
            zoneSaveDest.value = 'ask';
            zoneSaveDest.title = 'Waits on the Master Ready window so you can click Download or Save to folder…';
        }
    }
    function syncDownloadControls() {
        const useFolder = !!(dlLocFolder && dlLocFolder.checked);
        if (saveFolderRow) saveFolderRow.hidden = !useFolder;
        syncZoneSaveSelect();
        if (!dlState) return;
        const d = downloadPrefs();
        if (d.location === 'folder' && d.folder) {
            dlState.textContent = `Finished files are written to ${d.folder} as the run ends; the Download step offers Show in folder.`
                + (d.auto ? ' A browser download is not needed in this mode, so "download automatically" does nothing here.' : '');
        } else if (d.location === 'folder') {
            dlState.textContent = 'Choose a folder, or the browser download is used.';
        } else {
            dlState.textContent = d.auto
                ? 'Finished files download by themselves to your browser’s Downloads folder.'
                : 'The processing window ends on a Download step with Download and Save to folder… choices.';
        }
        if (d.size_limit.enabled) {
            dlState.textContent += ` Files over ${d.size_limit.mb} MB get a warning there first.`;
        }
    }
    async function pickSaveFolder() {
        if (!saveFolder) return false;
        if (browseSaveBtn) browseSaveBtn.disabled = true;
        try {
            const path = await browseFolder({
                initialDir: saveFolder.value.trim() || recentSaveFolders[0] || undefined,
                title: 'Save finished files to',
            });
            if (path) {
                saveFolder.value = path;
                rememberSaveFolder(path);
            }
            return !!path;
        } catch (_) {
            return false;
        } finally {
            if (browseSaveBtn) browseSaveBtn.disabled = false;
        }
    }
    function afterDownloadPrefsChange() {
        if (saveFolder && saveFolder.value.trim()) rememberSaveFolder(saveFolder.value.trim());
        syncDownloadControls();
        pushSettings();
        renderPassPlan();
    }
    if (zoneSaveDest) zoneSaveDest.addEventListener('change', async () => {
        const v = zoneSaveDest.value;
        if (v === 'ask') {
            if (dlLocBrowser) dlLocBrowser.checked = true;
            if (dlAuto) dlAuto.checked = false;
            afterDownloadPrefsChange();
        } else if (v === 'auto') {
            if (dlLocBrowser) dlLocBrowser.checked = true;
            if (dlAuto) dlAuto.checked = true;
            afterDownloadPrefsChange();
        } else if (v === 'pick') {
            const ok = await pickSaveFolder();
            if (ok && dlLocFolder) {
                dlLocFolder.checked = true;
                afterDownloadPrefsChange();
            } else {
                syncZoneSaveSelect();
            }
        } else if (v.startsWith('folder:')) {
            const fp = v.slice('folder:'.length);
            if (saveFolder) saveFolder.value = fp;
            if (dlLocFolder) dlLocFolder.checked = true;
            rememberSaveFolder(fp);
            afterDownloadPrefsChange();
        }
    });
    if (dlLocFolder) dlLocFolder.addEventListener('change', async () => {
        syncDownloadControls();
        // Choosing "This folder" with no folder yet asks for one right
        // away; a cancelled picker falls back to the browser rather than
        // "a folder, nowhere".
        if (dlLocFolder.checked && saveFolder && !saveFolder.value.trim()) {
            const ok = await pickSaveFolder();
            if (!ok && !saveFolder.value.trim() && dlLocBrowser) dlLocBrowser.checked = true;
        }
        afterDownloadPrefsChange();
    });
    if (dlLocBrowser) dlLocBrowser.addEventListener('change', afterDownloadPrefsChange);
    if (dlAuto) dlAuto.addEventListener('change', afterDownloadPrefsChange);
    [sizeLimitOn, sizeLimitMb].forEach((c) => c && c.addEventListener('change', () => {
        afterDownloadPrefsChange();
        scheduleSizeCheck(0);
    }));
    if (browseSaveBtn) browseSaveBtn.addEventListener('click', async () => {
        if (await pickSaveFolder()) afterDownloadPrefsChange();
    });
    if (saveFolder) saveFolder.addEventListener('change', afterDownloadPrefsChange);
    // "…is in Settings" pointers elsewhere on the page open the tab.
    document.querySelectorAll('[data-open-tab]').forEach((b) => b.addEventListener('click', () => {
        const tab = document.querySelector(`.tab[data-tab="${b.dataset.openTab}"]`);
        if (tab) tab.click();
    }));
    syncDownloadControls();

    // ── Live preview (Full-Song Progressive Stream + Optional Loop) ──
    // Full-song mode streams 15 s chunks in the background (5 s fast-start
    // at playhead) into the unified Web Audio player. Loop mode (10/20/30 s)
    // remains available in the dropdown for tight A/B looping.

    function isFullStreamMode() {
        return !previewWindow || previewWindow.value === 'full';
    }

    function syncPreviewControlsUI() {
        const full = isFullStreamMode();
        if (previewControls) previewControls.hidden = !previewState.active;
        if (previewHereBtn) previewHereBtn.hidden = full;
        const lbl = previewToggleRow ? previewToggleRow.querySelector('.preview-toggle-label') : null;
        if (lbl) lbl.innerHTML = full ? '<b>Live</b> · full song' : '<b>Live</b> · loop edits';
    }

    const liveShimmerToast = $('live-shimmer-toast');
    const liveShimmerKicker = $('live-shimmer-kicker');
    const liveActionPill = $('live-action-pill');
    const liveActionKicker = $('live-action-kicker');
    const liveActionDetail = $('live-action-detail');
    const liveActionElapsed = $('live-action-elapsed');
    let liveToastTimer = null;
    let wasLiveBusy = false;
    const bgTasks = new Map(); // key -> { kicker, detail }
    let bgStartAt = 0;
    let bgClockTimer = null;

    function syncBgHud() {
        const busy = bgTasks.size > 0;
        document.body.classList.toggle('is-live-busy', busy);
        if (!busy) {
            if (bgClockTimer) { clearInterval(bgClockTimer); bgClockTimer = null; }
            bgStartAt = 0;
            if (liveActionPill) liveActionPill.classList.remove('show');
            if (liveActionElapsed) liveActionElapsed.textContent = '';
            return;
        }
        const cur = bgTasks.get('live') || bgTasks.get('sweep') || [...bgTasks.values()][0];
        if (liveActionKicker) liveActionKicker.textContent = cur.kicker;
        if (liveActionDetail) liveActionDetail.textContent = cur.detail;
        if (liveActionPill) liveActionPill.classList.add('show');
        if (!bgStartAt) {
            bgStartAt = Date.now();
            if (liveActionElapsed) liveActionElapsed.textContent = '';
            if (bgClockTimer) clearInterval(bgClockTimer);
            bgClockTimer = setInterval(() => {
                if (!bgStartAt || !liveActionElapsed) return;
                const s = Math.floor((Date.now() - bgStartAt) / 1000);
                liveActionElapsed.textContent = s >= 1 ? `${s}s` : '';
            }, 1000);
        }
    }

    function setBgActivity(key, kicker, detail) {
        bgTasks.set(key, { kicker, detail });
        if (liveToastTimer) { clearTimeout(liveToastTimer); liveToastTimer = null; }
        if (liveShimmerToast) liveShimmerToast.classList.remove('show');
        syncBgHud();
    }

    function clearBgActivity(key, { flashKicker = '' } = {}) {
        const had = bgTasks.delete(key);
        syncBgHud();
        if (had && bgTasks.size === 0 && flashKicker) {
            flashShimmeredToast(flashKicker);
        }
    }

    function flashShimmeredToast(kicker = 'LIVE AUDITION READY') {
        if (!liveShimmerToast) return;
        if (document.body.dataset.tab !== 'single') return;
        if (processModal && processModal.isOpen && processModal.isOpen()) return;
        if (liveShimmerKicker) liveShimmerKicker.textContent = kicker;
        if (liveToastTimer) clearTimeout(liveToastTimer);
        liveShimmerToast.classList.add('show');
        liveToastTimer = setTimeout(() => {
            liveShimmerToast.classList.remove('show');
            liveToastTimer = null;
        }, 1450);
    }

    function setPreviewStatus(text, kind = '', { toastKey = null } = {}) {
        previewStatus.textContent = text;
        previewStatus.classList.remove('live', 'error', 'busy');
        if (kind) previewStatus.classList.add(kind);
        if (previewExplainer) {
            previewExplainer.hidden = (kind === 'busy' || kind === 'live' || kind === 'error');
        }
        const isBusy = kind === 'busy';
        if (isBusy) {
            const lower = String(text || '').toLowerCase();
            const kicker = (lower.includes('reading the whole song') || lower.includes('getting ready') || lower.includes('preparing'))
                ? 'PREPARING FIXES'
                : 'LIVE AUDITION';
            setBgActivity('live', kicker, text || 'Rendering preview…');
        } else if (kind === 'live' && wasLiveBusy) {
            const processedReady = !!(player && player.hasTrack && player.hasTrack('processed'));
            const shouldToast = !!(processedReady && toastKey && toastKey !== previewState.lastToastedKey);
            if (shouldToast) previewState.lastToastedKey = toastKey;
            clearBgActivity('live', { flashKicker: shouldToast ? 'LIVE AUDITION READY' : '' });
        } else {
            clearBgActivity('live');
        }
        wasLiveBusy = isBusy;
    }

    function stopStreamEngine() {
        previewState.streamEpoch += 1;
        if (previewState.streamNeedTimer) {
            clearTimeout(previewState.streamNeedTimer);
            previewState.streamNeedTimer = null;
        }
        if (previewState.streamCtrl) {
            try { previewState.streamCtrl.abort(); } catch (_) {}
            previewState.streamCtrl = null;
        }
        previewState.streamQueue = [];
        previewState.streamRunning = false;
        previewState.streamParamsKey = '';
        previewState.streamAudioKey = '';
        previewState.streamBasePayload = null;
    }

    async function teardownPreviewSession() {
        stopStreamEngine();
        previewState.lastToastedKey = '';
        previewState.prepareJob = null;
        previewState.preparePromise = null;
        previewState.prepareFailed = false;
        if (previewState.renderInflight) {
            try { previewState.renderInflight.abort(); } catch (_) {}
            previewState.renderInflight = null;
        }
        if (previewState.debounceTimer) {
            clearTimeout(previewState.debounceTimer);
            previewState.debounceTimer = null;
        }
        if (previewState.sessionId) {
            const sid = previewState.sessionId;
            previewState.sessionId = null;
            forgetSizes();
            if (refMatch) refMatch.reset();
            dropSession(sid);  // fire-and-forget
        }
        previewState.durationS = 0;
        previewState.renderPending = false;
        updateSeekBuffer([], 0);
    }

    function clampWindow(anchor, windowS, total) {
        if (!Number.isFinite(total) || total <= 0) {
            return {start: 0, end: Math.min(windowS, 1.0)};
        }
        let start = Math.max(0, Math.min(total, anchor));
        let end = start + windowS;
        if (end > total) {
            end = total;
            start = Math.max(0, end - windowS);
        }
        return {start, end};
    }

    // Start time of the max-intensity contiguous window in the Analyze
    // timeline, or null when no timeline exists yet.
    function hottestAnchor(winSec, totalS) {
        if (!lastTimeline || !lastTimeline.length ||
            !Number.isFinite(totalS) || totalS <= 0) return null;
        const binS = totalS / lastTimeline.length;
        const winBins = Math.max(1, Math.round(winSec / binS));
        let sum = 0, bestSum = -Infinity, bestIdx = 0;
        for (let i = 0; i < lastTimeline.length; i++) {
            sum += lastTimeline[i];
            if (i >= winBins) sum -= lastTimeline[i - winBins];
            if (i >= winBins - 1 && sum > bestSum) {
                bestSum = sum;
                bestIdx = i - winBins + 1;
            }
        }
        return bestIdx * binS;
    }

    // `quiet` suppresses the preview status line. The edge scan at file-drop
    // needs a session but is not a preview render, and "Preparing preview…"
    // is only ever cleared by a render completing — so a quiet caller must
    // not set it, or it stays on screen forever.
    async function ensurePreviewSession({quiet = false} = {}) {
        if (previewState.sessionId) return previewState.sessionId;
        if (!currentFile) return null;
        if (!quiet) setPreviewStatus('Preparing preview…', 'busy');
        try {
            const r = await uploadFile(currentFile);
            previewState.sessionId = r.session_id;
            currentFileDigest = r.digest || null;
            lastDraftSig = '';
            clearTimeout(draftSaveTimer);
            forgetSizes();
            scheduleSizeCheck(0);
            // A reference track lived in the last song's session.
            if (refMatch) refMatch.reset();
            previewState.durationS = r.duration_s;
            previewState.sampleRate = r.sample_rate || 0;
            // The recents list keys its "stems ready" badge on the digest.
            document.dispatchEvent(new CustomEvent('shimmer:uploaded', { detail: {
                name: currentFile.name, size: currentFile.size,
                digest: r.digest || null, stems_tiers: r.stems_tiers || [],
            } }));
            lastEdges = r.edges || null;
            lastDips = r.level_dips || [];
            lastSmartTrim = r.smart_trim || null;
            if (r.repair && r.repair.plan) setRepairPlan(r.repair.plan);
            setCombAnalysis(r.comb || null);
            uploadFindings = r.findings || [];
            if (quick) quick.newSong();
            picker.setFindings(uploadFindings);
            if (quick) quick.setFindings(uploadFindings);
            if (studioBoard) studioBoard.setFindings(uploadFindings);
            {
                const sid = r.session_id;
                if (r.recipe_match) {
                    // Hold AI Sweep while the user chooses Restore Settings vs. Start Fresh!
                    if (studioBoard) {
                        const mSeed = r.recipe_match.seed ? ` #${r.recipe_match.seed}` : '';
                        studioBoard.setSweepStatus(
                            'idle',
                            `Previous recipe${mSeed} found — Restore Settings or Start Fresh`,
                        );
                    }
                } else if (studioBoard && studioBoard.getIntent() === 'ai' && autoSweptSid !== sid && !autoBtn.disabled) {
                    // Unified automatic AI Sweep: runs deep analysis + awaits the single shared
                    // slowDetect(sid) pass + builds Suggested EQ and the noise timeline.
                    autoSweptSid = sid;
                    autoBtn.click();
                } else {
                    slowDetect(sid).then((slow) => {
                        if (slow.length && previewState.sessionId === sid
                            && !(recipeRestoredSid && recipeRestoredSid === sid)) {
                            const all = [...uploadFindings, ...slow];
                            picker.setFindings(all);
                            if (quick) quick.setFindings(all);
                            if (studioBoard) studioBoard.setFindings(all);
                        }
                    });
                }
            }
            if (r.analysis) {
                lastAnalysis = r.analysis;
                renderAnalysisReadout(r.analysis);
                eqPanel.refreshSpectrum();
            }
            prefillTags(r.source_tags || {}, r.title_hint || null);
            if (r.recipe_match) showRecipeBanner(r.recipe_match);
            return r.session_id;
        } catch (e) {
            if (!quiet) setPreviewStatus(`Preview failed: ${e.message}`, 'error');
            return null;
        }
    }

    // Build non-overlapping chunk list covering [0, dur], starting with a
    // fast 5 s chunk right at priorityT, then flowing forward, then wrapping.
    function rangeCovered(start, end, ranges) {
        if (!Array.isArray(ranges) || !ranges.length) return false;
        for (const r of ranges) {
            if (r.start <= start + 0.04 && r.end >= end - 0.04) return true;
        }
        return false;
    }

    function buildChunkPlan(dur, priorityT = 0, existingRanges = []) {
        if (!Number.isFinite(dur) || dur <= 0) return [];
        const p = Math.max(0, Math.min(Math.max(0, dur - 0.1), Number(priorityT) || 0));

        // Base grid of 15 s chunks (merging any tiny tail < 3 s into the last).
        const grid = [];
        let cursor = 0;
        while (cursor < dur - 0.05) {
            let end = Math.min(dur, cursor + STREAM_CHUNK_S);
            if (dur - end > 0 && dur - end < 3.0) end = dur;
            grid.push({ start: cursor, end });
            cursor = end;
        }
        if (!grid.length) return [];

        let pIdx = grid.findIndex((c) => p >= c.start - 0.01 && p < c.end - 0.01);
        if (pIdx < 0) pIdx = grid.length - 1;

        const target = grid[pIdx];
        const fastEnd = Math.min(target.end, p + STREAM_FIRST_CHUNK_S);
        const ordered = [];
        const pushIfNeeded = (a, b) => {
            if (b - a < 0.08) return;
            const s = Math.round(a * 1000) / 1000;
            const e = Math.round(b * 1000) / 1000;
            if (!rangeCovered(s, e, existingRanges)) ordered.push({ start: s, end: e });
        };

        // 1. Immediate 5 s slice right at the playhead
        pushIfNeeded(p, fastEnd);
        // 2. Remainder of the priority grid cell
        if (target.end - fastEnd >= 0.2) pushIfNeeded(fastEnd, target.end);
        // 3. Forward chunks to song end
        for (let i = pIdx + 1; i < grid.length; i++) pushIfNeeded(grid[i].start, grid[i].end);
        // 4. Earlier chunks from 0:00 up to playhead
        for (let i = 0; i < pIdx; i++) pushIfNeeded(grid[i].start, grid[i].end);
        // 5. Prefix of the priority grid cell before playhead
        if (p - target.start >= 0.2) pushIfNeeded(target.start, p);

        return ordered;
    }

    function buildBasePreviewPayload(sid) {
        const overrides = controls.getValues();
        const payload = {
            session_id: sid,
            preset: presetSelect.value,
            preset_strength: currentStrength(),
            overrides,
            preserve_volume: preserveVol.checked && !masterEnabled.checked,
            mastering: masteringPayload(),
            eq: eqPanel.getPayload(),
            repair: repairPayload(),
            comb_clean: combCleanEnabled(),
            ...picker.payload(),
        };
        const paramsKey = JSON.stringify([
            payload.preset, payload.preset_strength, overrides,
            payload.preserve_volume, payload.mastering, payload.repair,
            payload.eq, payload.fixes, payload.fix_modes, payload.auto,
            payload.comb_clean,
        ]);
        return { payload, paramsKey };
    }

    function computeBufferedPct(dur) {
        if (!(dur > 0)) return 0;
        const ranges = player.bufferedRanges();
        let total = 0;
        for (const r of ranges) total += Math.max(0, r.end - r.start);
        return Math.max(0, Math.min(100, Math.round((total / dur) * 100)));
    }

    function prioritizeStreamAt(t) {
        if (previewState.streamNeedTimer) clearTimeout(previewState.streamNeedTimer);
        previewState.streamNeedTimer = setTimeout(() => {
            previewState.streamNeedTimer = null;
            if (!previewState.active || !isFullStreamMode()) return;
            if (!previewState.streamBasePayload) {
                startFullSongStream(t);
                return;
            }
            const dur = previewState.durationS || player.duration;
            const plan = buildChunkPlan(dur, t, player.bufferedRanges());
            if (!plan.length) return;
            previewState.streamQueue = plan;
            // Abort an in-flight chunk elsewhere in the song so the seek target renders next.
            if (previewState.streamCtrl) {
                try { previewState.streamCtrl.abort(); } catch (_) {}
            } else if (!previewState.streamRunning) {
                pumpStreamQueue(
                    previewState.streamEpoch,
                    previewState.streamBasePayload,
                    previewState.streamParamsKey,
                    previewState.needsRemoved,
                    false,
                    null,
                    previewState.streamAudioKey,
                );
            }
        }, 70);
    }

    async function startFullSongStream(priorityTime = null, { forceRestart = false } = {}) {
        if (!previewState.active || !isFullStreamMode()) return;
        const sid = await ensurePreviewSession();
        if (!sid || !previewState.active || !isFullStreamMode()) return;

        const { payload, paramsKey } = buildBasePreviewPayload(sid);
        const includeRemoved = !!previewState.needsRemoved;
        const fullKey = `${includeRemoved ? '1' : '0'}|${paramsKey}`;

        const streamHealthy = previewState.streamRunning || (player.isStreaming() && player.hasTrack && player.hasTrack('processed'));
        if (!forceRestart && streamHealthy && previewState.streamParamsKey === fullKey) {
            if (priorityTime != null) prioritizeStreamAt(priorityTime);
            return;
        }

        // Start a new settings epoch while keeping current playback running smoothly
        // (either local <audio> Original before the first chunk lands, or the previous
        // stream epoch under 0 ms live EQ/Tilt delta) until the first fresh chunk lands.
        if (previewState.renderInflight) {
            try { previewState.renderInflight.abort(); } catch (_) {}
            previewState.renderInflight = null;
        }
        stopStreamEngine();
        const epoch = previewState.streamEpoch;
        previewState.streamParamsKey = fullKey;
        previewState.streamAudioKey = paramsKey;
        previewState.streamBasePayload = payload;

        const dur = previewState.durationS || player.duration;
        const pTime = priorityTime != null ? priorityTime : capturePlayheadTime();
        previewState.streamQueue = buildChunkPlan(dur, pTime, []);

        pumpStreamQueue(epoch, payload, fullKey, includeRemoved, true, priorityTime, paramsKey);
    }

    async function pumpStreamQueue(epoch, basePayload, fullKey, includeRemoved, isFreshEpoch, explicitPriority = null, audioKey = '') {
        if (previewState.streamRunning && previewState.streamEpoch === epoch) return;
        const myRunner = ++previewState.streamRunnerId;
        previewState.streamRunning = true;
        let firstInEpoch = isFreshEpoch;

        try {
            if (isFreshEpoch) {
                if (!(await ensurePrepared(basePayload, { reschedule: false }))) return;
                if (!previewState.active || !isFullStreamMode() || previewState.streamEpoch !== epoch) return;
                // Re-anchor chunk 1 to the live playhead if the user played or scrubbed
                // while checks/prepare ran, so playback transitions without stalling.
                if (explicitPriority == null) {
                    const durNow = previewState.durationS || player.duration;
                    const liveT = capturePlayheadTime();
                    if (durNow > 0 && liveT > 0.25) {
                        previewState.streamQueue = buildChunkPlan(durNow, liveT, []);
                    }
                }
            }

            const dur = previewState.durationS || player.duration;
            while (previewState.streamQueue.length > 0) {
                if (!previewState.active || !isFullStreamMode() || previewState.streamEpoch !== epoch) return;
                const { start, end } = previewState.streamQueue.shift();
                if (!firstInEpoch && rangeCovered(start, end, player.bufferedRanges())) continue;

                const cacheKey = JSON.stringify(['chunk', start, end, fullKey]);
                let entry = previewCache.get(cacheKey);
                if (entry) {
                    previewCache.delete(cacheKey);
                    previewCache.set(cacheKey, entry);
                } else {
                    const ctrl = new AbortController();
                    previewState.streamCtrl = ctrl;
                    if (firstInEpoch) {
                        setPreviewStatus(`Live · Full song · rendering ${fmtTime(start)}…`, 'busy');
                    }
                    try {
                        const r = await renderPreview(
                            { ...basePayload, start_s: start, end_s: end, include_removed: includeRemoved },
                            { signal: ctrl.signal },
                        );
                        const processedBuf = await player.decodeAudio(r.processed);
                        const removedBuf = (r.removed && r.removed.byteLength > 0)
                            ? await player.decodeAudio(r.removed)
                            : null;
                        entry = { processedBuf, removedBuf, meta: r.meta };
                        previewCache.set(cacheKey, entry);
                        while (previewCache.size > PREVIEW_CACHE_MAX) {
                            previewCache.delete(previewCache.keys().next().value);
                        }
                    } catch (e) {
                        if (e.name === 'AbortError') {
                            if (!previewState.active || !isFullStreamMode() || previewState.streamEpoch !== epoch) return;
                            // Aborted to re-prioritize a seek target inside the same epoch: continue queue!
                            continue;
                        }
                        setPreviewStatus(`Preview failed: ${e.message}`, 'error');
                        return;
                    } finally {
                        if (previewState.streamCtrl === ctrl) previewState.streamCtrl = null;
                    }
                }

                if (!previewState.active || !isFullStreamMode() || previewState.streamEpoch !== epoch) return;

                if (firstInEpoch || !player.isStreaming() || (player.streamEpoch && player.streamEpoch() !== epoch)) {
                    player.enterStream(epoch, { keepCurrentPlaying: true });
                }

                player.addStreamChunk({
                    epoch,
                    startS: start,
                    endS: end,
                    processedBuf: entry.processedBuf,
                    removedBuf: entry.removedBuf,
                    clearFilters: firstInEpoch,
                });

                if (firstInEpoch) {
                    firstInEpoch = false;
                    previewState.renderedTilt = masterTilt.value;
                    previewState.renderedEq = eqPanel.getPayload();
                    const meta = entry.meta || {};
                    if (typeof meta.whole_lufs_processed === 'number' && typeof meta.whole_lufs_original === 'number') {
                        previewMatchDb = meta.whole_lufs_processed - meta.whole_lufs_original;
                    } else if (typeof meta.lufs_processed === 'number' && typeof meta.lufs_original === 'number') {
                        previewMatchDb = meta.lufs_processed - meta.lufs_original;
                    }
                    if (meta.loudness_health) renderLoudnessHealth(meta.loudness_health);
                    applyLoudnessMatch();
                    if (wantTrack) {
                        player.setTrack(wantTrack);
                        wantTrack = null;
                    }
                }

                const pct = computeBufferedPct(dur);
                if (player.isStreamWaiting && player.isStreamWaiting()) {
                    setPreviewStatus(`Live · Full song · catching up to playhead…`, 'busy');
                } else if (pct >= 99 || previewState.streamQueue.length === 0) {
                    setPreviewStatus('Live · Full song · ready', 'live', { toastKey: audioKey || fullKey });
                } else {
                    setPreviewStatus(`Live · Full song · ${pct}% buffered`, 'live', { toastKey: audioKey || fullKey });
                }
            }
        } finally {
            // Only clear shared runner state if THIS pump is still the active runner!
            // Prevents an aborted earlier style's finally-block from clobbering the new style.
            if (previewState.streamRunnerId === myRunner) {
                previewState.streamCtrl = null;
                previewState.streamRunning = false;
                if (previewState.streamQueue.length > 0 && previewState.active &&
                    isFullStreamMode() && previewState.streamEpoch === epoch) {
                    pumpStreamQueue(epoch, basePayload, fullKey, includeRemoved, firstInEpoch, explicitPriority, audioKey);
                } else if (player && player.clearStreamWaiting) {
                    player.clearStreamWaiting();
                }
            }
        }
    }

    // Install a loop render (fresh or cached) into the player and refresh the
    // match gains from the loudness in its metadata.
    function applyPreviewResult(entry, start, end, region, note, paramsKey = '') {
        // Toggled off mid-render: don't re-enter the loop (see the abort
        // note in applyPreviewToggle). Abort rejects the fetch, but a render
        // resolving during decode can still land here after Live went off.
        if (!previewState.active || isFullStreamMode()) return;
        player.setPreviewBuffers({
            processedBuf: entry.processedBuf,
            removedBuf: entry.removedBuf,
            startS: start,
            endS: end,
        });
        previewState.renderedTilt = masterTilt.value;
        previewState.renderedEq = eqPanel.getPayload();
        if (wantTrack) {
            player.setTrack(wantTrack);
            wantTrack = null;
        }
        const meta = entry.meta || {};
        if (typeof meta.whole_lufs_processed === 'number' && typeof meta.whole_lufs_original === 'number') {
            previewMatchDb = meta.whole_lufs_processed - meta.whole_lufs_original;
        } else if (typeof meta.lufs_processed === 'number' && typeof meta.lufs_original === 'number') {
            previewMatchDb = meta.lufs_processed - meta.lufs_original;
        } else {
            previewMatchDb = null;
        }
        if (meta.loudness_health) renderLoudnessHealth(meta.loudness_health);
        applyLoudnessMatch();
        setPreviewStatus(`Live · loop ${region} · ${note}`, 'live', { toastKey: paramsKey });
    }

    async function doPreviewRender() {
        if (!previewState.active) return;
        if (isFullStreamMode()) {
            await startFullSongStream();
            return;
        }
        stopStreamEngine();
        const sid = await ensurePreviewSession();
        if (!sid || !previewState.active || isFullStreamMode()) return;

        // If a render is already running, mark another as pending and return;
        // the in-flight render's finally-block will pick up the latest state.
        if (previewState.renderInflight) {
            previewState.renderPending = true;
            return;
        }

        const winSec = parseFloat(previewWindow.value) || 20;
        previewState.windowS = winSec;

        // Auto mode anchors on the artifact-hot region once Analyze has
        // produced a timeline; "Set from playhead" switches to manual.
        let regionNote = '';
        if (previewState.anchorMode === 'auto') {
            const hot = hottestAnchor(winSec, previewState.durationS);
            if (hot != null) {
                previewState.anchorS = hot;
                regionNote = ' (hottest region)';
            }
        }

        const {start, end} = clampWindow(
            previewState.anchorS, winSec, previewState.durationS);
        const region = `${fmtTime(start)}–${fmtTime(end)}${regionNote}`;

        const { payload: basePayload, paramsKey } = buildBasePreviewPayload(sid);
        const payload = { ...basePayload, start_s: start, end_s: end, include_removed: true };

        // Decoded-render cache: same window + same params = instant swap.
        const cacheKey = JSON.stringify(['loop', start, end, paramsKey]);
        const hit = previewCache.get(cacheKey);
        if (hit) {
            previewCache.delete(cacheKey);
            previewCache.set(cacheKey, hit);  // LRU refresh
            applyPreviewResult(hit, start, end, region, 'cached', paramsKey);
            return;
        }

        if (!(await ensurePrepared(payload))) return;

        const ctrl = new AbortController();
        previewState.renderInflight = ctrl;
        setPreviewStatus(`Rendering loop · ${region}…`, 'busy');

        try {
            const r = await renderPreview(payload, {signal: ctrl.signal});
            const processedBuf = await player.decodeAudio(r.processed);
            const removedBuf = (r.removed && r.removed.byteLength > 0)
                ? await player.decodeAudio(r.removed)
                : null;
            const entry = {processedBuf, removedBuf, meta: r.meta};
            previewCache.set(cacheKey, entry);
            while (previewCache.size > PREVIEW_CACHE_MAX) {
                previewCache.delete(previewCache.keys().next().value);
            }
            applyPreviewResult(
                entry, start, end, region,
                `rendered in ${r.meta.render_ms} ms`, paramsKey);
        } catch (e) {
            if (e.name !== 'AbortError') {
                setPreviewStatus(`Preview failed: ${e.message}`, 'error');
            }
        } finally {
            previewState.renderInflight = null;
            if (previewState.renderPending && previewState.active && !isFullStreamMode()) {
                previewState.renderPending = false;
                doPreviewRender();
            }
        }
    }

    // POST /api/prepare answers {ready: true}, or a job to follow. While
    // one runs, later previews wait for it; when it ends, the latest
    // settings render. True: go ahead with the preview now.
    async function ensurePrepared(payload, { reschedule = true } = {}) {
        if (previewState.prepareFailed) {
            // The last job failed: let the preview itself say why, rather
            // than start the same job again.
            previewState.prepareFailed = false;
            return true;
        }
        let r;
        try {
            const res = await fetch('/api/prepare', {
                method: 'POST',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify(payload),
            });
            r = res.ok ? await res.json() : {ready: true};
        } catch (_) {
            return true;
        }
        if (r.ready) return true;
        if (previewState.prepareJob === r.job_id && previewState.preparePromise) {
            await previewState.preparePromise;
            return !reschedule;
        }
        previewState.prepareJob = r.job_id;
        setPreviewStatus('Getting ready for this song…', 'busy');
        const jobPromise = new Promise((resolve) => {
            openSSE(`/api/progress/${r.job_id}`, {
                onMessage: (msg) => {
                    if (msg.detail && previewState.prepareJob === r.job_id) {
                        setPreviewStatus(`${msg.status} · ${msg.detail}`, 'busy');
                    }
                },
                onDone: (msg) => resolve(msg),
                onError: () => resolve({error: 'lost'}),
            });
        });
        previewState.preparePromise = jobPromise;
        const last = await jobPromise;
        if (previewState.prepareJob === r.job_id) {
            previewState.prepareJob = null;
            previewState.preparePromise = null;
        }
        if (last && last.error && !last.cancelled) previewState.prepareFailed = true;
        if (reschedule) {
            if (previewState.active) doPreviewRender();
            return false;
        }
        return true;
    }

    function schedulePreviewRender(delayMs = PREVIEW_DEBOUNCE_MS) {
        if (!previewState.active) {
            if (previewState.pausedForExport && currentFile && previewState.sessionId) {
                previewState.pausedForExport = false;
                wantTrack = 'processed';
                previewToggle.checked = true;
                applyPreviewToggle(true, { delayMs });
                return;
            }
            // An edit with Live off is the teachable moment — nudge once.
            maybePreviewNudge();
            return;
        }
        if (previewState.debounceTimer) {
            clearTimeout(previewState.debounceTimer);
        }
        previewState.debounceTimer = setTimeout(() => {
            previewState.debounceTimer = null;
            doPreviewRender();
        }, delayMs);
    }

    function capturePlayheadTime() {
        const t = Number(player.getTime());
        return Number.isFinite(t) ? t : 0;
    }

    function applyPreviewToggle(on, { delayMs = 0 } = {}) {
        previewState.active = !!on;
        syncPreviewControlsUI();

        if (on) {
            previewState.pausedForExport = false;
            markNudgeSeen();
            if (previewExplainer) previewExplainer.classList.remove('nudge');
            if (previewToggleRow) previewToggleRow.classList.remove('nudge-pulse');
            syncPreviewExplainer();
            previewState.anchorS = capturePlayheadTime();
            previewState.windowS = isFullStreamMode() ? 0 : (parseFloat(previewWindow.value) || 20);
            if (!currentFile) {
                setPreviewStatus('Drop a file first.');
                return;
            }
            applyLoudnessMatch();
            if (delayMs > 0) {
                schedulePreviewRender(delayMs);
            } else {
                doPreviewRender();
            }
        } else {
            stopStreamEngine();
            if (previewState.renderInflight) {
                try { previewState.renderInflight.abort(); } catch (_) {}
                previewState.renderInflight = null;
            }
            if (previewState.debounceTimer) {
                clearTimeout(previewState.debounceTimer);
                previewState.debounceTimer = null;
            }
            previewState.renderPending = false;
            wantTrack = null;
            player.exitStream();
            player.exitPreview();
            player.setSource('processed', null);
            player.setSource('removed', null);
            applyLoudnessMatch();  // back to full-run metrics
            setPreviewStatus(currentFile
                ? 'Live preview off — playhead plays Original.'
                : 'Drop a file to start.');
            syncPreviewExplainer();
        }
    }

    previewToggle.addEventListener('change', () => {
        previewState.pausedForExport = false;
        applyPreviewToggle(previewToggle.checked);
    });
    previewWindow.addEventListener('change', () => {
        syncPreviewControlsUI();
        if (isFullStreamMode()) {
            player.exitPreview();
            previewState.windowS = 0;
            if (previewState.active) startFullSongStream(capturePlayheadTime(), { forceRestart: true });
        } else {
            stopStreamEngine();
            player.exitStream();
            previewState.windowS = parseFloat(previewWindow.value) || 20;
            previewState.anchorS = capturePlayheadTime();
            if (previewState.active) doPreviewRender();
        }
    });
    previewHereBtn.addEventListener('click', () => {
        // Re-anchor the loop window at the shared playhead (manual
        // override of the auto hot-region anchoring).
        previewState.anchorMode = 'manual';
        previewState.anchorS = capturePlayheadTime();
        if (!previewState.active) {
            previewToggle.checked = true;
            applyPreviewToggle(true);
        } else {
            doPreviewRender();
        }
    });
    window.addEventListener('beforeunload', () => {
        if (previewState.sessionId) dropSession(previewState.sessionId);
    });

    // ── Clean & Master progress modal ─────────────────────────────────
    // ── The processing window: the chain, live ─────────────────────────
    // Shared with the Remix tab (progress-chain.js). This tab hands it the
    // Signal Chain's phases and which of them this run will use.
    // The stages this run will report (the others draw as skipped).
    function plannedPhases() {
        const st = window.shimmerChainState ? window.shimmerChainState() : null;
        const masterOn = masterEnabled.checked;
        const set = new Set(['load', 'export', 'report']);
        // shimmerChainState() sends the cuts as `trim` (null when none are
        // placed); reading `trim_armed`, which it never sent, drew the Trim
        // step as skipped even when the export cut the song.
        if (st && st.trim) set.add('edit');
        // The engine resamples, and reports the step, only when the format
        // sets a rate the song is not already at.
        const fmt = ((RULES && RULES.formats) || []).find((f) => f.key === outputFormat.value);
        const song = previewState.sampleRate;
        const rate = fmt && (fmt.sr || (fmt.max_sr && song > fmt.max_sr ? fmt.max_sr : song));
        if (rate && song && rate !== song) set.add('rate');
        const p = picker.payload();
        if (Object.values(p.fixes).some((v) => v > 0)
            || (lastRepair && lastRepair.notches.some((n) => n.on !== false))
            || (combCleanEnabled() && lastCombAnalysis && lastCombAnalysis.detected)) set.add('fixes');
        const eq = eqPanel.getPayload();
        if (eq && eq.enabled && (eq.bands || []).some((b) => b.enabled !== false)) set.add('eq');
        if (masterOn) { set.add('tone'); set.add('master'); }
        return set;
    }
    // The engine's stages, from /api/rules, in the progress window's shape.
    function chainPhases() {
        return stagePhases(RULES);
    }
    function buildAiPanelSpec() {
        const comb = (combCleanEnabled() && lastCombAnalysis && lastCombAnalysis.detected) ? lastCombAnalysis : null;
        const fixes = [];
        // When `comb` is present, the hero AI Fingerprint Shield card already
        // sits directly above #pm-fix-chips — keep the chip row focused on
        // the additional Stage-2 fixes so nothing repeats.
        const activeNotches = (lastRepair && Array.isArray(lastRepair.notches))
            ? lastRepair.notches.filter((n) => n.on !== false).length : 0;
        if (activeNotches > 0) {
            fixes.push({ label: 'Fixed tones', sub: `${activeNotches} notch${activeNotches === 1 ? '' : 'es'}` });
        }
        const p = picker.payload();
        const cardLabels = new Map(((RULES && RULES.cards) || []).map((c) => [c.key, c.label]));
        for (const [key, val] of Object.entries((p && p.fixes) || {})) {
            if (key === 'tones') continue;
            const amt = Number(val || 0);
            if (amt <= 0) continue;
            fixes.push({
                label: cardLabels.get(key) || key,
                sub: `${Math.round(amt * 100)}%`,
            });
        }
        return (comb || fixes.length) ? { comb, fixes } : null;
    }

    function openProcessModal({ onCancel = null } = {}) {
        // The title must say what this run actually does, and where it
        // sits in a two-pass plan.
        const job = masterEnabled.checked ? 'Cleaning & mastering' : 'Cleaning';
        const pass = !passPlan ? '' : passPlan.status === 'running1' ? ' · pass 1 of 2'
            : passPlan.status === 'running2' ? ' · pass 2 of 2' : '';
        const hasSid = !!(previewState && previewState.sessionId);
        processModal.open({
            title: job + pass,
            phases: chainPhases(),
            planned: plannedPhases(),
            stage: hasSid ? 'Starting engine…' : 'Sending track to engine…',
            detail: hasSid ? 'preparing audio pipeline' : 'uploading audio for full-resolution processing',
            onCancel,
            aiPanel: buildAiPanelSpec(),
        });
    }
    function closeProcessModal() { processModal.close(); }
    function failProcessModal(message, err = null) { processModal.fail(message, err); }
    // The Download step at the end of a run, in the processing window.
    // Browser location: a Download button, pressed for you when
    // "download automatically" is on. Folder location: the file is
    // already in the folder, so Show in folder leads and a copy can
    // still be downloaded. `mm` is the job's metrics; `savedInfo` its
    // export.saved block.
    function buildShieldReceipt(mm) {
        const cb = mm && mm.fixes && mm.fixes.comb ? mm.fixes.comb : null;
        const pre = lastCombAnalysis;
        const vMap = { none: 'Clean', faint: 'Faint', moderate: 'Moderate', strong: 'Strong' };
        const sigs = (pre && Array.isArray(pre.signals)) ? pre.signals : [];
        const tagsStripped = !(mm && mm.tags && mm.tags.keep_generator_tags);

        if (cb && cb.enabled) {
            const bScore = Number(cb.score ?? (pre && pre.score) ?? 0);
            const aScore = typeof cb.after_score === 'number' ? cb.after_score : null;
            const aLbl = vMap[cb.after_verdict] || 'Clean';
            const dropPct = (aScore != null && bScore > 0)
                ? Math.max(0, Math.min(100, Math.round(((bScore - aScore) / bScore) * 100)))
                : null;
            // Keep tone count mathematically consistent between headline and chips.
            const totalTones = Math.max(
                Number(cb.teeth_1_8k ?? cb.teeth ?? (pre && pre.teeth_1_8k) ?? 0),
                sigs.length,
            );
            const shownSigs = sigs.slice(0, 6);
            const sigChips = shownSigs.map((s) => `✓ ${s.label}`);
            const remaining = Math.max(0, totalTones - shownSigs.length);
            if (remaining > 0) sigChips.push(`+${remaining} more cleared`);

            const scoreParts = [];
            scoreParts.push(aScore != null
                ? `${bScore.toFixed(1)} → ${aLbl} (${aScore.toFixed(1)})`
                : `Leveled (was ${bScore.toFixed(1)})`);
            if (totalTones > 0) scoreParts.push(`${totalTones} hidden tone${totalTones === 1 ? '' : 's'} removed`);

            const detailParts = [];
            if (tagsStripped) detailParts.push('Generator metadata stripped');
            detailParts.push('Clean music untouched');
            return {
                state: 'verified',
                title: 'AI Fingerprint Shield · Verified Clean',
                badge: dropPct != null ? `✓ ${dropPct}% Cleared` : '✓ Verified Clean',
                scoreLine: scoreParts.join(' · '),
                detail: detailParts.join(' · '),
                chips: sigChips,
            };
        }
        if (pre && pre.detected && !combCleanEnabled()) {
            return {
                state: 'off',
                title: 'AI Fingerprint Shield was turned off',
                badge: 'SHIELD OFF',
                scoreLine: `AI Fingerprint (${Number(pre.score ?? 0).toFixed(1)}) left in output`,
                detail: 'Turn AI Fingerprint Shield ON in Zone 1 Cleanup to remove these tones.',
                chips: [],
            };
        }
        if (pre && !pre.detected) {
            return {
                state: 'verified',
                title: 'AI Fingerprint Shield · Clean Source',
                badge: '✓ Verified Clean',
                scoreLine: '0 hidden AI fingerprints found',
                detail: tagsStripped
                    ? 'Bit-exact bypass (0.00 dB change) · Generator metadata stripped'
                    : 'Bit-exact bypass (0.00 dB change)',
                chips: [],
            };
        }
        return null;
    }

    function buildMasterStats(mm) {
        const stats = [];
        const after = mm && mm.mastering && mm.mastering.after ? mm.mastering.after : null;
        const lufs = after && Number.isFinite(after.lufs_i) ? after.lufs_i
            : (mm && mm.loudness && Number.isFinite(mm.loudness.output_lufs_i) ? mm.loudness.output_lufs_i : null);
        const tp = after && Number.isFinite(after.true_peak_dbtp) ? after.true_peak_dbtp : null;
        if (lufs != null) stats.push({ label: `${lufs.toFixed(1)} LUFS` });
        if (tp != null) stats.push({ label: `${tp.toFixed(1)} dBTP` });
        const rel = mm && mm.release ? mm.release : null;
        if (rel && rel.status) {
            const st = String(rel.status).toLowerCase();
            if (st === 'ready' || st === 'ok' || st === 'pass') {
                stats.push({ label: '✓ Release Check: Ready', tone: 'ok' });
            } else {
                const items = Array.isArray(rel.checks)
                    ? rel.checks.filter((c) => c && c.status && c.status !== 'ok' && c.status !== 'pass').length
                    : 0;
                stats.push({
                    label: items > 0 ? `! Release Check: ${items} to review` : '! Release Check: Review',
                    tone: 'warn',
                });
            }
        }
        return stats;
    }

    function buildFileSubNode(metaLine, noteLine = '') {
        const wrap = document.createElement('div');
        const pill = document.createElement('span');
        pill.className = 'pm-dl-meta-line';
        pill.textContent = metaLine;
        wrap.appendChild(pill);
        if (noteLine) {
            const note = document.createElement('span');
            note.className = 'pm-dl-note';
            note.textContent = noteLine;
            wrap.appendChild(note);
        }
        return wrap;
    }

    function cleanTrackDisplayName(stem) {
        return String(stem || 'track')
            .replace(/(?:_(?:processed|trimmed|cleaned))(?:_[a-f0-9]{6,12})?$/i, '')
            .replace(/[_]+/g, ' ')
            .replace(/\s{2,}/g, ' ')
            .trim() || 'Mastered Track';
    }

    function buildReleaseShowcase(mm, { warn = false, fmt = 'WAV', stem = 'track' } = {}) {
        const ex = (mm && mm.export) || {};
        const writtenInfo = ex.tags && typeof ex.tags === 'object' ? ex.tags : null;
        const writtenTags = (writtenInfo && writtenInfo.tags && typeof writtenInfo.tags === 'object')
            ? writtenInfo.tags : null;
        const uiTags = tagsPayload();
        const pickTag = (key) => {
            const a = writtenTags && typeof writtenTags[key] === 'string' ? writtenTags[key].trim() : '';
            if (a) return a;
            if (!uiTags.enabled) return '';
            return typeof uiTags[key] === 'string' ? uiTags[key].trim() : '';
        };
        const titleTag = pickTag('title');
        const artistTag = pickTag('artist') || pickTag('album_artist');
        const albumTag = pickTag('album');
        const trackTag = pickTag('track');
        const yearTag = pickTag('year');
        const genreTag = pickTag('genre');
        const isrcTag = pickTag('isrc');
        const copyrightTag = pickTag('copyright');

        const countKeys = ['title', 'artist', 'album_artist', 'album', 'track', 'year', 'genre', 'isrc', 'copyright'];
        const tagCount = countKeys.reduce((acc, k) => acc + (pickTag(k) ? 1 : 0), 0);
        const tagsEnabledFlag = writtenInfo ? !!writtenInfo.written : !!uiTags.enabled;

        const dur = Number.isFinite(mm && mm.duration_s) ? mm.duration_s : sizeState.durationS;
        const specs = [];
        if (fmt) specs.push({ label: fmt });
        if (Number.isFinite(dur) && dur > 0) specs.push({ label: mmss(dur) });
        if (Number.isFinite(ex.size_bytes)) specs.push({ label: fmtBytes(ex.size_bytes) });
        if (ex.seed_archive_path) specs.push({ label: 'Seed JSON saved' });

        const mastered = !!(masterEnabled && masterEnabled.checked);
        return {
            mode: warn ? 'warn' : (mastered ? 'master' : 'clean'),
            seal: warn ? '⚠ REVIEW SIZE' : (mastered ? '✦ MASTERED' : '✦ CLEANED'),
            title: titleTag || cleanTrackDisplayName(stem),
            artist: artistTag,
            album: albumTag,
            track: trackTag,
            year: yearTag,
            genre: genreTag,
            isrc: isrcTag,
            copyright: copyrightTag,
            seed: ex.seed || '',
            specs,
            tagsEnabled: tagsEnabledFlag,
            tagCount,
            onEditTags: studioBoard && typeof studioBoard.openDrawer === 'function'
                ? () => studioBoard.openDrawer('tags')
                : null,
        };
    }

    function offerDownloadStep(mm, savedInfo, savedOk) {
        if (sweepChimeEnabled() && !(player && player.isPlaying()) && !(refDeck && refDeck.active)) {
            playShimmerChime();
        }
        const combAfter = mm && mm.fixes && mm.fixes.comb ? mm.fixes.comb : null;
        if (processModal.completeAiPanel) processModal.completeAiPanel({ combAfter });
        const shield = buildShieldReceipt(mm);
        const stats = buildMasterStats(mm);
        const doneModalTitle = masterEnabled.checked ? '✓ Master ready' : '✓ Track cleaned';
        const ex = (mm && mm.export) || {};
        const fmt = formatLabel(ex.format_key || ex.format || outputFormat.value || 'wav');
        const stem = (currentFile && currentFile.name.replace(/\.[^.]+$/, '')) || 'track';
        const name = ex.name || `${stem}.${String(ex.format || outputFormat.value || 'wav')}`;
        const release = buildReleaseShowcase(mm, { warn: false, fmt, stem });
        const prefs = downloadPrefs();
        // The size limit, judged on the file that was written.
        const fmtKey = ex.format_key || outputFormat.value || 'wav';
        const lim = prefs.size_limit;
        const j = (lim && lim.enabled && ex.sizes && Number.isFinite(ex.size_bytes))
            ? judge(ex.sizes, fmtKey, lim.mb, ex.size_bytes) : null;
        if (j && !j.fits) {
            // Over: the verdict first, then the formats that fit. A choice
            // switches the format and runs again; nothing downloads by itself.
            const pick = (key) => {
                processModal.close();
                pickFormat(key);
                setTimeout(() => { document.getElementById('process-btn')?.click(); }, 0);
            };
            const dur = Number.isFinite(mm && mm.duration_s) ? mm.duration_s : sizeState.durationS;
            const detail = j.fixes.length ? `${fmtMB(j.bytes)}, ${fmtMB(j.over)} over`
                : `${fmtMB(j.bytes)} · ${mmss(dur)} long`;
            processModal.offerDownload({
                modalTitle: 'Review file size',
                title: verdictTitle(j),
                warn: true,
                sub: savedOk
                    ? `Saved to ${folderLabel(savedInfo.folder)} · ${SIZE_NAMES[fmtKey] || fmt} · ${detail}`
                    : `${name} is ready · ${SIZE_NAMES[fmtKey] || fmt} · ${detail}`,
                release: buildReleaseShowcase(mm, { warn: true, fmt, stem }),
                shield,
                stats,
                extra: downloadBlock(j, pick, fmt),
                primary: savedOk ? { label: 'Show in folder', onClick: () => revealSaved(savedInfo.path) } : null,
                secondary: savedOk
                    ? { label: 'Download a copy', onClick: () => downloadLink.click() }
                    : { label: `Download ${fmt} anyway`, onClick: () => downloadLink.click() },
                closeLabel: 'Back to Studio',
            });
            return;
        }
        if (savedOk) {
            processModal.offerDownload({
                modalTitle: doneModalTitle,
                title: `Saved to ${folderLabel(savedInfo.folder)}`,
                subNode: buildFileSubNode(savedInfo.name || name, savedInfo.path || ''),
                release,
                shield,
                stats,
                primary: { label: 'Show in folder', onClick: () => revealSaved(savedInfo.path) },
                secondary: { label: 'Download a copy', onClick: () => downloadLink.click(), keepOpen: true },
                closeLabel: 'Done · Back to Studio',
            });
            return;
        }
        const failed = (savedInfo && savedInfo.enabled && savedInfo.error)
            ? `Could not save to ${savedInfo.folder}: ${savedInfo.error}. ` : '';
        const jobId = lastRun && lastRun.jobId ? lastRun.jobId : '';
        const saveToPickedFolder = async () => {
            if (!jobId) {
                downloadLink.click();
                return;
            }
            try {
                const picked = await browseFolder({
                    initialDir: (saveFolder && saveFolder.value.trim()) || recentSaveFolders[0] || undefined,
                    title: 'Save finished master to…',
                });
                if (!picked) return;
                const savedRes = await saveJobToFolder(jobId, picked);
                rememberSaveFolder(savedRes.folder || picked);
                syncZoneSaveSelect();
                pushSettings();
                if (lastRun) {
                    lastRun.savedPath = savedRes.path;
                    lastRun.savedFolder = savedRes.folder || picked;
                }
                processModal.offerDownload({
                    modalTitle: doneModalTitle,
                    title: `Saved to ${folderLabel(savedRes.folder || picked)}`,
                    subNode: buildFileSubNode(savedRes.name || name, savedRes.path || ''),
                    release,
                    shield,
                    stats,
                    primary: { label: 'Show in folder', onClick: () => revealSaved(savedRes.path) },
                    secondary: { label: 'Download a copy', onClick: () => downloadLink.click(), keepOpen: true },
                    closeLabel: 'Done · Back to Studio',
                });
            } catch (err) {
                reportError(err, { where: 'Save to Folder' });
            }
        };
        if (prefs.auto) {
            downloadLink.click();
            processModal.offerDownload({
                modalTitle: doneModalTitle,
                title: 'Saved to your Downloads folder',
                subNode: buildFileSubNode(name, `${failed}Didn't start? Click Save to folder… or Download`),
                release,
                shield,
                stats,
                primary: { label: 'Done · Back to Studio', onClick: () => {} },
                secondary: jobId
                    ? { label: 'Save to folder…', onClick: saveToPickedFolder, keepOpen: true }
                    : { label: `Download ${fmt} again`, onClick: () => downloadLink.click(), keepOpen: true },
                hideClose: true,
            });
            return;
        }
        processModal.offerDownload({
            modalTitle: doneModalTitle,
            title: 'Your file is ready',
            sub: `${name}${failed ? ' · ' + failed : ''}`,
            // Under the size limit: the size in green, as the mockup shows.
            subNode: (j && !failed)
                ? fitsSub(name, j)
                : buildFileSubNode(name, failed.trim()),
            release,
            shield,
            stats,
            primary: { label: `Download ${fmt}`, onClick: () => downloadLink.click() },
            secondary: jobId
                ? { label: 'Save to folder…', onClick: saveToPickedFolder, keepOpen: true }
                : (ex.seed ? { label: 'Save seed JSON', onClick: () => triggerSeedDownload(ex.seed), keepOpen: true } : null),
            closeLabel: 'Back to Studio',
        });
    }
    // The short name of an output-format key for chips and buttons.
    function formatLabel(v) {
        return v === 'wav16' ? 'WAV 16-bit' : v === 'flac16' ? 'FLAC 16-bit'
            : String(v || 'wav').toUpperCase();
    }
    function fmtBytes(n) {
        if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
        if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
        if (n >= 1e3) return `${(n / 1e3).toFixed(0)} kB`;
        return `${n} B`;
    }
    async function revealSaved(path) {
        try {
            await revealPath(path);
        } catch (e) {
            setMetrics(`Could not open the folder: ${e.message}`);
        }
    }
    function setProcessStage(key, label, detail) { processModal.stage(key, label, detail); }
    function updateProcessModal(frac) {
        // No stage events (an older server): say what the fraction means.
        processModal.progress(frac, (f) => (f < 0.85 ? 'Cleaning AI artifacts…'
            : (masterEnabled.checked ? 'Mastering & finalizing…' : 'Finalizing…')));
    }
    const processModalClose = $('process-modal-close');
    document.addEventListener('keydown', (e) => {
        // Not dismissable while running (no cancel support); Esc closes only
        // once the error Close button is offered. Between the passes the
        // countdown takes Esc itself and stops the hand-off.
        if (e.key === 'Escape' && processModal.isOpen() && processModalClose && !processModalClose.hidden) {
            closeProcessModal();
        }
    });

    // ── Process ───────────────────────────────────────────────────────
    // Never save an error message as a file. The result lives in the
    // server's memory; if the server restarted since the run, the link
    // answers with a JSON error and a plain <a download> would save that
    // JSON as the "WAV". Check first, then download for real.
    downloadLink.addEventListener('click', async (e) => {
        const href = downloadLink.getAttribute('href');
        if (!href) return;
        e.preventDefault();
        try {
            // Probe with a GET and drop the body: the route has no HEAD.
            const probe = await fetch(href);
            const ct = probe.headers.get('content-type') || '';
            if (!probe.ok || ct.startsWith('application/json')) {
                let msg = `Download failed (${probe.status}).`;
                try {
                    const body = await probe.json();
                    if (body && body.detail) msg = `Download failed: ${body.detail}.`;
                } catch (_) { /* no JSON body */ }
                if (/unknown job/i.test(msg)) {
                    msg += ' The server was restarted since this run, so the ' +
                           'result is gone. Run Clean & Master again.';
                }
                setMetrics(msg);
                return;
            }
            try { await probe.body?.cancel(); } catch (_) { /* already drained */ }
            const a = document.createElement('a');
            a.href = href;
            a.download = '';
            document.body.appendChild(a);
            a.click();
            a.remove();
        } catch (err) {
            setMetrics(`Download failed: ${err.message}`);
        }
    });

    processBtn.addEventListener('click', async () => {
        if (!currentFile) return;
        processBtn.classList.remove('is-next');   // the next step is taken
        // Analyze found a second pass and mastering is on: ask before we
        // master a file that still needs another cleaning pass. Three
        // real choices; Cancel means cancel.
        // Skip the master-once question on a file that is already pass 1's
        // output: this run is the last pass, and it should master.
        if (lastFollowUp && masterEnabled.checked && !priorPassPreset) {
            const label = lastFollowUp.label || labelOf(lastFollowUp.name);
            const choice = await askSecondPass(label);
            if (choice === 'cancel') return;
            if (choice === 'off') {
                masterEnabled.checked = false;
                masterEnabled.dispatchEvent(new Event('change'));
                preserveVol.checked = true;
                preserveVol.dispatchEvent(new Event('change'));
            }
        }
        // Pause any playing audio (Spectrogram solo, main player, Key 4 Reference, Trim audition)
        // before full-file processing starts, and turn live preview off so the
        // loop state doesn't fight the new sources.
        stopSpecSolo();
        if (refDeck && refDeck.active) refDeck.deactivate();
        if (trimPanel && trimPanel.stopAudition) trimPanel.stopAudition();
        if (player) player.pause();
        const wasLivePreview = previewState.active;
        if (previewState.active) {
            previewToggle.checked = false;
            applyPreviewToggle(false);
        }
        if (player) player.pause();
        processBtn.disabled = true;
        const ranWithMastering = masterEnabled.checked;
        processBtn.textContent = 'Processing…';
        progressEl.value = 0;

        let userCancelled = false;
        let activeJobId = null;
        let activeSSE = null;
        let rejectSSE = null;
        const submitCtrl = new AbortController();
        const makeCancelError = () => Object.assign(new Error('Cancelled'), { cancelled: true });

        openProcessModal({
            onCancel: () => {
                userCancelled = true;
                try { submitCtrl.abort(); } catch (_) {}
                if (activeJobId) cancelJob(activeJobId);
                if (activeSSE) {
                    try { activeSSE.close(); } catch (_) {}
                    activeSSE = null;
                }
                if (rejectSSE) {
                    const fn = rejectSSE;
                    rejectSSE = null;
                    fn(makeCancelError());
                }
            },
        });
        setMetrics('Preparing…');
        renderReleaseCard(null);

        try {
            const overrides = controls.getValues();
            const paramsBody = {
                preset: presetSelect.value,
                preset_strength: currentStrength(),
                overrides,
                mastering: masteringPayload(),
                eq: eqPanel.getPayload(),
                repair: repairPayload(),
                comb_clean: combCleanEnabled(),
                tags: tagsPayload(),
                tone_family: toneState.family,
                ...picker.payload(),
            };
            if (lastAnalysis) paramsBody.mastering_analysis = lastAnalysis;

            const wantTrim = trimSilence.checked;
            const edit = trimPanel ? trimPanel.getTrim() : null;
            // Save to folder skips pass 1 of a two-pass plan: that file is
            // a stepping stone, and only the final master belongs in the
            // folder. Pass 2, and any single-pass run, is saved.
            const isPassOneOfTwo = !!(lastFollowUp && !ranWithMastering && !priorPassPreset);
            const saveTo = isPassOneOfTwo ? '' : activeSaveFolder();
            const runSig = settingsSig();      // the settings this export uses
            const job = await submitProcess(
                currentFile,
                paramsBody,
                outputFormat.value,
                preserveVol.checked && !masterEnabled.checked,
                wantTrim,
                edit,
                saveTo,
                previewState.sessionId || '',
                { signal: submitCtrl.signal },
            );
            activeJobId = job.job_id;
            if (userCancelled) {
                cancelJob(activeJobId);
                throw makeCancelError();
            }

            await new Promise((resolve, reject) => {
                rejectSSE = reject;
                activeSSE = openSSE(`/api/progress/${job.job_id}`, {
                    onMessage: (msg) => {
                        if (userCancelled) return;
                        if (msg.stage) setProcessStage(msg.stage, msg.status, msg.detail);
                        if (typeof msg.fraction === 'number') {
                            progressEl.value = msg.fraction;
                            updateProcessModal(msg.fraction);
                        }
                        if (msg.cancelled) {
                            rejectSSE = null;
                            reject(makeCancelError());
                        } else if (msg.error) {
                            rejectSSE = null;
                            reject(new Error(msg.error));
                        }
                    },
                    onDone: (msg) => {
                        activeSSE = null;
                        rejectSSE = null;
                        if (msg.cancelled || userCancelled) reject(makeCancelError());
                        else if (msg.error) reject(new Error(msg.error));
                        else resolve();
                    },
                    onError: (e) => {
                        activeSSE = null;
                        rejectSSE = null;
                        reject(userCancelled ? makeCancelError() : e);
                    },
                });
            });
            if (userCancelled) throw makeCancelError();

            processModal.stage('report', 'Loading result into player',
                               'decoding cleaned audio for instant A/B playback…');
            await player.loadFromJob(job.job_id);
            player.setTrack('processed');
            previewState.pausedForExport = wasLivePreview;
            exportedSig = runSig;
            syncStale();

            downloadLink.href = resultUrl(
                job.job_id, wantTrim ? 'trimmed' : 'processed');
            setWizardStep(2);
            lastRun = { jobId: job.job_id, masteringOn: ranWithMastering, preset: presetSelect.value };
            if (syncNextStep) syncNextStep();

            const bannerChips = [];
            if (lastFollowUp && !ranWithMastering && !priorPassPreset) {
                bannerChips.push('pass 1 of 2 · cleaning only');
            } else if (priorPassPreset && ranWithMastering) {
                bannerChips.push('pass 2 of 2 · mastered');
            }
            const m = await fetchMetrics(job.job_id);
            if (m && m.metrics) {
                const mm = m.metrics;
                // Grouped readout: loudness first (what a release check
                // needs), then what the cleaning did, then the job facts.
                // Warnings get their own unlabeled row at the end.
                const loudness = [];
                const cleaning = [];
                const job = [];
                const warnings = [];
                const fmt = (v, digits = 2) =>
                    (v == null || Number.isNaN(v)) ? 'n/a' : v.toFixed(digits);
                const pctOf = (v) =>
                    (v == null || Number.isNaN(v)) ? 'n/a' : `${Math.round(v * 100)}%`;

                fullMatchDb = null;
                const mast = mm.mastering;
                if (mast && mast.enabled && mast.before && mast.after) {
                    loudness.push(
                        `LUFS ${mast.before.lufs_i?.toFixed(1)} → ${mast.after.lufs_i?.toFixed(1)} (target ${mast.target_lufs})`);
                    loudness.push(
                        `TP ${mast.before.true_peak_dbtp?.toFixed(1)} → ${mast.after.true_peak_dbtp?.toFixed(1)} dBTP`);
                    if (typeof mast.after.lra === 'number' && typeof mast.before.lra === 'number') {
                        loudness.push(`LRA ${mast.before.lra.toFixed(1)} → ${mast.after.lra.toFixed(1)} LU`);
                    }
                    if (mast.limiter && mast.limiter.max_gain_reduction_db != null) {
                        const gr = mast.limiter.max_gain_reduction_db;
                        loudness.push(gr > -0.05
                            ? 'Limiter: no gain reduction'
                            : `Limiter ${gr.toFixed(1)} dB max GR`);
                        // Warm tilt boosts the low end, which is what drives
                        // limiter pumping at loud targets — warn when the
                        // combination is actually working the limiter hard.
                        const warmTilt = mast.tilt === 'warm' || mast.tilt === 'warmer';
                        if (warmTilt && gr < -3) {
                            warnings.push(
                                '⚠ Warm tilt + loud target is pushing the limiter — ' +
                                'possible pumping. Try a lower loudness target.');
                        }
                    }
                    lastMasteringReport = mast;
                    if (mast.health) renderLoudnessHealth(mast.health);
                    fullMatchDb = -(mast.ab_match_gain_db || 0);
                    player.setTargetLufs(mast.target_lufs);
                    bannerChips.push(
                        `${mast.before.lufs_i?.toFixed(1)} → ${mast.after.lufs_i?.toFixed(1)} LUFS`);
                    bannerChips.push(
                        `TP ${mast.after.true_peak_dbtp?.toFixed(1)} dBTP`);
                }
                loudness.push(
                    `Peak ${mm.input.peak_dbfs.toFixed(1)} → ${mm.output.peak_dbfs.toFixed(1)} dBFS`,
                    `RMS ${mm.input.rms_dbfs.toFixed(1)} → ${mm.output.rms_dbfs.toFixed(1)} dBFS`);
                // Loudness match with mastering off: use the whole-file
                // LUFS pair the server now measures on every run.
                const loud = mm.loudness;
                if (fullMatchDb == null && loud &&
                    typeof loud.input_lufs_i === 'number' &&
                    typeof loud.output_lufs_i === 'number') {
                    fullMatchDb = loud.output_lufs_i - loud.input_lufs_i;
                }
                applyLoudnessMatch();
                // Release-check extras: peak-to-loudness ratio and stereo
                // correlation, in and out.
                if (loud && loud.input_plr_db != null && loud.output_plr_db != null) {
                    loudness.push(
                        `PLR ${loud.input_plr_db.toFixed(1)} → ${loud.output_plr_db.toFixed(1)} dB`);
                }
                if (loud && (loud.output_correlation != null || loud.input_correlation != null)) {
                    const fc = (v) => (v == null ? 'mono' : `${v >= 0 ? '+' : ''}${v.toFixed(2)}`);
                    loudness.push(
                        `Stereo correlation ${fc(loud.input_correlation)} → ${fc(loud.output_correlation)}`);
                }

                const diag = mm.diagnostic;
                if (diag && diag.before && diag.after) {
                    const b = diag.before;
                    const a = diag.after;
                    cleaning.push(
                        `5–8 kHz energy ${fmt(b.band_5_8k_rms_db, 1)} → ${fmt(a.band_5_8k_rms_db, 1)} dB`);
                    cleaning.push(
                        `Flicker depth ${pctOf(b.band_5_8k_am_depth)} → ${pctOf(a.band_5_8k_am_depth)}`);
                    if (Array.isArray(a.top_peaks) && a.top_peaks.length) {
                        const peaks = a.top_peaks
                            .slice(0, 3)
                            .map(pk => `${(pk.hz / 1000).toFixed(2)}k +${fmt(pk.excess_db, 1)}dB`)
                            .join(', ');
                        cleaning.push(`Narrow peaks left: ${peaks}`);
                    } else {
                        cleaning.push('Narrow peaks left: none');
                    }
                }
                if (mm.declick && mm.declick.enabled) {
                    cleaning.push(`Clicks fixed: ${mm.declick.clicks ?? 0}`);
                }
                if (mm.repair && mm.repair.enabled) {
                    const n = mm.repair.notches ?? 0;
                    cleaning.push(`Fixed tones notched: ${n}`);
                }
                if (mm.fixes && mm.fixes.comb && mm.fixes.comb.enabled) {
                    const cb = mm.fixes.comb;
                    const vMap = { none: 'Clean', faint: 'Faint', moderate: 'Moderate', strong: 'Strong' };
                    const bScore = Number(cb.score ?? 0);
                    const afterTxt = typeof cb.after_score === 'number'
                        ? ` → ${vMap[cb.after_verdict] || 'Clean'} (${cb.after_score.toFixed(1)})`
                        : '';
                    const dropPct = (typeof cb.after_score === 'number' && bScore > 0)
                        ? ` · −${Math.max(0, Math.min(100, Math.round(((bScore - cb.after_score) / bScore) * 100)))}%`
                        : '';
                    cleaning.push(`AI Fingerprint Shield: ${bScore.toFixed(1)}${afterTxt}${dropPct} (${cb.teeth_1_8k ?? cb.teeth} peaks)`);
                    bannerChips.unshift(`Shield: ${bScore.toFixed(1)}${afterTxt}${dropPct}`);
                } else if (lastCombAnalysis && !lastCombAnalysis.detected && combCleanEnabled()) {
                    bannerChips.unshift('Shield: Clean source ✓');
                }
                if (mm.cutoff_hz > 0) {
                    cleaning.push(`Top end stops at ${(mm.cutoff_hz / 1000).toFixed(1)} kHz`);
                }

                // State the applied cut on the result, not just in the panel:
                // the user should never wonder whether the trim went through.
                if (mm.edge_trim && mm.edge_trim.applied) {
                    const et = mm.edge_trim;
                    const parts = [];
                    if (et.cut_head_s > 0) parts.push(`${(et.cut_head_s * 1000).toFixed(0)} ms head`);
                    if (et.cut_tail_s > 0) parts.push(`${(et.cut_tail_s * 1000).toFixed(0)} ms tail`);
                    job.push(`Trimmed ${parts.join(' + ')}`);
                    bannerChips.push(`Trimmed ${parts.join(' + ')}`);
                }
                if (mm.fades && mm.fades.applied) {
                    const parts = [];
                    if (mm.fades.fade_in_s > 0) parts.push(`${mm.fades.fade_in_s} s fade in`);
                    if (mm.fades.fade_out_s > 0) parts.push(`${mm.fades.fade_out_s} s fade out`);
                    job.push(parts.join(' + '));
                    bannerChips.push(parts.join(' + '));
                }
                if (mm.trim && mm.trim.enabled) {
                    const cut = (mm.trim.cut_head_s || 0) + (mm.trim.cut_tail_s || 0);
                    job.push(cut > 0.05
                        ? `Export trims ${cut.toFixed(1)}s silence`
                        : 'Export trim: no silence found');
                }
                if (mm.eq && mm.eq.enabled) {
                    job.push(`EQ: ${mm.eq.bands} band${mm.eq.bands === 1 ? '' : 's'}`);
                }
                if (mm.export && mm.export.tags && mm.export.tags.written) {
                    const t = mm.export.tags.tags || {};
                    const who = [t.title, t.artist].filter(Boolean).join(' · ');
                    job.push(`Tags written${who ? ': ' + who : ''} (${mm.export.tags.form})`);
                }
                const chStr = mm.channels === 1 ? 'mono' : (mm.channels === 2 ? 'stereo' : `${mm.channels} ch`);
                job.push(`${fmtTime(mm.duration_s)} · ${(mm.sample_rate / 1000).toFixed(1)} kHz · ${chStr}`);
                // What the download actually is: format, bit depth, dither.
                if (mm.export && mm.export.format) {
                    const ex = mm.export;
                    const fmt = ex.format.toUpperCase();
                    let line = ex.bit_depth ? `${ex.bit_depth}-bit ${fmt}` : fmt;
                    if (ex.bitrate) line += ` ${ex.bitrate.replace('k', ' kbps')}`;
                    if (ex.bit_depth) {
                        line += ex.dither ? ' · TPDF dither'
                            : (ex.bit_depth >= 24 ? ' · no dither needed' : ' · no dither');
                    }
                    job.push(`Export ${line}`);
                }
                // Where the file went, when Save to folder was on.
                const sv = mm.export && mm.export.saved;
                if (sv && sv.enabled) {
                    if (sv.error) {
                        warnings.push(`Could not save to ${sv.folder}: ${sv.error}. Use Download instead.`);
                    } else {
                        job.push(`Saved to ${sv.folder}`);
                    }
                } else if (isPassOneOfTwo && activeSaveFolder()) {
                    job.push('Not saved to folder: pass 1 of 2 (the final master will be)');
                }

                setMetrics([
                    { label: 'Loudness', chips: loudness },
                    { label: 'Cleaning', chips: cleaning },
                    { label: 'Job', chips: job },
                    { label: '', chips: warnings },
                ]);
                report.show(mm.spectra);
                renderReleaseCard(mm.release);
                if (mm.release && mm.release.status) {
                    bannerChips.push(mm.release.status === 'pass' ? 'release check ✓'
                        : mm.release.status === 'fail' ? 'release check ✕' : 'release check ⚠');
                }
            }

            if (bannerChips.length === 0) bannerChips.push('Cleaned');
            bannerChips.push(formatLabel(outputFormat.value));
            const exportSeed = (m && m.metrics && m.metrics.export && m.metrics.export.seed) || job.seed || '';
            const seedArchived = !!(m && m.metrics && m.metrics.export && m.metrics.export.seed_archive_path);
            if (exportSeed) bannerChips.push(seedArchived ? `seed #${exportSeed} · JSON saved` : `seed #${exportSeed}`);
            const savedInfo = m && m.metrics && m.metrics.export && m.metrics.export.saved;
            const savedOk = !!(savedInfo && savedInfo.enabled && !savedInfo.error);
            if (lastRun) {
                lastRun.seed = exportSeed || '';
                lastRun.savedPath = savedOk ? (savedInfo.path || '') : '';
                lastRun.savedFolder = savedOk ? (savedInfo.folder || '') : '';
            }
            if (doneSaveSeedBtn) doneSaveSeedBtn.hidden = !exportSeed;
            if (savedOk) bannerChips.push(`saved to ${folderLabel(savedInfo.folder)}`);
            downloadLink.textContent =
                `Download ${formatLabel(outputFormat.value)}`;
            const doneTitle = doneBanner.querySelector('.done-title');
            if (doneTitle) doneTitle.textContent = savedOk ? '✓ Saved to your folder' : '✓ Ready to download';
            showDoneBanner(bannerChips);
            // Success: the packet leaves through Out. The final file gets
            // the Download step in the same window (Settings say whether
            // it downloads by itself, and where). Pass 1 of a two-pass
            // plan is a stepping stone: its window closes by itself, or
            // the plan cancels that and holds it (bridgeToPass2).
            if (isPassOneOfTwo) {
                processModal.closeSoon(900);
            } else {
                offerDownloadStep(m && m.metrics ? m.metrics : null, savedInfo, savedOk);
            }
            if (reviewQueue && !isPassOneOfTwo) {
                reviewQueue.markCurrentExported();
            }
            document.dispatchEvent(new CustomEvent('shimmer:run-complete', { detail: {
                ok: true, jobId: job.job_id, masteringOn: ranWithMastering,
                loudness: (m && m.metrics && m.metrics.loudness) || null,
            } }));
        } catch (e) {
            if (userCancelled || (e && (e.cancelled || e.name === 'AbortError'))) {
                closeProcessModal();
                setMetrics('Export cancelled.');
                if (wasLivePreview && currentFile) {
                    previewToggle.checked = true;
                    applyPreviewToggle(true);
                }
                document.dispatchEvent(new CustomEvent('shimmer:run-complete', {
                    detail: { ok: false, cancelled: true },
                }));
            } else {
                setMetrics(`Error: ${e.message}`);
                failProcessModal(e.message, e);  // keep modal open with a Close
                if (wasLivePreview && currentFile) {
                    previewState.pausedForExport = true;
                }
                document.dispatchEvent(new CustomEvent('shimmer:run-complete', { detail: { ok: false } }));
            }
        } finally {
            processBtn.disabled = false;
            processBtn.textContent = processLabel();
            progressEl.hidden = true;
        }
    });

}
