'use strict';
/* 真戦 編成ノート
 * data/*.md（generals.md / tactics.md / traits.md / heigaku.md）を読み込み、手持ちを登録して編成依頼プロンプトを作る。
 *
 * 並び：保存 → 状態と部品 → データの解析 → シートと戻る操作 → 知らせと確認 → 画面の切り替え
 *       → ホーム → 一覧（武将・戦法・兵学） → 詳細 → 依頼 → プロンプト → 設定 → 起動
 * 操作：押せる部品に data-act="名前" を付けると acts.名前 が呼ばれる（描き直しても付け直しが要らない）。 */

// ---------------- 保存 ----------------
// 手持ちとデータは IndexedDB に入れる。使えない端末ではメモリだけになるので、ok を false にして画面で知らせる。
const store = (() => {
  let dbp = null;
  const mem = {};
  const api = { ok: true, onfail: null };
  const fail = () => { if (!api.ok) return; api.ok = false; if (api.onfail) api.onfail(); };
  function open() {
    if (dbp) return dbp;
    dbp = new Promise((res) => {
      try {
        const r = indexedDB.open('shinsen-tool', 1);
        r.onupgradeneeded = () => r.result.createObjectStore('kv');
        r.onsuccess = () => res(r.result);
        r.onerror = () => { fail(); res(null); };
      } catch (e) { fail(); res(null); }
    });
    return dbp;
  }
  api.get = async (k) => {
    const db = await open();
    if (!db) return mem[k];
    return new Promise((res) => {
      try {
        const q = db.transaction('kv').objectStore('kv').get(k);
        q.onsuccess = () => res(q.result);
        q.onerror = () => res(mem[k]);
      } catch (e) { res(mem[k]); }
    });
  };
  api.set = async (k, v) => {
    mem[k] = v;
    const db = await open();
    if (!db) return;
    return new Promise((res) => {
      try {
        const tx = db.transaction('kv', 'readwrite');
        tx.objectStore('kv').put(v, k);
        tx.oncomplete = () => res();
        tx.onerror = tx.onabort = () => { fail(); res(); };
      } catch (e) { fail(); res(); }
    });
  };
  return api;
})();

// ---------------- 状態 ----------------
const noFilter = {
  gf: () => ({ star: [], faction: [], family: [], troop: [], cost: [], tier: [], ownedOnly: false }),
  tf: () => ({ rank: [], kind: [], tier: [], ownedOnly: false }),
  hf: () => ({ system: [], kind: [] }),
};
const S = {
  tab: 'home',
  files: {},          // ファイル名 → テキスト
  loadedAt: '',
  generals: [], tactics: [], traits: {}, heigaku: [],
  owned: { generals: {}, tactics: {} }, // generals[slug] = {totsu}, tactics[name] = true
  gq: '', gf: noFilter.gf(), tq: '', tf: noFilter.tf(), hq: '', hf: noFilter.hf(), tacView: 'tactics',
  season: { sel: 0, mode: 'upto' }, maxSeason: 1,
  // extra は今の種類の要望。ほかの種類の分は extras に分けて持つ
  req: { squads: 1, purpose: '対人戦（同盟戦）', season: 'S5', costMax: '', must: [], exclude: [], extra: '', mode: 'skill', withForms: true, withHeigaku: false },
  scroll: {}, homeItems: {},
  dirty: false,       // true: シートを閉じたら後ろの画面を描き直す
  loadError: null, busy: false,
  buzz: true,         // 押したときの振動（対応する端末だけ）
  grown: false, reels: {},
};

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const arr = (v) => (v == null || v === '' ? [] : Array.isArray(v) ? v : [v]);
const clone = (o) => JSON.parse(JSON.stringify(o));
const num = (n) => Number(n).toLocaleString('ja-JP');
// 検索は、カタカナとひらがな・全角と半角の違いを気にせず当てる
const norm = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/[\u30a1-\u30f6]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));

const TITLES = { home: '真戦 編成ノート', generals: '武将', tactics: '戦法', request: '編成依頼', settings: '設定' };
const HOME_LIMIT = 8; // ホームの横に送る並びに出す件数
const TROOPS = ['足軽', '騎兵', '弓兵', '鉄砲', '兵器'];
const PURPOSES = ['対人戦（同盟戦）', '攻城', '土地開拓・NPC', 'スタートダッシュ', '防衛'];
const SLOT_LABELS = ['大将', '副将', '副将'];
const emptySlot = () => ({ name: '', t1: '', t2: '', sys: '', ki: '', sei: '' });
const conditionExtra = [];
const isOwnedG = (g) => !!S.owned.generals[g.slug];
const isOwnedT = (t) => !!S.owned.tactics[t.name];
// 手持ちの数。今のデータに無いもの（サンプルに切り替えたときなど）は数えない
const countOwned = () => ({ g: S.generals.filter(isOwnedG).length, t: S.tactics.filter(isOwnedT).length });
const NONE = '-'; // 評価モードの「なし」（未覚醒・兵学未習得など）

let saveTimer = null;
function saveOwned() { clearTimeout(saveTimer); saveTimer = setTimeout(flushOwned, 200); }
function flushOwned() { if (!saveTimer) return; clearTimeout(saveTimer); saveTimer = null; store.set('owned', S.owned); }
function saveReq() { store.set('req', S.req); }

// 画面の状態（どのタブの、どこを、どんな条件で見ていたか）。離れて戻ったときに続きから始めるために持つ
const UI_KEY = 'shinsen-ui', UI_KEEP = 3 * 60 * 60 * 1000;
function saveUi() {
  S.scroll[S.tab] = window.scrollY;
  const { tab, scroll, gq, gf, tq, tf, hq, hf, tacView } = S;
  try { localStorage.setItem(UI_KEY, JSON.stringify({ at: Date.now(), tab, scroll, gq, gf, tq, tf, hq, hf, tacView })); } catch (e) { /* 使えない端末では復元しないだけ */ }
}
function loadUi() {
  try { const u = JSON.parse(localStorage.getItem(UI_KEY)); return u && Date.now() - u.at < UI_KEEP ? u : null; } catch (e) { return null; }
}

// ---------------- 部品 ----------------
// 24×24 の線の絵
const ICON = {
  search: '<circle cx="11" cy="11" r="6.500"/><path d="m16 16 4.500 4.500"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  back: '<path d="m15 5-7 7 7 7"/>',
  chev: '<path d="m9 6 6 6-6 6"/>',
  down: '<path d="m7 10 5 5 5-5"/>',
  check: '<path d="m5 12.500 4.500 4.500L19 7.500"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  filter: '<path d="M4 7h9M18 7h2M4 17h2M11 17h9"/><circle cx="15.500" cy="7" r="2.500"/><circle cx="8.500" cy="17" r="2.500"/>',
  share: '<circle cx="6" cy="12" r="2.500"/><circle cx="17.500" cy="6" r="2.500"/><circle cx="17.500" cy="18" r="2.500"/><path d="m8.300 10.800 7-3.600M8.300 13.200l7 3.600"/>',
  own: '<circle class="fill" cx="12" cy="12" r="9"/><path class="tick" d="m8 12.300 2.800 2.800L16.200 9.500"/>',
  copy: '<rect x="8.500" y="8.500" width="11.500" height="11.500" rx="2.500"/><path d="M15.500 8.500v-2A2.500 2.500 0 0 0 13 4H6.500A2.500 2.500 0 0 0 4 6.500V13a2.500 2.500 0 0 0 2.500 2.500h2"/>',
  lock: '<rect x="5" y="10.500" width="14" height="10" rx="2.500"/><path d="M8 10.500V8a4 4 0 0 1 8 0v2.500"/>',
  // 戦法の種別
  bolt: '<path d="M13.500 3 5.500 13.500H11L10 21l8.500-11H13z"/>',
  shield: '<path d="M12 3.500 19 6v5.500c0 4.500-3 7.500-7 9-4-1.500-7-4.500-7-9V6z"/>',
  flag: '<path d="M5.500 21V4"/><path d="M5.500 4.500c4.500-2 7.500 2 13 0v9c-5.500 2-8.500-2-13 0"/>',
  charge: '<path d="m5 6 6 6-6 6M12.500 6l6 6-6 6"/>',
  kabuto: '<path d="M5 15v-1.500a7 7 0 0 1 14 0V15z"/><path d="M3 18.500h18M9 8 5.500 3.500M15 8l3.500-4.500"/>',
  trio: '<circle cx="12" cy="7" r="3"/><circle cx="6.500" cy="16.500" r="3"/><circle cx="17.500" cy="16.500" r="3"/>',
  house: '<path d="M4 20v-9.500L12 5l8 5.500V20z"/><path d="M9.500 20v-6h5v6"/>',
  scroll: '<path d="M6.500 4h11A2.500 2.500 0 0 1 20 6.500V8h-4"/><path d="M16 8V6.500A2.500 2.500 0 0 1 18.500 4M16 8v9.500a2.500 2.500 0 0 1-2.500 2.500h-8A2.500 2.500 0 0 1 3 17.500V16h8v1.500a2.500 2.500 0 0 0 2.500 2.500"/><path d="M6.500 4C5 4 4.500 5 4.500 6.500V16M8 8.500h4.500M8 12h4.500"/>',
  // 兵種：槍・馬の蹄鉄・弓矢・鉄砲・車輪
  yari: '<path d="M4 20 14.500 9.500"/><path d="M12.800 7.500 20.500 3.500l-4 7.700z"/><path d="m10.500 9.500 4 4"/>',
  uma: '<path d="M8.500 20H5c0-2.500-1-4.800-1-8.500a8 8 0 0 1 16 0c0 3.700-1 6-1 8.500h-3.500c0-2.500 1.200-5 1.200-8a4.700 4.700 0 0 0-9.400 0c0 3 1.200 5.500 1.200 8z"/>',
  yumi: '<path d="M6 3.500C14 4 20 10 20.500 18"/><path d="M6 3.500 20.500 18"/><path d="M4 20 15.500 8.500M4 16v4h4"/>',
  teppo: '<path d="M2.500 8.500H15l6 3.500v4.500L13.500 13h-11z"/><path d="M9 13v3h3.500V13"/>',
  wheel: '<circle cx="12" cy="12" r="8.500"/><circle cx="12" cy="12" r="2.200"/><path d="M12 3.500v6.300M12 14.200v6.300M3.500 12h6.300M14.200 12h6.300"/>',
  // 依頼・設定の行
  coin: '<circle cx="12" cy="12" r="8.500"/><path d="M9.500 9.500h5v5h-5z"/>',
  link: '<path d="M10 14a4 4 0 0 0 6 .4l3-3a4 4 0 0 0-5.700-5.700l-1.500 1.500"/><path d="M14 10a4 4 0 0 0-6-.4l-3 3a4 4 0 0 0 5.700 5.700l1.500-1.500"/>',
  must: '<circle cx="10" cy="8" r="3.700"/><path d="M3.500 20c.6-3.500 3.100-5.700 6.500-5.700 1 0 2 .2 2.800.6"/><path d="m14.500 18 2.200 2.200 4.300-4.700"/>',
  ban: '<circle cx="10" cy="8" r="3.700"/><path d="M3.500 20c.6-3.500 3.100-5.700 6.500-5.700 1 0 2 .2 2.800.6"/><path d="m15.500 15.500 5 5M20.500 15.500l-5 5"/>',
  target: '<circle cx="12" cy="12" r="8.500"/><circle cx="12" cy="12" r="4"/><path d="M12 12h.01"/>',
  cal: '<rect x="4" y="5.500" width="16" height="15" rx="2.500"/><path d="M4 10.500h16M8.500 3.500v4M15.500 3.500v4"/>',
  doc: '<path d="M6 3.500h8l4.500 4.500v12.500H6z"/><path d="M13.500 3.500v5h5M9.500 13h5.500M9.500 16.500h4"/>',
  person: '<circle cx="12" cy="8" r="4"/><path d="M4.500 20c.8-3.800 3.700-6 7.500-6s6.700 2.200 7.500 6"/>',
  book: '<path d="M12 6.500C10 5 7 4.500 4 4.500V18c3 0 6 .5 8 2 2-1.500 5-2 8-2V4.500c-3 0-6 .5-8 2z"/><path d="M12 6.500V20"/>',
  spark: '<path d="M12 3.500 14 10l6.500 2L14 14l-2 6.500L10 14l-6.500-2L10 10z"/>',
  buzz: '<rect x="8" y="4" width="8" height="16" rx="2"/><path d="M4.500 9v6M19.500 9v6"/>',
  // 設定の操作（.mv は押すと動く矢印）
  folder: '<path d="M3.500 17.500v-10A2.500 2.500 0 0 1 6 5h3.200a2 2 0 0 1 1.500.7L12.200 7.500H18a2.500 2.500 0 0 1 2.500 2.500v7.500A2.500 2.500 0 0 1 18 20H6a2.500 2.500 0 0 1-2.500-2.500z"/><path d="M3.500 11.500h17"/>',
  files: '<path d="M8.500 3.500h6l4.500 4.500v8.500H8.500z"/><path d="M14 3.500V8.500h5"/><path d="M5 7.500v13h10"/>',
  play: '<path fill="currentColor" d="M8.500 6v12L18 12z"/>',
  out: '<path class="mv" d="M12 14.500v-11M7.800 7.700 12 3.500l4.200 4.200"/><path d="M5 12.500v5A2.500 2.500 0 0 0 7.500 20h9a2.500 2.500 0 0 0 2.500-2.500v-5"/>',
  into: '<path class="mv" d="M12 3.500v11M7.800 10.300 12 14.500l4.200-4.200"/><path d="M5 12.500v5A2.500 2.500 0 0 0 7.500 20h9a2.500 2.500 0 0 0 2.500-2.500v-5"/>',
  wait: '<path d="M12 3.500a8.500 8.500 0 1 0 8.500 8.500"/>',
};
const TAC_ICON = { 能動: 'bolt', 受動: 'shield', 指揮: 'flag', 突撃: 'charge', 兵種: 'kabuto', 陣形: 'trio', 内政: 'house' };
const TROOP_ICON = { 足軽: 'yari', 騎兵: 'uma', 弓兵: 'yumi', 鉄砲: 'teppo', 兵器: 'wheel' };
const tacIcon = (t) => TAC_ICON[Object.keys(TAC_ICON).find((k) => t.kind.includes(k))] || 'scroll';

const icon = (n, cls = '') => `<svg class="ic ${cls}" viewBox="0 0 24 24" aria-hidden="true">${ICON[n]}</svg>`;
const vh = (t) => `<span class="vh">${t}</span>`; // 画面には出さず、読み上げにだけ伝える
const tile = (inner, cls = '') => `<span class="tile ${cls}" aria-hidden="true">${inner}</span>`;

// 勢力の色（値は style.css の --c-…）。知らない勢力は、名前から決まる1色にする
const TONES = { 織田: 'suou', 豊臣: 'kincha', 徳川: 'tokiwa', 武田: 'bengara', 上杉: 'gunjo', 群雄: 'nibi' };
const SPARE = ['asagi', 'edo', 'gunjo', 'tokiwa', 'suou', 'kincha', 'bengara'];
const tone = (faction) => `var(--c-${TONES[faction] || (faction ? SPARE[[...faction].reduce((a, c) => a + c.codePointAt(0), 0) % SPARE.length] : 'nibi')})`;
const first = (name) => esc([...String(name)][0] || '');
// 亀甲の札。武将ひとりを、勢力の色と名前の1文字で表す。名前は必ず横に文字でも出すので、読み上げからは外す
const hx = (name, faction, { off = false, cls = '' } = {}) => `<svg class="hx ${cls}${off ? ' off' : ''}" viewBox="0 0 48 52" aria-hidden="true"${off || cls.includes('flip') ? '' : ` style="--c:${tone(faction)}"`}><use href="#hx"/><text x="24" y="33.800">${first(name)}</text></svg>`;
const hxG = (g, cls = '') => hx(g.name, g.faction, { off: !isOwnedG(g), cls });
const hxBlank = (mark = '＋') => `<svg class="hx blank" viewBox="0 0 48 52" aria-hidden="true"><use href="#hx-blank"/><text x="24" y="33.500">${mark}</text></svg>`;
// 1部隊3人を、三つ盛りの亀甲で表す（上が大将）。list = [{ name, faction, off }]。いない枠には mark を出す
const cluster = (list, { cls = '', mark = '？' } = {}) => `<svg class="cluster ${cls}" viewBox="0 0 94.800 92.800" aria-hidden="true">${[[23.4, 0], [0, 40.8], [46.8, 40.8]].map(([x, y], i) => {
  const s = list[i];
  return `<g transform="translate(${x} ${y})" class="${i ? '' : 'lead'} ${!s ? 'blank' : s.off ? 'off' : ''}"${s && !s.off ? ` style="--c:${tone(s.faction)}"` : ''}><g class="hx-in"><use href="#${s ? 'hx' : 'hx-blank'}" width="48" height="52"/><text x="24" y="33.800">${s ? first(s.name) : mark}</text></g></g>`;
}).join('')}</svg>`;

const tierTag = (t) => (t ? `<span class="tag ${tierRank(t) < 1 ? 'top' : tierRank(t) < 2 ? 'high' : ''}">${esc(t)}</span>` : '');
const starTag = (n) => (n ? `<span class="cap star">★${esc(n)}</span>` : '');
const stars = (n) => (+n > 0 ? `<span class="stars" role="img" aria-label="星${+n}">${'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 2.500 2.900 6.100 6.700.9-4.900 4.600 1.200 6.600L12 17.500l-5.900 3.200 1.200-6.600L2.400 9.500l6.700-.9z"/></svg>'.repeat(Math.min(6, +n))}</span>` : '');
const troopHtml = (g) => (g.troop || 'なし').split(/\s*\/\s*/).map((t) => { const k = TROOPS.find((x) => t.includes(x)); return `<span class="troop">${k ? icon(TROOP_ICON[k], 's') : ''}${esc(t)}</span>`; }).join('');
const troopText = (g) => g.troop.split(/\s*\/\s*/).map((t) => `<span class="nw">${esc(t)}</span>`).join(' / '); // 「弓兵+2」の途中で折り返さない

// 効果文の中の数字（50% や 25%→50%）を太くして、強さを拾い読みできるようにする
const hl = (t) => esc(t).replace(/\d+(?:\.\d+)?[%％]?→\d+(?:\.\d+)?[%％]?|\d+(?:\.\d+)?[%％]/g, '<b>$&</b>');

// 動きを減らす設定にしているか
const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
// 押した手応え。対応している端末（おもに Android）だけ震える
function buzz(pattern = 10) { try { if (S.buzz && navigator.vibrate) navigator.vibrate(pattern); } catch (e) { /* 対応していない端末 */ } }
const canBuzz = () => !!navigator.vibrate && matchMedia('(pointer: coarse)').matches;

// 1つだけ選ぶ切り替え。items = [[値, 表示]]。選び直すと、白い札が前の場所から今の場所へすべる
const segAt = {}; // どの切り替えが、いつ、どこから動いたか（描き直しても続きから動くように覚えておく）

