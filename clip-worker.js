/* .clip 해석·디코딩 워커 (읽기 전용).
 * 구조: 'CSFCHUNK' 뒤에 CHNKHead / CHNKExta(픽셀 타일) / CHNKSQLi(SQLite) / CHNKFoot 청크.
 * 데스크톱 버전 clipfile.py / render.py 와 같은 규칙을 따른다. */
importScripts('vendor/sql-wasm.js');
const sqlReady = initSqlJs({ locateFile: (f) => 'vendor/' + f });

const TILE = 256, TN = TILE * TILE;
const td = new TextDecoder('ascii');

function utf16be(s) {
  const b = new Uint8Array(s.length * 2);
  for (let i = 0; i < s.length; i++) { b[i * 2] = s.charCodeAt(i) >> 8; b[i * 2 + 1] = s.charCodeAt(i) & 255; }
  return b;
}
const BEGIN = utf16be('BlockDataBeginChunk');
const PARAM = utf16be('Parameter');
const EDGE = utf16be('EffectEdge');

function find(hay, needle, from = 0, to = hay.length) {
  // 첫 바이트가 0 이라 흔하므로 두 번째 바이트부터 맞춘다
  const L = needle.length, n1 = needle[1];
  const end = Math.min(to, hay.length) - L;
  for (let i = from + 1; i <= end + 1; i++) {
    if (hay[i] !== n1) continue;
    const s = i - 1;
    let j = 0;
    while (j < L && hay[s + j] === needle[j]) j++;
    if (j === L) return s;
  }
  return -1;
}
const u32 = (dv, p) => dv.getUint32(p, false);

let current = null; // { reqId, db, data, dv, ext, ... }

self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === 'open') await open(m);
  } catch (err) {
    self.postMessage({ type: 'error', reqId: m.reqId, message: String(err && err.message || err) });
  }
};

