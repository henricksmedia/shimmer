// tag-editor.js — Lossless Tag & Rename Editor for finished Shimmer exports
// (WAV, FLAC, MP3, OGG, M4A). Updates native metadata chunks & filenames
// in-place without ever re-mastering or re-encoding a single audio sample.

import { browseFolder, scanFolderTags, updateFilesTags } from './api.js';

const STORAGE_LAST_DIR = 'shimmer.tagEditor.lastFolder';
const FIELDS = ['title', 'track', 'artist', 'album', 'year', 'genre', 'isrc'];

function sanitizeStem(raw) {
    return String(raw || '')
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/[. ]+$/, '')
        .slice(0, 140)
        .trim();
}

function normMatch(s) {
    return String(s || '')
        .toLowerCase()
        .replace(/_(?:processed|removed|trimmed)_[0-9a-f]{8}$/i, '')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

function trackPrefix(trackVal) {
    const m = /^(\d+)/.exec(String(trackVal || '').trim());
    if (!m) return '';
    return m[1].padStart(2, '0');
}

export function initTagEditor({
    getQueue = () => null,
    getDefaultFolder = () => '',
    onFilesUpdated = null,
} = {}) {
    const $ = (id) => document.getElementById(id);

    const backdrop = $('tag-editor-modal');
    const closeBtn = $('te-close');
    const folderInput = $('te-folder-input');
    const browseBtn = $('te-browse-btn');
    const loadBtn = $('te-load-btn');
    const queueFolderBtn = $('te-queue-folder-btn');
    const fillQueueBtn = $('te-fill-queue-btn');
    const cleanTitlesBtn = $('te-clean-titles-btn');
    const renameChk = $('te-rename-chk');
    const prefixChk = $('te-prefix-chk');
    const bulkArtist = $('te-bulk-artist');
    const bulkAlbum = $('te-bulk-album');
    const bulkYear = $('te-bulk-year');
    const bulkGenre = $('te-bulk-genre');
    const bulkApplyBtn = $('te-bulk-apply-btn');
    const msgEl = $('te-msg');
    const bodyEl = $('te-body');
    const footNote = $('te-foot-note');
    const saveBtn = $('te-save-btn');
    const cancelBtn = $('te-cancel-btn');

    let rows = [];
    let currentFolder = '';
    let highlightPath = '';
    let saving = false;

    function setMsg(text, isErr = false) {
        if (!msgEl) return;
        if (!text) {
            msgEl.hidden = true;
            msgEl.textContent = '';
            msgEl.classList.remove('is-err');
            return;
        }
        msgEl.textContent = text;
        msgEl.classList.toggle('is-err', !!isErr);
        msgEl.hidden = false;
    }

    function targetStemFor(row) {
        if (!renameChk || !renameChk.checked) return '';
        const title = sanitizeStem(row.draft.title);
        if (!title) return '';
        if (prefixChk && prefixChk.checked) {
            const pfx = trackPrefix(row.draft.track);
            if (pfx) return sanitizeStem(`${pfx} - ${title}`);
        }
        return title;
    }

    function isRowDirty(row) {
        for (const k of FIELDS) {
            if ((row.draft[k] || '').trim() !== (row.orig[k] || '').trim()) return true;
        }
        const want = targetStemFor(row);
        if (want && want !== row.stem) return true;
        return false;
    }

    function updateFootState() {
        const dirty = rows.filter(isRowDirty).length;
        if (saveBtn) {
            saveBtn.disabled = saving || dirty === 0;
            saveBtn.textContent = saving
                ? 'Saving…'
                : dirty > 0
                    ? `Save ${dirty} track${dirty === 1 ? '' : 's'}`
                    : 'No changes to save';
        }
        if (footNote) {
            footNote.textContent = rows.length
                ? `${rows.length} audio file${rows.length === 1 ? '' : 's'} · Lossless tag write (audio samples untouched)`
                : 'Pick any folder with finished WAV, FLAC, MP3, OGG, or M4A tracks.';
        }
    }

    function syncQueueButtons() {
        const q = typeof getQueue === 'function' ? getQueue() : null;
        const hasOutDir = !!(q && q.output_dir);
        if (queueFolderBtn) {
            queueFolderBtn.hidden = !hasOutDir;
            if (hasOutDir) queueFolderBtn.title = q.output_dir;
        }
        if (fillQueueBtn) {
            fillQueueBtn.hidden = !(q && Array.isArray(q.tracks) && q.tracks.length);
        }
    }

    function renderRows() {
        if (!bodyEl) return;
        syncQueueButtons();
        if (!rows.length) {
            bodyEl.innerHTML = `<div class="te-empty">${
                currentFolder
                    ? 'No taggable audio files (.wav, .flac, .mp3, .ogg, .m4a) found in this folder.'
                    : 'Choose a folder above (or click <b>Queue output folder</b>) to edit track titles &amp; tags without re-mastering.'
            }</div>`;
            updateFootState();
            return;
        }

        const table = document.createElement('table');
        table.className = 'te-table';
        table.innerHTML = `<thead><tr>
            <th>File</th>
            <th>Title</th>
            <th>Track #</th>
            <th>Artist</th>
            <th>Album</th>
            <th>Year</th>
            <th>Genre</th>
            <th>ISRC</th>
        </tr></thead>`;
        const tbody = document.createElement('tbody');

        let focusEl = null;

        rows.forEach((row, idx) => {
            const tr = document.createElement('tr');
            const isHi = highlightPath && row.path.toLowerCase() === highlightPath.toLowerCase();
            tr.className = 'te-row'
                + (isRowDirty(row) ? ' is-dirty' : '')
                + (isHi ? ' is-highlight' : '')
                + (row.justSaved ? ' is-saved' : '');

            const tdFile = document.createElement('td');
            const fname = document.createElement('div');
            fname.className = 'te-fname';
            fname.textContent = row.name;
            fname.title = row.path;
            tdFile.appendChild(fname);

            const prevEl = document.createElement('div');
            prevEl.className = 'te-rename-prev';
            const refreshPreview = () => {
                const want = targetStemFor(row);
                if (want && want !== row.stem) {
                    prevEl.textContent = `→ ${want}${row.ext}`;
                    prevEl.hidden = false;
                } else {
                    prevEl.textContent = '';
                    prevEl.hidden = true;
                }
                tr.classList.toggle('is-dirty', isRowDirty(row));
                if (isRowDirty(row)) {
                    row.justSaved = false;
                    tr.classList.remove('is-saved');
                }
                updateFootState();
            };
            refreshPreview();
            tdFile.appendChild(prevEl);
            if (row.error) {
                const err = document.createElement('div');
                err.className = 'te-row-err';
                err.textContent = row.error;
                tdFile.appendChild(err);
            }
            tr.appendChild(tdFile);

            const specs = [
                { key: 'title', cls: 'te-in te-title', ph: row.suggested_title || 'Song title' },
                { key: 'track', cls: 'te-in te-track', ph: String(idx + 1) },
                { key: 'artist', cls: 'te-in te-med', ph: 'Artist' },
                { key: 'album', cls: 'te-in te-med', ph: 'Album' },
                { key: 'year', cls: 'te-in te-year', ph: '2026' },
                { key: 'genre', cls: 'te-in te-med', ph: 'Genre' },
                { key: 'isrc', cls: 'te-in te-med', ph: 'optional' },
            ];
            specs.forEach((sp) => {
                const td = document.createElement('td');
                const inp = document.createElement('input');
                inp.type = 'text';
                inp.className = sp.cls;
                inp.value = row.draft[sp.key] || '';
                inp.placeholder = sp.ph;
                inp.autocomplete = 'off';
                inp.spellcheck = false;
                inp.addEventListener('input', () => {
                    row.draft[sp.key] = inp.value;
                    row.error = '';
                    refreshPreview();
                });
                td.appendChild(inp);
                tr.appendChild(td);
                if (isHi && sp.key === 'title') focusEl = inp;
            });

            tbody.appendChild(tr);
        });

        table.appendChild(tbody);
        bodyEl.innerHTML = '';
        bodyEl.appendChild(table);
        updateFootState();

        if (focusEl) {
            setTimeout(() => {
                try { focusEl.focus(); focusEl.select(); } catch (_) {}
            }, 40);
        }
    }

    async function loadFolder(folder, { highlight = '' } = {}) {
        const clean = String(folder || '').trim();
        if (!clean) {
            rows = [];
            currentFolder = '';
            highlightPath = '';
            renderRows();
            return;
        }
        setMsg('');
        if (folderInput) folderInput.value = clean;
        if (bodyEl) bodyEl.innerHTML = '<div class="te-empty">Reading native audio tags…</div>';
        try {
            const res = await scanFolderTags({ folder: clean });
            currentFolder = res.folder || clean;
            highlightPath = highlight || '';
            try { localStorage.setItem(STORAGE_LAST_DIR, currentFolder); } catch (_) {}
            rows = (res.files || []).map((f) => {
                const t = f.tags || {};
                const orig = {};
                const draft = {};
                for (const k of FIELDS) {
                    orig[k] = String(t[k] || '');
                    draft[k] = String(t[k] || '');
                }
                return {
                    path: f.path,
                    name: f.name,
                    stem: f.stem,
                    ext: f.ext,
                    suggested_title: f.suggested_title || '',
                    orig,
                    draft,
                    justSaved: false,
                    error: '',
                };
            });
            renderRows();
        } catch (e) {
            rows = [];
            renderRows();
            setMsg(e.message || 'Could not scan folder.', true);
        }
    }

    function fillFromQueue() {
        const q = typeof getQueue === 'function' ? getQueue() : null;
        if (!q || !Array.isArray(q.tracks) || !q.tracks.length || !rows.length) return;
        const total = q.tracks.length;
        let matched = 0;
        for (const row of rows) {
            const rNorm = normMatch(row.stem);
            const rTitle = normMatch(row.draft.title || row.suggested_title);
            let bestIdx = -1;
            let bestScore = 0;
            q.tracks.forEach((tr, i) => {
                const tTitle = normMatch(tr.title);
                const tSrc = normMatch(String(tr.source_path || '').split(/[\\/]/).pop().replace(/\.[^.]+$/, ''));
                let score = 0;
                if (tTitle && (rNorm === tTitle || rTitle === tTitle)) score = 100;
                else if (tSrc && rNorm && (rNorm === tSrc || rNorm.startsWith(tSrc) || tSrc.startsWith(rNorm))) score = 90;
                else if (tTitle && (rNorm.includes(tTitle) || tTitle.includes(rNorm))) score = 70;
                if (score > bestScore) {
                    bestScore = score;
                    bestIdx = i;
                }
            });
            if (bestIdx >= 0 && bestScore >= 70) {
                const tr = q.tracks[bestIdx];
                row.draft.title = tr.title;
                row.draft.track = `${bestIdx + 1}/${total}`;
                matched++;
            }
        }
        renderRows();
        setMsg(
            matched
                ? `Filled clean Title & Track # for ${matched} of ${rows.length} tracks from "${q.name}". Review and click Save.`
                : 'No filenames matched tracks in the active Review Queue.',
            matched === 0,
        );
    }

    function cleanTitlesFromFilenames() {
        if (!rows.length) return;
        let changed = 0;
        for (const row of rows) {
            if (row.suggested_title && row.draft.title !== row.suggested_title) {
                row.draft.title = row.suggested_title;
                changed++;
            }
        }
        renderRows();
        setMsg(changed
            ? `Cleaned ${changed} title${changed === 1 ? '' : 's'} from filenames. Review and click Save.`
            : 'All titles already match the clean filename suggestions.');
    }

    function applyBulkFields() {
        if (!rows.length) return;
        const vals = {
            artist: bulkArtist ? bulkArtist.value.trim() : '',
            album: bulkAlbum ? bulkAlbum.value.trim() : '',
            year: bulkYear ? bulkYear.value.trim() : '',
            genre: bulkGenre ? bulkGenre.value.trim() : '',
        };
        const keys = Object.keys(vals).filter((k) => vals[k]);
        if (!keys.length) {
            setMsg('Type at least one field (Artist, Album, Year, or Genre) to apply to all rows.', true);
            return;
        }
        for (const row of rows) {
            for (const k of keys) row.draft[k] = vals[k];
        }
        renderRows();
        setMsg(`Applied ${keys.join(', ')} to all ${rows.length} tracks. Click Save to write tags.`);
    }

    async function saveAll() {
        const dirtyRows = rows.filter(isRowDirty);
        if (!dirtyRows.length || saving) return;
        saving = true;
        setMsg('');
        updateFootState();

        const items = dirtyRows.map((row) => {
            const tags = {};
            for (const k of FIELDS) tags[k] = (row.draft[k] || '').trim();
            const want = targetStemFor(row);
            const item = { path: row.path, tags };
            if (want && want !== row.stem) item.rename_to = want;
            return item;
        });

        try {
            const res = await updateFilesTags(items);
            const resList = Array.isArray(res.results) ? res.results : [];
            let renamedCount = 0;
            let errCount = 0;
            dirtyRows.forEach((row, i) => {
                const r = resList[i];
                if (!r) return;
                if (r.ok) {
                    row.path = r.new_path || row.path;
                    row.name = r.name || row.name;
                    row.stem = r.stem || row.stem;
                    const t = r.tags || {};
                    for (const k of FIELDS) {
                        row.orig[k] = String(t[k] || '');
                        row.draft[k] = String(t[k] || '');
                    }
                    row.justSaved = true;
                    row.error = '';
                    if (r.renamed) renamedCount++;
                } else {
                    row.error = r.error || 'Could not update';
                    errCount++;
                }
            });
            saving = false;
            renderRows();
            if (errCount) {
                setMsg(`Updated ${res.updated || 0} of ${dirtyRows.length} tracks (${errCount} had errors — see red notes).`, true);
            } else {
                const renTxt = renamedCount ? ` · renamed ${renamedCount} file${renamedCount === 1 ? '' : 's'}` : '';
                setMsg(`✓ Updated tags on ${res.updated} track${res.updated === 1 ? '' : 's'}${renTxt} (audio untouched).`);
            }
            if (typeof onFilesUpdated === 'function') onFilesUpdated(resList);
        } catch (e) {
            saving = false;
            updateFootState();
            setMsg(e.message || 'Could not save tags.', true);
        }
    }

    function open({ folder = '', highlight = '' } = {}) {
        if (!backdrop) return;
        setMsg('');
        syncQueueButtons();
        backdrop.hidden = false;

        let target = String(folder || '').trim();
        if (!target) {
            const q = typeof getQueue === 'function' ? getQueue() : null;
            if (q && q.output_dir) target = q.output_dir;
        }
        if (!target && typeof getDefaultFolder === 'function') {
            target = String(getDefaultFolder() || '').trim();
        }
        if (!target) {
            try { target = localStorage.getItem(STORAGE_LAST_DIR) || ''; } catch (_) {}
        }
        if (target) {
            loadFolder(target, { highlight });
        } else {
            rows = [];
            currentFolder = '';
            highlightPath = '';
            renderRows();
        }
    }

    function close() {
        if (backdrop) backdrop.hidden = true;
    }

    // Wire events
    if (closeBtn) closeBtn.addEventListener('click', close);
    if (cancelBtn) cancelBtn.addEventListener('click', close);
    if (backdrop) {
        backdrop.addEventListener('click', (e) => {
            if (e.target === backdrop) close();
        });
    }
    if (browseBtn) {
        browseBtn.addEventListener('click', async () => {
            try {
                const start = (folderInput && folderInput.value.trim()) || currentFolder || '';
                const res = await browseFolder(start);
                if (res && res.folder) loadFolder(res.folder);
            } catch (e) {
                setMsg(e.message || 'Could not open folder picker.', true);
            }
        });
    }
    if (loadBtn) {
        loadBtn.addEventListener('click', () => {
            if (folderInput) loadFolder(folderInput.value.trim());
        });
    }
    if (folderInput) {
        folderInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                loadFolder(folderInput.value.trim());
            }
        });
    }
    if (queueFolderBtn) {
        queueFolderBtn.addEventListener('click', () => {
            const q = typeof getQueue === 'function' ? getQueue() : null;
            if (q && q.output_dir) loadFolder(q.output_dir);
        });
    }
    if (fillQueueBtn) fillQueueBtn.addEventListener('click', fillFromQueue);
    if (cleanTitlesBtn) cleanTitlesBtn.addEventListener('click', cleanTitlesFromFilenames);
    if (bulkApplyBtn) bulkApplyBtn.addEventListener('click', applyBulkFields);
    if (renameChk) renameChk.addEventListener('change', () => {
        if (prefixChk) prefixChk.disabled = !renameChk.checked;
        renderRows();
    });
    if (prefixChk) prefixChk.addEventListener('change', () => renderRows());
    if (saveBtn) saveBtn.addEventListener('click', saveAll);

    window.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && backdrop && !backdrop.hidden) close();
    });

    return { open, close, loadFolder };
}