const seg = (act, label, items, cur, extra = '') => {
  const i = items.findIndex(([v]) => String(v) === String(cur)), key = act + extra, was = segAt[key], now = performance.now();
  if (!was || was.i !== i) segAt[key] = { i, from: was && was.i >= 0 ? was.i : i, at: now };
  const { from, at } = segAt[key], moving = i >= 0 && from !== i && now - at < 360;
  return `<div class="seg${i < 0 ? ' none' : ''}${moving ? ' slide' : ''}" role="group" aria-label="${esc(label)}" style="--n:${items.length};--i:${i};--from:${from};--late:${Math.round(at - now)}ms">${items.map(([v, l]) =>
    `<button type="button" data-act="${act}" data-v="${esc(v)}" ${extra} aria-pressed="${String(v) === String(cur)}">${esc(l)}</button>`).join('')}</div>`;
};
// 文字を大きくしていて入りきらない切り替えと図は、縦に並べる
function fitText() {
  for (const el of document.querySelectorAll(':is(.seg, .radar):not(.ghost *)')) {
    el.classList.remove('stack');
    if ([el, ...el.querySelectorAll('button')].some((x) => x.scrollWidth > x.clientWidth + 1)) el.classList.add('stack');
  }
}

// 選ぶ・外すを切り替えるチップ。選んでいるものには ✓ が付く
const chip = (act, on, label, data = '', ic = '') => `<button type="button" class="chip" data-act="${act}" ${data} aria-pressed="${!!on}">${on ? icon('check') : ic ? icon(ic) : ''}${esc(label)}</button>`;

const searchBox = (id, val, ph, label) => `<div class="search">${icon('search')}
  <input type="search" id="${id}" value="${esc(val)}" placeholder="${esc(ph)}" aria-label="${esc(label)}" enterkeyhint="search" autocomplete="off" autocapitalize="off" spellcheck="false">
  <button type="button" class="icon-btn" data-act="clearq" data-v="${id}" aria-label="検索の文字を消す" ${val ? '' : 'hidden'}>${icon('close')}</button></div>`;
const ownBtn = (act, v, name, on) => `<button type="button" class="own${justOwned === v ? ' just' : ''}" data-act="${act}" data-v="${esc(v)}" aria-pressed="${!!on}" aria-label="${esc(name)}を所持">${icon('own')}<span>所持</span></button>`;
let justOwned = null; // いま登録したばかりのもの（✓ をはずませる）

const acts = {};
let acted = null; // 最後に押した部品（シートを閉じたときに戻る場所）
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el || el.disabled || onPop) return; // onPop：戻っている途中。連打で戻りすぎるのを防ぐ
  acted = el;
  const f = acts[el.dataset.act];
  if (f) f(el, e);
});

// ---------------- データの解析 ----------------
// 「## 名前」+「- 項目: 値」形式を読む。同じ項目が複数あれば配列にする
function parseBlocks(text) {
  const out = [];
  let cur = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd();
    const h = line.match(/^## (.+)$/);
    if (h) { cur = { name: h[1].trim(), f: {} }; out.push(cur); continue; }
    if (!cur) continue;
    const m = line.match(/^- ([^:：]+)[:：]\s?(.*)$/);
    if (m) {
      const k = m[1].trim(), v = m[2].trim();
      if (k in cur.f) { if (!Array.isArray(cur.f[k])) cur.f[k] = [cur.f[k]]; cur.f[k].push(v); }
      else cur.f[k] = v;
    }
  }
  return out;
}

function parseStats(s) {
  const o = {};
  const re = /(武勇|知略|統率|政務|魅力|速度)\s+([\d.]+)\/([\d.]+)\/([\d.]+)/g;
  let m;
  while ((m = re.exec(s || ''))) o[m[1]] = { lv1: +m[2], grow: +m[3], lv50: +m[4] };
  return o;
}

function buildData() {
  const files = S.files;
  // 同名を優先し、なければ末尾一致（events_heigaku.md・generals_index.md は別用途なので除く）
  const find = (n) => {
    const keys = Object.keys(files);
    return keys.find((k) => k.toLowerCase() === n) ||
      keys.find((k) => k.toLowerCase().endsWith(n) && !/(events_heigaku|generals_index)\.md$/i.test(k));
  };
  const gk = find('generals.md'), tk = find('tactics.md'), rk = find('traits.md');
  S.generals = gk ? parseBlocks(files[gk]).map((b) => {
    const f = b.f;
    const traits = String(f['特性'] || '').split(' / ').filter(Boolean).map((t) => {
      const m = t.match(/^(無凸|\d凸)\s+(.+)$/);
      return m ? { lv: m[1], n: m[1] === '無凸' ? 0 : +m[1][0], name: m[2] } : { lv: '', n: 0, name: t };
    });
    return {
      name: b.name, slug: f.slug || b.name, kana: f['読み'] || '',
      star: f['星'] || '', faction: f['勢力'] || '', family: f['家門'] || '', cost: f['コスト'] || '',
      sex: f['性別'] || '', troop: f['兵種'] || '', tier: f['Tier'] || '', trend: f['Tier推移'] || '', debut: f['初出'] || '',
      stats: parseStats(f['属性']), unique: f['固有戦法'] || '', uniqueEffect: f['固有戦法効果'] || '',
      teach: f['伝授戦法'] || '', traits, tags: f['タグ'] || '', op: f['運用評価'] || '', opNote: f['運用メモ'] || '',
      forms: arr(f['推奨編成']), raw: f,
    };
  }) : [];
  // Tierの高い順 → 星 → 読み
  S.generals.sort((a, b) => tierRank(a.tier) - tierRank(b.tier) || (+b.star || 0) - (+a.star || 0) || a.kana.localeCompare(b.kana, 'ja'));
  S.tactics = tk ? parseBlocks(files[tk]).map((b) => {
    const f = b.f;
    return {
      name: b.name, slug: f.slug || b.name, rank: f['ランク'] || '', kind: f['種別'] || '', from: f['伝授元'] || '',
      source: f['入手'] || '', debut: f['初出'] || '', listTier: f['一覧Tier'] || '', evals: f['シーズン評価'] || '',
      effect: f['効果'] || '', note: f['解説'] || '',
    };
  }) : [];
  S.traits = {};
  if (rk) for (const b of parseBlocks(files[rk])) S.traits[b.name] = { name: b.name, effect: b.f['効果'] || '', cat: b.f['区分'] || '', type: b.f['分類'] || '' };
  const hk = find('heigaku.md');
  S.heigaku = hk ? parseBlocks(files[hk]).map((b) => ({
    name: b.name, system: b.f['系統'] || '', kind: b.f['区分'] || '', boost: b.f['強化'] || '',
    debut: b.f['初出'] || '', effect: b.f['効果'] || '', fit: b.f['向く武将'] || '',
  })) : [];
  // データに出てくる最新シーズン
  const nums = [...S.generals, ...S.tactics, ...S.heigaku].map((x) => seasonNum(x.debut));
  S.maxSeason = Math.max(1, ...nums);
  // 選んだシーズンが、データにあるシーズンより先なら、データの最新にそろえる
  if (S.generals.length && (!S.season.sel || S.season.sel > S.maxSeason)) S.season = { ...S.season, sel: S.maxSeason };

  S.warnings = validate(gk, tk, rk, hk);
  S.nameIndex = Object.fromEntries(S.generals.map((g) => [g.name, g]));
  S.tacticIndex = Object.fromEntries(S.tactics.map((t) => [t.name, t]));
  S.formations = collectFormations();
}

// 初出が空なら S1 扱い。S.season = { sel: 5, mode: upto（まで） | only（追加分だけ） | all（絞り込まない） }
function seasonNum(s) { const m = String(s || '').match(/S(\d+)/); return m ? +m[1] : 1; }

function seasonOk(debut, sel = S.season.sel, mode = S.season.mode) {
  if (mode === 'all') return true;
  const n = seasonNum(debut);
  return mode === 'only' ? n === sel : n <= sel;
}

function seasonLabel() {
  const s = S.season;
  return s.mode === 'all' ? '全シーズン' : s.mode === 'only' ? `S${s.sel}追加分` : `S${s.sel}まで`;
}

// 書式チェック（FORMAT.md の必須項目と書き方）。警告があっても読み込みは続ける
function validate(gk, tk, rk, hk) {
  const W = [];
  if (!gk) W.push('generals.md がありません（必須）');
  if (!tk) W.push('tactics.md がありません（戦法タブと戦法の所持判定が使えません）');
  if (!rk) W.push('traits.md がありません（特性の効果文が表示されません）');
  const dup = (list, file) => {
    const seen = new Set();
    for (const x of list) { if (seen.has(x.name)) W.push(`${file}: 「${x.name}」が重複しています`); seen.add(x.name); }
  };
  dup(S.generals, 'generals.md'); dup(S.tactics, 'tactics.md');
  const slugs = new Set();
  for (const g of S.generals) {
    const p = `武将「${g.name}」`;
    for (const [k, v] of [['星', g.star], ['勢力', g.faction], ['コスト', g.cost], ['兵種', g.troop], ['固有戦法', g.unique]]) {
      if (!v) W.push(`${p}: 必須項目「${k}」がありません`);
    }
    if (g.star && !/^[1-5]$/.test(g.star)) W.push(`${p}: 星は 1〜5 の数字で書きます（今: ${g.star}）`);
    if (g.cost && !/^\d+$/.test(g.cost)) W.push(`${p}: コストは数字で書きます（今: ${g.cost}）`);
    if (g.troop && g.troop !== 'なし' && !troopTypes(g).length) W.push(`${p}: 兵種に足軽・騎兵・弓兵・鉄砲・兵器が見つかりません（今: ${g.troop}）`);
    if (g.tier && !/^Tier[\d.]+$/.test(g.tier)) W.push(`${p}: Tier は「Tier0」「Tier1.5」の形で書きます（今: ${g.tier}）`);
    if (g.raw['属性'] && Object.keys(g.stats).length === 0) W.push(`${p}: 属性の書き方が違います（例: 武勇 89/2.08/190.9）`);
    for (const t of g.traits) {
      if (!t.lv) W.push(`${p}: 特性「${t.name}」に凸数がありません（例: 無凸 名前 / 1凸 名前）`);
      else if (rk && !S.traits[t.name]) W.push(`${p}: 特性「${t.name}」が traits.md にありません`);
    }
    for (const f of g.forms) {
      if (f.includes('スタダ')) continue;
      if (!/^\[[^\]]*\]\s*\S.*\s\+\s/.test(f)) W.push(`${p}: 推奨編成の書き方が違います（[ラベル] 武将A(戦法 ＋ 戦法) + 武将B(...) + ...）`);
    }
    if (slugs.has(g.slug)) W.push(`${p}: slug「${g.slug}」が他の武将と重複しています`);
    slugs.add(g.slug);
  }
  for (const t of S.tactics) {
    const p = `戦法「${t.name}」`;
    if (!t.rank) W.push(`${p}: 必須項目「ランク」がありません`);
    else if (!/^[SA]$/.test(t.rank)) W.push(`${p}: ランクは S か A で書きます（今: ${t.rank}）`);
    if (!t.kind) W.push(`${p}: 必須項目「種別」がありません`);
    if (!t.effect) W.push(`${p}: 必須項目「効果」がありません`);
  }
  for (const t of Object.values(S.traits)) if (!t.effect) W.push(`特性「${t.name}」: 必須項目「効果」がありません`);
  for (const h of S.heigaku) {
    const p = `兵学「${h.name}」`;
    for (const [k, v] of [['系統', h.system], ['区分', h.kind], ['効果', h.effect]]) if (!v) W.push(`${p}: 必須項目「${k}」がありません`);
  }
  for (const x of [...S.generals.map((g) => ['武将', g]), ...S.tactics.map((t) => ['戦法', t]), ...S.heigaku.map((h) => ['兵学', h])]) {
    if (x[1].debut && !/^S\d+$/.test(x[1].debut)) W.push(`${x[0]}「${x[1].name}」: 初出は「S1」「S2」の形で書きます（今: ${x[1].debut}）`);
  }
  return W;
}

// 各武将の「推奨編成」行を集め、重複を除いた編成リストにする
// 行の形：[S5 推奨編成 Tier0] 武将A(戦法1 ＋ 戦法2) + 武将B(...) + 武将C(...)。スタダ編成は説明文なので除く
function collectFormations() {
  const seen = new Map();
  for (const g of S.generals) {
    for (const line of g.forms) {
      if (line.includes('スタダ')) continue;
      const m = line.match(/^\[([^\]]*)\]\s*(.+)$/);
      if (!m) continue;
      const label = m[1];
      const members = m[2].split(' + ').map((s) => {
        const mm = s.trim().match(/^(.+?)\((.*)\)$/);
        const name = (mm ? mm[1] : s).trim();
        const tactics = mm ? mm[2].split(/\s*＋\s*/).map((x) => x.trim()).filter(Boolean) : [];
        return { name, alts: name.split('/').map((x) => x.trim()), tactics };
      });
      if (members.length < 2) continue;
      const key = members.map((x) => x.name + ':' + x.tactics.join('+')).sort().join('|');
      const season = (label.match(/^S(\d)/) || [])[1] || '0';
      const tier = (label.match(/Tier([\d.]+)/) || [])[1];
      if (!seen.has(key)) seen.set(key, { label, season: +season, tier: tier != null ? +tier : 9, members });
    }
  }
  return [...seen.values()].sort((a, b) => b.season - a.season || a.tier - b.tier);
}

function availGeneral(g, n) { return !g || isOwnedG(g) || seasonOk(g.debut, n, 'upto'); }

function availTactic(t, n) { return !t || isOwnedT(t) || seasonOk(t.debut, n, 'upto'); }

function formationInSeason(f, n) {
  return f.members.every((m) =>
    m.alts.some((a) => availGeneral(S.nameIndex[a], n)) &&
    m.tactics.every((t) => availTactic(S.tacticIndex[t], n)));
}

function formationText(f) {
  return `[${f.label}] ` + f.members.map((m) => (m.tactics.length ? `${m.name}(${m.tactics.join(' ＋ ')})` : m.name)).join(' + ');
}

function formationsOf(g, n) {
  return (S.formations || []).filter((f) => f.members.some((m) => m.alts.includes(g.name)) && (n == null || formationInSeason(f, n)));
}

function evalFormation(f) {
  const byName = S.nameIndex;
  const res = { missingG: [], missingT: [], members: [] };
  for (const m of f.members) {
    const g = m.alts.map((n) => byName[n]).find((x) => x && isOwnedG(x));
    const owned = !!g;
    if (!owned) res.missingG.push(m.name);
    const tac = m.tactics.map((t) => {
      const known = S.tacticIndex[t];
      // 伝授戦法の一覧にない名前（その武将の固有戦法など）は判定しない
      const ok = !known || isOwnedT(known);
      if (!ok) res.missingT.push(t);
      return { name: t, ok };
    });
    res.members.push({ ...m, owned, slug: (g || m.alts.map((n) => byName[n]).find(Boolean) || {}).slug, tac });
  }
  return res;
}

function tierRank(t) { const m = String(t).match(/([\d.]+)/); return m ? parseFloat(m[1]) : 99; }

function troopTypes(g) { return [...String(g.troop).matchAll(/(足軽|騎兵|弓兵|鉄砲|兵器)/g)].map((m) => m[1]); }

// ---------------- シートと戻る操作 ----------------
// シートや確認を開くたびに履歴を1つ積む。Android の戻る・iPhone の端からのスワイプ・Esc・✕ は、
// どれも「履歴を1つ戻る」を通って閉じるので、戻る操作でアプリごと閉じてしまうことがない。
const layers = [];
const topLayer = () => layers[layers.length - 1];
const sheetLayers = () => layers.filter((l) => l.type === 'sheet');
let shownSheet = null, histOk = true, onPop = null;
// 閉じた画面の見た目だけを残して動かし、終わったら消す。本体はすぐ片付くので、次の操作を待たせない
function ghost(el, cls) {
  if (el.hidden || calm()) return;
  const g = el.cloneNode(true), body = el.querySelector('.sheet-body'), y = body ? body.scrollTop : 0;
  for (const x of [g, ...g.querySelectorAll('[id]')]) x.removeAttribute('id');
  g.removeAttribute('role'); g.inert = true; g.setAttribute('aria-hidden', 'true');
  g.classList.remove('in', 'push', 'pop'); g.classList.add('ghost', cls);
  el.after(g);
  if (y) g.querySelector('.sheet-body').scrollTop = y;
  g.addEventListener('animationend', (e) => { if (e.target === g) g.remove(); });
  setTimeout(() => g.remove(), 700);
}
// 同じ部品の動きを、最初からもう一度始める
function play(el, cls) { el.classList.remove('in', 'push', 'pop'); void el.offsetWidth; el.classList.add(cls); }

function pushHist(tab) {
  if (!histOk) return;
  try { history.pushState({ tab, depth: layers.length }, ''); } catch (e) { histOk = false; }
}
function setHist(tab) {
  if (!histOk) return;
  try { history.replaceState({ tab, depth: layers.length }, ''); } catch (e) { histOk = false; }
}
// 履歴を n 戻し、画面が want の状態になるのを待つ
function traverse(n, want) {
  if (!n) return Promise.resolve(); // history.go(0) は再読み込みになる
  if (!histOk) { syncTo(want); return Promise.resolve(); }
  return new Promise((res) => {
    const t = setTimeout(() => { onPop = null; syncTo(want); res(); }, 600);
    onPop = () => { clearTimeout(t); res(); };
    history.go(-n);
  });
}
// 短い時間に開閉しすぎると、ブラウザが履歴の追加を黙って断る。そのまま戻るとアプリから出てしまうので、画面とずれていないか見る
const inStep = () => !!history.state && history.state.tab === S.tab && history.state.depth === layers.length;
function goBack(n = 1) {
  const want = { tab: S.tab, depth: Math.max(0, layers.length - n) };
  if (!histOk || inStep()) return traverse(n, want);
  syncTo(want); setHist(S.tab);
  return Promise.resolve();
}
function syncTo(st) {
  while (layers.length > st.depth) popLayer();
  if (st.tab !== S.tab) showTab(st.tab);
}
window.addEventListener('popstate', (e) => {
  const st = e.state && e.state.tab ? e.state : { tab: 'home', depth: 0 };
  syncTo(st);
  if (layers.length < st.depth) setHist(st.tab); // 「進む」で、もう閉じたシートの履歴に来たとき
  const f = onPop; onPop = null; if (f) f();
});

// 描き直しても同じ部品に戻れるように、部品を選び直すための目印を作る
function focusKey(el) {
  if (!el || el === document.body) return null;
  if (el.id) return '#' + CSS.escape(el.id);
  const d = Object.entries(el.dataset || {});
  return d.length ? el.tagName.toLowerCase() + d.map(([k, v]) => `[data-${k}="${CSS.escape(v)}"]`).join('') : null;
}
function focusBack(key) {
  const el = key && document.querySelector(key);
  if (el) el.focus({ preventScroll: true });
}

// view() は { title, html, foot, hero, tone } を返す。hero があると、先頭を tone の色で染める。重ねて開くと「前に戻る」が付く
function openSheet(view, opt = {}) {
  const cur = topLayer();
  if (cur && cur.type === 'sheet') cur.scroll = $('#sheetBody').scrollTop;
  layers.push({ type: 'sheet', view, from: focusKey(acted), scroll: 0, ...opt });
  pushHist(S.tab);
  paintLayers();
  $('#sheet').focus({ preventScroll: true });
  const sel = opt.picker && !opt.picker.multi && $('#sheetBody .opt[aria-pressed="true"]');
  if (sel) sel.scrollIntoView({ block: 'center' });
}
function drawSheet(l) {
  const v = l.view(), nested = sheetLayers().length > 1, sheet = $('#sheet');
  $('#sheetHead').innerHTML = `${nested ? `<button type="button" class="icon-btn back" data-act="back" aria-label="前に戻る">${icon('back')}</button>` : ''}
    <h2 id="sheetTitle">${esc(v.title)}</h2>
    <button type="button" class="icon-btn close" data-act="closeAll" aria-label="閉じる">${icon('close')}</button>`;
  $('#sheetBody').innerHTML = `${v.hero ? `<div class="shero on-ai">${v.hero}</div>` : ''}${v.html}`;
  $('#sheetBody').classList.toggle('nofoot', !v.foot);
  sheet.classList.toggle('toned', !!v.hero);
  sheet.style.setProperty('--tone', v.tone || 'var(--ai-2)');
  sheet.classList.toggle('tall', !!(v.hero || (l.picker && l.picker.ph))); // 検索で候補が減っても検索欄の位置が動かないように
  $('#sheetFoot').innerHTML = v.foot || '';
  fitText();
}

