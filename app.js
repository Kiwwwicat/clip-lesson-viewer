import { WEEKDAYS, SRC, groupByWeek, groupTitle } from './library.js';

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};

// ---------------- 기기별 한도 ----------------
// 아이패드 Safari 는 캔버스 하나가 약 1,670만 픽셀을 넘으면 그리지 못하고 메모리도 빠듯하다.
const IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const LIMITS = IOS ? { maxCanvasPx: 12e6, budgetPx: 45e6 } : { maxCanvasPx: 40e6, budgetPx: 250e6 };
const MODES = { 2: 'multiply', 8: 'screen', 11: 'lighter', 14: 'overlay' };

// ---------------- 설정 ----------------
const settings = Object.assign({ weekday: 0, overrides: {}, hidden: [] }, JSON.parse(localStorage.getItem('clv-settings') || '{}'));
const saveSettings = () => localStorage.setItem('clv-settings', JSON.stringify(settings));

// ---------------- 저장소 (IndexedDB) ----------------
const dbp = new Promise((res, rej) => {
  const r = indexedDB.open('clip-lesson-viewer', 1);
  r.onupgradeneeded = () => {
    r.result.createObjectStore('files', { keyPath: 'id' });
    r.result.createObjectStore('handles');
  };
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});
async function idb(store, mode, fn) {
  const db = await dbp;
  return new Promise((res, rej) => {
    const tx = db.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    tx.oncomplete = () => res(req && req.result);
    tx.onerror = () => rej(tx.error);
  });
}

