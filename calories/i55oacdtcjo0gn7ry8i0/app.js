import { PROVIDERS, estimateMeal, totals } from './estimator.js';
import { db } from './db.js';

/* ---------- helpers ---------- */
const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n) => Math.round(Number(n) || 0).toLocaleString('en-US');
const fmt1 = (n) => (Math.round((Number(n) || 0) * 10) / 10).toLocaleString('en-US');
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const pad = (n) => String(n).padStart(2, '0');
const dateKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const todayKey = () => dateKey(new Date());
const parseKey = (k) => { const [y, m, d] = k.split('-').map(Number); return new Date(y, m - 1, d); };
const addDays = (k, n) => { const d = parseKey(k); d.setDate(d.getDate() + n); return dateKey(d); };
const timeInput = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const timeLabel = (iso) => new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
function dayLabel(k, long = false) {
  const t = todayKey();
  if (k === t) return 'Today';
  if (k === addDays(t, -1)) return 'Yesterday';
  return parseKey(k).toLocaleDateString('en-US', long ? { weekday: 'long', month: 'short', day: 'numeric' } : { weekday: 'short', month: 'short', day: 'numeric' });
}
const MEALS = ['Breakfast', 'Lunch', 'Snack', 'Dinner'];
function mealFor(d) {
  const h = d.getHours() + d.getMinutes() / 60;
  if (h >= 4 && h < 11) return 'Breakfast';
  if (h >= 11 && h < 15) return 'Lunch';
  if (h >= 17 && h < 22) return 'Dinner';
  return 'Snack';
}
const ICON = {
  photo: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z"/><circle cx="12" cy="13.5" r="3.5"/></svg>',
  text: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h4L19 9l-4-4L4 16v4z"/></svg>',
  up: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M6 11l6-6 6 6"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
};

/* ---------- settings ---------- */
const SETTINGS_KEY = 'calories.settings';
const DEFAULTS = { provider: 'claude', model: 'claude-opus-5-5', apiKeys: { claude: '', openai: '' }, kcalTarget: 2200, proteinTarget: 160, targetsConfirmed: false };
function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    return { ...DEFAULTS, ...s, apiKeys: { ...DEFAULTS.apiKeys, ...(s.apiKeys || {}) } };
  } catch { return { ...DEFAULTS }; }
}
function saveSettings() { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); }
const settings = loadSettings();
const apiKey = () => settings.apiKeys[settings.provider] || '';

/* ---------- state ---------- */
const state = { view: 'today', day: todayKey(), drafts: [], sheet: null, typeTab: 'describe' };
let sheetOpen = false;

/* ---------- entries ---------- */
function entryTotals(e) { return totals(e.items, e.multiplier || 1); }
function sumEntries(list) {
  const t = { kcal: 0, protein_g: 0, carbs_g: 0, fat_g: 0 };
  for (const e of list) { const x = entryTotals(e); for (const k in t) t[k] += x[k]; }
  return t;
}
let persistAsked = false;
async function saveEntry(entry) {
  await db.put(entry);
  if (!persistAsked && navigator.storage && navigator.storage.persist) { persistAsked = true; navigator.storage.persist().catch(() => {}); }
}

/* ---------- images ---------- */
async function loadBitmap(file) {
  try { return await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch { /* fall through */ }
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.src = url;
  try { await img.decode(); return img; } finally { setTimeout(() => URL.revokeObjectURL(url), 2000); }
}
function draw(src, maxSide, quality, square = false) {
  const w = src.width, h = src.height;
  const c = document.createElement('canvas');
  if (square) {
    const side = Math.min(w, h);
    c.width = c.height = maxSide;
    c.getContext('2d').drawImage(src, (w - side) / 2, (h - side) / 2, side, side, 0, 0, maxSide, maxSide);
  } else {
    const s = Math.min(1, maxSide / Math.max(w, h));
    c.width = Math.round(w * s); c.height = Math.round(h * s);
    c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
  }
  return c.toDataURL('image/jpeg', quality);
}
async function prepImage(file) {
  const bmp = await loadBitmap(file);
  const full = draw(bmp, 1280, 0.82);
  return { image: { mediaType: 'image/jpeg', base64: full.split(',')[1] }, preview: draw(bmp, 480, 0.8), thumb: draw(bmp, 128, 0.72, true) };
}

// Read DateTimeOriginal from a JPEG so photos shared later are logged at the time they were taken.
async function exifDate(file) {
  try {
    const v = new DataView(await file.slice(0, 256 * 1024).arrayBuffer());
    if (v.getUint16(0) !== 0xFFD8) return null;
    let off = 2;
    while (off + 10 < v.byteLength) {
      const marker = v.getUint16(off), len = v.getUint16(off + 2);
      if ((marker & 0xFF00) !== 0xFF00) return null;
      if (marker === 0xFFE1 && v.getUint32(off + 4) === 0x45786966) return tiffDate(v, off + 10);
      off += 2 + len;
    }
  } catch { /* not a parsable JPEG */ }
  return null;
}
function tiffDate(v, tiff) {
  const le = v.getUint16(tiff) === 0x4949;
  const u16 = (o) => v.getUint16(tiff + o, le), u32 = (o) => v.getUint32(tiff + o, le);
  const find = (ifd, tag) => { const n = u16(ifd); for (let i = 0; i < n; i++) { const e = ifd + 2 + i * 12; if (u16(e) === tag) return e; } return null; };
  const ifd0 = u32(4);
  let entry = null;
  const exifPtr = find(ifd0, 0x8769);
  if (exifPtr !== null) entry = find(u32(exifPtr + 8), 0x9003);
  if (entry === null) entry = find(ifd0, 0x0132);
  if (entry === null) return null;
  const valOff = u32(entry + 8);
  let s = '';
  for (let i = 0; i < 19; i++) s += String.fromCharCode(v.getUint8(tiff + valOff + i));
  const m = s.match(/^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})$/);
  if (!m) return null;
  const d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  return isNaN(d) ? null : d;
}
async function captureTime(file) {
  const now = Date.now();
  const ok = (t) => t && t <= now + 5 * 60e3 && t >= now - 30 * 864e5;
  const ex = await exifDate(file);
  if (ex && ok(ex.getTime())) return ex;
  if (ok(file.lastModified)) return new Date(file.lastModified);
  return new Date();
}