function refreshSheet() {
  const l = topLayer();
  if (!l || l.type !== 'sheet') return;
  const b = $('#sheetBody'), y = b.scrollTop, f = focusKey(document.activeElement);
  $('#sheet').classList.remove('in', 'push', 'pop'); // 開いたときの動きを、描き直すたびに繰り返さない
  drawSheet(l);
  b.scrollTop = y;
  focusBack(f);
}
function paintLayers() {
  const list = sheetLayers(), sheet = list[list.length - 1] || null, dlg = topLayer() && topLayer().type === 'dialog';
  const el = $('#sheet'), bg = $('#sheetBg'), changed = sheet !== shownSheet;
  const deeper = changed && sheet && shownSheet && list.includes(shownSheet); // 重ねて開いたか、前に戻ったか
  if (changed && shownSheet) {
    ghost(el, !sheet ? 'down' : deeper ? 'under' : 'right');
    if (!sheet) ghost(bg, 'fade');
  }
  if (!dlg) for (const id of ['#dialog', '#dialogBg']) ghost($(id), 'fade');
  el.style.transform = bg.style.opacity = '';
  el.hidden = bg.hidden = !sheet;
  // 隠れている間はスクロール位置を変えられないので、出してから中身と位置を入れる
  if (sheet && changed) {
    el.classList.remove('past'); // 前の画面の名前が、上の帯に残って見えないように
    drawSheet(sheet);
    $('#sheetBody').scrollTop = sheet.scroll;
    pastHero();
    play(el, !shownSheet ? 'in' : deeper ? 'push' : 'pop');
  }
  shownSheet = sheet;
  $('#dialog').hidden = $('#dialogBg').hidden = !dlg;
  for (const id of ['appbar', 'view', 'actionbar', 'tabbar']) $('#' + id).inert = layers.length > 0;
  $('#sheet').inert = !!dlg;
  document.body.classList.toggle('locked', layers.length > 0);
  placeToast();
}
// 詳細を下へ送って先頭の名前が隠れたら、上の帯に名前を出す
function pastHero() { $('#sheet').classList.toggle('past', $('#sheetBody').scrollTop > ($('#sheet').classList.contains('toned') ? 72 : 4)); }

function popLayer() {
  const l = layers.pop();
  paintLayers();
  if (!layers.length && S.dirty) render();
  focusBack(l.from);
  if (l.done) l.done(!!l.answer);
}
acts.back = () => goBack();
acts.closeAll = () => goBack(layers.length);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && layers.length && !onPop) { e.preventDefault(); goBack(); }
  if (e.key === 'Enter' && !e.isComposing && e.target.type === 'search') e.target.blur(); // 検索キーでキーボードを閉じる
});

// 上の帯か、いちばん上まで送った中身を、下に払うとシートを閉じる
function bindSheetDrag() {
  const sheet = $('#sheet'), head = $('#sheetHead'), body = $('#sheetBody'), bg = $('#sheetBg');
  let y0 = null, t0 = 0, dy = 0, h = 1;
  const start = (y, t) => { y0 = y; t0 = t; dy = 0; h = sheet.offsetHeight || 1; sheet.classList.add('drag'); };
  const move = (y) => { dy = Math.max(0, y - y0); sheet.style.transform = `translateY(${dy}px)`; bg.style.opacity = 1 - Math.min(.8, dy / h); };
  const end = (t) => {
    if (y0 == null) return;
    const speed = dy / Math.max(1, t - t0);
    y0 = null; sheet.classList.remove('drag');
    if (!onPop && layers.length && (dy > 120 || (dy > 24 && speed > .6))) acts.closeAll(); else sheet.style.transform = bg.style.opacity = '';
  };
  head.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button') || e.button > 0) return;
    start(e.clientY, e.timeStamp);
    try { head.setPointerCapture(e.pointerId); } catch (err) { /* 掴めなくても動きは追える */ }
  });
  head.addEventListener('pointermove', (e) => { if (y0 != null) move(e.clientY); });
  for (const type of ['pointerup', 'pointercancel']) head.addEventListener(type, (e) => end(e.timeStamp));

  let at = null, pull = false; // 中身を指で引いているとき
  body.addEventListener('touchstart', (e) => {
    pull = false;
    at = e.touches.length === 1 && body.scrollTop <= 0 && !e.target.closest('.prompt,input,textarea') ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null;
  }, { passive: true });
  body.addEventListener('touchmove', (e) => {
    if (!at) return;
    const { clientX: x, clientY: y } = e.touches[0];
    if (!pull) {
      if (y - at.y < 4 && Math.abs(x - at.x) < 4) return; // 押しただけの指のぶれ
      if (y <= at.y || Math.abs(x - at.x) > y - at.y || !e.cancelable) { at = null; return; } // 上や横への動きは、ふつうのスクロール
      pull = true; start(at.y, e.timeStamp);
    }
    e.preventDefault(); move(y);
  }, { passive: false });
  for (const type of ['touchend', 'touchcancel']) body.addEventListener(type, (e) => { at = null; if (pull) { pull = false; end(e.timeStamp); } });
  body.addEventListener('scroll', pastHero, { passive: true });
}

// ---------------- 知らせと確認 ----------------
// 軽い知らせ。undo を渡すと「元に戻す」が付き、長めに出す。ok を渡すと ✓ が付く

function toast(msg, { undo, ok } = {}) {
  const t = $('#toast');
  toast.undo = undo || null;
  t.innerHTML = `${ok ? icon('check') : ''}<span>${esc(msg)}</span>${undo ? '<button type="button" data-act="undo">元に戻す</button>' : ''}`;
  t.hidden = false;
  play(t, 'in');
  // 読み上げは、いつも画面にある #live の文字を差し替えて伝える（隠れていた部品は読まれないことがあるため）
  $('#live').textContent = '';
  setTimeout(() => { $('#live').textContent = msg; }, 50);
  placeToast();
  clearTimeout(toast.t);
  toast.t = setTimeout(hideToast, undo ? 8000 : 4000);
}

function hideToast() { ghost($('#toast'), 'fade'); $('#toast').hidden = true; toast.undo = null; }

function placeToast() {
  const under = sheetLayers().length ? $('#sheetFoot').offsetHeight : $('#tabbar').offsetHeight + $('#actionbar').offsetHeight;
  $('#toast').style.bottom = `calc(${under + 16}px + var(--kb, 0px))`;
}
acts.undo = () => { const f = toast.undo; hideToast(); if (f) { f(); toast('元に戻しました'); } };

// 取り消せない操作の前にだけ出す確認。ボタンは「OK」ではなく、何が起きるかを書く
function ask({ title, body, ok, danger }) {
  return new Promise((done) => {
    $('#dialog').innerHTML = `<h2 id="dialogTitle">${esc(title)}</h2><p id="dialogBody">${esc(body)}</p>
      <div class="btn-row"><button type="button" class="btn ${danger ? '' : 'text'}" data-act="back">キャンセル</button>
      <button type="button" class="btn ${danger ? 'danger' : 'primary'}" data-act="yes">${esc(ok)}</button></div>`;
    layers.push({ type: 'dialog', done, from: focusKey(acted) });
    pushHist(S.tab);
    paintLayers();
    $('#dialog [data-act="back"]').focus({ preventScroll: true });
  });
}
acts.yes = () => { topLayer().answer = true; goBack(); };

// ---------------- 画面の切り替え ----------------
// 履歴は「ホーム → ほかのタブ」の2段だけにする。どのタブからでも、戻る操作でまずホームに戻る
function showTab(tab, { top = false } = {}) {
  S.scroll[S.tab] = window.scrollY;
  S.tab = tab;
  render();
  window.scrollTo(0, top ? 0 : S.scroll[tab] || 0);
  enter();
}
// 画面を切り替えたときだけ、中身を下から順に浮かび上がらせる（同じ画面の描き直しでは動かさない）
function enter() {
  const v = $('#view');
  v.classList.remove('enter'); void v.offsetWidth; v.classList.add('enter');
  clearTimeout(enter.t); enter.t = setTimeout(() => v.classList.remove('enter'), 700);
}

async function goTab(tab, opt = {}) {
  if (layers.length) await goBack(layers.length);
  if (tab === S.tab) { render(); if (opt.top) window.scrollTo(0, 0); return; }
  if (tab === 'home' && histOk) {
    if (inStep()) await traverse(1, { tab: 'home', depth: 0 });
    if (!history.state || history.state.tab !== 'home') setHist('home'); // 「進む」を使ったあとは、1つ戻ってもホームの記録とは限らない
    if (S.tab !== 'home') showTab('home');
    return;
  }
  if (S.tab === 'home') pushHist(tab); else setHist(tab);
  showTab(tab, opt);
}
acts.tab = (el) => {
  const tab = el.dataset.v, bar = !!el.closest('#tabbar');
  if (tab === S.tab && bar) { window.scrollTo({ top: 0, behavior: 'smooth' }); return; }
  goTab(tab, { top: !bar });
};

function updateStatus() {
  const n = countOwned();
  $('#dataStatus').textContent = S.generals.length ? `所持 武将${n.g}・戦法${n.t}` : '';
}
function render() {
  S.dirty = false;
  updateStatus();
  document.body.dataset.tab = S.tab;
  $('#title').textContent = TITLES[S.tab];
  document.querySelectorAll('#tabbar button').forEach((b, i) => {
    if (b.dataset.v !== S.tab) { b.removeAttribute('aria-current'); return; }
    b.setAttribute('aria-current', 'page');
    $('#tabbar').style.setProperty('--tab', i);
  });
  const v = $('#view'), bar = $('#actionbar');
  for (const r of v.querySelectorAll('.reel')) S.reels[r.dataset.k] = r.scrollLeft; // 横に送った位置も保つ
  v.removeAttribute('aria-busy');
  bar.hidden = true; bar.innerHTML = '';
  if (S.tab === 'settings') renderSettings(v);
  else if (!S.generals.length) v.innerHTML = noDataHtml();
  else ({ home: renderHome, generals: renderList, tactics: renderList, request: renderRequest })[S.tab](v);
  if (!store.ok) {
    v.insertAdjacentHTML('afterbegin', `<div class="banner" role="alert"><b>この端末には保存できません</b>
      閉じると、手持ちの登録が消えます。プライベートブラウズをやめるか、設定の「控えを書き出す」で残してください。</div>`);
  }
  for (const r of v.querySelectorAll('.reel')) r.scrollLeft = S.reels[r.dataset.k] || 0;
  measureBars();
}

// 上下のバーの高さは文字サイズや中身で変わるので、測った値を CSS に渡す（本文がバーに隠れないように）
function measureBars() {
  const root = document.documentElement.style;
  root.setProperty('--bar-h', `${$('#appbar').offsetHeight}px`);
  root.setProperty('--tab-h', `${$('#tabbar').offsetHeight}px`);
  root.setProperty('--act-h', `${$('#actionbar').offsetHeight}px`);
  fitText();
}

const loadBtn = () => `<button type="button" class="btn primary" data-act="files">${S.busy ? '読み込んでいます…' : 'md ファイルを選択'}</button>`;
// 操作の札（設定）：アイコン・名前・ひとことで、押すと何が起きるかを先に見せる
const actCard = (act, ic, label, sub, cls = '', end = '') => `<button type="button" class="act ${cls}" data-act="${act}">${tile(icon(ic))}<span class="t"><b>${label}</b><span class="cap">${sub}</span></span>${end}</button>`;
function loadErrorHtml() {
  const e = S.loadError;
  return e ? `<div class="banner" role="alert"><b>${esc(e.msg)}</b>${esc(e.how)}${e.picked && e.picked.length ? `<br>選んだファイル：${esc(e.picked.join('、'))}` : ''}</div>` : '';
}
const importErrorHtml = () => (S.importError ? `<div class="banner" role="alert" id="importError"><b>手持ちの控えではないようです</b>
  「${esc(S.importError)}」には手持ちの登録が入っていません。設定の「控えを書き出す」で作った .json ファイルを選んでください。</div>` : '');
function noDataHtml() {
  return `<div class="empty">${cluster([])}<h2>まず、武将のデータを読み込みます</h2>
    <p>手持ちの武将から組める編成を探し、Claudeに編成を頼む文章を作るツールです。</p>
    ${loadErrorHtml()}
    <div class="btn-row">${loadBtn()}<button type="button" class="btn text" data-act="sample">サンプルで試す</button></div>
    <p class="cap">generals.md・tactics.md・traits.md・heigaku.md をまとめて選びます。ファイルはこの端末の中にだけ保存されます。</p></div>`;
}

// ---------------- 手持ちの変更 ----------------
function setOwnG(slug, totsu) { // totsu が null なら未所持にする
  if (totsu == null) delete S.owned.generals[slug]; else S.owned.generals[slug] = { totsu };
  saveOwned(); afterOwn(slug);
}
function setOwnT(name, on) {
  if (on) S.owned.tactics[name] = true; else delete S.owned.tactics[name];
  saveOwned(); afterOwn(name);
}
// 一覧では押した行だけを描き直す（並びと位置が動かないので、押し間違えてもすぐ直せる）
function afterOwn(key) {
  updateStatus();
  const f = focusKey(document.activeElement), row = document.querySelector(`#list [data-row="${CSS.escape(key)}"]`);
  if (row) {
    row.innerHTML = S.tab === 'generals' ? generalRow(S.generals.find((g) => g.slug === key)) : tacticRow(S.tacticIndex[key]);
    row.classList.toggle('just', justOwned === key);
  }
  if (layers.length) { S.dirty = S.dirty || !row; refreshSheet(); } else if (!row) render();
  focusBack(f);
  justOwned = null;
}

// 登録したものがブラウザの都合で消されにくいように頼む（最初に登録したときに1回だけ）
function keepStorage() {
  if (keepStorage.done) return;
  keepStorage.done = true;
  try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {}); } catch (e) { /* 対応していない端末 */ }
}
acts.own = (el) => {
  const g = S.generals.find((x) => x.slug === el.dataset.v), o = S.owned.generals[g.slug];
  if (!o) { buzz(); justOwned = g.slug; setOwnG(g.slug, 0); keepStorage(); return; }
  setOwnG(g.slug, null);
  toast(`${g.name}${o.totsu ? `（${o.totsu}凸）` : ''}を未所持にしました`, { undo: () => setOwnG(g.slug, o.totsu || 0) });
};

acts.ownt = (el) => {
  const n = el.dataset.v;
  if (!S.owned.tactics[n]) { buzz(); justOwned = n; setOwnT(n, true); keepStorage(); return; }
  setOwnT(n, false);
  toast(`${n}を未所持にしました`, { undo: () => setOwnT(n, true) });
};

acts.totsu = (el) => { buzz(); if (!S.owned.generals[el.dataset.slug]) justOwned = el.dataset.slug; setOwnG(el.dataset.slug, +el.dataset.v); keepStorage(); };

// ---------------- ホーム ----------------
function renderHome(v) {
  const ownedG = S.generals.filter(isOwnedG), ownedT = S.tactics.filter(isOwnedT);
  if (!ownedG.length) {
    v.innerHTML = `<div class="empty">${cluster([], { mark: '＋' })}<h2>手持ちの武将を登録します</h2>
      <p>登録すると、組める編成がここに出て、Claudeに編成を頼む文章も作れます。</p>
      ${importErrorHtml()}
      <div class="btn-row"><button type="button" class="btn primary" data-act="tab" data-v="generals">武将を登録する</button>
      <button type="button" class="btn text" data-act="import">控え（JSON）から読み込む</button></div>
      <p class="cap">武将${S.generals.length}名・戦法${S.tactics.length}件のデータを読み込み済みです。</p></div>`;
    return;
  }
  const { ready, near } = S.homeItems = homeForms(), why = notReady();
  const cards = (items, id) => `<div class="reel" data-k="${id}">${items.slice(0, HOME_LIMIT).map((x, i) => formationCard(x, id, i)).join('')}</div>
    ${items.length > HOME_LIMIT ? `<button type="button" class="btn text wide" data-act="allForms" data-v="${id}">すべて表示（${items.length}件）</button>` : ''}`;

  const share = (own, all) => `<span class="bar"><i style="--v:${all ? own / all : 0}"></i></span>`;
  const count = (label, own, all) => `<div><dt class="cap">${label}</dt><dd><span><b>${own}</b><span class="cap">/${all}</span></span>${share(own, all)}</dd></div>`;
  const is5 = (g) => g.star === '5';
  const factions = uniq(S.generals.map((g) => g.faction)).map((f) => {
    const of = (list) => list.filter((g) => g.faction === f).length;
    return `<li class="bar-row cap"><span>${hx('', f)}${esc(f)}</span>${share(of(ownedG), of(S.generals))}<span class="num">${of(ownedG)}/${of(S.generals)}</span></li>`;
  }).join('');

  const memo = (id, label, list) => (list.length ? `<h3 class="cap">${label}</h3><div class="reel faces" data-k="${id}">${list.map((g) => {
    const n = S.owned.generals[g.slug].totsu;
    return faceBtn(g, n ? `${n}凸` : '');
  }).join('')}</div>` : '');
  const memos = memo('totsu', 'ランクアップ（凸）を優先', ownedG.filter((g) => /凸 ◎/.test(g.op))) + memo('fodder', '素材にしてよい', ownedG.filter((g) => /素材 ◎/.test(g.op)));

  v.innerHTML = `
    <section class="hero on-ai">
      <div class="hero-main">${cluster(reqFaces())}<div><h2>${KIND[kindOf()].title}</h2><p class="cap">今の条件：${esc(reqSummary()).replace(/／/g, '／<wbr>')}</p></div></div>
      <div class="act-row">${why ? '<button type="button" class="btn primary" data-act="tab" data-v="request">条件を決める</button>'
        : `<button type="button" class="btn" data-act="tab" data-v="request">条件を変える</button>${copyBtn()}`}</div>
    </section>

    <section class="group">
      <div class="group-head"><h2>すぐ組める推奨編成<span class="cap num">${ready.length}件</span></h2>${seasonChip()}</div>
      <p class="cap">${ready.length ? `3人とも手持ちにいる編成です。<span class="miss">点線</span>は、まだ持っていない戦法です。`
        : `3人とも手持ちにいる編成は、まだありません。${near.length ? 'あと1人で組める編成を下に出しています。' : ''}`}</p>
      ${ready.length ? cards(ready, 'ready') : ''}
    </section>

    ${near.length ? `<section class="group">
      <div class="group-head"><h2>あと1人で組める編成<span class="cap num">${near.length}件</span></h2></div>
      <p class="cap"><span class="miss">点線</span>は、まだ持っていない武将と戦法です。</p>
      ${cards(near, 'near')}
    </section>` : ''}

    <section class="group">
      <div class="group-head"><h2>手持ち</h2></div>
      <div class="card" id="counts"><dl class="stats">${count('武将', ownedG.length, S.generals.length)}${count('うち★5', ownedG.filter(is5).length, S.generals.filter(is5).length)}${count('伝授戦法', ownedT.length, S.tactics.length)}</dl>
        <ul class="meters" aria-label="勢力ごとの所持数">${factions}</ul></div>
    </section>

    ${memos ? `<section class="group"><div class="group-head"><h2>育成メモ</h2></div><p class="cap">データの運用評価をもとにしています。</p>${memos}</section>` : ''}

    <div class="group foot-note"><p class="cap">データの読み込み：${esc((S.loadedAt || '不明').split(' ')[0])}</p>
      <button type="button" class="btn text edge" data-act="tab" data-v="settings">データを更新</button></div>`;
  growBars($('#counts'));
}
// 選んだシーズンまでの武将・戦法と手持ちだけで組める編成（ready）と、武将があと1人で組める編成（near）
function homeForms() {
  const evals = (S.formations || []).filter((f) => S.season.mode === 'all' || formationInSeason(f, S.season.sel)).map((f) => ({ f, e: evalFormation(f) }));
  return { ready: evals.filter((x) => x.e.missingG.length === 0), near: evals.filter((x) => x.e.missingG.length === 1) };
}
// 今の依頼に入っている3人。まだ決めていない枠は空になる
function reqFaces() {
  const squads = kindOf() === 'fixed' ? fixedSquads() : evalSquads().map((sq) => sq.map((s) => s.name));
  const names = kindOf() === 'build' ? S.req.must : squads.find((sq) => sq.some(Boolean)) || [];
  return [0, 1, 2].map((i) => S.nameIndex[names[i]]);
}
// 手持ちのグラフは、初めて画面に入ったときに 0 から伸ばす
function growBars(card) {
  if (S.grown || calm() || !window.IntersectionObserver) return;
  card.classList.add('wait');
  const io = new IntersectionObserver((list) => {
    if (!list.some((x) => x.isIntersecting)) return;
    io.disconnect(); S.grown = true; card.classList.replace('wait', 'grow');
  }, { rootMargin: '0px 0px -90px' });
  io.observe(card);
}