async function open({ reqId, buffer, maxCanvasPx, budgetPx }) {
  if (current && current.db) current.db.close();
  current = null;
  const SQL = await sqlReady;
  const data = new Uint8Array(buffer);
  if (td.decode(data.subarray(0, 8)) !== 'CSFCHUNK') throw new Error('클립스튜디오 .clip 파일이 아닙니다');
  const dv = new DataView(buffer);
  const ext = new Map();
  let sqlite = null;
  let i = 24;
  while (i + 16 <= data.length) {
    const name = td.decode(data.subarray(i, i + 8));
    const size = Number(dv.getBigUint64(i + 8, false));
    const body = i + 16;
    if (name === 'CHNKExta') {
      const idlen = Number(dv.getBigUint64(body, false));
      const id = td.decode(data.subarray(body + 8, body + 8 + idlen));
      ext.set(id, [body + 8 + idlen + 8, body + size]);
    } else if (name === 'CHNKSQLi') {
      sqlite = data.subarray(body, body + size);
    }
    i = body + size;
  }
  if (!sqlite) throw new Error('레이어 정보(SQLite)를 찾지 못했습니다');
  const db = new SQL.Database(sqlite);
  // 망가진 파일이 메모리를 다 쓰지 않도록 레이어 하나의 디코딩 크기 상한 (축소 후 픽셀 수)
  const ctx = { reqId, db, data, dv, ext, maxLayerPx: maxCanvasPx * 2 + 4e6 };
  current = ctx;

  const q = (sql, params = []) => {
    const st = db.prepare(sql); st.bind(params);
    const rows = []; while (st.step()) rows.push(st.getAsObject());
    st.free(); return rows;
  };
  ctx.q = q;
  const canvas = q('select CanvasWidth w, CanvasHeight h, CanvasRootFolder root from Canvas')[0];
  const W = Math.round(canvas.w), H = Math.round(canvas.h);
  ctx.W = W; ctx.H = H;
  const cols = new Set(q('pragma table_info(Layer)').map((r) => r.name));
  const want = ['MainId', 'LayerName', 'LayerFolder', 'LayerVisibility', 'LayerOpacity', 'LayerComposite',
    'LayerClip', 'LayerOffsetX', 'LayerOffsetY', 'LayerRenderOffscrOffsetX', 'LayerRenderOffscrOffsetY',
    'LayerRenderMipmap', 'LayerLayerMaskMipmap', 'LayerMaskOffsetX', 'LayerMaskOffsetY',
    'LayerMaskOffscrOffsetX', 'LayerMaskOffscrOffsetY', 'LayerEffectInfo', 'LayerNextIndex',
    'LayerFirstChildIndex', 'TextLayerString', 'DrawColorEnable', 'DrawColorMainRed', 'DrawColorMainGreen',
    'DrawColorMainBlue', 'DrawColorSubRed', 'DrawColorSubGreen', 'DrawColorSubBlue'];
  const sel = want.map((w) => (cols.has(w) ? w : `NULL as ${w}`)).join(', ');
  const rows = new Map(q(`select ${sel} from Layer`).map((r) => [r.MainId, r]));
  const g = (r, k) => r[k] || 0;
  const c8 = (v) => ((v || 0) >>> 0) >>> 24;

  const layers = []; // 픽셀 레이어 (디코딩 대상)
  const placed = new Set(); // 트리에 이미 넣은 레이어 (순환·중복 참조 방지, 전체 공용)
  function build(id, depth) {
    placed.add(id);
    const r = rows.get(id);
    const L = {
      id, name: r.LayerName || '', isFolder: !!g(r, 'LayerFolder'),
      visible: !!(g(r, 'LayerVisibility') & 1), opacity: g(r, 'LayerOpacity') / 256,
      composite: g(r, 'LayerComposite'), clip: !!g(r, 'LayerClip'), children: [],
    };
    const meta = {
      x: g(r, 'LayerOffsetX') + g(r, 'LayerRenderOffscrOffsetX'),
      y: g(r, 'LayerOffsetY') + g(r, 'LayerRenderOffscrOffsetY'),
      mip: g(r, 'LayerRenderMipmap'), maskMip: g(r, 'LayerLayerMaskMipmap'),
      mx: g(r, 'LayerMaskOffsetX') + g(r, 'LayerMaskOffscrOffsetX'),
      my: g(r, 'LayerMaskOffsetY') + g(r, 'LayerMaskOffscrOffsetY'),
      edge: parseEdge(r.LayerEffectInfo),
      draw: g(r, 'DrawColorEnable') ? [
        [c8(r.DrawColorMainRed), c8(r.DrawColorMainGreen), c8(r.DrawColorMainBlue)],
        [c8(r.DrawColorSubRed), c8(r.DrawColorSubGreen), c8(r.DrawColorSubBlue)]] : null,
    };
    if (r.TextLayerString) {
      L.text = typeof r.TextLayerString === 'string' ? r.TextLayerString : new TextDecoder().decode(r.TextLayerString);
    }
    if (!L.isFolder) layers.push([L, meta]);
    let child = g(r, 'LayerFirstChildIndex');
    while (child && rows.has(child) && !placed.has(child) && depth < 64) {
      L.children.push(build(child, depth + 1));
      child = rows.get(child).LayerNextIndex || 0;
    }
    return L;
  }
  const root = build(canvas.root, 0);

  // 해상도 고르기: 캔버스 픽셀 수와 (채워진 타일 수로 어림한) 메모리 예산 안에 드는 가장 큰 축소본
  let filled = 0;
  for (const [, m] of layers) filled += countFilled(ctx, mipLevels(ctx, m.mip)[0], [-m.x, -m.y, W - m.x, H - m.y]);
  let scale = 1;
  for (const s of [1, 0.5, 0.25, 0.125]) {
    scale = s;
    if (W * H * s * s <= maxCanvasPx && filled * TN * s * s <= budgetPx) break;
  }

  const prev = q('select ImageData from CanvasPreview limit 1')[0];
  const preview = prev ? prev.ImageData.slice().buffer : null;
  self.postMessage({ type: 'meta', reqId, width: W, height: H, scale, root, preview }, preview ? [preview] : []);

  const cw = Math.round(W * scale), ch = Math.round(H * scale);
  let done = 0;
  for (const [L, m] of layers) {
    if (current !== ctx) return; // 다른 파일을 열었으면 중단
    let msg = { type: 'layer', reqId, id: L.id, kind: 'empty' };
    try {
      const out = await decodeLayer(ctx, m, scale, cw, ch);
      if (out) msg = Object.assign(msg, out);
      else if (L.text) msg.kind = 'text';
    } catch (err) {
      msg.kind = 'error'; msg.message = String(err.message || err);
    }
    done++;
    msg.progress = [done, layers.length];
    self.postMessage(msg, msg.bitmap ? [msg.bitmap] : []);
  }
  self.postMessage({ type: 'done', reqId });
}

// ---------- 오프스크린 ----------
function mipLevels(ctx, mipId) {
  // [{scale, off}] 큰 것부터
  if (!mipId) return [];
  const m = ctx.q('select BaseMipmapInfo b from Mipmap where MainId=?', [mipId])[0];
  const out = [];
  let id = m ? m.b : 0;
  const seen = new Set();
  while (id && !seen.has(id)) {
    seen.add(id);
    const r = ctx.q('select ThisScale s, Offscreen o, NextIndex n from MipmapInfo where MainId=?', [id])[0];
    if (!r) break;
    out.push({ scale: r.s / 100, off: r.o });
    id = r.n;
  }
  return out;
}