/* ---------- drafts (estimates waiting for review) ---------- */
function defaultWhen() {
  // Logging onto a past day: default to midday so the meal lands on that day.
  if (state.day === todayKey()) return new Date();
  const d = parseKey(state.day); d.setHours(12, 30, 0, 0); return d;
}
function newDraft(extra) {
  const when = extra.when || defaultWhen();
  return { id: uid(), status: 'preparing', note: '', when, meal: mealFor(when), multiplier: 1, items: [], title: '', ...extra };
}

let running = 0;
const queue = [];
function enqueue(d) { queue.push(d); pump(); }
function pump() {
  while (running < 2 && queue.length) {
    const d = queue.shift();
    running++;
    analyze(d).finally(() => { running--; pump(); });
  }
}

async function analyze(d) {
  d.status = 'analyzing'; d.error = '';
  renderDraft(d);
  try {
    if (d.file && !d.image) {
      try { Object.assign(d, await prepImage(d.file)); } catch { throw new Error('Could not read this image. Try a JPEG or a screenshot of it.'); }
      renderDraft(d);
    }
    const est = await estimateMeal({ provider: settings.provider, apiKey: apiKey(), model: settings.model, image: d.image, note: d.note });
    Object.assign(d, { title: est.title, items: est.items, assumptions: est.assumptions, confidence: est.confidence, model: settings.model, multiplier: 1 });
    d.status = est.is_food ? 'ready' : 'notfood';
  } catch (e) {
    d.status = 'error';
    d.error = (e && e.message) || String(e);
  }
  renderDraft(d);
  renderReviewHead();
}

async function addFiles(files, note = '') {
  const list = [...files].filter((f) => f && f.type && f.type.startsWith('image/'));
  if (!list.length) return;
  for (const file of list) {
    const when = await captureTime(file);
    const d = newDraft({ source: 'photo', file, note, when });
    state.drafts.push(d);
  }
  openReview();
  for (const d of state.drafts) if (d.status === 'preparing') { d.status = 'queued'; enqueue(d); }
}

function addTextDraft(text) {
  const d = newDraft({ source: 'text', note: text.trim() });
  state.drafts.push(d);
  openReview();
  d.status = 'queued';
  enqueue(d);
}

function draftFromEntry(e) {
  const when = new Date(e.ts);
  return {
    id: uid(), editing: e, source: e.source, status: 'ready', when, meal: e.meal, title: e.title,
    items: e.items.map((it) => ({ ...it })), multiplier: e.multiplier || 1, thumb: e.thumb, preview: e.thumb,
    note: e.note || '', assumptions: e.assumptions || '', confidence: e.confidence, model: e.model,
  };
}

function entryFromDraft(d) {
  const now = new Date().toISOString();
  const items = d.items.filter((it) => (it.name || '').trim() || it.kcal || it.protein_g);
  const e = {
    id: d.editing ? d.editing.id : uid(),
    ts: d.when.toISOString(),
    date: dateKey(d.when),
    meal: d.meal,
    title: (d.title || '').trim() || (items[0] && items[0].name) || 'Meal',
    items,
    multiplier: d.multiplier || 1,
    thumb: d.thumb || null,
    source: d.source || 'manual',
    note: d.note || '',
    assumptions: d.assumptions || '',
    confidence: d.confidence || null,
    model: d.model || null,
    created: d.editing ? d.editing.created : now,
    updated: now,
  };
  const t = entryTotals(e);
  Object.assign(e, { kcal: t.kcal, protein_g: t.protein_g });
  return e;
}

async function saveDraft(d) {
  const e = entryFromDraft(d);
  await saveEntry(e);
  state.drafts = state.drafts.filter((x) => x !== d);
  return e;
}

/* ---------- sheet ---------- */
function openSheet(title, mode) {
  state.sheet = mode;
  $('#sheetTitle').textContent = title;
  $('#sheet').classList.remove('hidden');
  $('#scrim').classList.remove('hidden');
  if (!sheetOpen) history.pushState({ sheet: true }, '');
  sheetOpen = true;
}
function hideSheet() {
  sheetOpen = false;
  sheetClosing = false;
  state.sheet = null;
  $('#sheet').classList.add('hidden');
  $('#scrim').classList.add('hidden');
  $('#sheetBody').innerHTML = '';
  render();
}
// The sheet owns one history entry so the Android back button closes it; pop it exactly once.
let sheetClosing = false;
function closeSheet() { if (sheetOpen && !sheetClosing) { sheetClosing = true; history.back(); } }
window.addEventListener('popstate', () => { if (sheetOpen) hideSheet(); });

function openReview() {
  if (state.sheet !== 'review') openSheet('Review', 'review');
  const body = $('#sheetBody');
  body.innerHTML = '<div id="reviewHead"></div><div id="drafts"></div>';
  const box = $('#drafts');
  for (const d of state.drafts) {
    const el = document.createElement('div');
    el.className = 'draft';
    el.dataset.id = d.id;
    box.appendChild(el);
    renderDraft(d);
  }
  renderReviewHead();
}

function renderReviewHead() {
  const head = $('#reviewHead');
  if (!head) return;
  const n = state.drafts.length;
  const ready = state.drafts.filter((d) => d.status === 'ready').length;
  $('#sheetTitle').textContent = state.drafts.some((d) => d.editing) ? 'Edit entry' : (n > 1 ? `Review ${n} meals` : 'Review');
  head.innerHTML = ready > 1
    ? `<div class="btn-row" style="margin:0 0 12px"><button class="btn primary grow" data-act="save-all">Save all ${ready}</button></div>`
    : '';
}

const MULTS = [[0.5, '½'], [0.75, '¾'], [1, '1×'], [1.25, '1¼'], [1.5, '1½'], [2, '2×']];