acts.allForms = (el) => {
  const id = el.dataset.v;
  openSheet(() => {
    const list = homeForms()[id];
    return {
      title: id === 'ready' ? 'すぐ組める推奨編成' : 'あと1人で組める編成',
      html: `<p class="cap lead">${list.length}件（${seasonLabel()}）。<span class="miss">点線</span>は、まだ持っていないものです。</p><ul class="rows">${list.map((x) => formRow(x.f)).join('')}</ul>`,
    };
  });
};

const missMark = (name, ok) => (ok ? esc(name) : `<span class="miss">${esc(name)}</span>${vh('（未所持）')}`);
const tierOf = (f) => (f.label.match(/Tier[\d.]+/) || [''])[0];
const formLabel = (f) => `${tierTag(tierOf(f))}<span class="cap">${esc(f.label.replace(tierOf(f), '').trim())}</span>`;
const formTactics = (m) => m.tac.map((t) => missMark(t.name, t.ok)).join(' ＋ ');
// 編成の3人を、札に描く形にする（別案のある枠は、持っているほうの武将にする）
const formFaces = (e) => e.members.map((m) => {
  const g = S.generals.find((x) => x.slug === m.slug);
  return { name: g ? g.name : m.name, faction: g ? g.faction : '', off: !m.owned };
});
function formationCard(x, id, i) {
  const faces = formFaces(x.e);
  return `<button type="button" class="fcard" data-act="formation" data-v="${id}" data-i="${i}">
    <span class="fcard-head">${formLabel(x.f)}${icon('chev')}</span>
    ${x.e.members.map((m, j) => `<span class="fmem">${hx(faces[j].name, faces[j].faction, { off: faces[j].off, cls: 's' })}<span><b>${missMark(m.name, m.owned)}</b><span class="cap">${formTactics(m)}</span></span></span>`).join('')}
  </button>`;
}
// 編成の1行（詳細や「すべて表示」の中で使う）
function formRow(f) {
  const e = evalFormation(f);
  return `<li><button type="button" class="link" data-act="openForm" data-i="${S.formations.indexOf(f)}">${cluster(formFaces(e), { cls: 's' })}
    <span class="t"><span class="row-title">${formLabel(f)}</span><span>${e.members.map((m) => missMark(m.name, m.owned)).join('・')}</span></span>${icon('chev')}</button></li>`;
}
const faceBtn = (g, tag = '') => `<button type="button" class="face" data-act="general" data-v="${esc(g.slug)}">${hxG(g)}<span class="cap">${esc(g.name)}</span>${tag ? `<span class="tag own-tag">${tag}</span>` : ''}</button>`;

const troopNote = (gs) => {
  if (gs.length < 3) return '';
  const common = TROOPS.filter((t) => gs.every((g) => troopTypes(g).includes(t)));
  return common.length ? `${common.join('・')}がそろう` : '兵種はそろわない';
};
const sumCost = (gs) => gs.reduce((a, g) => a + (+g.cost || 0), 0);
const ownedName = (m) => m.alts.find((n) => S.nameIndex[n] && isOwnedG(S.nameIndex[n])) || m.name;

function openFormation(f) {
  openSheet(() => {
    const e = evalFormation(f), gs = e.members.map((m) => S.generals.find((g) => g.slug === m.slug)).filter(Boolean), faces = formFaces(e);
    const missT = [...new Set(e.missingT)];
    return {
      title: f.label,
      hero: `${cluster(faces)}<div><p class="name" aria-hidden="true">${esc(f.label)}</p><p class="cap">合計COST ${sumCost(gs)}${gs.length === 3 ? `・${troopNote(gs)}` : ''}</p></div>`,
      html: `<ul class="rows">${e.members.map((m, i) => {
          const g = S.generals.find((y) => y.slug === m.slug);
          return `<li><button type="button" class="link" ${g ? `data-act="general" data-v="${esc(g.slug)}"` : 'disabled'}>${hx(faces[i].name, faces[i].faction, { off: faces[i].off })}<span class="t">
            <span class="row-title"><b>${esc(m.name)}</b>${m.owned ? '' : '<span class="tag warn-tag">未所持</span>'}</span>
            ${g ? `<span class="cap">COST${esc(g.cost)}・${troopText(g)}</span>` : ''}
            <span class="cap">${formTactics(m)}</span></span>${g ? icon('chev') : ''}</button></li>`;
        }).join('')}</ul>
        ${missT.length ? `<h3>まだ持っていない戦法</h3><ul class="rows">${missT.map((n) => tacticLink(n)).join('')}</ul>` : ''}`,
      foot: e.missingG.length
        ? '<button type="button" class="btn primary" data-act="useForm">この編成をもとに依頼を作る</button>'
        : '<button type="button" class="btn" data-act="useForm">編成を頼む</button><button type="button" class="btn primary" data-act="fixForm">戦法・兵学を頼む</button>',
    };
  }, { formation: f });
}

acts.formation = (el) => openFormation(S.homeItems[el.dataset.v][+el.dataset.i].f);
acts.openForm = (el) => openFormation(S.formations[+el.dataset.i]);

// 依頼の条件を書き換えて依頼タブへ移る。前の条件には「元に戻す」で戻れる
async function useRequest(change, msg) {
  const prev = clone(S.req);
  change(S.req);
  saveReq();
  await goTab('request', { top: true });
  toast(msg, { undo: () => { S.req = prev; saveReq(); render(); } });
}
acts.fixForm = () => {
  const names = evalFormation(topLayer().formation).members.map(ownedName);
  useRequest((r) => { setKind('fixed'); r.fixed = [names]; }, '第1部隊に入れました');
};
acts.useForm = () => {
  const e = evalFormation(topLayer().formation);
  useRequest((r) => {
    setKind('build');
    r.must = e.members.filter((m) => m.owned).map(ownedName);
    r.squads = 1;
    r.extra = `推奨編成「${e.members.map((m) => `${m.name}(${m.tactics.join('＋')})`).join(' + ')}」をベースに検討してください。`;
  }, '編成の条件に入れました');
};

// ---------------- 一覧（武将・戦法・兵学） ----------------
const uniq = (list) => [...new Set(list.filter(Boolean))];
const byTier = (a, b) => tierRank(a) - tierRank(b);
const inQuery = (q, hay) => norm(q).split(/\s+/).filter(Boolean).every((w) => hay.includes(w));
const hayG = (g) => g.hay || (g.hay = norm([g.name, g.kana, g.unique, g.teach, g.tags, g.family].join(' ')));
const hayT = (t) => t.hay || (t.hay = norm([t.name, t.kind, t.from, t.effect].join(' ')));
const hayH = (h) => h.hay || (h.hay = norm([h.name, h.system, h.effect, h.fit].join(' ')));

// 所持しているものは、シーズンに関係なく出す（限定配布などで先のシーズンのものを持っていることがあるため）
function filteredGenerals() {
  const f = S.gf, any = (key, val) => !f[key].length || f[key].includes(val);
  return S.generals.filter((g) => (isOwnedG(g) || (!f.ownedOnly && seasonOk(g.debut)))
    && any('star', g.star) && any('faction', g.faction) && any('family', g.family) && any('cost', g.cost) && any('tier', g.tier)
    && (!f.troop.length || troopTypes(g).some((t) => f.troop.includes(t))) && inQuery(S.gq, hayG(g)));
}
const isEvent = (t) => t.source.includes('事件');
function filteredTactics() {
  const f = S.tf, any = (key, val) => !f[key].length || f[key].includes(val);
  return S.tactics.filter((t) => (isOwnedT(t) || (!f.ownedOnly && seasonOk(t.debut)))
    && any('rank', t.rank) && any('tier', t.listTier)
    && (!f.kind.length || f.kind.some((k) => (k === '事件' ? isEvent(t) : t.kind.includes(k)))) && inQuery(S.tq, hayT(t)));
}
function filteredHeigaku() {
  const f = S.hf;
  return S.heigaku.filter((h) => seasonOk(h.debut) && (!f.system.length || f.system.includes(h.system))
    && (!f.kind.length || f.kind.includes(h.kind)) && inQuery(S.hq, hayH(h)));
}

const LISTS = {
  generals: {
    what: '武将', unit: '名', q: 'gq', f: 'gf', ph: '名前・戦法・タグ', all: () => S.generals, get: filteredGenerals,
    row: (g) => `<li class="row" data-row="${esc(g.slug)}">${generalRow(g)}</li>`,
    groups: () => {
      const n = {}; S.generals.forEach((g) => { if (g.family) n[g.family] = (n[g.family] || 0) + 1; });
      return [['star', '星', uniq(S.generals.map((g) => g.star)).sort().reverse(), (x) => '★' + x],
        ['faction', '勢力', uniq(S.generals.map((g) => g.faction))],
        ['troop', '兵種ボーナス', TROOPS],
        ['cost', 'COST', uniq(S.generals.map((g) => g.cost)).sort((a, b) => b - a), (x) => 'COST' + x],
        ['tier', 'Tier', uniq(S.generals.map((g) => g.tier)).sort(byTier)],
        ['family', '家門（人数の多い順）', Object.keys(n).sort((a, b) => n[b] - n[a])]];
    },
  },
  tactics: {
    what: '戦法', unit: '件', q: 'tq', f: 'tf', ph: '戦法名・効果・武将', all: () => S.tactics, get: filteredTactics,
    row: (t) => `<li class="row" data-row="${esc(t.name)}">${tacticRow(t)}</li>`,
    groups: () => {
      const known = ['能動', '受動', '指揮', '突撃', '兵種', '陣形'];
      const kinds = [...known, ...uniq(S.tactics.map((t) => t.kind.split('・')[0])).filter((k) => !known.includes(k)), ...(S.tactics.some(isEvent) ? ['事件'] : [])];
      return [['rank', 'ランク', uniq(S.tactics.map((t) => t.rank)).sort().reverse(), (x) => x + 'ランク'],
        ['kind', '種別', kinds.filter((k) => k === '事件' || S.tactics.some((t) => t.kind.includes(k)))],
        ['tier', 'Tier', uniq(S.tactics.map((t) => t.listTier)).sort(byTier)]];
    },
  },
  heigaku: {
    what: '兵学', unit: '件', q: 'hq', f: 'hf', ph: '兵学名・効果・武将', all: () => S.heigaku, get: filteredHeigaku,
    row: (h) => `<li class="row"><div class="row-main" style="padding-right:var(--s4)">${tile(esc(h.kind), h.kind === '奇' ? 'soft' : '')}<span class="row-text">
      <span class="row-title"><b>${esc(h.name)}</b><span class="cap">${esc(h.system)}・${esc(h.kind)}</span></span>
      <span>${hl(h.effect)}</span>${h.fit ? `<span class="cap">向く武将：${esc(h.fit)}</span>` : ''}</span></div></li>`,

    groups: () => [['system', '系統', uniq(S.heigaku.map((h) => h.system))], ['kind', '区分', uniq(S.heigaku.map((h) => h.kind)), (x) => '兵学・' + x]],
  },
};
const listKey = () => (S.tab === 'generals' ? 'generals' : S.tacView === 'heigaku' && S.heigaku.length ? 'heigaku' : 'tactics');

function generalRow(g) {
  const o = S.owned.generals[g.slug];
  return `<button type="button" class="row-main" data-act="general" data-v="${esc(g.slug)}">${hxG(g)}<span class="row-text">
      <span class="row-title"><b>${esc(g.name)}</b>${starTag(g.star)}${tierTag(g.tier)}${o && o.totsu ? `<span class="tag own-tag">${o.totsu}凸</span>` : ''}</span>
      <span class="cap">${[esc(g.faction), g.cost && 'COST' + esc(g.cost), g.troop && troopText(g)].filter(Boolean).join('・')}</span>

      <span class="cap line1">${esc(g.unique)}${g.teach ? `／伝授 ${esc(g.teach)}` : ''}</span></span>
    </button>${ownBtn('own', g.slug, g.name, o)}`;
}

const fromText = (t) => t.from.replace(/^(武将伝授|武将固有|事件戦法)\s*/, '');
function tacticRow(t) {
  return `<button type="button" class="row-main" data-act="tactic" data-v="${esc(t.name)}">${tile(icon(tacIcon(t)), isOwnedT(t) ? 'on' : '')}<span class="row-text">
      <span class="row-title"><b>${esc(t.name)}</b><span class="cap">${[t.rank, t.kind].filter(Boolean).map(esc).join('・')}</span>${tierTag(t.listTier)}</span>
      <span class="cap line2">${esc(t.effect)}</span>
      <span class="cap line1">${isEvent(t) ? '事件' : '伝授元'} ${esc(fromText(t))}</span></span>
    </button>${ownBtn('ownt', t.name, t.name, isOwnedT(t))}`;
}

function renderList(v) {
  const key = listKey(), L = LISTS[key];
  if (!L.all().length) {
    v.innerHTML = `<div class="empty"><h2>${L.what}のデータがまだありません</h2><p>${key}.md を読み込むと、ここに一覧が出ます。</p>${loadErrorHtml()}<div class="btn-row">${loadBtn()}</div></div>`;
    return;
  }
  v.innerHTML = `${key !== 'generals' && S.heigaku.length ? seg('tacView', '一覧の種類', [['tactics', '伝授戦法'], ['heigaku', '兵学']], key) : ''}
    <div class="toolbar">${searchBox('q', S[L.q], L.ph, `${L.what}を検索`)}<button type="button" class="btn" data-act="filter" id="filterBtn"></button></div>
    <div class="list-info"><div class="chips" id="fchips"></div><p class="cap num" id="count" role="status"></p></div>
    <div id="list"></div>`;
  drawList();
}
// 今効いている条件（検索の文字とシーズンは別に出す）
function activeFilters(key) {
  const L = LISTS[key], f = S[L.f];
  return L.groups().flatMap(([k, , , fmt = (x) => x]) => (f[k] || []).map((x) => ({ k, x, label: fmt(x) })));
}
function drawList() {
  const key = listKey(), L = LISTS[key], f = S[L.f], on = activeFilters(key), list = L.get();
  $('#filterBtn').innerHTML = `${icon('filter', 's')}絞り込み`;
  $('#fchips').innerHTML = `${'ownedOnly' in f ? chip('ownedOnly', f.ownedOnly, '所持のみ') : ''}${seasonChip()}
    ${on.map((c) => `<button type="button" class="chip on" data-act="unfilter" data-k="${c.k}" data-v="${esc(c.x)}" aria-label="${esc(c.label)}の絞り込みを外す">${esc(c.label)}${icon('close', 'end')}</button>`).join('')}`;
  $('#count').textContent = `${num(list.length)}${L.unit}`;
  $('#list').innerHTML = list.length ? `<ul class="rows wide">${list.map(L.row).join('')}</ul>` : emptyList(key, on);
}
// 見つからないときは、何が効いているせいかと、外し方を出す
function emptyList(key, on) {
  const L = LISTS[key], q = S[L.q].trim(), f = S[L.f], keep = S.season;
  S.season = { ...keep, mode: 'all' };
  const without = L.get().length; // シーズンの条件だけ外したときの件数
  S.season = keep;
  const picked = [q && `「${q}」`, f.ownedOnly && '所持のみ', ...on.map((c) => c.label)].filter(Boolean);
  const conds = [...picked, ...(keep.mode !== 'all' ? [seasonLabel()] : [])];
  return `<div class="empty small"><h2>条件に合う${L.what}がありません</h2><p>${esc(conds.join('・'))} の条件で探しました。</p>
    <div class="btn-row">${without ? `<button type="button" class="btn" data-act="season" data-v="all">全シーズンで見る（${without}${L.unit}）</button>` : ''}
    ${picked.length ? '<button type="button" class="btn text" data-act="fclear">条件をすべて外す</button>' : ''}</div></div>`;
}
acts.tacView = (el) => { S.tacView = el.dataset.v; render(); focusBack(focusKey(el)); };
acts.ownedOnly = () => { const f = S[LISTS[listKey()].f]; f.ownedOnly = !f.ownedOnly; redrawFilter(); };
acts.unfilter = (el) => { toggleFilter(el.dataset.k, el.dataset.v); redrawFilter(); };
acts.fchip = acts.unfilter;
acts.fclear = () => {
  const L = LISTS[listKey()];
  // シーズンは「自分のサーバー」の設定なので、ここでは外さない
  S[L.q] = ''; S[L.f] = noFilter[L.f]();
  if ($('#q')) $('#q').value = '';
  redrawFilter();
};
function toggleFilter(k, v) { const a = S[LISTS[listKey()].f][k], i = a.indexOf(v); if (i >= 0) a.splice(i, 1); else a.push(v); }
function redrawFilter() { const f = focusKey(acted); syncClear('q'); drawList(); if (layers.length) refreshSheet(); focusBack(f); }
acts.filter = () => openSheet(() => {
  const key = listKey(), L = LISTS[key], f = S[L.f];
  const sec = (label, inner) => `<h3>${label}</h3><div class="chips">${inner}</div>`;
  const seasons = Array.from({ length: S.maxSeason }, (_, i) => i + 1);
  return {
    title: `${L.what}を絞り込む`,
    html: `${'ownedOnly' in f ? sec('所持', chip('ownedOnly', f.ownedOnly, '所持のみ')) : ''}
      ${sec('シーズン（そのシーズンまでに登場したもの）', seasons.map((n) => chip('season', S.season.mode === 'upto' && S.season.sel === n, `S${n}まで`, `data-v="${n}"`)).join('') + chip('season', S.season.mode === 'all', 'すべて', 'data-v="all"'))}
      ${L.groups().map(([k, label, vals, fmt = (x) => x]) => sec(label, vals.map((x) => chip('fchip', f[k].includes(x), fmt(x), `data-k="${k}" data-v="${esc(x)}"`)).join(''))).join('')}`,
    foot: `<button type="button" class="btn text" data-act="fclear">すべて外す</button><button type="button" class="btn primary" data-act="closeAll">${num(L.get().length)}${L.unit}を表示</button>`,
  };
});