function offscreen(ctx, offId) {
  if (!offId) return null;
  const r = ctx.q('select Attribute a, BlockData b from Offscreen where MainId=?', [offId])[0];
  if (!r || !r.b) return null;
  const id = typeof r.b === 'string' ? r.b : td.decode(r.b);
  const range = ctx.ext.get(id);
  if (!range) return null;
  const a = r.a, p = find(a, PARAM);
  if (p < 0) return null;
  const adv = new DataView(a.buffer, a.byteOffset, a.byteLength);
  const q0 = p + PARAM.length;
  return { w: u32(adv, q0), h: u32(adv, q0 + 4), bx: u32(adv, q0 + 8), by: u32(adv, q0 + 12), range };
}

function tiles(ctx, off) {
  // 채워진 타일 목록 [{idx, z0, z1}]
  const { data, dv } = ctx;
  const [start, end] = off.range;
  const out = [];
  let p = find(data, BEGIN, start, end);
  while (p >= 0) {
    let q = p + BEGIN.length;
    const idx = u32(dv, q), filledFlag = u32(dv, q + 16);
    q += 20;
    if (filledFlag) {
      const blen = u32(dv, q);
      const zlen = dv.getUint32(q + 4, true);
      out.push({ idx, z0: q + 8, z1: q + 8 + zlen });
      q += 4 + blen;
    }
    p = find(data, BEGIN, q, end);
  }
  return out;
}

function countFilled(ctx, level, region) {
  // 캔버스와 겹치는 채워진 타일 수 (해상도 고를 때 메모리 어림용)
  const off = level && offscreen(ctx, level.off);
  if (!off) return 0;
  const [rx0, ry0, rx1, ry1] = region;
  return tiles(ctx, off).filter((t) => {
    const x = (t.idx % off.bx) * TILE, y = Math.floor(t.idx / off.bx) * TILE;
    return x < rx1 && x + TILE > rx0 && y < ry1 && y + TILE > ry0;
  }).length;
}

async function inflate(u8) {
  const ds = new DecompressionStream('deflate');
  const buf = await new Response(new Blob([u8]).stream().pipeThrough(ds)).arrayBuffer();
  return new Uint8Array(buf);
}

/* 오프스크린을 채워진 타일 범위만큼 디코딩. down(1·2·4·8)배로 줄이면서 읽는다
 * (원본 크기 배열을 만들지 않아 메모리를 아낀다. 색은 알파 가중 평균).
 * 반환 {x0, y0, w, h, rgba|alpha} (줄인 좌표) 또는 null */
async function decodeOffscreen(ctx, off, mask, down = 1, region = null) {
  let list = tiles(ctx, off);
  if (!list.length) return null;
  if (region) {
    // 캔버스와 겹치는 타일만 (region = 오프스크린 좌표의 캔버스 범위)
    const [rx0, ry0, rx1, ry1] = region;
    list = list.filter((t) => {
      const x = (t.idx % off.bx) * TILE, y = Math.floor(t.idx / off.bx) * TILE;
      return x < rx1 && x + TILE > rx0 && y < ry1 && y + TILE > ry0;
    });
    if (!list.length) return { outside: true };
  }
  let tx0 = 1e9, ty0 = 1e9, tx1 = -1, ty1 = -1;
  for (const t of list) {
    const ty = Math.floor(t.idx / off.bx), tx = t.idx % off.bx;
    t.tx = tx; t.ty = ty;
    tx0 = Math.min(tx0, tx); ty0 = Math.min(ty0, ty); tx1 = Math.max(tx1, tx); ty1 = Math.max(ty1, ty);
  }
  const fx0 = tx0 * TILE, fy0 = ty0 * TILE; // 원본 좌표
  const fw = Math.min(off.w, (tx1 + 1) * TILE) - fx0, fh = Math.min(off.h, (ty1 + 1) * TILE) - fy0;
  const w = Math.ceil(fw / down), h = Math.ceil(fh / down);
  if (!(w > 0 && h > 0) || w * h > ctx.maxLayerPx) throw new Error(`레이어가 너무 큽니다 (${w}x${h})`);
  const out = mask ? new Uint8Array(w * h) : new Uint8ClampedArray(w * h * 4);
  const T = TILE / down, area = down * down;
  // 타일을 몇 개씩 묶어 풀어서 동시에 들고 있는 압축 해제 데이터를 줄인다
  for (let k0 = 0; k0 < list.length; k0 += 32) {
    const part = list.slice(k0, k0 + 32);
    const raws = await Promise.all(part.map((t) => inflate(ctx.data.subarray(t.z0, t.z1))));
    part.forEach((t, k) => {
      const raw = raws[k];
      const alphaOnly = mask || raw.length === TN;
      const ox = (t.tx * TILE - fx0) / down, oy = (t.ty * TILE - fy0) / down;
      const tw = Math.min(T, w - ox), th = Math.min(T, h - oy);
      for (let yy = 0; yy < th; yy++) {
        for (let xx = 0; xx < tw; xx++) {
          let sa = 0, sr = 0, sg = 0, sb = 0;
          for (let dy = 0; dy < down; dy++) {
            const rowStart = (yy * down + dy) * TILE + xx * down;
            for (let dx = 0; dx < down; dx++) {
              const s = rowStart + dx, a = raw[s];
              if (!a) continue;
              sa += a;
              if (!alphaOnly) { const c = TN + s * 4; sr += raw[c + 2] * a; sg += raw[c + 1] * a; sb += raw[c] * a; }
            }
          }
          if (mask) { out[(oy + yy) * w + ox + xx] = sa / area; continue; }
          if (!sa) continue;
          const d = ((oy + yy) * w + ox + xx) * 4;
          out[d] = sr / sa; out[d + 1] = sg / sa; out[d + 2] = sb / sa; out[d + 3] = sa / area;
        }
      }
    });
  }
  const x0 = fx0 / down, y0 = fy0 / down;
  return mask ? { x0, y0, w, h, alpha: out } : { x0, y0, w, h, rgba: out };
}