async function sha256(buf) {
  const h = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// 목록 항목: {id, name, size, lastModified, source:'import'|'folder', getFile()}
let entries = [];
let folderHandle = null;

async function loadEntries() {
  const stored = await idb('files', 'readonly', (s) => s.getAll());
  const list = (stored || []).map((r) => ({
    id: r.id, name: r.name, size: r.size, lastModified: r.lastModified, source: 'import', getFile: async () => r.blob,
  }));
  if (folderHandle && (await folderHandle.queryPermission({ mode: 'read' })) === 'granted') {
    const seen = new Set(list.map((e) => e.name + '|' + e.size));
    for (const f of await scanFolder(folderHandle, '')) {
      const key = f.file.name + '|' + f.file.size;
      if (seen.has(key)) continue; // 가져온 파일과 같은 파일
      seen.add(key);
      list.push({ id: 'folder:' + f.path, name: f.file.name, size: f.file.size, lastModified: f.file.lastModified,
        source: 'folder', path: f.path, getFile: async () => f.file });
    }
  }
  entries = list;
  renderFileList();
}

async function scanFolder(dir, prefix) {
  const out = [];
  for await (const [name, h] of dir.entries()) {
    if (h.kind === 'directory') out.push(...(await scanFolder(h, prefix + name + '/')));
    else if (/\.clip$/i.test(name)) out.push({ path: prefix + name, file: await h.getFile() });
  }
  return out;
}

async function importFiles(files) {
  let added = 0, dup = 0, bad = 0;
  for (const f of files) {
    if (!/\.clip$/i.test(f.name)) { bad++; continue; }
    setStatus(`가져오는 중: ${f.name}`);
    const buf = await f.arrayBuffer();
    const head = new TextDecoder().decode(new Uint8Array(buf, 0, 8));
    if (head !== 'CSFCHUNK') { bad++; continue; }
    const id = await sha256(buf);
    const exists = await idb('files', 'readonly', (s) => s.get(id));
    if (exists) { dup++; continue; }
    await idb('files', 'readwrite', (s) => s.put({
      id, name: f.name, size: f.size, lastModified: f.lastModified, addedAt: Date.now(),
      blob: new Blob([buf], { type: 'application/octet-stream' }),
    }));
    added++;
  }
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  await loadEntries();
  setStatus(`가져옴 ${added}개` + (dup ? `, 이미 있음 ${dup}개` : '') + (bad ? `, .clip 아님 ${bad}개` : ''));
}

// ---------------- 파일 목록 ----------------
let groups = [];
let currentId = null;

// 목록에서 뺀 파일은 "이름|크기" 로 기억 (기기가 달라도 같은 파일이면 같은 값)
const fileKey = (e) => e.name + '|' + e.size;
const isHidden = (e) => settings.hidden.includes(fileKey(e));

function renderFileList() {
  const shown = entries.filter((e) => !isHidden(e));
  groups = groupByWeek(shown, settings.weekday, settings.overrides);
  const box = $('fileList');
  box.replaceChildren();
  if (!entries.length) {
    box.append(el('p', 'small', '아직 파일이 없어요. 위의 \'＋ 파일 가져오기\'를 눌러 주세요.'));
  }
  for (const g of groups) {
    const h = el('div', 'week');
    h.append(el('span', null, '★'), el('span', null, `${groupTitle(g)} (${g.items.length})`));
    box.append(h);
    for (const it of g.items) {
      const row = el('div', 'item' + (it.c.source === SRC.MTIME ? ' guess' : '') + (it.id === currentId ? ' sel' : ''));
      row.dataset.id = it.id;
      const name = el('span', 'name');
      name.append(el('span', 'tag', `[${it.c.kind}] `), document.createTextNode(it.c.name + (it.c.source === SRC.MTIME ? ' (?)' : '')));
      row.title = `주차 기준: ${it.c.source}` + (it.source === 'folder' ? `\n연결한 폴더: ${it.path}` : '\n이 기기에 저장됨');
      const more = el('button', 'more', '⋯');
      more.title = '주차 지정 / 삭제';
      more.addEventListener('click', (e) => { e.stopPropagation(); openItemMenu(it); });
      row.append(name, more);
      row.addEventListener('click', () => openEntry(it));
      box.append(row);
    }
  }
  const nHidden = entries.length - shown.length;
  if (nHidden) box.append(el('p', 'small', `목록에서 뺀 파일 ${nHidden}개 · 설정에서 되돌릴 수 있어요`));
  setStatus(`.clip ${shown.length}개, ${groups.length}개 주차`);
  renderHiddenList();
}

function renderHiddenList() {
  const list = $('hiddenList');
  list.replaceChildren();
  const hid = entries.filter(isHidden);
  $('hiddenSummary').textContent = `목록에서 뺀 파일 (${hid.length})`;
  if (!hid.length) list.append(el('span', null, '없음'));
  for (const e of hid) {
    const b = el('button', null, '다시 보이기: ' + e.name.replace(/\.clip$/i, ''));
    b.type = 'button';
    b.addEventListener('click', () => {
      settings.hidden = settings.hidden.filter((k) => k !== fileKey(e));
      saveSettings();
      renderFileList();
    });
    list.append(b);
  }
}

let menuItem = null;
function openItemMenu(it) {
  menuItem = it;
  $('itemTitle').textContent = it.c.name;
  $('itemInfo').textContent = `${it.c.label} · 기준: ${it.c.source}` + (it.source === 'folder' ? ' · 연결한 폴더의 파일' : '');
  $('itemAuto').hidden = !settings.overrides[it.name];
  $('itemMenu').showModal();
}
$('itemWeek').addEventListener('click', () => {
  const labels = groups.map((g) => g.label).join(', ');
  const v = prompt(`주차를 입력하세요 (예: 2026년 12월 1주차)\n있는 주차: ${labels}`, menuItem.c.label);
  if (v && v.trim()) {
    settings.overrides[menuItem.name] = v.trim();
    saveSettings();
    renderFileList();
  }
  $('itemMenu').close();
});
$('itemAuto').addEventListener('click', () => {
  delete settings.overrides[menuItem.name];
  saveSettings();
  renderFileList();
  $('itemMenu').close();
});
$('itemHide').addEventListener('click', () => {
  const k = fileKey(menuItem);
  if (!settings.hidden.includes(k)) settings.hidden.push(k);
  saveSettings();
  if (currentId === menuItem.id) clearDoc();
  $('itemMenu').close();
  renderFileList();
  setStatus(`목록에서 뺐어요: ${menuItem.name} (파일은 그대로)`);
});

// ---------------- 문서 열기 (워커) ----------------
const worker = new Worker('clip-worker.js');
let reqSeq = 0;
let doc = null; // {reqId, entry, width, height, scale, cw, ch, root, imgs: Map, kinds: Map, previewUrl}
const visible = new Map();

worker.onmessage = (e) => {
  const m = e.data;
  if (!doc || m.reqId !== doc.reqId) {
    if (m.bitmap) m.bitmap.close();
    return;
  }
  if (m.type === 'meta') {
    Object.assign(doc, { width: m.width, height: m.height, scale: m.scale, root: m.root });
    doc.cw = Math.round(m.width * m.scale);
    doc.ch = Math.round(m.height * m.scale);
    const cv = $('view');
    cv.width = doc.cw; cv.height = doc.ch;
    cv.style.width = doc.cw + 'px'; cv.style.height = doc.ch + 'px';
    if (m.preview) {
      doc.previewUrl = URL.createObjectURL(new Blob([m.preview], { type: 'image/png' }));
      orig.src = doc.previewUrl;
    }
    orig.style.width = doc.cw + 'px'; orig.style.height = doc.ch + 'px';
    $('empty').hidden = true;
    fit();
    renderLayers();
    scheduleDraw();
  } else if (m.type === 'layer') {
    doc.kinds.set(m.id, m);
    if (m.bitmap) doc.imgs.set(m.id, m);
    const [i, n] = m.progress;
    $('progressBar').style.width = (100 * i / n) + '%';
    updateLayerRow(m.id);
    scheduleDraw();
  } else if (m.type === 'done') {
    $('progress').hidden = true;
    const extra = doc.scale < 1 ? ` · ${Math.round(doc.scale * 100)}% 해상도로 표시` : '';
    setStatus(`${doc.entry.name}  ${doc.width}x${doc.height}${extra}`);
    const texts = [...doc.kinds.values()].filter((k) => k.kind === 'text').length;
    $('note').textContent = texts ? `텍스트 레이어 ${texts}개는 글자 모양이 파일에 없어서 표시되지 않아요. '원본 미리보기'로 볼 수 있어요.` : '';
  } else if (m.type === 'error') {
    $('progress').hidden = true;
    setStatus(`열 수 없음: ${doc.entry.name} (${m.message})`);
  }
};

async function openEntry(it) {
  closePanels();
  if (doc && doc.entry.id === it.id) return;
  clearDoc();
  currentId = it.id;
  document.querySelectorAll('.item').forEach((r) => r.classList.toggle('sel', r.dataset.id === it.id));
  setStatus(`불러오는 중: ${it.name}`);
  $('progress').hidden = false;
  $('progressBar').style.width = '0';
  let buf;
  try {
    buf = await (await it.getFile()).arrayBuffer();
  } catch (err) {
    setStatus(`파일을 읽을 수 없음: ${it.name} (${err.message})`);
    $('progress').hidden = true;
    return;
  }
  doc = { reqId: ++reqSeq, entry: it, imgs: new Map(), kinds: new Map() };
  visible.clear();
  worker.postMessage({ type: 'open', reqId: doc.reqId, buffer: buf, ...LIMITS }, [buf]);
}

function clearDoc() {
  if (doc) {
    for (const img of doc.imgs.values()) img.bitmap.close();
    if (doc.previewUrl) URL.revokeObjectURL(doc.previewUrl);
  }
  doc = null;
  currentId = null;
  $('layerList').replaceChildren();
  $('note').textContent = '';
  const cv = $('view');
  cv.width = 1; cv.height = 1;
  orig.removeAttribute('src');
  $('empty').hidden = false;
}

// ---------------- 합성 ----------------
const isVisible = (L) => (visible.has(L.id) ? visible.get(L.id) : L.visible);
const pool = [];
function acquire() {
  const c = pool.pop() || document.createElement('canvas');
  if (c.width !== doc.cw || c.height !== doc.ch) { c.width = doc.cw; c.height = doc.ch; }
  const x = c.getContext('2d');
  x.globalCompositeOperation = 'source-over'; x.globalAlpha = 1;
  x.clearRect(0, 0, c.width, c.height);
  return c;
}
const release = (c) => pool.push(c);

function drawLayer(ctx, L, opacity) {
  ctx.globalAlpha = opacity;
  if (L.isFolder) {
    const t = acquire();
    drawGroup(t.getContext('2d'), L);
    ctx.drawImage(t, 0, 0);
    release(t);
  } else {
    const im = doc.imgs.get(L.id);
    if (im) {
      const s = im.drawScale || 1;
      ctx.drawImage(im.bitmap, im.x * s, im.y * s, im.w * s, im.h * s);
    }
  }
  ctx.globalAlpha = 1;
}

// 자식 목록은 아래 레이어부터 위 레이어 순서. 클리핑 레이어는 바로 아래 기준 레이어에 묶인다.
function drawGroup(ctx, folder) {
  const kids = folder.children;
  let i = 0;
  while (i < kids.length) {
    const base = kids[i];
    const clips = [];
    let j = i + 1;
    while (j < kids.length && kids[j].clip) clips.push(kids[j++]);
    i = j;
    if (!isVisible(base)) continue; // 기준 레이어가 꺼지면 클리핑된 레이어도 안 보임
    const mode = MODES[base.composite] || 'source-over';
    const shown = clips.filter(isVisible);
    ctx.globalCompositeOperation = mode;
    if (!shown.length) {
      drawLayer(ctx, base, base.opacity);
    } else {
      const t = acquire();
      const tc = t.getContext('2d');
      drawLayer(tc, base, base.opacity);
      tc.globalCompositeOperation = 'source-atop';
      for (const c of shown) drawLayer(tc, c, c.opacity);
      ctx.drawImage(t, 0, 0);
      release(t);
    }
    ctx.globalCompositeOperation = 'source-over';
  }
}

let drawQueued = false;
function scheduleDraw() {
  if (drawQueued) return;
  drawQueued = true;
  requestAnimationFrame(() => {
    drawQueued = false;
    if (!doc || !doc.root) return;
    const ctx = $('view').getContext('2d');
    ctx.globalCompositeOperation = 'source-over'; ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, doc.cw, doc.ch);
    drawGroup(ctx, doc.root);
  });
}