// 検索欄（一覧は #q、選ぶ画面は #pq）
function syncClear(id) { const el = $('#' + id); if (el) el.parentElement.querySelector('[data-act="clearq"]').hidden = !el.value; }
document.addEventListener('input', (e) => {
  const t = e.target;
  if (t.id === 'q') { S[LISTS[listKey()].q] = t.value; syncClear('q'); drawList(); }
  if (t.id === 'pq') { topLayer().picker.q = t.value; syncClear('pq'); drawPicker(); }
  if (t.id === 'rExtra') { S.req.extra = t.value; saveReq(); }
});
acts.clearq = (el) => { const t = $('#' + el.dataset.v); t.value = ''; t.dispatchEvent(new Event('input', { bubbles: true })); t.focus(); };

// シーズン
const seasonChip = () => `<button type="button" class="chip" data-act="openSeason" aria-haspopup="dialog">${vh('シーズン：')}${seasonLabel()}${icon('down', 'end')}</button>`;
function seasonChanged() {
  store.set('season', S.season);
  if (S.season.mode !== 'all') { S.req.season = `S${S.season.sel}`; saveReq(); } // 依頼のシーズンと同じ設定として扱う
}
acts.season = (el) => {
  const v = el.dataset.v;
  if (v === 'all') S.season.mode = 'all'; else { S.season.sel = +v; S.season.mode = 'upto'; }
  seasonChanged();
  if ($('#list')) redrawFilter(); else { S.dirty = true; refreshSheet(); }
};
acts.openSeason = () => openSheet(() => {
  const s = S.season, modes = [['upto', 'そのシーズンまで', '今のサーバーで使えるもの'], ['only', 'そのシーズンの追加分だけ', '新しく登場したもの'], ['all', '絞り込まない', 'すべてのシーズン']];
  return {
    title: 'シーズンで絞り込む',
    html: `<p class="cap lead">武将・戦法・兵学の「初出」で絞り込みます。所持しているものは、いつでも表示します。</p>
      ${seg('seasonSel', 'シーズン', Array.from({ length: S.maxSeason }, (_, i) => [i + 1, `S${i + 1}`]), s.mode === 'all' ? '' : s.sel)}
      <h3>範囲</h3><div class="rows">${modes.map(([k, l, d]) => optHtml('seasonMode', k, s.mode === k, l, [d])).join('')}</div>`,
    foot: '<button type="button" class="btn primary" data-act="closeAll">決定</button>',
  };
});
const seasonPicked = () => { seasonChanged(); S.dirty = true; refreshSheet(); };
acts.seasonSel = (el) => { S.season.sel = +el.dataset.v; if (S.season.mode === 'all') S.season.mode = 'upto'; seasonPicked(); };
acts.seasonMode = (el) => { S.season.mode = el.dataset.v; seasonPicked(); };

// 選ぶための1行。subs は補足の行、art は左に置く札
const optHtml = (act, v, on, label, subs = [], tag = '', data = '', art = '') => `<button type="button" class="opt ${art ? 'art' : ''}" data-act="${act}" data-v="${esc(v)}" ${data} aria-pressed="${!!on}">${art}<span class="t">
  <span class="row-title"><b>${esc(label)}</b>${tag ? `<span class="tag">${esc(tag)}</span>` : ''}</span>${subs.filter(Boolean).map((s) => `<span class="cap line2">${esc(s)}</span>`).join('')}</span>${icon('check')}</button>`;

// ---------------- 詳細 ----------------
const tacticLink = (n) => {
  const t = S.tacticIndex[n], on = t && isOwnedT(t);
  return `<li><button type="button" class="link" ${t ? `data-act="tactic" data-v="${esc(n)}"` : 'disabled'}>${tile(icon(t ? tacIcon(t) : 'scroll'), on ? 'on' : '')}<span class="t">
    <span class="row-title"><b>${esc(n)}</b>${on ? '<span class="tag own-tag">所持</span>' : ''}</span>
    ${t ? `<span class="cap">${esc(t.rank)}・${esc(t.kind)}・${isEvent(t) ? '事件' : '伝授元'} ${esc(fromText(t))}</span>` : ''}</span>${t ? icon('chev') : ''}</button></li>`;
};
// 短い項目を横に並べた帯。list = [[項目, 値（HTML）, 補足]]
const facts = (list) => `<dl class="facts">${list.filter((x) => x[1]).map(([k, x, sub]) => `<div><dt class="cap">${k}</dt><dd>${x}</dd>${sub ? `<dd class="cap">${sub}</dd>` : ''}</div>`).join('')}</dl>`;

// 属性の六角形。上から時計回りに並べる。どの軸も、データの中でいちばん高い武将の値を外枠にそろえる
const STATS = ['武勇', '統率', '速度', '政務', '魅力', '知略'];
const lv50 = (g, k) => (g.stats[k] ? g.stats[k].lv50 : 0);
function radar(g) {
  const at = (i, r) => [Math.sin(i * Math.PI / 3), -Math.cos(i * Math.PI / 3)].map((d) => (100 + 92 * r * d).toFixed(1));
  const poly = (cls, rs) => `<polygon class="${cls}" points="${rs.map((r, i) => at(i, r).join()).join(' ')}"/>`;
  const rate = STATS.map((k) => lv50(g, k) / Math.max(1, ...S.generals.map((x) => lv50(x, k))));
  return `<div class="radar"><svg viewBox="0 0 200 200" aria-hidden="true">${[1, .75, .5, .25].map((r) => poly('g', STATS.map(() => r))).join('')}
      <g class="plot">${poly('area', rate)}${rate.map((r, i) => { const [x, y] = at(i, r); return `<circle class="dot" cx="${x}" cy="${y}" r="5"/>`; }).join('')}</g></svg>
    <dl>${STATS.map((k, i) => (g.stats[k] ? `<div style="grid-area:a${i}"><dt class="cap">${k}</dt><dd><b>${lv50(g, k)}</b></dd></div>` : '')).join('')}</dl></div>`;
}

acts.general = (el) => {
  const g = S.generals.find((x) => x.slug === el.dataset.v);
  if (g) openSheet(() => generalView(g));
};
function generalView(g) {
  const o = S.owned.generals[g.slug], tot = o ? o.totsu || 0 : -1;
  const teach = g.teach.split('、').filter(Boolean);
  const n = S.season.mode === 'all' ? null : S.season.sel;
  const forms = formationsOf(g, n), hidden = n == null ? 0 : formationsOf(g).length - forms.length;
  const dash = n == null ? g.forms.filter((f) => f.includes('スタダ')) : [];
  const trait = (t) => {
    const info = S.traits[t.name], locked = o && tot < t.n;
    return `<li class="trait ${!o ? '' : locked ? 'locked' : 'open'}"><span class="lv">${esc(t.lv)}</span><div><p class="row-title"><b>${esc(t.name)}</b>${locked ? `<span class="tag">${icon('lock')}未解放</span>` : ''}</p>${info ? `<p class="cap">${hl(info.effect)}</p>` : ''}</div></li>`;
  };
  return {
    title: g.name, tone: tone(g.faction),
    hero: `${hx(g.name, g.faction, { cls: 'l flip' })}<div>${stars(g.star)}<p class="name" aria-hidden="true">${esc(g.name)}</p>${g.kana ? `<p class="cap">${esc(g.kana)}</p>` : ''}</div>${ownBtn('own', g.slug, g.name, o)}`,

    html: `${facts([['Tier', tierTag(g.tier)], ['COST', esc(g.cost)], ['兵種', troopHtml(g)], ['勢力', esc(g.faction), g.family !== `${g.faction}家` && esc(g.family)]])}
      <div class="well"><p class="cap">凸数${o ? '' : '（選ぶと所持になります）'}</p>${seg('totsu', '凸数', [0, 1, 2, 3, 4, 5].map((x) => [x, x || '無']), tot, `data-slug="${esc(g.slug)}"`)}</div>

      <h3>固有戦法：${esc(g.unique)}</h3><p>${hl(g.uniqueEffect) || '<span class="cap">効果の記載がありません</span>'}</p>
      ${Object.keys(g.stats).length ? `<h3>属性（Lv50）</h3>${radar(g)}<p class="cap">いちばん外の線は、データの中で最も高い武将の値です。</p>` : ''}
      ${g.traits.length ? `<h3>特性</h3><ul class="traits">${g.traits.map(trait).join('')}</ul>` : ''}
      ${teach.length ? `<h3>この武将から伝授できる戦法</h3><ul class="rows">${teach.map(tacticLink).join('')}</ul>` : ''}
      ${forms.length || hidden ? `<h3>推奨編成</h3>${forms.length ? `<ul class="rows">${forms.map(formRow).join('')}</ul>` : ''}
        ${hidden ? `<p class="cap" style="margin-top:var(--s2)">S${n}より後の武将・戦法を使う${hidden}件は出していません。</p>` : ''}` : ''}
      ${dash.length ? `<h3>スタートダッシュの編成</h3>${dash.map((f) => `<p class="cap form-line">${esc(f)}</p>`).join('')}` : ''}
      ${g.op ? `<h3>運用評価</h3><p>${esc(g.op)}</p><p class="cap">${esc(g.opNote)}</p>` : ''}
      <h3>そのほか</h3><dl class="kv cap">${[['初出', g.debut], ['タグ', g.tags], ['Tierの推移', g.trend]].filter((x) => x[1]).map(([k, x]) => `<dt>${k}</dt><dd>${esc(x)}</dd>`).join('')}</dl>`,
  };
}

acts.tactic = (el) => {
  const t = S.tacticIndex[el.dataset.v];
  if (t) openSheet(() => tacticView(t));
};
function tacticView(t) {
  const from = uniq(fromText(t).split(/[\s/（）]+/)).map((n) => S.nameIndex[n]).filter(Boolean);
  return {
    title: t.name,
    hero: `${tile(icon(tacIcon(t)))}<div><p class="name" aria-hidden="true">${esc(t.name)}</p><p class="cap">${isEvent(t) ? '事件戦法' : '伝授戦法'}</p></div>${ownBtn('ownt', t.name, t.name, isOwnedT(t))}`,

    html: `${facts([['ランク', esc(t.rank)], ['種別', esc(t.kind)], ['Tier', tierTag(t.listTier)], ['初出', esc(t.debut)]])}
      <h3>効果</h3><p>${hl(t.effect)}</p>

      ${t.note ? `<h3>解説</h3><p class="cap">${esc(t.note)}</p>` : ''}
      <h3>${isEvent(t) ? '必要な武将（事件）' : '伝授元'}</h3>${isEvent(t) || !from.length ? `<p class="cap">${esc(fromText(t)) || '記載がありません'}</p>` : ''}
      ${from.length ? `<div class="faces">${from.map((g) => faceBtn(g, isOwnedG(g) ? '所持' : '')).join('')}</div>` : ''}
      <h3>そのほか</h3><dl class="kv cap">${[['入手', t.source], ['初出', t.debut], ['評価', t.evals]].filter((x) => x[1]).map(([k, x]) => `<dt>${k}</dt><dd>${esc(x)}</dd>`).join('')}</dl>`,
  };
}

// ---------------- 依頼 ----------------
const KIND = {
  build: { label: '編成', title: '編成の提案を頼む', lead: '手持ちの中から、武将の組み合わせも含めて提案してもらいます。', reset: '編成の条件',
    ask: 'そのほかの要望', example: '1軍は騎兵で。相手は武田の騎兵編成が多い。' },
  fixed: { label: '戦法・兵学', title: '戦法・兵学の提案を頼む', lead: '武将は自分で決めて、伝授戦法と兵学を提案してもらいます。', reset: '部隊の指定',
    ask: 'そのほかの要望', example: '第1部隊は回復を厚めに。乱世の華は第2部隊で使いたい。' },
  eval: { label: '評価', title: '編成の評価を頼む', lead: '今の編成を採点して、改善案を出してもらいます。', reset: '評価の入力',
    ask: '気になっていること', example: '相手は鉄砲の計略編成が多い。第1部隊の火力が足りない気がする。' },
};
const kindOf = () => (KIND[S.req.kind] ? S.req.kind : 'build');
// 種類を変えるときは、要望の文も種類ごとに分けて持つ（評価用に書いた文が編成の依頼に混ざらないように）
function setKind(k) {
  const r = S.req, cur = kindOf();
  r.extras = { ...r.extras, [cur]: r.extra };
  r.kind = k; r.extra = r.extras[k] || '';
}
acts.kind = (el) => { setKind(el.dataset.v); saveReq(); rerender(); };
function rerender() { const f = focusKey(acted); render(); focusBack(f); }

function reqSeasonNum() { return seasonNum(S.req.season); }
function ownedForReq(ignoreBind) {
  const k = bindKey(), val = S.req.bindValue;
  return {
    // 勢力/家門を指定した場合は、その武将だけを送る
    g: S.generals.filter((g) => isOwnedG(g) && (ignoreBind || !k || !val || g[k] === val)),
    t: S.tactics.filter((t) => isOwnedT(t)),
  };
}
// 縛りは「編成」だけの条件。ほかの種類では表示も効き目もない
function bindKey() { return kindOf() !== 'build' ? null : S.req.bind === 'faction' ? 'faction' : S.req.bind === 'family' ? 'family' : null; }
function bindLabel() { return S.req.bind === 'faction' ? '勢力' : '家門'; }
function bindGroups() {
  const k = bindKey(); if (!k) return [];
  const cnt = {};
  for (const g of ownedForReq(true).g) if (g[k]) cnt[g[k]] = (cnt[g[k]] || 0) + 1;
  return Object.entries(cnt).sort((a, b) => b[1] - a[1]);
}
const bindText = () => (!bindKey() ? 'なし' : S.req.bindValue ? `全部隊を${S.req.bindValue}で` : `部隊ごとに同じ${bindLabel()}`);
// 今の条件で組める部隊数の上限（使わない武将を除いて数える）
function maxSquads() {
  const usable = ownedForReq().g.filter((g) => !S.req.exclude.includes(g.name)), k = bindKey();
  if (!k || S.req.bindValue) return Math.floor(usable.length / 3);
  const cnt = {}; usable.forEach((g) => { if (g[k]) cnt[g[k]] = (cnt[g[k]] || 0) + 1; });
  return Object.values(cnt).reduce((a, c) => a + Math.floor(c / 3), 0);
}

const squadNames = () => (kindOf() === 'fixed' ? fixedSquads() : evalSquads().map((sq) => sq.map((s) => s.name))).map((sq) => sq.filter(Boolean)).filter((sq) => sq.length);
// プロンプトを作れない理由。作れるときは空
function notReady() {
  if (!countOwned().g) return '手持ちの武将を登録すると、プロンプトを作れます。';
  if (kindOf() !== 'build') return squadNames().length ? '' : '武将を1人選ぶと、プロンプトを作れます。';
  const n = ownedForReq().g.filter((g) => !S.req.exclude.includes(g.name)).length;
  return n < 3 ? `今の条件で使える武将は${n}名です。3名以上になると、プロンプトを作れます。` : '';
}
function reqSummary() {
  const r = S.req, out = [];
  if (kindOf() === 'build') {
    out.push(`${r.squads}部隊`);
    if (r.costMax) out.push(`COST${r.costMax}まで`);
    if (bindKey()) out.push(bindText());
    if (r.must.length) out.push(`必ず使う ${r.must.join('・')}`);
  } else {
    const sq = squadNames();
    if (sq.length) out.push(sq[0].join('・') + (sq.length > 1 ? ` ほか${sq.length - 1}部隊` : ''));
  }
  return [...out, r.season, r.purpose].join('／');
}
const outputText = () => [S.req.mode === 'skill' ? 'SKILLあり' : 'SKILLなし',
  S.req.mode !== 'skill' && kindOf() !== 'eval' && S.req.withForms && '推奨編成も渡す',
  kindOf() === 'eval' && S.req.evalImprove !== false && '改善案も',
  S.heigaku.length && S.req.withHeigaku && reqSeasonNum() >= 2 && '兵学も'].filter(Boolean).join('・');

function fixedSquads() {
  if (!Array.isArray(S.req.fixed) || !S.req.fixed.length) S.req.fixed = [['', '', '']];
  return S.req.fixed;
}
function evalSquads() {
  if (!Array.isArray(S.req.evalSquads) || !S.req.evalSquads.length) S.req.evalSquads = [[emptySlot(), emptySlot(), emptySlot()]];
  return S.req.evalSquads;
}

// 条件の1行：左に項目、右に今の値。押すと選ぶ画面が開く
const setRow = (ic, label, value, v, note = '') => `<button type="button" class="setrow" data-act="set" data-v="${v}">${tile(icon(ic), 's')}<span class="k">${label}</span><span class="v">${esc(value)}</span>${icon('chev')}${note}</button>`;
const copyBtn = (cls = '', data = '') => `<button type="button" class="btn primary ${cls}" data-act="copy" ${data}>${icon('copy', 's')}プロンプトをコピー</button>`;

function renderRequest(v) {
  const r = S.req, k = kindOf(), own = countOwned();
  if (!own.g) {
    v.innerHTML = `<div class="empty">${cluster([], { mark: '＋' })}<h2>先に、手持ちの武将を登録します</h2><p>登録した武将と戦法を使って、Claudeに編成を頼む文章を作ります。</p>

      <div class="btn-row"><button type="button" class="btn primary" data-act="tab" data-v="generals">武将を登録する</button></div></div>`;
    return;
  }
  const max = maxSquads(), lost = [...r.must, ...r.exclude].filter((n) => !S.nameIndex[n] || !isOwnedG(S.nameIndex[n]));
  v.innerHTML = `<div class="narrow">
    ${seg('kind', '依頼の種類', Object.entries(KIND).map(([x, d]) => [x, d.label]), k)}
    <p class="cap" style="margin-top:var(--s2)">${KIND[k].lead}手持ちの武将${own.g}名・戦法${own.t}件が対象です。</p>
    <section class="group" style="margin-top:var(--s4)">
      <div class="group-head"><h2>${k === 'build' ? '編成の条件' : k === 'fixed' ? '部隊（武将は固定）' : '評価してほしい編成'}</h2>
        <button type="button" class="btn text edge" data-act="reset" aria-label="${KIND[k].reset}を初期化">初期化</button></div>
      ${k !== 'build' ? `<div class="stack">${squadsHtml(k)}</div>` : `<div class="rows">
        <div class="setrow">${tile(icon('trio'), 's')}<span class="k" id="sqLabel">部隊数</span><span class="stepper" role="group" aria-labelledby="sqLabel">

          <button type="button" class="icon-btn" data-act="squads" data-v="-1" aria-label="部隊数を減らす">${icon('minus', 's')}</button><output class="num" aria-live="polite">${r.squads}</output>
          <button type="button" class="icon-btn" data-act="squads" data-v="1" aria-label="部隊数を増やす">${icon('plus', 's')}</button></span>
          ${r.squads > max ? `<span class="cap warn">今の手持ちと条件で組めるのは${max}部隊までです</span>` : ''}</div>
        ${setRow('coin', '部隊のCOST上限', r.costMax ? `${r.costMax}まで` : '指定なし', 'cost')}
        ${setRow('link', '縛り', bindText(), 'bind')}
        ${setRow('must', '必ず使う武将', r.must.join('、') || 'なし', 'must')}
        ${setRow('ban', '使わない武将', r.exclude.join('、') || 'なし', 'exclude', lost.length ? `<span class="cap warn">手持ちにない武将が入っています：${esc(lost.join('、'))}</span>` : '')}</div>`}

    </section>
    <section class="group"><div class="group-head"><h2>共通の条件</h2></div>
      <div class="rows">${setRow('target', '目的', r.purpose, 'purpose')}${setRow('cal', 'シーズン', r.season, 'season')}${setRow('doc', '出力の形式', outputText(), 'output')}</div></section>

    <section class="group"><label class="label" for="rExtra">${KIND[k].ask}<span class="cap" style="font-weight:400">（任意）</span></label>
      <p class="cap" id="rExample">例：${KIND[k].example}</p>
      <textarea class="textarea" id="rExtra" rows="3" aria-describedby="rExample">${esc(r.extra)}</textarea></section>
  </div>`;
  drawActionbar();
}
// いつでも指の届く場所に、この画面で一番してほしい操作を1つだけ置く
function drawActionbar() {
  const why = notReady(), bar = $('#actionbar');
  bar.hidden = false;
  bar.innerHTML = `${why ? `<p class="cap" id="why">${esc(why)}</p>` : ''}<div class="act-row">
    <button type="button" class="btn" data-act="preview">中身を見る</button>${copyBtn(why && 'off', why && 'aria-disabled="true" aria-describedby="why"')}</div>`;
}