function renderDraft(d) {
  const el = document.querySelector(`.draft[data-id="${d.id}"]`);
  if (!el) return;
  const busy = d.status === 'queued' || d.status === 'analyzing' || d.status === 'preparing';
  const pic = d.preview ? `<img class="photo" src="${d.preview}" alt="">` : (d.source === 'photo' ? '<div class="thumb" style="width:96px;height:96px"><div class="spinner"></div></div>' : '');
  const dayInput = `<input type="date" data-f="date" value="${dateKey(d.when)}" aria-label="Date">`;
  const when = `<div class="when">
      <select data-f="meal" aria-label="Meal">${MEALS.map((m) => `<option${m === d.meal ? ' selected' : ''}>${m}</option>`).join('')}</select>
      <input type="time" data-f="time" value="${timeInput(d.when)}" aria-label="Time">${dayInput}</div>`;

  let top;
  if (busy) {
    top = `<div class="status"><div class="spinner"></div>${d.status === 'analyzing' ? 'Estimating...' : 'Waiting...'}</div>
      ${d.source === 'text' ? `<div class="assume">${esc(d.note)}</div>` : ''}`;
  } else if (d.status === 'error') {
    top = `<div class="err">${esc(d.error)}</div>`;
  } else if (d.status === 'notfood') {
    top = '<div class="status">This does not look like food, so nothing was logged.</div>';
  } else {
    top = `<input class="title-in" data-f="title" value="${esc(d.title)}" placeholder="Meal name" aria-label="Meal name">`;
  }

  let detail = '';
  if (d.status === 'ready') {
    detail = `
      <div class="totals" data-slot="totals"></div>
      <div class="mult" role="group" aria-label="Portion size">${MULTS.map(([m, l]) => `<button data-act="mult" data-m="${m}" aria-pressed="${m === d.multiplier}">${l}</button>`).join('')}</div>
      <table class="items">
        <thead><tr><th>Item</th><th class="n">kcal</th><th class="n">Protein g</th><th></th></tr></thead>
        <tbody>${d.items.map((it, i) => `
          <tr data-i="${i}">
            <td><input class="name" data-f="name" value="${esc(it.name)}" placeholder="Item" aria-label="Item name">${it.portion ? `<span class="por">${esc(it.portion)}${it.grams ? `, ${fmt(it.grams)} g` : ''}</span>` : ''}</td>
            <td class="n"><input type="number" inputmode="numeric" data-f="kcal" value="${Math.round(it.kcal)}" aria-label="Calories"></td>
            <td class="n"><input type="number" inputmode="decimal" step="0.1" data-f="protein_g" value="${it.protein_g}" aria-label="Protein grams"></td>
            <td><button class="x" data-act="del-item" aria-label="Remove item">&times;</button></td>
          </tr>`).join('')}
        </tbody>
      </table>
      <button class="link" data-act="add-item" style="margin-top:8px;font-size:14px">+ Add item</button>
      ${d.assumptions ? `<div class="assume">${esc(d.assumptions)}</div>` : ''}`;
  }

  const canReestimate = !busy && (d.image || d.file || d.source === 'text');
  const noteRow = canReestimate ? `
    <div class="note-row">
      <input data-f="note" value="${esc(d.note)}" placeholder="${d.source === 'text' ? 'What you ate' : 'Add a detail: ate half, cooked in butter...'}" aria-label="Note">
      <button class="btn" data-act="reestimate">${d.status === 'error' ? 'Retry' : 'Re-estimate'}</button>
    </div>` : '';

  let buttons;
  if (d.status === 'ready') {
    buttons = `<button class="btn ${d.editing ? 'danger' : ''}" data-act="discard">${d.editing ? 'Delete' : 'Discard'}</button>
      <button class="btn primary grow" data-act="save">${d.editing ? 'Save changes' : 'Save'}</button>`;
  } else if (d.status === 'notfood') {
    buttons = '<button class="btn" data-act="discard">Discard</button><button class="btn grow" data-act="log-anyway">It is food, estimate it</button>';
  } else if (d.status === 'error') {
    buttons = '<button class="btn" data-act="discard">Discard</button><button class="btn grow" data-act="manual">Enter numbers myself</button>';
  } else {
    buttons = '<button class="btn" data-act="discard">Cancel</button>';
  }

  el.innerHTML = `
    <div class="draft-top">${pic}<div class="info">${top}${busy ? '' : when}</div></div>
    ${detail}${noteRow}
    <div class="btn-row">${buttons}</div>`;
  if (d.status === 'ready') renderDraftTotals(d, el);
}

function renderDraftTotals(d, el) {
  const slot = el.querySelector('[data-slot="totals"]');
  if (!slot) return;
  const t = totals(d.items, d.multiplier);
  const conf = d.confidence ? `<span class="conf">${esc(d.confidence)} confidence</span>` : '';
  slot.innerHTML = `<span class="k num">${fmt(t.kcal)} kcal</span><span class="p num">${fmt1(t.protein_g)} g protein</span>
    <span class="cf num">${fmt(t.carbs_g)} g carbs, ${fmt(t.fat_g)} g fat</span>${conf}`;
}

function draftFor(target) {
  const card = target.closest('.draft');
  return card ? state.drafts.find((d) => d.id === card.dataset.id) : null;
}

async function afterSave(saved) {
  if (!state.drafts.length) closeSheet();
  else renderReviewHead();
  const dates = [...new Set(saved.map((e) => e.date))];
  if (dates.length === 1 && dates[0] !== state.day) {
    state.day = dates[0];
  }
  render();
  const t = saved.reduce((a, e) => a + e.kcal, 0);
  toast(saved.length > 1 ? `Saved ${saved.length} meals, ${fmt(t)} kcal` : `Saved ${saved[0].title}, ${fmt(t)} kcal`);
}