// ---------------- 레이어 패널 ----------------
const layerRows = new Map();
function renderLayers() {
  const box = $('layerList');
  box.replaceChildren();
  layerRows.clear();
  const add = (folder, depth) => {
    for (const L of [...folder.children].reverse()) { // 위 레이어가 위로
      const row = el('div', 'layer' + (L.isFolder ? ' folder' : ''));
      row.style.paddingLeft = (4 + depth * 16) + 'px';
      const chk = el('button', 'chk');
      chk.setAttribute('role', 'checkbox');
      chk.setAttribute('aria-label', L.name || '(이름 없음)');
      chk.addEventListener('click', () => { visible.set(L.id, !isVisible(L)); syncChecks(); scheduleDraw(); });
      const name = el('span', 'name', (L.clip ? '↳ ' : '') + (L.name || '(이름 없음)'));
      const op = el('span', 'op', Math.round(L.opacity * 100) + '%');
      const solo = el('button', 'solo', '만');
      solo.title = '이 레이어만 보기';
      solo.addEventListener('click', () => soloLayer(L));
      row.append(chk, name, op, solo);
      box.append(row);
      layerRows.set(L.id, { row, chk, name, L });
      if (L.isFolder) add(L, depth + 1);
    }
  };
  add(doc.root, 0);
  syncChecks();
}