acts.squads = (el) => { buzz(); S.req.squads = Math.min(10, Math.max(1, S.req.squads + +el.dataset.v)); saveReq(); rerender(); };

// 今の種類の入力だけを初期化する（目的・シーズン・出力の形式は残す）
acts.reset = () => {
  const r = S.req, k = kindOf(), prev = clone(r);
  if (k === 'eval') r.evalSquads = []; else if (k === 'fixed') r.fixed = [];
  else Object.assign(r, { squads: 1, must: [], exclude: [], costMax: '', bind: 'none', bindValue: '' });
  r.extra = '';
  saveReq(); render();
  toast(`${KIND[k].reset}を初期化しました`, { undo: () => { S.req = prev; saveReq(); render(); } });
};
acts.addSquad = () => {
  if (kindOf() === 'fixed') fixedSquads().push(['', '', '']); else evalSquads().push([emptySlot(), emptySlot(), emptySlot()]);
  saveReq(); render();
  const c = document.querySelectorAll('#view .squad'); c[c.length - 1].scrollIntoView({ block: 'center', behavior: 'smooth' });
};
acts.delSquad = (el) => {
  const list = kindOf() === 'fixed' ? fixedSquads() : evalSquads(), i = +el.dataset.i, prev = clone(S.req), one = list.length === 1;
  list.splice(i, 1);
  saveReq(); render();
  toast(one ? '部隊を空にしました' : `第${i + 1}部隊を削除しました`, { undo: () => { S.req = prev; saveReq(); render(); } });
};

// どの武将・戦法を、どの枠で使っているか
function usage(kind) {
  const m = {};
  const add = (n, i, j, k) => { if (n && n !== NONE) (m[n] = m[n] || []).push({ i, j, k, at: `第${i + 1}部隊の${SLOT_LABELS[j]}` }); };
  if (kind === 'fixed') fixedSquads().forEach((sq, i) => sq.forEach((n, j) => add(n, i, j, 'name')));
  else evalSquads().forEach((sq, i) => sq.forEach((s, j) => ['name', 't1', 't2'].forEach((k) => add(s[k], i, j, k))));
  return m;
}
function squadsHtml(kind) {
  const squads = kind === 'fixed' ? fixedSquads().map((sq) => sq.map((name) => ({ name }))) : evalSquads(), use = usage(kind);
  return squads.map((sq, i) => {
    const gs = sq.map((s) => S.nameIndex[s.name]).filter(Boolean);
    const info = !gs.length ? '' : [`COST ${sumCost(gs)}`, gs.length < 3 ? `あと${3 - gs.length}名` : troopNote(gs)].join('・');
    const filled = sq.some((s) => Object.values(s).some(Boolean));
    return `<section class="card squad" aria-label="第${i + 1}部隊">
      <div class="squad-head"><h3>第${i + 1}部隊</h3>

        ${squads.length > 1 || filled ? `<button type="button" class="btn text" data-act="delSquad" data-i="${i}">${squads.length > 1 ? 'この部隊を削除' : 'この部隊を空にする'}</button>` : ''}${info ? `<p class="cap">${info}</p>` : ''}</div>

      <div class="slots">${sq.map((s, j) => slotHtml(kind, i, j, s, use)).join('')}</div></section>`;
  }).join('') + `<button type="button" class="btn wide dashed" data-act="addSquad">${icon('plus', 's')}部隊を追加</button>`;

}
const pickBtn = (act, at, label, value, todo, sub = '', art = '') => `<button type="button" class="pick ${value ? '' : 'todo'}" data-act="${act}" ${at}>${art}<span class="t"><span class="cap">${label}</span><span class="val">${esc(value || todo)}</span>${sub ? `<span class="cap">${sub}</span>` : ''}</span>${icon('chev')}</button>`;

function slotHtml(kind, i, j, s, use) {
  const g = S.nameIndex[s.name], at = `data-i="${i}" data-j="${j}"`, warns = [];
  const others = (n, k) => (use[n] || []).filter((u) => !(u.i === i && u.j === j && (k === 'name' || u.k === k)));
  const places = (list) => uniq(list.map((u) => u.at)).join('と');
  if (s.name && others(s.name, 'name').length) warns.push(`${s.name}は${places(others(s.name, 'name'))}にも入っています`);
  const more = kind === 'eval' && [s.name, s.t1, s.t2, s.sys, s.ki, s.sei].some(Boolean);
  if (more) {
    if (s.t1 && s.t1 !== NONE && s.t1 === s.t2) warns.push(`${s.t1}が2つ入っています`);
    uniq([s.t1, s.t2]).filter((t) => t !== NONE).forEach((t) => {
      const o = others(t).filter((u) => !(u.i === i && u.j === j));
      if (o.length) warns.push(`${t}は${places(o)}でも使っています`);
    });
  }
  const sub = g ? [`COST${esc(g.cost)}`, troopText(g), isOwnedG(g) ? (S.owned.generals[g.slug].totsu ? `${S.owned.generals[g.slug].totsu}凸` : '') : '<span class="warn">手持ちに未登録</span>'].filter(Boolean).join('・') : '';
  const tac = (k, label) => pickBtn('pickT', `${at} data-k="${k}"`, label, s[k] === NONE ? 'なし' : s[k], '選ぶ');
  return `<div class="unit">${pickBtn('pickG', at, SLOT_LABELS[j], s.name, '武将を選ぶ', sub, s.name ? hx(s.name, g ? g.faction : '', { off: !g || !isOwnedG(g), cls: j ? '' : 'gold' }) : hxBlank())}

    ${more ? `<div class="pair">${tac('t1', '伝授戦法1')}${tac('t2', '伝授戦法2')}</div>
      ${S.heigaku.length && (reqSeasonNum() >= 2 || s.sys || s.ki || s.sei) ? pickBtn('pickH', at, '兵学', heigakuText(s, false), '選ぶ') : ''}` : ''}
    ${warns.map((w) => `<p class="cap warn">${esc(w)}</p>`).join('')}</div>`;
}

// ---- 選ぶ画面 ----
// p = { title, note, ph, items(): [{v,label,subs,tag,used,hay}], none, extra(), cur, multi, sel(), pick(v), register(v) }
function openPicker(p) {
  p.q = '';
  openSheet(() => ({
    title: p.title,
    html: `${p.note ? `<p class="cap lead">${esc(p.note)}</p>` : ''}${p.ph ? `<div class="toolbar">${searchBox('pq', p.q, p.ph, p.ph + 'で探す')}</div>` : ''}<div id="plist">${pickerList(p)}</div>`,
    foot: p.multi ? '<button type="button" class="btn primary" data-act="back">決定</button>' : '',
  }), { picker: p });
}
function pickerList(p) {
  const words = norm(p.q).split(/\s+/).filter(Boolean);
  const hit = (x) => words.every((w) => norm(x.hay || x.label).includes(w));
  const row = (x, data = '') => optHtml('pick', x.v, p.multi ? p.sel().includes(x.v) : x.v === p.cur, x.label, x.subs, x.used || x.tag, data, x.art);

  const box = (h, list, data) => (list.length ? `${h ? `<h3>${h}</h3>` : ''}<div class="rows">${list.map((x) => row(x, data)).join('')}</div>` : '');
  const all = p.items().filter(hit), free = all.filter((x) => !x.used), used = all.filter((x) => x.used);
  const more = words.length && p.extra ? p.extra().filter(hit) : [];
  const none = words.length ? [] : [...(p.none ? [{ v: NONE, label: `－（${p.none}）` }] : []), ...(!p.multi && p.cur && p.clear ? [{ v: '', label: p.clear }] : [])];
  return `${box('', none)}${box(used.length ? 'まだ使っていないもの' : '', free)}${box('ほかの枠で使っているもの', used)}
    ${box('手持ちに未登録のもの（選ぶと、手持ちにも登録します）', more, 'data-x="1"')}
    ${!all.length && !more.length ? `<div class="empty small"><p>${words.length ? `「${esc(p.q.trim())}」は見つかりません。` : '選べるものがありません。'}</p></div>` : ''}`;
}
function drawPicker() { $('#plist').innerHTML = pickerList(topLayer().picker); }
acts.pick = (el) => {
  const p = topLayer().picker, v = el.dataset.v, isNew = !!el.dataset.x;
  if (isNew) p.register(v);
  p.pick(v);
  saveReq(); S.dirty = true;
  if (p.multi) { const f = focusKey(el); drawPicker(); focusBack(f); return; }
  goBack().then(() => { if (isNew) toast(`${v}を手持ちにも登録しました`); });
};

const generalItem = (g, used) => {
  const o = S.owned.generals[g.slug];
  return { v: g.name, label: g.name, art: hxG(g), used: used && used.length ? `${used[0].at}で使用中` : '', hay: [g.name, g.kana, g.faction, g.family, g.troop].join(' '),

    subs: [['COST' + g.cost, g.troop, g.faction, g.tier, o && o.totsu ? `${o.totsu}凸` : ''].filter(Boolean).join('・')] };
};
acts.pickG = (el) => {
  const i = +el.dataset.i, j = +el.dataset.j, kind = kindOf(), sq = kind === 'fixed' ? fixedSquads() : evalSquads();
  const others = (g) => (usage(kind)[g.name] || []).filter((u) => !(u.i === i && u.j === j));
  openPicker({
    title: `第${i + 1}部隊の${SLOT_LABELS[j]}`, ph: '名前・兵種・勢力', clear: '選択を外す', cur: kind === 'fixed' ? sq[i][j] : sq[i][j].name,
    items: () => S.generals.filter(isOwnedG).map((g) => generalItem(g, others(g))),
    extra: () => S.generals.filter((g) => !isOwnedG(g)).map((g) => generalItem(g)),
    register: (n) => setOwnG(S.nameIndex[n].slug, 0),
    pick: (n) => { if (kind === 'fixed') sq[i][j] = n; else sq[i][j].name = n; },
  });
};
acts.pickT = (el) => {
  const i = +el.dataset.i, j = +el.dataset.j, k = el.dataset.k, s = evalSquads()[i][j], use = usage('eval');
  const item = (t) => {
    const u = (use[t.name] || []).filter((x) => !(x.i === i && x.j === j && x.k === k));
    return { v: t.name, label: t.name, art: tile(icon(tacIcon(t)), isOwnedT(t) ? 'on' : ''), used: u.length ? `${u[0].at}で使用中` : '', hay: hayT(t), subs: [`${t.rank}・${t.kind}`, t.effect] };

  };
  openPicker({
    title: `${s.name || SLOT_LABELS[j]}の伝授戦法${k === 't1' ? 1 : 2}`, ph: '戦法名・種別・効果', none: k === 't1' ? 'なし' : 'なし・未覚醒', clear: '選択を外す', cur: s[k],
    items: () => S.tactics.filter(isOwnedT).map(item),
    extra: () => S.tactics.filter((t) => !isOwnedT(t)).map(item),
    register: (n) => setOwnT(n, true),
    pick: (n) => { s[k] = n; },
  });
};
// 必ず使う／使わない武将。片方に入れたら、もう片方からは外す
function pickMulti(key, other, title) {
  const r = S.req, tag = key === 'must' ? '使わない武将に指定中' : '必ず使う武将に指定中';
  openPicker({
    title, ph: '名前・兵種・勢力', multi: true, sel: () => r[key],
    items: () => {
      const list = ownedForReq().g.map((g) => ({ ...generalItem(g), tag: r[other].includes(g.name) ? tag : '' }));
      return [...r[key].filter((n) => !list.some((x) => x.v === n)).map((n) => ({ v: n, label: n, tag: '今の手持ちにない' })), ...list];
    },
    pick: (n) => { const a = r[key], i = a.indexOf(n); if (i >= 0) a.splice(i, 1); else { a.push(n); r[other] = r[other].filter((x) => x !== n); } },
  });
}
const pickOne = (title, items, cur, pick, note) => openPicker({ title, note, cur, pick, items: () => items.map(([v, label, sub]) => ({ v, label, subs: [sub] })) });
const setters = {
  purpose: () => pickOne('目的', uniq([...PURPOSES, S.req.purpose]).map((p) => [p, p]), S.req.purpose, (v) => { S.req.purpose = v; }),
  season: () => pickOne('シーズン', Array.from({ length: S.maxSeason }, (_, i) => [`S${i + 1}`, `S${i + 1}`]), S.req.season,
    (v) => { S.req.season = v; S.season = { sel: seasonNum(v), mode: 'upto' }; store.set('season', S.season); }, '一覧のシーズン絞り込みも同じシーズンになります。限定武将など、後のシーズンのものも、所持していれば使います。'),
  cost: () => {
    const max = 3 * Math.max(7, ...S.generals.map((g) => +g.cost || 0)), cur = String(S.req.costMax || '');
    const list = Array.from({ length: Math.max(1, max - 10) }, (_, i) => String(max - 1 - i));
    pickOne('部隊のCOST上限', [['', '指定なし'], ...uniq([...list, cur]).sort((a, b) => b - a).map((c) => [c, `${c}まで`])], cur, (v) => { S.req.costMax = v; });
  },
  must: () => pickMulti('must', 'exclude', '必ず使う武将'),
  exclude: () => pickMulti('exclude', 'must', '使わない武将'),
  bind: () => openSheet(() => {
    const r = S.req, groups = bindGroups(), k = bindKey();
    return {
      title: '縛り（3人をそろえる）',
      html: `${seg('bind', 'そろえるもの', [['none', 'なし'], ['faction', '同じ勢力'], ['family', '同じ家門']], r.bind || 'none')}
        ${k ? `<h3>どの${bindLabel()}で組むか</h3><div class="rows">
          ${optHtml('bindv', '', !r.bindValue, '部隊ごとにおまかせ', [`3名以上いる${bindLabel()}から選んでもらいます。最大${groups.reduce((a, [, c]) => a + Math.floor(c / 3), 0)}部隊`])}
          ${groups.map(([n, c]) => optHtml('bindv', n, r.bindValue === n, `全部隊を${n}で`, [`手持ち${c}名${c < 3 ? '。3名に足りません' : `・最大${Math.floor(c / 3)}部隊`}`])).join('')}</div>` : '<p class="cap" style="margin-top:var(--s3)">勢力や家門をそろえずに提案してもらいます。</p>'}`,
      foot: '<button type="button" class="btn primary" data-act="back">決定</button>',
    };
  }),
  output: () => openSheet(() => {
    const r = S.req, k = kindOf(), s1 = reqSeasonNum() < 2;
    const chk = (key, on, label, sub = '', off = false) => `<label class="setrow"><span class="k wide">${label}</span><input type="checkbox" class="switch" role="switch" data-chk="${key}" ${on ? 'checked' : ''} ${off ? 'disabled' : ''}>${sub ? `<span class="cap">${sub}</span>` : ''}</label>`;

    return {
      title: '出力の形式',
      html: `${seg('mode', 'SKILLを使うか', [['skill', 'SKILLあり'], ['full', 'SKILLなし']], r.mode)}
        <p class="cap" style="margin:var(--s2) 0 var(--s3)">${r.mode === 'skill' ? 'Claudeに shinsen-formation のSKILLを入れてある人向けです。名前と条件だけの短い文章になります。' : 'どのClaudeにも貼れます。手持ちの武将・戦法の効果文も入れるので、長くなります。'}</p>
        <div class="rows">${r.mode === 'full' && k !== 'eval' ? chk('withForms', r.withForms, 'データの推奨編成も渡す') : ''}
        ${k === 'eval' ? chk('evalImprove', r.evalImprove !== false, '手持ちを使った改善案ももらう') : ''}
        ${S.heigaku.length ? chk('withHeigaku', r.withHeigaku && !s1, k === 'eval' ? '兵学の改善案ももらう' : '兵学の割り当てももらう', s1 ? '兵学はS2からです' : '', s1) : ''}</div>`,
      foot: '<button type="button" class="btn primary" data-act="back">決定</button>',
    };
  }),
};
acts.set = (el) => setters[el.dataset.v]();
acts.bind = (el) => { S.req.bind = el.dataset.v; S.req.bindValue = ''; saveReq(); S.dirty = true; refreshSheet(); };
acts.bindv = (el) => { S.req.bindValue = el.dataset.v; saveReq(); S.dirty = true; refreshSheet(); };
acts.mode = (el) => { S.req.mode = el.dataset.v; saveReq(); S.dirty = true; refreshSheet(); };
document.addEventListener('change', (e) => {
  const k = e.target.dataset && e.target.dataset.chk;
  if (k) { S.req[k] = e.target.checked; saveReq(); S.dirty = true; }
  if (e.target.id === 'buzz') { S.buzz = e.target.checked; store.set('buzz', S.buzz); buzz(20); }

});