async function decodeLayer(ctx, m, scale, cw, ch) {
  // 파일 안의 축소본(밉맵)은 저장되지 않은 경우가 있어 항상 원본(100%)을 읽고 직접 줄인다
  const base = mipLevels(ctx, m.mip)[0];
  const off = base && offscreen(ctx, base.off);
  if (!off) return null;
  const down = Math.round(1 / scale);
  const px = await decodeOffscreen(ctx, off, false, down, [-m.x, -m.y, ctx.W - m.x, ctx.H - m.y]);
  if (!px) return null;
  if (px.outside) return { kind: 'outside' };
  const lx = Math.round(m.x / down) + px.x0, ly = Math.round(m.y / down) + px.y0;

  if (m.maskMip) {
    const mb = mipLevels(ctx, m.maskMip)[0];
    const moff = mb && offscreen(ctx, mb.off);
    const mk = moff && await decodeOffscreen(ctx, moff, true, down, [-m.mx, -m.my, ctx.W - m.mx, ctx.H - m.my]);
    if (mk && !mk.outside) applyMask(px, lx, ly, mk, Math.round(m.mx / down) + mk.x0, Math.round(m.my / down) + mk.y0);
  }
  let c = crop(px, lx, ly, cw, ch); // 캔버스 밖과 투명 영역 잘라내기
  if (!c) return { kind: alphaAny(px.rgba) ? 'outside' : 'empty' };
  if (m.draw) recolor(c.rgba, m.draw[0], m.draw[1]);
  if (m.edge) c = addEdge(c, Math.max(1, Math.round(m.edge.width / down)), m.edge.color);
  const bitmap = await createImageBitmap(new ImageData(c.rgba, c.w, c.h), { premultiplyAlpha: 'premultiply' });
  return { kind: 'pixels', x: c.x, y: c.y, w: c.w, h: c.h, drawScale: 1, bitmap };
}

function alphaAny(rgba) {
  for (let i = 3; i < rgba.length; i += 4) if (rgba[i]) return true;
  return false;
}

function applyMask(px, lx, ly, mk, mx, my) {
  const dx = mx - lx, dy = my - ly;
  const x0 = Math.max(0, dx), y0 = Math.max(0, dy);
  const x1 = Math.min(px.w, dx + mk.w), y1 = Math.min(px.h, dy + mk.h);
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * px.w + x) * 4 + 3;
      px.rgba[i] = (px.rgba[i] * mk.alpha[(y - dy) * mk.w + (x - dx)]) / 255;
    }
  }
}