$('#sheetBody').addEventListener('click', async (ev) => {
  const btn = ev.target.closest('[data-act]');
  if (!btn) return;
  const act = btn.dataset.act;
  if (act === 'save-all') {
    const ready = state.drafts.filter((d) => d.status === 'ready');
    const saved = [];
    for (const d of ready) saved.push(await saveDraft(d));
    for (const d of ready) document.querySelector(`.draft[data-id="${d.id}"]`)?.remove();
    afterSave(saved);
    return;
  }
  if (state.sheet === 'repeat' || state.sheet === 'type') return; // handled by their own listeners
  const d = draftFor(btn);
  if (!d) return;
  const card = btn.closest('.draft');
  if (act === 'mult') {
    d.multiplier = Number(btn.dataset.m);
    card.querySelectorAll('[data-act="mult"]').forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.m) === d.multiplier)));
    renderDraftTotals(d, card);
  } else if (act === 'del-item') {
    d.items.splice(Number(btn.closest('tr').dataset.i), 1);
    renderDraft(d);
  } else if (act === 'add-item') {
    d.items.push({ name: '', portion: '', grams: 0, kcal: 0, protein_g: 0, carbs_g: 0, fat_g: 0 });
    renderDraft(d);
    card.querySelector('tbody tr:last-child input.name')?.focus();
  } else if (act === 'reestimate') {
    d.status = 'queued'; renderDraft(d); enqueue(d);
  } else if (act === 'log-anyway') {
    d.note = [d.note, 'This is food I ate; estimate it.'].filter(Boolean).join(' ');
    d.status = 'queued'; renderDraft(d); enqueue(d);
  } else if (act === 'manual') {
    d.status = 'ready';
    if (!d.items.length) d.items = [{ name: d.source === 'text' ? d.note : '', portion: '', grams: 0, kcal: 0, protein_g: 0, carbs_g: 0, fat_g: 0 }];
    d.title = d.title || (d.source === 'text' ? d.note : '');
    renderDraft(d);
  } else if (act === 'discard') {
    if (d.editing) {
      if (!confirm(`Delete "${d.editing.title}"?`)) return;
      const gone = d.editing;
      await db.remove(gone.id);
      state.drafts = state.drafts.filter((x) => x !== d);
      closeSheet();
      toast(`Deleted ${gone.title}`, async () => { await db.put(gone); render(); });
      return;
    }
    const qi = queue.indexOf(d);
    if (qi >= 0) queue.splice(qi, 1);
    state.drafts = state.drafts.filter((x) => x !== d);
    card.remove();
    if (!state.drafts.length) closeSheet(); else renderReviewHead();
  } else if (act === 'save') {
    const e = await saveDraft(d);
    card.remove();
    afterSave([e]);
  }
});

$('#sheetBody').addEventListener('input', (ev) => {
  const f = ev.target.dataset.f;
  if (!f || state.sheet !== 'review') return;
  const d = draftFor(ev.target);
  if (!d) return;
  const card = ev.target.closest('.draft');
  const row = ev.target.closest('tr[data-i]');
  if (row) {
    const it = d.items[Number(row.dataset.i)];
    if (f === 'name') it.name = ev.target.value;
    else {
      const old = Number(it[f]) || 0;
      const val = Math.max(0, Number(ev.target.value) || 0);
      // Editing calories rescales carbs and fat with it so the macro line stays plausible.
      if (f === 'kcal' && old > 0) { const r = val / old; it.carbs_g = Math.round(it.carbs_g * r * 10) / 10; it.fat_g = Math.round(it.fat_g * r * 10) / 10; }
      it[f] = val;
    }
    renderDraftTotals(d, card);
  } else if (f === 'title') d.title = ev.target.value;
  else if (f === 'note') d.note = ev.target.value;
});

$('#sheetBody').addEventListener('change', (ev) => {
  const f = ev.target.dataset.f;
  if (!f || state.sheet !== 'review') return;
  const d = draftFor(ev.target);
  if (!d) return;
  if (f === 'meal') d.meal = ev.target.value;
  if (f === 'time' && ev.target.value) {
    const [h, m] = ev.target.value.split(':').map(Number);
    const w = new Date(d.when); w.setHours(h, m, 0, 0); d.when = w;
  }
  if (f === 'date' && ev.target.value) {
    const nd = parseKey(ev.target.value);
    nd.setHours(d.when.getHours(), d.when.getMinutes(), 0, 0);
    d.when = nd;
  }
});