// 兵学：系統 → 奇を1つ → 正に3点（1つ2点まで）を、効果を見ながら選ぶ
const SEI_POINTS = 3, SEI_MAX = 2;
function parseSei(text, list) { // 「剛力2 豪勇1」→ { pt: {剛力: 2, 豪勇: 1}, rest: 読めなかった語 }
  const pt = {}, rest = [];
  for (const w of String(text || '').split(/[\s、,]+/).filter(Boolean)) {
    const h = list.filter((x) => w.startsWith(x.name)).sort((a, b) => b.name.length - a.name.length)[0];
    if (h) pt[h.name] = Math.min(SEI_MAX, +w.slice(h.name.length).normalize('NFKC') || 1); else rest.push(w);
  }
  return { pt, rest };
}
acts.pickH = (el) => {
  const i = +el.dataset.i, j = +el.dataset.j, s = evalSquads()[i][j];
  if (!s.sys && s.ki && s.ki !== NONE) s.sys = (S.heigaku.find((h) => h.name === s.ki) || {}).system || '';
  openSheet(() => {
    const systems = uniq(S.heigaku.map((h) => h.system)), inSys = (kind) => S.heigaku.filter((h) => h.system === s.sys && h.kind === kind);
    const boost = (S.heigaku.find((h) => h.system === s.sys && h.boost) || {}).boost, sei = inSys('正'), { pt } = parseSei(s.sei, sei);
    const left = SEI_POINTS - Object.values(pt).reduce((a, b) => a + b, 0);
    return {
      title: `${s.name || SLOT_LABELS[j]}の兵学`,
      html: `<h3>系統</h3><div class="chips">${systems.map((x) => chip('hSys', s.sys === x, x, `data-v="${esc(x)}"`)).join('')}${chip('hSys', s.sys === NONE, '－（兵学なし）', `data-v="${NONE}"`)}</div>
        <p class="cap" style="margin-top:var(--s2)">${s.sys === NONE ? '兵学をまだ習得していない前提で評価してもらいます。' : boost ? esc(boost) + 'する系統です。' : '系統を選ぶと、その中の兵学が出ます。'}</p>
        ${s.sys && s.sys !== NONE ? `<h3>兵学・奇（1つ）</h3><div class="rows">${optHtml('hKi', NONE, s.ki === NONE, '－（なし）')}${inSys('奇').map((h) => optHtml('hKi', h.name, s.ki === h.name, h.name, [h.effect])).join('')}</div>
        <h3>兵学・正（合計${SEI_POINTS}点）<span class="cap" style="font-weight:400">　${left > 0 ? `残り${left}点` : '振り終わりました'}</span></h3>
        ${sei.map((h) => { const n = pt[h.name] || 0; return `<div class="points"><div><b>${esc(h.name)}</b><p class="cap">${esc(h.effect)}</p></div>
          <div class="seg" role="group" aria-label="${esc(h.name)}に振る点" style="--n:3;--i:${n}">${[0, 1, 2].map((x) => `<button type="button" data-act="hSei" data-v="${x}" data-n="${esc(h.name)}" aria-pressed="${n === x}" ${x - n > left ? 'aria-disabled="true"' : ''}>${x}</button>`).join('')}</div></div>`; }).join('')}` : ''}`,

      foot: '<button type="button" class="btn primary" data-act="back">決定</button>',
    };
  }, { slot: s, memo: {} });
};
const slotChanged = () => { saveReq(); S.dirty = true; refreshSheet(); };
acts.hSys = (el) => {
  const { slot: s, memo } = topLayer(), v = el.dataset.v;
  if (v === s.sys) return;
  memo[s.sys] = { ki: s.ki, sei: s.sei }; // 系統を押し間違えても、戻せば選んだ内容が残っている
  Object.assign(s, { sys: v, ki: '', sei: '' }, memo[v]);
  slotChanged();
};
acts.hKi = (el) => { topLayer().slot.ki = el.dataset.v; slotChanged(); };
acts.hSei = (el) => {
  if (el.getAttribute('aria-disabled')) { toast(`点が足りません（合計${SEI_POINTS}点まで）。ほかの兵学の点を先に減らしてください`); return; }
  const s = topLayer().slot, list = S.heigaku.filter((h) => h.system === s.sys && h.kind === '正'), { pt, rest } = parseSei(s.sei, list);
  pt[el.dataset.n] = +el.dataset.v;
  s.sei = [...list.filter((h) => pt[h.name]).map((h) => h.name + pt[h.name]), ...rest].join(' ');
  slotChanged();
};

// ---- プロンプトを渡す ----
// いつも今の条件から作り直すので、画面と違う内容がコピーされることはない
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch (e) { /* 下の方法で試す */ }
  const t = document.createElement('textarea');
  t.value = text; t.readOnly = true; t.style.cssText = 'position:fixed;top:0;left:0;opacity:0;font-size:16px';
  document.body.append(t); t.select(); t.setSelectionRange(0, text.length);
  let ok = false; try { ok = document.execCommand('copy'); } catch (e) { /* 使えない */ }
  t.remove();
  return ok;
}
acts.copy = async (el) => {
  const why = notReady();
  if (why) { toast(why); return; }
  const text = buildPrompt();
  if (await copyText(text)) { buzz([12, 50, 18]); doneMark(el); toast(`コピーしました（${num(text.length)}文字）。Claudeに貼り付けてください`, { ok: true }); return; }
  if (!$('#sheet .prompt')) acts.preview();
  getSelection().selectAllChildren($('#sheet .prompt'));
  toast('自動でコピーできませんでした。文章を選んであるので、長押しして「コピー」を押してください');
};
// 押したボタンの絵を、しばらく ✓ に変える
function doneMark(el) {
  const ic = el && el.querySelector('.ic');
  if (!ic) return;
  ic.innerHTML = ICON.check; ic.classList.add('done');
  clearTimeout(ic.t); ic.t = setTimeout(() => { ic.innerHTML = ICON.copy; ic.classList.remove('done'); }, 2400);
}

acts.preview = () => {
  const why = notReady();
  if (why) { toast(why); return; }
  openSheet(() => {
    const text = buildPrompt();
    return {
      title: 'プロンプトの中身',
      html: `<p class="cap lead">${num(text.length)}文字</p><pre class="prompt" tabindex="0">${esc(text)}</pre>`,
      foot: `${navigator.share ? `<button type="button" class="btn" data-act="share">${icon('share', 's')}共有</button>` : ''}${copyBtn()}`,

    };
  });
};
acts.share = async () => {
  try { await navigator.share({ text: buildPrompt() }); } catch (e) { if (e.name !== 'AbortError') toast('共有できませんでした。コピーを使ってください'); }
};

// ---------------- プロンプト（Claude に渡す文章） ----------------
function lateOwnedLine() {
  const n = reqSeasonNum();
  const late = [...S.generals.filter((g) => isOwnedG(g) && seasonNum(g.debut) > n).map((g) => g.name),
    ...S.tactics.filter((t) => isOwnedT(t) && seasonNum(t.debut) > n).map((t) => t.name)];
  return late.length ? [`- ${late.join('、')} は${S.req.season}より後のシーズンで登場したものですが、限定配布などで所持しているので使えます`] : [];
}

function conditionLines() {
  const r = S.req;
  const L = [];
  L.push(`- 部隊数: ${r.squads}`);
  L.push(`- 目的: ${r.purpose}`);
  L.push(`- シーズン: ${r.season}`);
  L.push(`- 部隊のCOST上限: ${r.costMax ? r.costMax : '指定なし（合計COSTを明記してください）'}`);
  if (r.must.length) L.push(`- 必ず使う武将: ${r.must.join('、')}`);
  if (r.exclude.length) L.push(`- 使わない武将: ${r.exclude.join('、')}`);
  if (bindKey()) {
    const lab = bindLabel();
    L.push(r.bindValue
      ? `- 縛り: 全部隊とも、武将3名を${lab}「${r.bindValue}」でそろえる（手持ちの「${lab}」欄で判定）`
      : `- 縛り: 各部隊の武将3名を同じ${lab}でそろえる（${lab}は部隊ごとに違ってよい。手持ちの「${lab}」欄で判定）`);
  }
  if (r.extra.trim()) L.push(`- その他の要望: ${r.extra.trim()}`);
  L.push(...lateOwnedLine());
  L.push(...conditionExtra.splice(0));
  return L;
}

function generalBlock(g, withForms, role) {
  const L = [];
  const tot = S.owned.generals[g.slug] ? S.owned.generals[g.slug].totsu || 0 : 0;
  const st = g.stats;
  const sv = ['武勇', '知略', '統率', '速度'].map((k) => (st[k] ? `${k[0]}${Math.round(st[k].lv50)}` : '')).join(' ');
  L.push(`### ${role ? role + ' ' : ''}${g.name}（${tot}凸）★${g.star} 勢力:${g.faction} 家門:${g.family || '-'} COST${g.cost} ${g.troop} ${g.tier}`);
  L.push(`- Lv50属性: ${sv}`);
  L.push(`- 固有戦法 ${g.unique}: ${g.uniqueEffect}`);
  const tr = g.traits.filter((t) => t.n <= tot).map((t) => {
    const info = S.traits[t.name];
    return `${t.name}${info ? '（' + info.effect + '）' : ''}`;
  });
  if (tr.length) L.push(`- 解放済み特性: ${tr.join(' / ')}`);
  if (withForms) {
    // 依頼シーズンまでに登場した武将・戦法だけで組める推奨編成に限る（ラベルの S5 などは評価時点）
    for (const f of formationsOf(g, reqSeasonNum())) L.push(`- 推奨編成: ${formationText(f)}`);
  }
  return L;
}

function tacticAndHeigakuLines(ownedT, useHeigaku) {
  const L = ['', `## 手持ち伝授戦法（${ownedT.length}件）`];
  for (const t of ownedT) L.push(`- ${t.name}（${t.rank}・${t.kind}）: ${t.effect}`);
  if (useHeigaku) {
    L.push('', '## 兵学の候補（武将ごとに選べる候補は異なる）');
    for (const h of S.heigaku.filter((x) => seasonOk(x.debut, reqSeasonNum(), 'upto'))) L.push(`- ${h.system}/${h.kind} ${h.name}: ${h.effect}`);
  }
  return L;
}

function buildFixedPrompt() {
  const r = S.req;
  const ownedT = ownedForReq().t;
  const useHeigaku = r.withHeigaku && S.heigaku.length && reqSeasonNum() >= 2;
  const squads = fixedSquads().map((sq) => sq.map((n) => S.nameIndex[n]).filter(Boolean)).filter((sq) => sq.length);
  const roleOf = (i) => SLOT_LABELS[i];
  const cond = [`- 目的: ${r.purpose}`, `- シーズン: ${r.season}`];
  if (r.extra.trim()) cond.push(`- その他の要望: ${r.extra.trim()}`);
  cond.push(...lateOwnedLine());
  const L = [];
  if (r.mode === 'skill') {
    L.push('shinsen-formation スキルを使って、下の部隊の伝授戦法を提案してください。');
    L.push(`武将の組み合わせと大将・副将の配置は変えないでください。${useHeigaku ? '各武将の兵学（data/heigaku.md）の系統・兵学・奇・兵学・正の振り方も提案してください。' : ''}`);
    L.push('伝授戦法は手持ちだけを使い、同じ戦法を複数の部隊で使わないでください（入手候補として別枠で挙げるのは可）。');
    L.push('', '## 条件', ...cond, '', '## 部隊（武将は固定、()内は凸数）');
    squads.forEach((sq, i) => {
      L.push(`- 第${i + 1}部隊: ` + sq.map((g, j) => `${roleOf(j)} ${g.name}(${(S.owned.generals[g.slug] || {}).totsu || 0})`).join(' / '));
    });
    L.push('', `## 手持ち伝授戦法（${ownedT.length}件）`, ownedT.map((t) => t.name).join('、') || '（なし）');
    return L.join('\n');
  }
  L.push('あなたは「信長の野望 真戦」の編成アドバイザーです。下の部隊は武将の組み合わせと大将・副将の配置が決まっています。');
  L.push(`各武将の伝授戦法2つ${useHeigaku ? 'と兵学' : ''}を、手持ちの中から提案してください。`);
  L.push('', '## ルール');
  L.push('- 武将の入れ替え・配置変更はしない。各武将は固有戦法1＋伝授戦法2');
  L.push('- 伝授戦法は手持ちだけを使う。同じ戦法を複数の部隊で使わない（入手候補として別枠で挙げるのは可）');
  L.push('- 役割は火力・補助・制御・回復。火力3枠以上、被ダメ減1〜2、回復1〜2（3以上は過剰になりやすい）が目安');
  L.push('- 固有戦法との相性（能動・突撃・指揮・受動の種別、依存する属性）と、特性は凸数で解放済みのものだけを考慮する');
  L.push('- 陣形戦法や家門・勢力条件のある戦法は、発動条件を満たすか確認する');
  if (useHeigaku) L.push('- 兵学: 各武将は4系統（武略・機略・陣立・臨戦）から1つを選び、兵学・奇を1つ、兵学・正に3点（1項目最大Lv2）を振る');
  L.push('', '## 条件', ...cond);
  squads.forEach((sq, i) => {
    const cost = sq.reduce((s, g) => s + (+g.cost || 0), 0);
    L.push('', `## 第${i + 1}部隊（合計COST ${cost}）`);
    sq.forEach((g, j) => L.push(...generalBlock(g, r.withForms, roleOf(j))));
  });
  L.push(...tacticAndHeigakuLines(ownedT, useHeigaku));
  L.push('', '## 出力の形');
  L.push(`部隊ごとに、大将/副将それぞれの武将・固有戦法・伝授戦法2つ${useHeigaku ? '・兵学（系統／奇／正の振り方）' : ''}を表で示し、選んだ理由と注意点を短く書いてください。最後に、入手すると強くなる戦法を挙げてください。`);
  return L.join('\n');
}

function heigakuText(s, withEffect) {
  if (s.sys === NONE) return 'なし（未習得）';
  if (!s.sys && !s.ki && !s.sei) return '';
  const ki = s.ki && s.ki !== NONE ? S.heigaku.find((h) => h.name === s.ki) : null;
  const parts = [];
  if (s.sys) parts.push(s.sys);
  if (s.ki === NONE) parts.push('奇 なし');
  else if (s.ki) parts.push(`奇 ${s.ki}${withEffect && ki ? '（' + ki.effect + '）' : ''}`);
  if (s.sei) {
    let sei = s.sei.trim();
    if (withEffect) {
      // 「剛力2 豪勇1」の各名前に効果を添える
      sei = sei.split(/[\s、,]+/).filter(Boolean).map((w) => {
        const h = S.heigaku.find((x) => w.startsWith(x.name));
        return h ? `${w}（${h.effect}）` : w;
      }).join(' ');
    }
    parts.push(`正 ${sei}`);
  }
  return parts.join(' / ');
}

function buildEvalPrompt() {
  const r = S.req;
  const own = ownedForReq();
  const improve = r.evalImprove !== false;
  const useHeigaku = r.withHeigaku && S.heigaku.length && reqSeasonNum() >= 2;
  const squads = evalSquads().map((sq) => sq.filter((s) => S.nameIndex[s.name])).filter((sq) => sq.length);
  const used = new Set(squads.flat().flatMap((s) => [s.name, s.t1, s.t2]).filter((x) => x && x !== NONE));
  const cond = [`- 目的: ${r.purpose}`, `- シーズン: ${r.season}`];
  if (r.extra.trim()) cond.push(`- 補足: ${r.extra.trim()}`);
  cond.push(...lateOwnedLine());
  // 「なし」がある場合は、その枠は埋められない前提で評価してもらう
  const hasNone = squads.flat().some((s) => [s.t1, s.t2, s.sys, s.ki].includes(NONE));
  if (hasNone) cond.push('- 「なし」と書いた枠（未覚醒で伝授戦法の枠がない、兵学を未習得など）は、今は埋められない前提で評価する。改善案でもその枠には足さない');
  // 伝授戦法1枠の表示（空=未設定、NONE=なし）
  const tacSlot = (t) => (t === NONE ? 'なし' : t || '未設定');
  const ask = [
    '部隊ごとに次を書いてください。',
    '1. 総合評価（10点満点）と、ひとことでの位置づけ',
    '2. 強み（噛み合っている戦法・兵学・特性の組み合わせ）',
    '3. 弱み（足りない役割、兵種、発動条件を満たしていない戦法、重複・過剰な効果など）',
    improve
      ? `4. 改善案（手持ちの武将・伝授戦法${useHeigaku ? '・兵学' : ''}だけで入れ替えるなら何をどう変えるか。効果が大きい順に3つまで。他の部隊と武将・戦法が重複しないように）`
      : '4. 改善の方向性（入れ替え先は問わない）',
    '最後に、入手すると大きく強くなる武将・戦法があれば挙げてください。',
  ];
  const L = [];
  if (r.mode === 'skill') {
    L.push('shinsen-formation スキルを使って、下の信長の野望 真戦の編成を評価してください。');
    L.push('', '## 条件', ...cond, '', '## 評価してほしい編成（()内は凸数）');
    squads.forEach((sq, i) => {
      L.push(`### 第${i + 1}部隊`);
      sq.forEach((s, j) => {
        const g = S.nameIndex[s.name];
        const tac = !s.t1 && !s.t2 ? '（未設定）' : `${tacSlot(s.t1)} ＋ ${tacSlot(s.t2)}`;
        const hg = heigakuText(s, false);
        L.push(`- ${SLOT_LABELS[j]} ${g.name}(${(S.owned.generals[g.slug] || {}).totsu || 0}): ${tac}${hg ? ' ／ 兵学: ' + hg : ''}`);
      });
    });
    if (improve) {
      L.push('', '## 手持ち（改善案に使ってよいもの）');
      L.push(`- 武将: ${own.g.filter((g) => !used.has(g.name)).map((g) => `${g.name}(${S.owned.generals[g.slug].totsu || 0})`).join('、') || '（なし）'}`);
      L.push(`- 伝授戦法: ${own.t.filter((t) => !used.has(t.name)).map((t) => t.name).join('、') || '（なし）'}`);
      L.push('- 上の編成で使っている武将・戦法も、部隊の間で入れ替えてよい');
    }
    L.push('', '## 出力', ...ask);
    return L.join('\n');
  }
  L.push('あなたは「信長の野望 真戦」の編成アドバイザーです。下の編成を評価してください。');
  L.push('', '## 前提');
  L.push('- 1部隊は武将3名（大将1＋副将2）。各武将は固有戦法1＋伝授戦法2');
  L.push('- 役割は火力・補助・制御・回復。火力3枠以上、被ダメ減1〜2、回復1〜2（3以上は過剰になりやすい）が目安。敵3万兵力を削り切る火力が目標');
  L.push('- 兵種相性: 足軽→騎兵→弓兵→鉄砲→足軽（矢印の先に強い）。部隊の兵種は3名の兵種ボーナスが揃うものが強い');
  L.push('- 特性は凸数で解放済みのものだけ。陣形戦法や家門・勢力条件のある戦法は、発動条件を満たすか確認する');
  if (S.heigaku.length) L.push('- 兵学（S2以降）: 各武将は4系統から1つを選び、兵学・奇を1つ、兵学・正に3点（1項目最大Lv2）を振る');
  L.push('', '## 条件', ...cond);
  squads.forEach((sq, i) => {
    const gs = sq.map((s) => S.nameIndex[s.name]);
    const cost = gs.reduce((a, g) => a + (+g.cost || 0), 0);
    L.push('', `## 第${i + 1}部隊（合計COST ${cost}）`);
    sq.forEach((s, j) => {
      const g = S.nameIndex[s.name];
      L.push(...generalBlock(g, false, SLOT_LABELS[j]));
      for (const tn of [s.t1, s.t2]) {
        if (!tn) continue;
        if (tn === NONE) { L.push('- 伝授戦法: なし（枠が空いている）'); continue; }
        const t = S.tacticIndex[tn];
        L.push(`- 伝授戦法 ${tn}${t ? `（${t.rank}・${t.kind}）: ${t.effect}` : ''}`);
      }
      if (!s.t1 && !s.t2) L.push('- 伝授戦法: （未設定）');
      const hg = heigakuText(s, true);
      if (hg) L.push(`- 兵学: ${hg}`);
    });
  });
  if (improve) {
    const restG = own.g.filter((g) => !used.has(g.name));
    const restT = own.t.filter((t) => !used.has(t.name));
    L.push('', '## 改善案に使ってよい手持ち（上の編成にない分）');
    L.push(`- 武将: ${restG.map((g) => `${g.name}（${g.faction}・COST${g.cost}・${g.troop}・${g.unique}）`).join('、') || '（なし）'}`);
    L.push('', `### 伝授戦法（${restT.length}件）`);
    for (const t of restT) L.push(`- ${t.name}（${t.rank}・${t.kind}）: ${t.effect}`);
    L.push('- 上の編成で使っている武将・戦法も、部隊の間で入れ替えてよい');
    if (useHeigaku) {
      L.push('', '### 兵学の候補（武将ごとに選べる候補は異なる）');
      for (const h of S.heigaku.filter((x) => seasonOk(x.debut, reqSeasonNum(), 'upto'))) L.push(`- ${h.system}/${h.kind} ${h.name}: ${h.effect}`);
    }
  }
  L.push('', '## 出力', ...ask);
  return L.join('\n');
}