function crop(px, x, y, cw, ch) {
  const { w, h, rgba } = px;
  const sx0 = Math.max(0, -x), sy0 = Math.max(0, -y);
  const sx1 = Math.min(w, cw - x), sy1 = Math.min(h, ch - y);
  if (sx0 >= sx1 || sy0 >= sy1) return null;
  let r0 = -1, r1 = -1, c0 = 1e9, c1 = -1;
  for (let yy = sy0; yy < sy1; yy++) {
    let any = false;
    const row = yy * w * 4;
    for (let xx = sx0; xx < sx1; xx++) {
      if (rgba[row + xx * 4 + 3]) {
        any = true;
        if (xx < c0) c0 = xx;
        if (xx > c1) c1 = xx;
      }
    }
    if (any) { if (r0 < 0) r0 = yy; r1 = yy; }
  }
  if (r0 < 0) return null;
  const nw = c1 - c0 + 1, nh = r1 - r0 + 1;
  const out = new Uint8ClampedArray(nw * nh * 4);
  for (let yy = 0; yy < nh; yy++) {
    const s = ((r0 + yy) * w + c0) * 4;
    out.set(rgba.subarray(s, s + nw * 4), yy * nw * 4);
  }
  return { x: x + c0, y: y + r0, w: nw, h: nh, rgba: out };
}

// 표현색(그레이/모노크롬): 밝기 0 -> 주색, 255 -> 보조색
function recolor(rgba, main, sub) {
  const lut = [0, 1, 2].map((ch) => {
    const t = new Uint8ClampedArray(256);
    for (let v = 0; v < 256; v++) t[v] = main[ch] + (sub[ch] - main[ch]) * v / 255 + 0.5;
    return t;
  });
  for (let i = 0; i < rgba.length; i += 4) {
    const l = (rgba[i] * 77 + rgba[i + 1] * 150 + rgba[i + 2] * 29) >> 8;
    rgba[i] = lut[0][l]; rgba[i + 1] = lut[1][l]; rgba[i + 2] = lut[2][l];
  }
}

// ---------- 테두리 효과 ----------
function parseEdge(blob) {
  if (!blob || !blob.length) return null;
  const p = find(blob, EDGE);
  if (p < 0) return null;
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const q = p + EDGE.length;
  if (q + 24 > blob.length) return null;
  const enabled = dv.getUint32(q, false), width = dv.getFloat64(q + 4, false);
  if (!enabled || !(width > 0 && width < 500)) return null;
  return { width, color: [dv.getUint32(q + 12) >>> 24, dv.getUint32(q + 16) >>> 24, dv.getUint32(q + 20) >>> 24] };
}

function addEdge(c, r, color) {
  // 알파를 r 픽셀 넓힘 (3x3 / 십자 번갈아 -> 팔각형), 테두리 색 위에 원래 그림
  const W = c.w + 2 * r, H = c.h + 2 * r;
  let a = new Uint8Array(W * H);
  for (let y = 0; y < c.h; y++) for (let x = 0; x < c.w; x++) a[(y + r) * W + x + r] = c.rgba[(y * c.w + x) * 4 + 3];
  let b = new Uint8Array(W * H);
  for (let k = 0; k < r; k++) {
    const diag = k % 2 === 0;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        let v = a[i];
        if (x > 0 && a[i - 1] > v) v = a[i - 1];
        if (x < W - 1 && a[i + 1] > v) v = a[i + 1];
        if (y > 0 && a[i - W] > v) v = a[i - W];
        if (y < H - 1 && a[i + W] > v) v = a[i + W];
        if (diag) {
          if (y > 0 && x > 0 && a[i - W - 1] > v) v = a[i - W - 1];
          if (y > 0 && x < W - 1 && a[i - W + 1] > v) v = a[i - W + 1];
          if (y < H - 1 && x > 0 && a[i + W - 1] > v) v = a[i + W - 1];
          if (y < H - 1 && x < W - 1 && a[i + W + 1] > v) v = a[i + W + 1];
        }
        b[i] = v;
      }
    }
    [a, b] = [b, a];
  }
  const out = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 4, ea = a[y * W + x] / 255;
      const sx = x - r, sy = y - r;
      let sa = 0, sr = 0, sg = 0, sb = 0;
      if (sx >= 0 && sy >= 0 && sx < c.w && sy < c.h) {
        const s = (sy * c.w + sx) * 4;
        sa = c.rgba[s + 3] / 255; sr = c.rgba[s]; sg = c.rgba[s + 1]; sb = c.rgba[s + 2];
      }
      const oa = sa + ea * (1 - sa);
      if (oa <= 0) continue;
      out[o] = (sr * sa + color[0] * ea * (1 - sa)) / oa;
      out[o + 1] = (sg * sa + color[1] * ea * (1 - sa)) / oa;
      out[o + 2] = (sb * sa + color[2] * ea * (1 - sa)) / oa;
      out[o + 3] = oa * 255;
    }
  }
  return { x: c.x - r, y: c.y - r, w: W, h: H, rgba: out };
}