/* ---------- type sheet ---------- */
function openType(prefill = '') {
  openSheet('Log a meal', 'type');
  const when = defaultWhen();
  const body = $('#sheetBody');
  body.innerHTML = `
    <div class="seg" role="group">
      <button data-tab="describe" aria-pressed="${state.typeTab === 'describe'}">Describe it</button>
      <button data-tab="numbers" aria-pressed="${state.typeTab === 'numbers'}">Enter numbers</button>
    </div>
    <div data-pane="describe" class="${state.typeTab === 'describe' ? '' : 'hidden'}">
      <textarea class="big" id="describeText" placeholder="2 scrambled eggs, 2 slices sourdough with butter, large latte with whole milk">${esc(prefill)}</textarea>
      <div class="help" style="margin-top:8px">Amounts, brands and how it was cooked all sharpen the estimate.</div>
      <div class="btn-row"><button class="btn primary grow" id="describeGo">Estimate</button></div>
    </div>
    <div data-pane="numbers" class="${state.typeTab === 'numbers' ? '' : 'hidden'}">
      <label class="field"><span>What was it</span><input id="nTitle" placeholder="Protein bar"></label>
      <div class="grid2">
        <label class="field"><span>Calories</span><input id="nKcal" type="number" inputmode="numeric" placeholder="210"></label>
        <label class="field"><span>Protein g</span><input id="nProtein" type="number" inputmode="decimal" step="0.1" placeholder="20"></label>
        <label class="field"><span>Carbs g (optional)</span><input id="nCarbs" type="number" inputmode="decimal" step="0.1"></label>
        <label class="field"><span>Fat g (optional)</span><input id="nFat" type="number" inputmode="decimal" step="0.1"></label>
        <label class="field"><span>Meal</span><select id="nMeal">${MEALS.map((m) => `<option${m === mealFor(when) ? ' selected' : ''}>${m}</option>`).join('')}</select></label>
        <label class="field"><span>Time</span><input id="nTime" type="time" value="${timeInput(when)}"></label>
      </div>
      <div class="btn-row"><button class="btn primary grow" id="numbersGo">Save</button></div>
    </div>`;
  body.querySelectorAll('[data-tab]').forEach((b) => b.addEventListener('click', () => {
    state.typeTab = b.dataset.tab;
    body.querySelectorAll('[data-tab]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    body.querySelectorAll('[data-pane]').forEach((p) => p.classList.toggle('hidden', p.dataset.pane !== state.typeTab));
  }));
  $('#describeGo').addEventListener('click', () => {
    const text = $('#describeText').value.trim();
    if (!text) { $('#describeText').focus(); return; }
    addTextDraft(text);
  });
  $('#numbersGo').addEventListener('click', async () => {
    const title = $('#nTitle').value.trim();
    const kcal = Math.max(0, Number($('#nKcal').value) || 0);
    if (!title && !kcal) { $('#nTitle').focus(); return; }
    const [h, m] = ($('#nTime').value || timeInput(when)).split(':').map(Number);
    const w = new Date(when); w.setHours(h, m, 0, 0);
    const d = newDraft({ source: 'manual', when: w, meal: $('#nMeal').value, title: title || 'Food', status: 'ready',
      items: [{ name: title || 'Food', portion: '', grams: 0, kcal, protein_g: Math.max(0, Number($('#nProtein').value) || 0), carbs_g: Math.max(0, Number($('#nCarbs').value) || 0), fat_g: Math.max(0, Number($('#nFat').value) || 0) }] });
    const e = entryFromDraft(d);
    await saveEntry(e);
    closeSheet();
    afterSave([e]);
  });
  setTimeout(() => (state.typeTab === 'describe' ? $('#describeText') : $('#nTitle'))?.focus(), 50);
}

/* ---------- repeat sheet ---------- */
async function openRepeat() {
  openSheet('Log again', 'repeat');
  const recent = await db.range(addDays(todayKey(), -90), todayKey());
  const groups = new Map();
  for (const e of recent) {
    const k = e.title.trim().toLowerCase();
    const g = groups.get(k) || { count: 0, latest: e };
    g.count++;
    if (e.ts > g.latest.ts) g.latest = e;
    groups.set(k, g);
  }
  const list = [...groups.values()].sort((a, b) => b.count - a.count || b.latest.ts.localeCompare(a.latest.ts)).slice(0, 40);
  const body = $('#sheetBody');
  if (!list.length) {
    body.innerHTML = '<div class="empty"><p>Nothing to repeat yet.</p><p>Meals you log show up here for one-tap re-logging.</p></div>';
    return;
  }
  body.innerHTML = `
    <label class="field"><input id="repeatSearch" placeholder="Search your meals" aria-label="Search your meals"></label>
    <div id="repeatList">${list.map((g, i) => {
      const e = g.latest, t = entryTotals(e);
      const pic = e.thumb ? `<img class="thumb" src="${e.thumb}" alt="">` : `<div class="thumb">${ICON.text}</div>`;
      return `<button class="repeat-item" data-i="${i}" data-q="${esc(e.title.toLowerCase())}">${pic}
        <div class="mid"><div class="title">${esc(e.title)}</div><div class="meta">${g.count > 1 ? `${g.count} times, last ` : ''}${dayLabel(e.date)}</div></div>
        <div class="kc" style="text-align:right"><b class="num">${fmt(t.kcal)}</b><div class="meta num">${fmt1(t.protein_g)} g P</div></div></button>`;
    }).join('')}</div>`;
  $('#repeatSearch').addEventListener('input', (ev) => {
    const q = ev.target.value.trim().toLowerCase();
    body.querySelectorAll('.repeat-item').forEach((b) => b.classList.toggle('hidden', q && !b.dataset.q.includes(q)));
  });
  $('#repeatList').addEventListener('click', async (ev) => {
    const b = ev.target.closest('.repeat-item');
    if (!b) return;
    const src = list[Number(b.dataset.i)].latest;
    const when = defaultWhen();
    const d = newDraft({ ...draftFromEntry(src), editing: null, source: 'repeat', when, meal: mealFor(when), status: 'ready' });
    const e = entryFromDraft(d);
    await saveEntry(e);
    closeSheet();
    if (e.date !== state.day) state.day = e.date;
    render();
    toast(`Logged ${e.title}, ${fmt(e.kcal)} kcal`, async () => { await db.remove(e.id); render(); });
  });
}

/* ---------- toast ---------- */
let toastTimer = null;
function toast(msg, undo) {
  document.querySelector('.toast')?.remove();
  clearTimeout(toastTimer);
  const t = document.createElement('div');
  t.className = 'toast';
  t.setAttribute('role', 'status');
  t.innerHTML = `<span>${esc(msg)}</span>${undo ? '<button>Undo</button>' : ''}`;
  if (undo) t.querySelector('button').addEventListener('click', () => { t.remove(); undo(); });
  document.body.appendChild(t);
  toastTimer = setTimeout(() => t.remove(), 5000);
}

/* ---------- views ---------- */
async function streakDays() {
  const today = todayKey();
  const list = await db.range(addDays(today, -60), today);
  const days = new Set(list.map((e) => e.date));
  let k = days.has(today) ? today : addDays(today, -1);
  let n = 0;
  while (days.has(k) && n < 61) { n++; k = addDays(k, -1); }
  return n;
}

function meterHTML(cls, eaten, target) {
  const pct = target > 0 ? Math.min(100, (eaten / target) * 100) : 0;
  return `<div class="meter ${cls}" role="progressbar" aria-valuemin="0" aria-valuemax="${Math.round(target)}" aria-valuenow="${Math.round(eaten)}"><span style="width:${pct}%"></span></div>`;
}

async function renderToday() {
  const main = $('#main');
  const entries = (await db.byDate(state.day)).sort((a, b) => a.ts.localeCompare(b.ts));
  const t = sumEntries(entries);
  const kT = settings.kcalTarget, pT = settings.proteinTarget;
  const left = kT - t.kcal;
  const over = left < 0;
  const streak = await streakDays();
  const pending = state.drafts.length;

  let html = '';
  if (pending) html += `<button class="banner" style="width:100%;text-align:left" id="pendingBanner"><b>${pending} estimate${pending > 1 ? 's' : ''} waiting for review.</b> Tap to finish.</button>`;
  if (!settings.targetsConfirmed) {
    html += `<div class="card"><div class="eyebrow">First, your daily targets</div>
      <div class="grid2" style="margin-top:10px">
        <label class="field"><span>Calories</span><input id="ftKcal" type="number" inputmode="numeric" value="${kT}"></label>
        <label class="field"><span>Protein g</span><input id="ftProtein" type="number" inputmode="numeric" value="${pT}"></label>
      </div>
      <div class="help">You can change these any time in Settings.</div>
      <div class="btn-row"><button class="btn primary grow" id="ftSave">Set targets</button></div></div>`;
  }
  if (!apiKey()) {
    html += '<div class="banner">Photo and description estimates need an API key. <a class="link" href="#" id="toSettings">Add one in Settings</a>. Entering numbers works without it.</div>';
  }

  const pLeft = pT - t.protein_g;
  html += `<div class="card">
    <div class="row-split"><div class="eyebrow">Calories</div>${streak > 1 ? `<div class="streak">${streak >= 61 ? '60+' : streak} day streak</div>` : ''}</div>
    <div class="hero"><span class="big num">${fmt(Math.abs(left))}</span><span class="unit">${over ? `<span class="over-tag">${ICON.up}over</span>` : 'left'}</span></div>
    <div class="sub num">${fmt(t.kcal)} eaten of ${fmt(kT)} kcal</div>
    ${meterHTML(over ? 'over' : 'kcal', t.kcal, kT)}
    <div class="p-line">
      <div class="row-split"><span class="label">Protein</span><span class="sub num">${fmt(t.protein_g)} of ${fmt(pT)} g${pLeft > 0 ? `, ${fmt(pLeft)} to go` : ''}</span></div>
      ${meterHTML('protein', t.protein_g, pT)}
      ${pLeft <= 0 && pT > 0 ? `<div class="sub" style="color:var(--protein);display:flex;align-items:center;gap:4px"><span style="width:16px;height:16px;display:inline-block">${ICON.check}</span>Protein goal met</div>` : ''}
    </div>
    <div class="macros num"><span><b>${fmt(t.carbs_g)}</b> g carbs</span><span><b>${fmt(t.fat_g)}</b> g fat</span><span><b>${entries.length}</b> ${entries.length === 1 ? 'entry' : 'entries'}</span></div>
  </div>`;

  if (!entries.length) {
    html += `<div class="empty"><p>Nothing logged ${state.day === todayKey() ? 'yet today' : 'this day'}.</p><p>Snap your next meal before the first bite.</p></div>`;
  } else {
    const groups = new Map();
    for (const e of entries) { if (!groups.has(e.meal)) groups.set(e.meal, []); groups.get(e.meal).push(e); }
    for (const [meal, list] of groups) {
      const gt = sumEntries(list);
      html += `<div class="meal-head"><h2>${esc(meal)}</h2><span class="num">${fmt(gt.kcal)} kcal, ${fmt(gt.protein_g)} g protein</span></div>`;
      for (const e of list) {
        const et = entryTotals(e);
        const pic = e.thumb ? `<img class="thumb" src="${e.thumb}" alt="">` : `<div class="thumb">${e.source === 'photo' ? ICON.photo : ICON.text}</div>`;
        html += `<button class="entry" data-id="${esc(e.id)}">${pic}
          <div class="mid"><div class="title">${esc(e.title)}</div><div class="meta">${timeLabel(e.ts)}${e.multiplier && e.multiplier !== 1 ? `, ${e.multiplier}× portion` : ''}</div></div>
          <div class="kc"><b class="num">${fmt(et.kcal)}</b><span class="num">${fmt1(et.protein_g)} g P</span></div></button>`;
      }
    }
  }
  main.innerHTML = html;

  $('#pendingBanner')?.addEventListener('click', openReview);
  $('#toSettings')?.addEventListener('click', (ev) => { ev.preventDefault(); setView('settings'); });
  $('#ftSave')?.addEventListener('click', () => {
    settings.kcalTarget = Math.max(0, Number($('#ftKcal').value) || DEFAULTS.kcalTarget);
    settings.proteinTarget = Math.max(0, Number($('#ftProtein').value) || DEFAULTS.proteinTarget);
    settings.targetsConfirmed = true;
    saveSettings();
    render();
  });
  main.querySelectorAll('.entry').forEach((b) => b.addEventListener('click', () => {
    const e = entries.find((x) => x.id === b.dataset.id);
    if (!e) return;
    state.drafts = state.drafts.filter((d) => !d.editing);
    state.drafts.unshift(draftFromEntry(e));
    openReview();
  }));
}

function niceMax(v) {
  const mag = 10 ** Math.floor(Math.log10(Math.max(v, 1)));
  for (const m of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * mag >= v) return m * mag;
  return 10 * mag;
}

function barChart(days, values, target, cls, unit) {
  const W = 340, H = 160, L = 36, R = 6, T = 10, B = 22;
  const top = niceMax(Math.max(target * 1.1, ...values));
  const y = (v) => T + (H - T - B) * (1 - v / top);
  const bw = (W - L - R) / days.length;
  const base = y(0);
  let s = '';
  for (const tv of [0, top / 2, top]) {
    s += `<line class="grid" x1="${L}" x2="${W - R}" y1="${y(tv)}" y2="${y(tv)}"/><text class="axis" x="${L - 6}" y="${y(tv) + 3}" text-anchor="end">${fmt(tv)}</text>`;
  }
  days.forEach((k, i) => {
    const v = values[i];
    const x = L + i * bw + 2, w = Math.max(2, bw - 4);
    if (v > 0) {
      const yt = y(v), r = Math.min(4, base - yt, w / 2);
      s += `<path class="bar ${cls}" data-i="${i}" d="M${x},${base}V${yt + r}Q${x},${yt} ${x + r},${yt}H${x + w - r}Q${x + w},${yt} ${x + w},${yt + r}V${base}Z"/>`;
    }
    if (i % 2 === (days.length - 1) % 2) {
      s += `<text class="axis" x="${x + w / 2}" y="${H - 6}" text-anchor="middle">${i === days.length - 1 ? 'Today' : parseKey(k).getDate()}</text>`;
    }
    s += `<rect class="hit" data-i="${i}" x="${L + i * bw}" y="${T}" width="${bw}" height="${H - T - B}"/>`;
  });
  if (target > 0) {
    s += `<line class="target" x1="${L}" x2="${W - R}" y1="${y(target)}" y2="${y(target)}"/><text class="tlabel" x="${W - R}" y="${y(target) - 4}" text-anchor="end">target ${fmt(target)}</text>`;
  }
  const logged = values.filter((v) => v > 0).length;
  return `<svg class="chart ${cls}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(`${unit} per day for the last ${days.length} days, ${logged} days logged, target ${fmt(target)}`)}">${s}</svg>`;
}

async function renderTrends() {
  const main = $('#main');
  const today = todayKey();
  const days = Array.from({ length: 14 }, (_, i) => addDays(today, i - 13));
  const list = await db.range(days[0], today);
  const byDay = new Map(days.map((k) => [k, { kcal: 0, protein_g: 0, n: 0 }]));
  for (const e of list) { const d = byDay.get(e.date); if (!d) continue; const t = entryTotals(e); d.kcal += t.kcal; d.protein_g += t.protein_g; d.n++; }
  const kc = days.map((k) => byDay.get(k).kcal), pr = days.map((k) => byDay.get(k).protein_g);
  const last7 = days.slice(7).filter((k) => byDay.get(k).n > 0);
  const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
  const avgK = avg(last7.map((k) => byDay.get(k).kcal)), avgP = avg(last7.map((k) => byDay.get(k).protein_g));
  const logged = days.filter((k) => byDay.get(k).n > 0).length;
  const streak = await streakDays();

  main.innerHTML = `
    <div class="stats">
      <div class="stat"><div class="v num">${last7.length ? fmt(avgK) : '-'}</div><div class="l">avg kcal, last 7 logged days</div></div>
      <div class="stat"><div class="v num">${last7.length ? fmt(avgP) : '-'}</div><div class="l">avg g protein, last 7 logged days</div></div>
      <div class="stat"><div class="v num">${logged} of 14</div><div class="l">days logged</div></div>
      <div class="stat"><div class="v num">${streak >= 61 ? '60+' : streak}</div><div class="l">day streak</div></div>
    </div>
    <div class="card">
      <div class="chart-head"><h3>Calories</h3><span class="chart-read" id="readK">Tap a bar</span></div>
      ${barChart(days, kc, settings.kcalTarget, 'kcal', 'Calories')}
    </div>
    <div class="card">
      <div class="chart-head"><h3>Protein</h3><span class="chart-read" id="readP">Tap a bar</span></div>
      ${barChart(days, pr, settings.proteinTarget, 'protein', 'Protein grams')}
    </div>
    <div class="card">
      <table class="days">
        <thead><tr><th>Day</th><th class="n">kcal</th><th class="n">vs target</th><th class="n">Protein g</th></tr></thead>
        <tbody>${days.slice().reverse().map((k) => {
          const d = byDay.get(k);
          const diff = d.kcal - settings.kcalTarget;
          return `<tr class="click" data-day="${k}"><td>${dayLabel(k)}</td><td class="n num">${d.n ? fmt(d.kcal) : '-'}</td>
            <td class="n num">${d.n ? (diff > 0 ? '+' : '') + fmt(diff) : ''}</td><td class="n num">${d.n ? fmt(d.protein_g) : '-'}</td></tr>`;
        }).join('')}</tbody>
      </table>
    </div>`;

  const wire = (svgSel, readSel, values, unit) => {
    const svg = main.querySelector(svgSel);
    svg.addEventListener('click', (ev) => {
      const hit = ev.target.closest('[data-i]');
      if (!hit) return;
      const i = Number(hit.dataset.i);
      svg.classList.add('has-sel');
      svg.querySelectorAll('.bar').forEach((b) => b.classList.toggle('sel', Number(b.dataset.i) === i));
      $(readSel).textContent = `${dayLabel(days[i])}: ${values[i] > 0 ? `${fmt(values[i])} ${unit}` : 'nothing logged'}`;
    });
  };
  wire('svg.chart.kcal', '#readK', kc, 'kcal');
  wire('svg.chart.protein', '#readP', pr, 'g');
  main.querySelectorAll('tr[data-day]').forEach((tr) => tr.addEventListener('click', () => { state.day = tr.dataset.day; setView('today'); }));
}

async function renderSettings() {
  const main = $('#main');
  const p = PROVIDERS[settings.provider];
  const count = (await db.all()).length;
  let persisted = false;
  try { persisted = navigator.storage && navigator.storage.persisted ? await navigator.storage.persisted() : false; } catch { /* unsupported */ }
  main.innerHTML = `
    <div class="set-h">Daily targets</div>
    <div class="card"><div class="grid2">
      <label class="field"><span>Calories</span><input id="sKcal" type="number" inputmode="numeric" value="${settings.kcalTarget}"></label>
      <label class="field"><span>Protein g</span><input id="sProtein" type="number" inputmode="numeric" value="${settings.proteinTarget}"></label>
    </div></div>

    <div class="set-h">Estimates</div>
    <div class="card">
      <label class="field"><span>Provider</span><select id="sProvider">${Object.entries(PROVIDERS).map(([id, x]) => `<option value="${id}"${id === settings.provider ? ' selected' : ''}>${esc(x.label)}</option>`).join('')}</select></label>
      <label class="field"><span>Model</span><select id="sModel">${p.models.map((m) => `<option value="${m.id}"${m.id === settings.model ? ' selected' : ''}>${esc(m.label)}</option>`).join('')}</select></label>
      <label class="field"><span>API key</span>
        <div class="key-row"><input id="sKey" type="password" autocomplete="off" spellcheck="false" placeholder="${esc(p.keyHint)}" value="${esc(apiKey())}"><button class="btn" id="sShow">Show</button></div></label>
      <div class="help">The key stays in this browser on this phone and goes only to ${esc(p.label)}. Get one at <a class="link" href="${p.keyUrl}" target="_blank" rel="noopener">${esc(new URL(p.keyUrl).host)}</a>; a separate key with a monthly spend limit is the safe setup.</div>
      <div class="btn-row"><button class="btn grow" id="sTest">Test with "1 medium banana"</button></div>
      <div class="help" id="sTestOut" style="margin-top:8px"></div>
    </div>

    <div class="set-h">Your data</div>
    <div class="card">
      <div class="help">${fmt(count)} entries stored on this device only. Storage is ${persisted ? '<b>protected</b> from automatic cleanup' : 'not yet marked persistent; it will be after your first save on an installed app'}. Export a backup now and then.</div>
      <div class="btn-row"><button class="btn grow" id="sExport">Export backup</button><button class="btn grow" id="sImport">Import backup</button></div>
      <div class="btn-row"><button class="btn danger" id="sWipe">Delete all entries</button></div>
    </div>

    <div class="set-h">Make it one tap</div>
    <div class="card help">
      <ol>
        <li>In Chrome on your phone, open the menu and choose <b>Add to Home screen</b> (or <b>Install app</b>).</li>
        <li>Open Calories from the home screen. The Photo button goes straight to the camera.</li>
        <li>Already took the pictures? In Google Photos, select the meal photos, tap <b>Share</b>, pick <b>Calories</b>. Each one is estimated and logged at the time the photo was taken.</li>
      </ol>
    </div>
    <div class="help" style="text-align:center;margin:18px 0 8px">Estimates from photos run low on average, mostly from hidden oil and portion size. Use the portion buttons and notes freely.</div>`;

  const num = (id, key) => $(id).addEventListener('change', (ev) => { settings[key] = Math.max(0, Number(ev.target.value) || 0); settings.targetsConfirmed = true; saveSettings(); });
  num('#sKcal', 'kcalTarget');
  num('#sProtein', 'proteinTarget');
  $('#sProvider').addEventListener('change', (ev) => {
    settings.provider = ev.target.value;
    settings.model = PROVIDERS[settings.provider].models[0].id;
    saveSettings();
    renderSettings();
  });
  $('#sModel').addEventListener('change', (ev) => { settings.model = ev.target.value; saveSettings(); });
  $('#sKey').addEventListener('change', (ev) => { settings.apiKeys[settings.provider] = ev.target.value.trim(); saveSettings(); });
  $('#sShow').addEventListener('click', () => { const k = $('#sKey'); const show = k.type === 'password'; k.type = show ? 'text' : 'password'; $('#sShow').textContent = show ? 'Hide' : 'Show'; });
  $('#sTest').addEventListener('click', async () => {
    settings.apiKeys[settings.provider] = $('#sKey').value.trim();
    saveSettings();
    const out = $('#sTestOut');
    out.innerHTML = '<span class="status"><span class="spinner"></span>Asking the model...</span>';
    const started = performance.now();
    try {
      const est = await estimateMeal({ provider: settings.provider, apiKey: apiKey(), model: settings.model, image: null, note: '1 medium banana' });
      const t = totals(est.items);
      out.textContent = `Works. 1 medium banana is about ${fmt(t.kcal)} kcal and ${fmt1(t.protein_g)} g protein (${((performance.now() - started) / 1000).toFixed(1)} s).`;
    } catch (e) {
      out.innerHTML = `<span class="err">${esc(e.message || e)}</span>`;
    }
  });
  $('#sExport').addEventListener('click', async () => {
    const entries = await db.all();
    const blob = new Blob([JSON.stringify({ app: 'calories', version: 1, exported: new Date().toISOString(),
      targets: { kcal: settings.kcalTarget, protein_g: settings.proteinTarget }, entries }, null, 1)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `calories-backup-${todayKey()}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  });
  $('#sImport').addEventListener('click', () => $('#importInput').click());
  $('#sWipe').addEventListener('click', async () => {
    if (!confirm('Delete every entry on this device? Export a backup first if you might want them.')) return;
    await db.clear();
    toast('All entries deleted');
    renderSettings();
  });
}

$('#importInput').addEventListener('change', async (ev) => {
  const f = ev.target.files[0];
  ev.target.value = '';
  if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    const entries = (data.entries || []).filter((e) => e && e.id && e.ts && e.date && Array.isArray(e.items));
    if (!entries.length) throw new Error('No entries found in that file.');
    await db.putMany(entries);
    toast(`Imported ${entries.length} entries`);
    render();
  } catch (e) {
    toast(`Import failed: ${e.message || e}`);
  }
});

/* ---------- shell ---------- */
function setView(v) {
  state.view = v;
  document.querySelectorAll('nav.tabs button').forEach((b) => { if (b.dataset.view === v) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
  window.scrollTo(0, 0);
  render();
}

async function render() {
  const isToday = state.view === 'today';
  $('#actions').classList.toggle('hidden', !isToday);
  $('#prevDay').classList.toggle('hidden', !isToday);
  $('#nextDay').classList.toggle('hidden', !isToday);
  $('#nextDay').disabled = state.day >= todayKey();
  $('#title').textContent = isToday ? dayLabel(state.day, true) : state.view === 'trends' ? 'Trends' : 'Settings';
  if (isToday) await renderToday();
  else if (state.view === 'trends') await renderTrends();
  else await renderSettings();
}

$('#prevDay').addEventListener('click', () => { state.day = addDays(state.day, -1); render(); });
$('#nextDay').addEventListener('click', () => { if (state.day < todayKey()) { state.day = addDays(state.day, 1); render(); } });
document.querySelectorAll('nav.tabs button').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));
$('#actPhoto').addEventListener('click', () => $('#cameraInput').click());
$('#actType').addEventListener('click', () => openType());
$('#actRepeat').addEventListener('click', openRepeat);
$('#cameraInput').addEventListener('change', (ev) => { const files = [...ev.target.files]; ev.target.value = ''; addFiles(files); });
$('#galleryInput').addEventListener('change', (ev) => { const files = [...ev.target.files]; ev.target.value = ''; addFiles(files); });
$('#sheetClose').addEventListener('click', closeSheet);
$('#scrim').addEventListener('click', closeSheet);

// Long-press the Photo button to pick from the gallery instead of opening the camera.
let pressTimer = null;
$('#actPhoto').addEventListener('contextmenu', (ev) => ev.preventDefault());
$('#actPhoto').addEventListener('pointerdown', () => { pressTimer = setTimeout(() => { pressTimer = 'fired'; $('#galleryInput').click(); }, 550); });
$('#actPhoto').addEventListener('pointerup', (ev) => { if (pressTimer === 'fired') ev.preventDefault(); clearTimeout(pressTimer); });
$('#actPhoto').addEventListener('click', (ev) => { if (pressTimer === 'fired') { ev.stopImmediatePropagation(); pressTimer = null; } }, true);

// The day rolls over while the app sits open overnight.
let lastToday = todayKey();
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  const t = todayKey();
  if (t !== lastToday) { if (state.day === lastToday) state.day = t; lastToday = t; }
  if (!sheetOpen) render();
});

// Photos shared into the installed app arrive via the service worker's share-target handler.
async function receiveShared() {
  const params = new URLSearchParams(location.search);
  if (!params.has('shared')) return;
  history.replaceState(null, '', location.pathname);
  if (!('caches' in window)) return;
  const cache = await caches.open('share-inbox');
  const files = [];
  let text = '';
  for (const req of await cache.keys()) {
    const res = await cache.match(req);
    if (req.url.endsWith('/text')) text = await res.text();
    else {
      const blob = await res.blob();
      files.push(new File([blob], decodeURIComponent(res.headers.get('x-name') || 'photo.jpg'), { type: blob.type || 'image/jpeg', lastModified: Number(res.headers.get('x-last-modified')) || Date.now() }));
    }
    await cache.delete(req);
  }
  if (files.length) addFiles(files, text);
  else if (text) openType(text);
}

if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
render().then(receiveShared);

// Exposed for automated checks only.
window.__calories = { state, settings, db, addFiles, addTextDraft };