function buildPrompt() {
  if (S.req.kind === 'eval') return buildEvalPrompt();
  if (S.req.kind === 'fixed') return buildFixedPrompt();
  const r = S.req;
  const own = ownedForReq();
  const ownedG = own.g.filter((g) => !r.exclude.includes(g.name));
  const ownedT = own.t;
  const useHeigaku = r.withHeigaku && S.heigaku.length && reqSeasonNum() >= 2;
  const L = [];
  if (r.mode === 'skill') {
    if (useHeigaku) conditionExtra.push('- 兵学: 各武将に兵学（data/heigaku.md）の系統・兵学・奇・兵学・正の振り方も提案してください');
    L.push('shinsen-formation スキルを使って、信長の野望 真戦の部隊編成を提案してください。');
    L.push('手持ちにない武将・戦法は使わないでください（入手候補として別枠で挙げるのは可）。');
    L.push('');
    L.push('## 条件');
    L.push(...conditionLines());
    L.push('');
    L.push(`## 手持ち武将（${ownedG.length}名、()内は凸数）`);
    const bk = bindKey();
    if (bk) {
      // 縛りがあるときは勢力/家門ごとにまとめて渡す
      L[L.length - 1] = `## 手持ち武将（${ownedG.length}名、${bindLabel()}ごと。()内は凸数）`;
      const groups = {};
      for (const g of ownedG) (groups[g[bk] || '不明'] = groups[g[bk] || '不明'] || []).push(`${g.name}(${S.owned.generals[g.slug].totsu || 0})`);
      for (const [k, list] of Object.entries(groups).sort((a, b) => b[1].length - a[1].length)) L.push(`- ${k}（${list.length}名）: ${list.join('、')}`);
    } else {
      L.push(ownedG.map((g) => `${g.name}(${S.owned.generals[g.slug].totsu || 0})`).join('、') || '（なし）');
    }
    L.push('');
    L.push(`## 手持ち伝授戦法（${ownedT.length}件）`);
    L.push(ownedT.map((t) => t.name).join('、') || '（なし）');
    return L.join('\n');
  }
  // SKILLなし: データ埋め込み
  L.push('あなたは「信長の野望 真戦」の編成アドバイザーです。下の手持ちだけを使って部隊編成を提案してください。');
  L.push('手持ちにない武将・戦法は使わないでください（入手候補として別枠で挙げるのは可）。');
  L.push('');
  L.push('## 編成ルール');
  L.push('- 1部隊は武将3名（大将1＋副将2）。各武将は固有戦法1＋伝授戦法2（部隊で9枠）');
  L.push('- 同じ武将・同じ伝授戦法は複数の部隊で同時に使わない。強い戦法は1軍・2軍に集中させる');
  L.push('- 役割は火力・補助・制御・回復。火力3枠以上、被ダメ減1〜2、回復1〜2（3以上は過剰になりやすい）が目安。敵3万兵力を削り切る火力が目標');
  L.push('- 兵種相性: 足軽→騎兵→弓兵→鉄砲→足軽（矢印の先に強い）。部隊の兵種は3名の兵種ボーナスが揃うものが強い');
  L.push('- 特性は、各武将の凸数で解放済みのものだけを考慮する');
  L.push('- 陣形戦法や家門・勢力条件のある戦法・特性は、発動条件を確認する');
  if (useHeigaku) {
    L.push('- 兵学: 各武将は4系統（武略・機略・陣立・臨戦）から1つを選び、兵学・奇を1つ、兵学・正に3点（1項目最大Lv2）を振る');
    conditionExtra.push('- 兵学: 各武将の兵学（系統・兵学・奇・兵学・正の振り方）も提案してください');
  }
  L.push('');
  L.push('## 条件');
  L.push(...conditionLines());
  L.push('');
  L.push(`## 手持ち武将（${ownedG.length}名）`);
  for (const g of ownedG) L.push(...generalBlock(g, r.withForms));
  L.push(...tacticAndHeigakuLines(ownedT, useHeigaku));
  L.push('');
  L.push('## 出力の形');
  L.push('部隊ごとに「兵種・合計COST」と、大将/副将それぞれの武将・固有戦法・伝授戦法2つを表で示し、狙い・根拠・注意点を短く書いてください。最後に、使わなかった有力な手持ちと、入手すると強化できる武将・戦法を挙げてください。');
  return L.join('\n');
}

// ---------------- 設定 ----------------
// iPhone の Safari で（ホーム画面に追加せずに）使っているか
const isIosTab = () => window.CSS && CSS.supports('-webkit-touch-callout', 'none') && !navigator.standalone;
function renderSettings(v) {
  const has = !!S.generals.length, W = S.warnings || [];
  const files = [['person', '武将', 'generals.md', S.generals.length, '名'], ['scroll', '戦法', 'tactics.md', S.tactics.length, '件'], ['spark', '特性', 'traits.md', Object.keys(S.traits).length, '種'], ['book', '兵学', 'heigaku.md', S.heigaku.length, '件']];

  v.innerHTML = `<div class="narrow">
    <section class="group dropzone" id="dz">
      <div class="group-head"><h2>データ</h2></div>
      <div class="rows">${files.map(([ic, l, f, n, u]) => `<div class="setrow">${tile(icon(ic), 's')}<span class="k">${l} <span class="cap">${f}</span></span><span class="v num">${n ? `${num(n)}${u}` : 'まだありません'}</span></div>`).join('')}</div>

      <p class="cap" style="margin:var(--s2) 0 var(--s3)">${has ? `S${S.maxSeason}までのデータです。読み込み：${esc(S.loadedAt)}` : '4つの md ファイルをまとめて選びます。ファイルはこの端末の中にだけ保存されます。'}</p>
      ${loadErrorHtml()}
      <div class="acts">${S.busy ? actCard('files', 'wait', '読み込んでいます…', 'このままお待ちください', 'main busy') : actCard('files', 'files', 'md ファイルを選択', has ? '選んだファイルの分を入れ替えます' : '武将・戦法・特性・兵学の4つ', 'main go', icon('chev', 's'))}
        ${actCard('sample', 'play', 'サンプルで試す', '架空の武将で動きを確かめます', 'c-edo go', icon('chev', 's'))}
        ${actCard('dir', 'folder', 'フォルダごと選択', '4つが入ったフォルダを選びます', 'c-nibi go pc-only', icon('chev', 's'))}</div>
      <p class="cap pc-only" style="margin-top:var(--s2)">この画面に md ファイルをドラッグ＆ドロップしても読み込めます。</p>
    </section>
    ${has ? `<section class="group"><div class="group-head"><h2>書式チェック</h2></div>
      ${W.length ? `<p class="warn">${W.length}件、書き方を直したほうがよいところがあります</p><p class="cap">読み込みは済んでいます。書き方は FORMAT.md にあります。</p>
        <ul class="stack cap" style="margin-top:var(--s3)">${W.slice(0, S.showAllWarn ? 9999 : 10).map((w) => `<li>${esc(w)}</li>`).join('')}</ul>
        ${W.length > 10 && !S.showAllWarn ? `<button type="button" class="btn text" data-act="allWarn">すべて表示（${W.length}件）</button>` : ''}`
      : '<p class="cap">必須の項目と書き方に、問題はありませんでした。</p>'}</section>` : ''}
    <section class="group"><div class="group-head"><h2>手持ちの控え</h2></div>
      <p class="cap">所持・凸数・依頼の条件を JSON ファイルに書き出します。別の端末に移すときにも使えます。</p>
      ${isIosTab() ? '<p class="cap warn" style="margin-bottom:var(--s3)">Safariのまま使うと、しばらく開かないうちに登録が消えることがあります（Safariの仕様）。共有ボタンの「ホーム画面に追加」から使うと防げます。</p>' : ''}
      ${importErrorHtml()}
      <div class="acts two">${actCard('export', 'out', '控えを書き出す', 'ファイルに保存', 'c-gunjo')}${actCard('import', 'into', '控えを読み込む', 'ファイルから戻す', 'c-asagi')}</div></section>
    <section class="group"><div class="group-head"><h2>画面の明るさ</h2></div><div class="themes" role="group" aria-label="画面の明るさ">${[['auto', '端末に<wbr>合わせる'], ['light', 'ライト'], ['dark', 'ダーク']].map(([x, l]) =>
      `<button type="button" class="theme" data-act="theme" data-v="${x}" aria-pressed="${(S.theme || 'auto') === x}"><span class="mini ${x}"></span>${l}${icon('check')}</button>`).join('')}</div></section>
    ${canBuzz() ? `<section class="group"><div class="group-head"><h2>手応え</h2></div><div class="rows"><label class="setrow">${tile(icon('buzz'), 's')}<span class="k wide">押したときの振動</span>

      <input type="checkbox" class="switch" role="switch" id="buzz" ${S.buzz ? 'checked' : ''}></label></div></section>` : ''}

    <section class="group"><div class="group-head"><h2>このツールについて</h2></div>
      <p class="cap">このツールはデータを含みません。データは各自で用意してください（書式は FORMAT.md）。読み込んだファイルと手持ちは、この端末の中にだけ保存され、どこにも送りません。</p>
      <button type="button" class="btn danger" style="margin:var(--s3) 0 0 calc(var(--s4) * -1)" data-act="clearOwned">手持ちの登録をすべて消す</button></section>
  </div>`;
}
acts.files = () => $('#fileInput').click();
acts.dir = () => $('#dirInput').click();
acts.import = () => $('#jsonInput').click();
acts.allWarn = () => { S.showAllWarn = true; render(); };
acts.theme = (el) => { S.theme = el.dataset.v; applyTheme(); store.set('theme', S.theme); rerender(); };
const ownedCount = (o) => `武将${Object.keys(o.generals).length}名・戦法${Object.keys(o.tactics).length}件`;
acts.clearOwned = async () => {
  const prev = S.owned;
  if (!Object.keys(prev.generals).length && !Object.keys(prev.tactics).length) { toast('登録はまだありません'); return; }
  if (!await ask({ title: '手持ちの登録をすべて消します', body: `${ownedCount(prev)}の登録と凸数が消えます。残しておきたいときは、先に控えを書き出してください。`, ok: 'すべて消す', danger: true })) return;
  S.owned = { generals: {}, tactics: {} }; saveOwned(); render();
  toast('手持ちの登録をすべて消しました', { undo: () => { S.owned = prev; saveOwned(); render(); } });
};

function applyTheme() {
  const root = document.documentElement, t = S.theme || 'auto';
  if (t === 'auto') root.removeAttribute('data-theme'); else root.setAttribute('data-theme', t);
  // 端末の上のバーも、このツールの上のバーと同じ藍にそろえる（style.css の --ai-1）
  const dark = t === 'dark' || (t === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
  $('meta[name="theme-color"]').content = dark ? '#10263d' : '#14304f';

}

async function loadFiles(fileList) {
  const all = [...fileList], files = all.filter((f) => /\.md$/i.test(f.name)), picked = all.slice(0, 6).map((f) => f.name);
  if (!all.length) return false;
  const fail = (msg, how) => { S.loadError = { msg, how, picked }; S.busy = false; render(); return false; };
  if (!files.length) return fail('md ファイルが入っていません', '名前が .md で終わるファイル（generals.md など）を選んでください。');
  // すぐ終わるときは何も出さず、0.2秒を超えたら読み込み中と出す
  S.busy = true;
  const slow = setTimeout(() => { if (S.busy) render(); }, 200);
  const prev = S.files, next = { ...prev };
  try {
    for (const f of files) next[f.name] = await f.text();
    S.files = next; buildData();
  } catch (e) { S.files = prev; buildData(); clearTimeout(slow); return fail('ファイルを読めませんでした', 'ファイルが端末に保存されているか確かめて、もう一度選んでください（iCloud や OneDrive にあるだけだと読めないことがあります）。'); }
  clearTimeout(slow);
  if (!S.generals.length) { S.files = prev; buildData(); return fail('武将のデータ（generals.md）が見つかりません', '名前が generals.md で終わるファイルも、一緒に選んでください。'); }
  S.loadError = null; S.busy = false;
  S.loadedAt = new Date().toLocaleString('ja-JP');
  await store.set('data', { files: S.files, loadedAt: S.loadedAt });
  render();
  toast(`読み込みました（武将${S.generals.length}名・戦法${S.tactics.length}件）`);
  return true;
}

acts.sample = async () => {
  if (S.generals.length && !await ask({ title: 'データをサンプルに置き換えます', body: `今のデータ（武将${S.generals.length}名）が、架空の武将4名に置き換わります。手持ちの登録は残ります。元のデータに戻すには、md ファイルを選び直してください。`, ok: '置き換える' })) return;
  const prev = { files: S.files, loadedAt: S.loadedAt }, season = S.season;

  try {
    const names = ['generals.md', 'tactics.md', 'traits.md', 'heigaku.md'];
    const files = (await Promise.all(names.map(async (n) => {
      const r = await fetch(`../templates/${n}`, { cache: 'no-store' });
      if (!r.ok) { if (n === 'generals.md') throw new Error(n); return null; }
      return new File([await r.text()], n);
    }))).filter(Boolean);
    S.files = {};
    if (!await loadFiles(files)) return;
    if (Object.keys(prev.files).length) {
      toast('サンプルを読み込みました', { undo: () => { S.files = prev.files; S.loadedAt = prev.loadedAt; S.season = season; buildData(); store.set('data', prev); render(); } });

    }
  } catch (e) {
    S.files = prev.files;
    S.loadError = { msg: 'サンプルを読み込めませんでした', how: '通信できる状態で、もう一度試してください。このツールのファイルを直接開いているときは使えません。' };
    render();
  }
};

async function exportJson() {
  const data = { app: 'shinsen-tool', version: 1, exportedAt: new Date().toISOString(), owned: S.owned, req: S.req };
  // slug だけだと読みにくいので名前も付ける
  data.ownedNames = S.generals.filter(isOwnedG).map((g) => `${g.name}(${S.owned.generals[g.slug].totsu || 0}凸)`);
  const file = new File([JSON.stringify(data, null, 2)], `shinsen-owned-${new Date().toISOString().slice(0, 10)}.json`, { type: 'application/json' });
  // スマホでは共有の画面から「ファイルに保存」などを選べるようにする。使えなければダウンロード
  if (matchMedia('(pointer: coarse)').matches && navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file); a.download = file.name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast(`${file.name} を書き出しました`);
}
acts.export = exportJson;

async function importJson(file) {
  let d = null;
  try { d = JSON.parse(await file.text()); } catch (e) { /* 下で知らせる */ }
  S.importError = !d || !d.owned || !d.owned.generals ? file.name : '';
  if (S.importError) { render(); const b = $('#importError'); if (b) b.scrollIntoView({ block: 'center' }); return; }
  const prev = { owned: S.owned, req: S.req }, next = { generals: d.owned.generals || {}, tactics: d.owned.tactics || {} };
  if (Object.keys(prev.owned.generals).length + Object.keys(prev.owned.tactics).length
    && !await ask({ title: '手持ちを控えの内容に置き換えます', body: `今の登録（${ownedCount(prev.owned)}）が、控えの内容（${ownedCount(next)}）に置き換わります。`, ok: '置き換える' })) return;
  S.owned = next;
  if (d.req) S.req = { ...S.req, ...d.req };
  saveOwned(); saveReq(); render();
  toast(`控えを読み込みました（${ownedCount(next)}）`, { undo: () => { S.owned = prev.owned; S.req = prev.req; saveOwned(); saveReq(); render(); } });
}

// ---------------- 起動 ----------------
async function init() {
  const root = document.documentElement;
  try { history.scrollRestoration = 'manual'; } catch (e) { /* 使えなくてもよい */ }
  bindSheetDrag();
  document.addEventListener('touchstart', () => {}, { passive: true }); // iPhone で :active（押した反応）を効かせる
  store.onfail = () => render();

  if (window.ResizeObserver) { const ro = new ResizeObserver(measureBars); ['appbar', 'tabbar', 'actionbar'].forEach((id) => ro.observe($('#' + id))); }
  measureBars();
  // キーボードが出たら、その分だけシートを上げて、検索欄と候補が隠れないようにする
  const vv = window.visualViewport;
  if (vv) {
    const fit = () => {
      const kb = vv.scale > 1.01 ? 0 : Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
      root.style.setProperty('--kb', kb > 80 ? `${kb}px` : '0px');
      root.style.setProperty('--vvh', vv.scale > 1.01 ? '100dvh' : `${vv.height}px`);
    };
    vv.addEventListener('resize', fit); vv.addEventListener('scroll', fit); fit();
  }

  $('#fileInput').addEventListener('change', async (e) => { const f = [...e.target.files]; e.target.value = ''; await loadFiles(f); });
  $('#dirInput').addEventListener('change', async (e) => { const f = [...e.target.files]; e.target.value = ''; await loadFiles(f); });
  $('#jsonInput').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) importJson(f); });
  // どこに落としても読み込む（外れた場所に落としてページが切り替わるのを防ぐ）
  const hasFiles = (e) => [...e.dataTransfer.types].includes('Files');
  const mark = (on) => { if ($('#dz')) $('#dz').classList.toggle('drag', on); };
  document.addEventListener('dragover', (e) => { if (hasFiles(e)) { e.preventDefault(); mark(true); } });
  document.addEventListener('dragleave', () => mark(false));
  document.addEventListener('drop', (e) => { if (hasFiles(e)) { e.preventDefault(); mark(false); loadFiles(e.dataTransfer.files); } });

  // OS は裏のアプリを予告なく終わらせることがあるので、画面を離れた時点で保存する
  const leave = () => { flushOwned(); saveUi(); };
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') leave(); });
  window.addEventListener('pagehide', leave);

  const [data, owned, req, theme, season, buzzOn] = await Promise.all(['data', 'owned', 'req', 'theme', 'season', 'buzz'].map((k) => store.get(k)));
  S.buzz = buzzOn !== false;

  if (season) S.season = season;
  if (data && data.files) { S.files = data.files; S.loadedAt = data.loadedAt || ''; buildData(); }
  if (owned) S.owned = { generals: owned.generals || {}, tactics: owned.tactics || {} };
  if (req) S.req = { ...S.req, ...req };
  S.theme = theme || 'auto'; applyTheme();
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);

  // 離れてから3時間以内に戻ったときは、タブ・検索語・絞り込み・位置を元に戻す
  const ui = loadUi(), st = history.state && TITLES[history.state.tab] ? history.state : null;
  if (ui) {
    Object.assign(S, { gq: ui.gq || '', tq: ui.tq || '', hq: ui.hq || '', tacView: ui.tacView || 'tactics', scroll: ui.scroll || {} });
    for (const k of ['gf', 'tf', 'hf']) S[k] = { ...noFilter[k](), ...ui[k] };
  }
  S.tab = st ? st.tab : ui && TITLES[ui.tab] ? ui.tab : 'home';
  if (st && st.depth) await traverse(st.depth, { tab: S.tab, depth: 0 }); // 再読み込みの前に開いていたシートの分の履歴を片付ける
  if (!st) { setHist('home'); if (S.tab !== 'home') pushHist(S.tab); }
  render();
  window.scrollTo(0, S.scroll[S.tab] || 0);
  enter();

  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
}
init();
