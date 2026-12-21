/* 주차 분류 (데스크톱 library.py 와 같은 규칙).
 * "N월 K주차" = 그 달의 K번째 수업 요일(기본 월요일). 2026-11-30(월)=11월 5주차, 12-07=12월 1주차. */
export const WEEKDAYS = '월화수목금토일';

const MONTH_WEEK = /(\d{1,2})\s*월\s*(\d)\s*주/;
const WEEK_ONLY = /(?<!\d)(\d{1,2})\s*주\s*차/;
const DATE_IN_NAME = /(?<!\d)(20\d{2}|\d{2})[.\-_ ]?(0[1-9]|1[0-2])[.\-_ ]?(0[1-9]|[12]\d|3[01])(?!\d)/g;
const KINDS = [['피드백', ['피드백', '첨삭', 'feedback']],
  ['시연', ['시연', '데모', 'demo', '강의', '예시', '설명']],
  ['과제', ['과제', '숙제']]];
const KIND_ORDER = ['시연', '과제', '피드백', '기타'];

export const SRC = {
  NAME_WEEK: '파일명 주차', NAME_DATE: '파일명 날짜', SIBLING: '같은 제목 파일',
  MANUAL: '직접 지정', MTIME: '수정 날짜(추정)',
};

// 자바스크립트 Date 는 일요일=0. 여기서는 파이썬처럼 월요일=0 으로 쓴다
const pyWeekday = (d) => (d.getDay() + 6) % 7;
const ymd = (y, m, d) => new Date(y, m - 1, d);

export function lessonDayOnOrBefore(d, weekday) {
  const back = (pyWeekday(d) - weekday + 7) % 7;
  return ymd(d.getFullYear(), d.getMonth() + 1, d.getDate() - back);
}

export function nthWeekday(year, month, n, weekday) {
  const first = ymd(year, month, 1);
  const d = ymd(year, month, 1 + ((weekday - pyWeekday(first) + 7) % 7) + 7 * (n - 1));
  return d.getMonth() + 1 === month ? d : null;
}

export function weekOf(d, weekday = 0) {
  const ld = lessonDayOnOrBefore(d, weekday);
  const k = Math.floor((ld.getDate() - 1) / 7) + 1;
  const y = ld.getFullYear(), m = ld.getMonth() + 1;
  return { key: [y, m, k], label: `${y}년 ${m}월 ${k}주차`, date: ld };
}

export function normalizeTitle(name) {
  return name.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ')
    .replace(DATE_IN_NAME, ' ')
    .replace(new RegExp(MONTH_WEEK.source, 'g'), ' ')
    .replace(/\s+/g, '')
    .replace(/^[_\- ]+|[_\- ]+$/g, '');
}

export function kindOf(name) {
  const t = name.toLowerCase();
  for (const [k, words] of KINDS) if (words.some((w) => t.includes(w))) return k;
  return '기타';
}

function dateInName(name) {
  DATE_IN_NAME.lastIndex = 0;
  let m;
  while ((m = DATE_IN_NAME.exec(name))) {
    let y = +m[1];
    const mo = +m[2], d = +m[3];
    if (y < 100) y += 2000;
    const dt = ymd(y, mo, d);
    if (dt.getMonth() + 1 === mo && dt.getDate() === d) return dt;
  }
  return null;
}

function keyFromLabel(label) {
  const nums = (label.match(/\d+/g) || []).slice(0, 3).map(Number);
  while (nums.length < 3) nums.unshift(0);
  return nums;
}

/** file: {name, lastModified(ms)} -> 분류 결과 */
export function classify(file, weekday = 0, overrides = {}) {
  const name = file.name.replace(/\.clip$/i, '');
  const mdate = new Date(file.lastModified || Date.now());
  const base = { name, kind: kindOf(name), title: normalizeTitle(name) };
  if (overrides[file.name]) {
    const label = overrides[file.name];
    return { ...base, key: keyFromLabel(label), label, date: null, source: SRC.MANUAL };
  }
  const d = dateInName(name);
  if (d) {
    const w = weekOf(d, weekday);
    return { ...base, key: w.key, label: w.label, date: w.date, source: SRC.NAME_DATE };
  }
  let m = name.match(MONTH_WEEK);
  if (m) {
    const month = +m[1], k = +m[2];
    if (month >= 1 && month <= 12 && k >= 1 && k <= 5) {
      const ref = mdate;
      const year = month <= ref.getMonth() + 1 + 2 ? ref.getFullYear() : ref.getFullYear() - 1;
      return { ...base, key: [year, month, k], label: `${year}년 ${month}월 ${k}주차`,
        date: nthWeekday(year, month, k, weekday), source: SRC.NAME_WEEK };
    }
  }
  m = name.match(WEEK_ONLY);
  if (m) return { ...base, key: [0, 0, +m[1]], label: `${+m[1]}주차`, date: null, source: SRC.NAME_WEEK };
  const w = weekOf(mdate, weekday);
  return { ...base, key: w.key, label: w.label, date: w.date, source: SRC.MTIME };
}

/** entries: [{id, name, lastModified, ...}] -> 같은 제목 따라가기 적용 후 주차별 그룹 */
export function groupByWeek(entries, weekday = 0, overrides = {}) {
  const items = entries.map((e) => ({ ...e, c: classify(e, weekday, overrides) }));
  const dated = new Map();
  for (const it of items) if (it.c.source !== SRC.MTIME && it.c.title && !dated.has(it.c.title)) dated.set(it.c.title, it.c);
  for (const it of items) {
    if (it.c.source === SRC.MTIME && dated.has(it.c.title)) {
      const s = dated.get(it.c.title);
      it.c = { ...it.c, key: s.key, label: s.label, date: s.date, source: SRC.SIBLING };
    }
  }
  const groups = new Map();
  for (const it of items) {
    if (!groups.has(it.c.label)) groups.set(it.c.label, []);
    groups.get(it.c.label).push(it);
  }
  const cmpKey = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  const out = [...groups.entries()].map(([label, list]) => {
    list.sort((a, b) => (a.c.source === SRC.MTIME) - (b.c.source === SRC.MTIME)
      || KIND_ORDER.indexOf(a.c.kind) - KIND_ORDER.indexOf(b.c.kind) || a.c.name.localeCompare(b.c.name, 'ko'));
    return { label, key: list[0].c.key, date: list.find((x) => x.c.date)?.c.date || null, items: list };
  });
  out.sort((a, b) => cmpKey(b.key, a.key));
  return out;
}

export function groupTitle(g) {
  if (!g.date) return g.label;
  const d = g.date;
  return `${g.label} · ${d.getMonth() + 1}/${d.getDate()}(${WEEKDAYS[pyWeekday(d)]})`;
}