function updateLayerRow(id) {
  const r = layerRows.get(id);
  const k = doc.kinds.get(id);
  if (!r || !k) return;
  const base = (r.L.clip ? '↳ ' : '') + (r.L.name || '(이름 없음)');
  r.row.classList.toggle('dim', k.kind !== 'pixels');
  if (k.kind === 'text') {
    r.name.textContent = '[텍스트] ' + base;
    r.row.title = '텍스트 레이어는 글자 모양이 파일에 저장되지 않아 표시할 수 없어요.\n\'원본 미리보기\'로 확인하세요.\n\n내용: ' + (r.L.text || '');
  } else if (k.kind === 'outside') {
    r.name.textContent = base + ' (캔버스 밖)';
    r.row.title = '그림이 캔버스 바깥에만 있어서 보이지 않아요. (캔버스 크기를 줄였을 때 생겨요)';
  } else if (k.kind === 'empty') {
    r.row.title = '빈 레이어';
  } else if (k.kind === 'error') {
    r.row.title = '이 레이어를 읽지 못했어요: ' + k.message;
  }
}

function syncChecks() {
  for (const { chk, L } of layerRows.values()) {
    const on = isVisible(L);
    chk.classList.toggle('on', on);
    chk.setAttribute('aria-checked', String(on));
  }
  if (showOriginal) setOriginal(false);
}

function walk(L, fn) { for (const c of L.children) { fn(c); walk(c, fn); } }
function soloLayer(target) {
  const keep = new Set([target.id]);
  walk(target, (c) => keep.add(c.id));
  const parents = new Map();
  walk(doc.root, (c) => { for (const k of c.children) parents.set(k.id, c); });
  for (let p = parents.get(target.id); p; p = parents.get(p.id)) keep.add(p.id);
  walk(doc.root, (c) => visible.set(c.id, keep.has(c.id)));
  syncChecks();
  scheduleDraw();
}
$('allOn').addEventListener('click', () => { if (doc) { walk(doc.root, (c) => visible.set(c.id, true)); syncChecks(); scheduleDraw(); } });
$('allOff').addEventListener('click', () => { if (doc) { walk(doc.root, (c) => visible.set(c.id, false)); syncChecks(); scheduleDraw(); } });
$('reset').addEventListener('click', () => { if (doc) { visible.clear(); syncChecks(); scheduleDraw(); } });

// ---------------- 원본 미리보기 ----------------
const orig = new Image();
orig.alt = '클립스튜디오 원본 미리보기';
orig.id = 'orig';
orig.hidden = true;
$('board').append(orig);
let showOriginal = false;
function setOriginal(on) {
  showOriginal = on && !!(doc && doc.previewUrl);
  orig.hidden = !showOriginal;
  $('btnOrig').setAttribute('aria-pressed', String(showOriginal));
}
$('btnOrig').addEventListener('click', () => {
  if (!doc) return;
  if (!doc.previewUrl) { setStatus('이 파일에는 원본 미리보기가 없어요.'); return; }
  setOriginal(!showOriginal);
});

// ---------------- 확대·이동 (핀치, 휠, 드래그) ----------------
const stage = $('stage'), board = $('board');
let view = { z: 1, x: 0, y: 0 };
const applyView = () => { board.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.z})`; };
function fit() {
  if (!doc || !doc.cw) return;
  const r = stage.getBoundingClientRect();
  const z = Math.min((r.width - 24) / doc.cw, (r.height - 24) / doc.ch);
  view = { z, x: (r.width - doc.cw * z) / 2, y: (r.height - doc.ch * z) / 2 };
  applyView();
}
function zoomAt(f, cx, cy) {
  const z = Math.min(16, Math.max(0.02, view.z * f));
  f = z / view.z;
  view = { z, x: cx - (cx - view.x) * f, y: cy - (cy - view.y) * f };
  applyView();
}
$('btnFit').addEventListener('click', fit);
window.addEventListener('resize', () => fit());

const pointers = new Map();
let pinch = null, lastTap = 0;
stage.addEventListener('pointerdown', (e) => {
  stage.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pointers.size === 2) pinch = null;
  if (e.pointerType === 'touch' && pointers.size === 1) {
    const now = Date.now();
    if (now - lastTap < 300) fit();
    lastTap = now;
  }
});
stage.addEventListener('pointermove', (e) => {
  const p = pointers.get(e.pointerId);
  if (!p) return;
  const r = stage.getBoundingClientRect();
  if (pointers.size === 1) {
    view.x += e.clientX - p.x; view.y += e.clientY - p.y;
    p.x = e.clientX; p.y = e.clientY;
    applyView();
    return;
  }
  p.x = e.clientX; p.y = e.clientY;
  const [a, b] = [...pointers.values()];
  const dist = Math.hypot(a.x - b.x, a.y - b.y);
  const cx = (a.x + b.x) / 2 - r.left, cy = (a.y + b.y) / 2 - r.top;
  if (pinch) {
    view.x += cx - pinch.cx; view.y += cy - pinch.cy;
    zoomAt(dist / pinch.dist, cx, cy);
  }
  pinch = { dist, cx, cy };
});
const endPointer = (e) => { pointers.delete(e.pointerId); if (pointers.size < 2) pinch = null; };
stage.addEventListener('pointerup', endPointer);
stage.addEventListener('pointercancel', endPointer);
stage.addEventListener('dblclick', fit);
stage.addEventListener('wheel', (e) => {
  e.preventDefault();
  const r = stage.getBoundingClientRect();
  zoomAt(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)), e.clientX - r.left, e.clientY - r.top);
}, { passive: false });
// Safari 트랙패드/핀치 제스처가 페이지 전체를 확대하지 않도록
document.addEventListener('gesturestart', (e) => e.preventDefault());

// ---------------- PNG 저장 ----------------
$('btnPng').addEventListener('click', async () => {
  if (!doc || !doc.root) return;
  const c = document.createElement('canvas');
  c.width = doc.cw; c.height = doc.ch;
  const x = c.getContext('2d');
  x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
  x.drawImage(showOriginal ? orig : $('view'), 0, 0, c.width, c.height);
  const blob = await new Promise((res) => c.toBlob(res, 'image/png'));
  const name = doc.entry.name.replace(/\.clip$/i, '') + '.png';
  const file = new File([blob], name, { type: 'image/png' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return; } catch (err) { if (err.name === 'AbortError') return; }
  }
  const a = el('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
});

// ---------------- 가져오기·폴더 ----------------
$('fileInput').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  if (files.length) await importFiles(files);
});
stage.addEventListener('dragover', (e) => e.preventDefault());
stage.addEventListener('drop', async (e) => {
  e.preventDefault();
  const files = [...e.dataTransfer.files];
  if (files.length) await importFiles(files);
});

if ('showDirectoryPicker' in window) {
  $('btnFolder').hidden = false;
  $('btnFolder').addEventListener('click', async () => {
    try {
      if (folderHandle && (await folderHandle.queryPermission({ mode: 'read' })) !== 'granted') {
        if ((await folderHandle.requestPermission({ mode: 'read' })) === 'granted') { await loadEntries(); return; }
      }
      folderHandle = await window.showDirectoryPicker({ id: 'clip-lessons', mode: 'read' });
      await idb('handles', 'readwrite', (s) => s.put(folderHandle, 'folder'));
      await loadEntries();
      $('btnFolder').textContent = '폴더 다시 고르기';
    } catch (err) {
      if (err.name !== 'AbortError') setStatus('폴더를 열 수 없음: ' + err.message);
    }
  });
}

// ---------------- 패널 (좁은 화면) ----------------
function closePanels() {
  $('filesPanel').classList.remove('open');
  $('layersPanel').classList.remove('open');
  $('scrim').hidden = true;
}
function togglePanel(id) {
  const p = $(id), open = !p.classList.contains('open');
  closePanels();
  if (open) { p.classList.add('open'); $('scrim').hidden = false; }
}
$('btnFiles').addEventListener('click', () => togglePanel('filesPanel'));
$('btnLayers').addEventListener('click', () => togglePanel('layersPanel'));
$('scrim').addEventListener('click', closePanels);

// ---------------- 설정 대화상자 ----------------
const wd = $('weekday');
[...WEEKDAYS].forEach((d, i) => wd.append(new Option(d + '요일', i)));
wd.value = settings.weekday;
wd.addEventListener('change', () => { settings.weekday = +wd.value; saveSettings(); renderFileList(); });
$('btnMenu').addEventListener('click', async () => {
  if (navigator.storage && navigator.storage.estimate) {
    const est = await navigator.storage.estimate();
    $('storageInfo').textContent = `이 기기에 저장된 파일: ${entries.filter((e) => e.source === 'import').length}개, 사용량 약 ${Math.round((est.usage || 0) / 1048576)}MB`;
  }
  $('menu').showModal();
});
$('exportSettings').addEventListener('click', () => {
  const blob = new Blob([JSON.stringify({ app: 'clip-lesson-viewer', version: 1, ...settings }, null, 2)], { type: 'application/json' });
  const a = el('a');
  a.href = URL.createObjectURL(blob); a.download = '수업자료뷰어-설정.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
});
$('importSettings').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    const s = JSON.parse(await f.text());
    if (s.app !== 'clip-lesson-viewer') throw new Error('이 앱의 설정 파일이 아니에요');
    if (Number.isInteger(s.weekday) && s.weekday >= 0 && s.weekday < 7) settings.weekday = s.weekday;
    if (Array.isArray(s.hidden)) {
      for (const k of s.hidden) if (typeof k === 'string' && !settings.hidden.includes(k)) settings.hidden.push(k);
    }
    if (s.overrides && typeof s.overrides === 'object') {
      for (const [k, v] of Object.entries(s.overrides)) if (typeof v === 'string') settings.overrides[k] = v;
    }
    saveSettings();
    wd.value = settings.weekday;
    renderFileList();
    setStatus('설정을 가져왔어요.');
  } catch (err) {
    setStatus('설정 파일을 읽을 수 없음: ' + err.message);
  }
});

function setStatus(t) { $('status').textContent = t; }

// ---------------- 시작 ----------------
(async () => {
  try {
    if ('showDirectoryPicker' in window) {
      folderHandle = (await idb('handles', 'readonly', (s) => s.get('folder'))) || null;
      if (folderHandle) $('btnFolder').textContent = (await folderHandle.queryPermission({ mode: 'read' })) === 'granted' ? '폴더 다시 고르기' : '폴더 다시 연결';
    }
    await loadEntries();
  } catch (err) {
    setStatus('저장소를 열 수 없음: ' + err.message);
  }
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
})();
