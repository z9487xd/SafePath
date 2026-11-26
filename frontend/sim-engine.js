// SafePath 模擬引擎（不碰 DOM，瀏覽器和 Node 都能跑）
//
// 分成三層，彼此只透過明確的介面溝通：
//
//   真實層 World     火、煙、熱、灑水、爆炸。這是「實際發生的事」，只有模擬器和
//                    全知對照組看得到。
//   感測層 view      每間房每秒回報一次煙霧和溫度讀數（含雜訊）。所有路由和灑水
//                    演算法都只能讀這一層，否則就是拿答案考試。
//   人     Crowd     一組人照某個路由演算法的指示走。每種演算法各一組人，同一場火。
//
// 火的蔓延只受灑水影響，不受人影響，所以同一個 World 可以同時帶好幾組 Crowd，
// 各組人遇到的是完全相同的火。比較路由演算法就是在同一場火裡比。
//
// 比較對象（路由）：
//   static    靜態出口標示。設計時就固定的最短路線，法規最低要求。
//   threshold 火警連動動態標示。讀數超過門檻就封鎖，用距離重算最短路。商用產品與
//             EvacuSafe、SafeStep 對照組的做法。
//   safepath  我們的演算法：火到達時間預測、成本模型、晚到懲罰、禁入區、遲滯。
//   oracle    全知路由。成本模型和 safepath 相同，但直接知道火實際何時到。上限。
// 比較對象（灑水）：
//   heat      感溫式。房間溫度到噴頭動作溫度就開，開了不關。業界標準。
//   optimize  我們的灑水：在總供水量下窮舉要開哪幾區，讓火到達時間整體最晚。

(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SafePathSim = api;
})(typeof self !== 'undefined' ? self : this, () => {
'use strict';

const W = 1200, H = 760;
const DOOR = 34;
const MIN_WALL = DOOR + 24;                    // 牆至少這麼長才開得了門
const INF = Infinity;
const COMPASS = ['東', '東南', '南', '西南', '西', '西北', '北', '東北'];
const GROUPS = ['A', 'B', 'C'];

// 所有可調參數集中在這裡。單位：時間為秒，距離為地圖單位（1 單位 = 5 公分）。
const P = {
  M_PER_UNIT: 0.05,
  // 感測門檻，照 firmware/node/src/main.cpp
  SMOKE_CLEAN: 800, SMOKE_BLOCK: 1800,
  TEMP_CLEAN: 40, TEMP_BLOCK: 60,
  // 人自己不肯走進去的程度。系統門檻比較保守，人實際上會走進一些煙裡
  // （Bryan 1977：多數人在能見度剩 2 公尺前才折返）。對所有方法都一樣。
  REFUSE_SMOKE: 3000, REFUSE_TEMP: 80,
  // 走路：1.3 m/s；煙越濃越慢，最慢 0.3 m/s（Jin 的實驗下限）
  WALK: 26, MIN_SPEED_FACTOR: 0.3 / 1.3,
  // 火：經過一道門延燒到隔壁要 22–38 秒，再乘上隔壁房間用途的延燒係數。
  // 每道門的實際秒數是隨機的，演算法只知道平均值 SPREAD_MEAN。
  SPREAD_MIN: 22, SPREAD_SPAN: 16, SPREAD_MEAN: 30,
  BURN_RAMP: 12,                               // 起火到全面燃燒
  FIRE_TEMP: 90,                               // 感測讀數高於這個溫度，系統判定該房起火
  // 爆炸：噴漆室起火後 25–45 秒爆炸，半徑內立刻不能通行，在裡面的人倒下
  BLAST_MIN: 25, BLAST_SPAN: 20, BLAST_MEAN: 35, BLAST_R: 240,
  // 灑水：有效時讓火延燒進這間房的時間變成 SPR_SLOW 倍。水不夠時效果按
  // (分到的水量 / 需要的水量)² 遞減，太分散就幾乎沒用。
  SPR_SLOW: 3, SPR_HEAD_TEMP: 68, SPR_HOLD: 10, SPR_PERIOD: 2,
  W_BLAST: 30,
  ESCAPE_CAP: 60,        // 以逃生為目標時，每間房的可用逃生時間最多算到 60 秒           // 灑水評分裡，噴漆室爆炸每晚一秒值多少（一般房間是 1）
  // 感測
  SENSOR_PERIOD: 1, SMOKE_NOISE: 40, TEMP_NOISE: 0.6, HISTORY: 6,
  // 暴露量：累積到 1 代表失能。煙是代理指標：在封鎖門檻的濃度待 EXPO_SMOKE_MIN
  // 分鐘到 1。熱用 ISO 13571 輕裝的對流熱耐受時間 t = 5e7 · T^-3.4 分鐘。
  EXPO_SMOKE_MIN: 2,
  // safepath 的成本模型
  W_SMOKE: 4,            // 煙的權重。人實際不肯走進濃煙，所以比熱重
  ZONE_GAIN: 9,          // 禁入區：成本乘 1 + ZONE_GAIN
  ZONE_LEAD: 60,         // 噴漆室預計 60 秒內爆炸就啟動禁入區
  LATE: 8,               // 比火晚到一秒，成本加幾秒
  MARGIN: 10,            // 要求比火早到幾秒
  HORIZON: 180,          // 預測範圍
  LAST_RESORT: 30,       // 所有路都封住時，穿越封鎖房間的成本倍數
  HYST: 0.15, HOLD: 4,   // 新路線便宜 15% 以上且舊箭頭已顯示 4 秒才換
  LABEL_CAP: 24,
  // 反應時間：聽到警報到開始移動。疏散時間計算（RSET）的標準組成，每人 20–80 秒
  PRE_MIN: 20, PRE_SPAN: 60,
  // 照 ✕ 的指示關門待援時，煙進來的量只剩這個比例（房間本身起火就沒用）
  SHELTER: 0.3,
  T_MAX: 240,
  STEP: 0.1,
};

// 房間用途。wall 是長型設備，corner 是小型設備（大廠房中間排的機台用 corner[0]）；
// flam 越小越容易被延燒；size 是適合的房間大小（L 大、S 小）；w 是抽到的權重；
// blast 表示會爆炸；noWater 表示不能用水（配電室、禁水性化學品）。最後一項固定是走道。
const TYPES = [
  { name: '組裝區',   wall: ['conveyor'],          corner: ['machine', 'pallet', 'machine'], flam: 1,    size: 'L',  w: 3 },
  { name: '加工區',   wall: ['conveyor', 'panel'], corner: ['machine', 'fan', 'drums'],      flam: 1,    size: 'L',  w: 3 },
  { name: '倉庫',     wall: ['shelf'],             corner: ['pallet', 'forklift', 'pallet'], flam: 0.75, size: 'LS', w: 2 },
  { name: '出貨區',   wall: ['conveyor', 'shelf'], corner: ['pallet', 'forklift', 'pallet'], flam: 0.9,  size: 'L',  w: 1 },
  { name: '化學品倉', wall: ['shelf'],             corner: ['tank', 'drums', 'tank'],        flam: 0.45, size: 'S',  w: 1, noWater: true },
  { name: '鍋爐室',   wall: ['panel'],             corner: ['tank', 'fan', 'tank'],          flam: 0.8,  size: 'S',  w: 1 },
  { name: '配電室',   wall: ['panel'],             corner: ['fan', 'machine'],               flam: 1,    size: 'S',  w: 1, noWater: true },
  { name: '辦公室',   wall: ['shelf'],             corner: ['desk', 'desk', 'desk'],         flam: 1,    size: 'S',  w: 3 },
  { name: '噴漆室',   wall: ['conveyor'],          corner: ['drums', 'fan', 'drums'],        flam: 0.55, size: 'S',  w: 1, blast: true },
  { name: '走道',     wall: [],                    corner: [],                               flam: 1.3,  size: '',   w: 0 },
];
const SPRAY = TYPES.findIndex(t => t.blast);
// 每種用途的預期人數（相對值，假設）。走道只是路過，不算常駐。
const OCC = { '組裝區': 3, '加工區': 3, '倉庫': 1, '出貨區': 2, '化學品倉': 1, '鍋爐室': 1, '配電室': 1, '辦公室': 3, '噴漆室': 2, '走道': 0 };
const occOf = (map, v) => OCC[TYPES[map.rooms[v].type].name] || 0;

// 由 (a, b, c) 決定的 0–1 亂數。火的隨機性全用它，同一個情境不管跑幾次、
// 從哪裡複製出來接著跑，結果都一樣。
function hash01(a, b, c) {
  let h = Math.imul(a ^ 0x9E3779B9, 0x85EBCA6B) ^ Math.imul(b + 0x632BE5AB, 0xC2B2AE35) ^ Math.imul(c + 0x27D4EB2F, 0x165667B1);
  h ^= h >>> 15; h = Math.imul(h, 0x2C1B3C6D); h ^= h >>> 12; h = Math.imul(h, 0x297A2D39); h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}

function rng(a) {
  return () => {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const lerp = (a, b, k) => ({ x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k });
function shuffle(arr, rnd) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// ---------- 地圖 ----------
// 真實的廠房是直角的：一棟主棟，中間一條主走道，兩側排房間；再從主棟接出一到
// 三棟側翼，各有自己的走道接回主走道。全部先在整數格子上排好，再換算成畫面座標。
function tryBuild(rnd) {
  const ri = (a, b) => a + Math.floor(rnd() * (b - a + 1));
  const rects = [];                            // 房間和走道段，格子座標
  const addRoom = (x0, y0, x1, y1) => rects.push({ x0, y0, x1, y1, corr: false });
  // 把一條走道切成 5–8 格長的幾段，每段是一個節點
  const addCorridor = (x0, y0, x1, y1) => {
    const alongX = x1 - x0 > y1 - y0, len = alongX ? x1 - x0 : y1 - y0, k = Math.ceil(len / 7);
    for (let i = 0; i < k; i++) {
      const a = Math.round(len * i / k), b = Math.round(len * (i + 1) / k);
      rects.push(alongX ? { x0: x0 + a, y0, x1: x0 + b, y1, corr: true } : { x0, y0: y0 + a, x1, y1: y0 + b, corr: true });
    }
  };
  // 把走道旁的一長條切成一間間房間（3–9 格寬）。夠深的話有時再切成前後兩間。
  const addStrip = (x0, y0, x1, y1, alongX) => {
    let pos = alongX ? x0 : y0, rest = alongX ? x1 - x0 : y1 - y0;
    const depth = alongX ? y1 - y0 : x1 - x0;
    while (rest > 0) {
      let l = ri(3, 7);
      if (rest - l < 3) l = rest;
      const split = depth >= 6 && rnd() < 0.6 ? 3 : 0;
      if (alongX) {
        if (split) { addRoom(pos, y0, pos + l, y0 + split); addRoom(pos, y0 + split, pos + l, y1); }
        else addRoom(pos, y0, pos + l, y1);
      } else {
        if (split) { addRoom(x0, pos, x0 + split, pos + l); addRoom(x0 + split, pos, x1, pos + l); }
        else addRoom(x0, pos, x1, pos + l);
      }
      pos += l; rest -= l;
    }
  };

  // 1. 主棟：走道在 y = 0..2，上半深 ha、下半深 hb
  const mw = ri(12, 18), ha = ri(3, 6), hb = ri(3, 6);
  const wings = shuffle(['N', 'S', 'W', 'E'], rnd).slice(0, ri(1, 3));
  let cx0 = 0, cx1 = mw;
  const halves = { N: [[0, mw]], S: [[0, mw]] };   // 主棟上下兩半，會被側翼的走道切開
  for (const side of wings) {
    if (side === 'N' || side === 'S') {
      // 上下側翼：走道垂直穿過側翼，一路接到主走道
      const ln = ri(3, 5), a = ri(3, 4), b = ri(3, 4), c = ri(3, mw - 5);
      const [ys, ye, ym] = side === 'N' ? [-ha - ln, -ha, 0] : [2 + hb, 2 + hb + ln, 2];
      addCorridor(c, Math.min(ys, ym), c + 2, Math.max(ye, ym));
      addStrip(c - a, ys, c, ye, false);
      addStrip(c + 2, ys, c + 2 + b, ye, false);
      halves[side] = [[0, c], [c + 2, mw]];
    } else {
      // 左右側翼：主走道直接延伸出去，兩側深度和主棟不同，外牆會有落差
      const ln = ri(4, 7), a = ri(3, 5), b = ri(3, 5);
      const xs = side === 'W' ? -ln : mw, xe = xs + ln;
      addStrip(xs, -a, xe, 0, true);
      addStrip(xs, 2, xe, 2 + b, true);
      if (side === 'W') cx0 = -ln; else cx1 = mw + ln;
    }
  }
  addCorridor(cx0, 0, cx1, 2);
  for (const [x0, x1] of halves.N) addStrip(x0, -ha, x1, 0, true);
  for (const [x0, x1] of halves.S) addStrip(x0, 2, x1, 2 + hb, true);

  // 2. 換算成畫面座標，置中放大。格子太小就重來。
  const gx0 = Math.min(...rects.map(r => r.x0)), gx1 = Math.max(...rects.map(r => r.x1));
  const gy0 = Math.min(...rects.map(r => r.y0)), gy1 = Math.max(...rects.map(r => r.y1));
  const cell = Math.min(W / (gx1 - gx0), H / (gy1 - gy0), 58);
  if (cell < 32) return null;
  const ox = (W - (gx1 - gx0) * cell) / 2 - gx0 * cell, oy = (H - (gy1 - gy0) * cell) / 2 - gy0 * cell;
  const px = (x, y) => ({ x: x * cell + ox, y: y * cell + oy });

  // 3. 房間，由上到下編號
  rects.sort((a, b) => (a.y0 + a.y1 - b.y0 - b.y1) || (a.x0 - b.x0));
  const rooms = rects.map((g, id) => {
    const p = px(g.x0, g.y0), w = (g.x1 - g.x0) * cell, h = (g.y1 - g.y0) * cell;
    const cx = p.x + w / 2, cy = p.y + h / 2;
    return { id, corr: g.corr, x: p.x, y: p.y, w, h, cx, cy, inr: Math.min(w, h) / 2,
             cells: (g.x1 - g.x0) * (g.y1 - g.y0),
             poly: [p, px(g.x1, g.y0), px(g.x1, g.y1), px(g.x0, g.y1)],
             ax: cx, ay: cy,
             label: String(id + 1).padStart(2, '0') };
  });

  // 4. 牆：兩間房共用的是內牆，其餘是外牆
  const inner = [], shell = [];
  const covered = rects.map(() => ({ L: [], R: [], T: [], B: [] }));
  const wall = (x0, y0, x1, y1, a, b) => {
    const w = { p: px(x0, y0), q: px(x1, y1), a, b, gap: null, open: false };
    w.len = dist(w.p, w.q);
    return w;
  };
  for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) {
    const A = rects[i], B = rects[j];
    const ylo = Math.max(A.y0, B.y0), yhi = Math.min(A.y1, B.y1), xlo = Math.max(A.x0, B.x0), xhi = Math.min(A.x1, B.x1);
    if (yhi > ylo && (A.x1 === B.x0 || B.x1 === A.x0)) {
      const x = A.x1 === B.x0 ? A.x1 : A.x0;
      covered[i][A.x1 === B.x0 ? 'R' : 'L'].push([ylo, yhi]); covered[j][A.x1 === B.x0 ? 'L' : 'R'].push([ylo, yhi]);
      inner.push(wall(x, ylo, x, yhi, i, j));
    } else if (xhi > xlo && (A.y1 === B.y0 || B.y1 === A.y0)) {
      const y = A.y1 === B.y0 ? A.y1 : A.y0;
      covered[i][A.y1 === B.y0 ? 'B' : 'T'].push([xlo, xhi]); covered[j][A.y1 === B.y0 ? 'T' : 'B'].push([xlo, xhi]);
      inner.push(wall(xlo, y, xhi, y, i, j));
    }
  }
  rects.forEach((g, i) => {
    const rest = (lo, hi, cov, make) => {
      let at = lo;
      for (const [a, b] of cov.sort((u, v) => u[0] - v[0])) { if (a > at) shell.push(make(at, a)); at = Math.max(at, b); }
      if (hi > at) shell.push(make(at, hi));
    };
    rest(g.y0, g.y1, covered[i].L, (a, b) => wall(g.x0, a, g.x0, b, i, -1));
    rest(g.y0, g.y1, covered[i].R, (a, b) => wall(g.x1, a, g.x1, b, i, -1));
    rest(g.x0, g.x1, covered[i].T, (a, b) => wall(a, g.y0, b, g.y0, i, -1));
    rest(g.x0, g.x1, covered[i].B, (a, b) => wall(a, g.y1, b, g.y1, i, -1));
  });

  // 5. 門。走道段之間沒有牆；房間的門開向走道；房間之間再隨機開一些門做出環路。
  // 沒有環路的話，火一擋住唯一的路就只剩受困，看不到改道。
  const mid = w => lerp(w.p, w.q, 0.5);
  const doorOn = w => {
    const m = (DOOR / 2 + 12) / w.len;
    return lerp(w.p, w.q, m + rnd() * (1 - 2 * m));
  };
  const parent = rooms.map((_, i) => i);
  const find = i => parent[i] === i ? i : (parent[i] = find(parent[i]));
  const join = (w, door) => { w.gap = door; parent[find(w.a)] = find(w.b); };
  shuffle(inner, rnd);
  const onCorridor = new Uint8Array(rooms.length);
  for (const w of inner) if (rooms[w.a].corr && rooms[w.b].corr) { w.open = true; join(w, mid(w)); }
  for (const w of inner) {
    if (w.open || w.len < MIN_WALL || rooms[w.a].corr === rooms[w.b].corr) continue;
    const room = rooms[w.a].corr ? w.b : w.a;
    if (!onCorridor[room] || rnd() < 0.3) { onCorridor[room] = 1; join(w, doorOn(w)); }
  }
  for (const w of inner) {
    if (w.gap || w.len < MIN_WALL) continue;
    if (find(w.a) !== find(w.b)) join(w, doorOn(w));
    else if (!rooms[w.a].corr && !rooms[w.b].corr && rnd() < 0.22) w.gap = doorOn(w);
  }
  if (rooms.some((_, i) => find(i) !== find(0))) return null;

  // 6. 出口：開在走道盡頭，挑彼此離得最遠的兩三處；不夠再從房間的外牆補一個。
  // 出口是牆外的虛擬節點（同韌體的 EXA/EXC）。
  const ends = shell.filter(w => rooms[w.a].corr && w.len >= MIN_WALL);
  const docks = shell.filter(w => !rooms[w.a].corr && w.len >= MIN_WALL);
  if (ends.length < 2) return null;
  const picked = [ends[Math.floor(rnd() * ends.length)]];
  const want = 2 + (rnd() < 0.6 ? 1 : 0);
  for (const cand of [ends, docks]) {
    while (picked.length < want) {
      let far = null, farD = 240;
      for (const w of cand) {
        if (picked.includes(w)) continue;
        const d = Math.min(...picked.map(o => dist(mid(w), mid(o))));
        if (d > farD) { farD = d; far = w; }
      }
      if (!far) break;
      picked.push(far);
    }
  }
  if (picked.length < 2) return null;
  const n = rooms.length, used = {};
  const exits = picked.map((w, k) => {
    const door = w.gap = mid(w), room = rooms[w.a];
    let nx = -(w.q.y - w.p.y) / w.len, ny = (w.q.x - w.p.x) / w.len;
    if (nx * (door.x - room.cx) + ny * (door.y - room.cy) < 0) { nx = -nx; ny = -ny; }
    const dir = COMPASS[((Math.round(Math.atan2(door.y - H / 2, door.x - W / 2) / (Math.PI / 4)) % 8) + 8) % 8];
    used[dir] = (used[dir] || 0) + 1;
    return { node: n + k, room: w.a, door,
             name: `${dir}側出口${used[dir] > 1 ? ' ' + used[dir] : ''}`,
             pt: { x: door.x + nx * 30, y: door.y + ny * 30 }, sign: { x: door.x + nx * 52, y: door.y + ny * 52 } };
  });

  const nodes = rooms.map(m => ({ x: m.ax, y: m.ay })).concat(exits.map(e => e.pt));
  const adj = nodes.map(() => []);
  const link = (a, b, door) => {
    const base = dist(nodes[a], door) + dist(door, nodes[b]);
    adj[a].push({ v: b, door, base });
    adj[b].push({ v: a, door, base });
  };
  for (const w of inner) if (w.gap) link(w.a, w.b, w.gap);
  for (const e of exits) link(e.room, e.node, e.door);

  const start = shuffle(rooms.filter(m => !m.corr).map(m => m.id), rnd).slice(0, GROUPS.length);
  if (start.length < GROUPS.length) return null;

  // 7. 用途和設備。大房間是產線和倉儲，小房間是辦公和機房。設備沿牆排，大廠房
  // 中間再排幾列機台；都避開門、房號、路線圖和站人的位置。走道保持淨空。
  const doorsOf = rooms.map(() => []);
  for (const w of inner) if (w.gap) { doorsOf[w.a].push(w.gap); doorsOf[w.b].push(w.gap); }
  for (const e of exits) doorsOf[e.room].push(e.door);
  const pools = { L: [], S: [] };
  TYPES.forEach((t, i) => { for (const k of t.size) for (let c = 0; c < t.w; c++) pools[k].push(i); });
  const sc = Math.max(0.9, Math.min(1.2, cell / 44));
  for (const r of rooms) {
    if (r.corr) { r.type = TYPES.length - 1; continue; }
    const pool = pools[r.cells >= 20 ? 'L' : 'S'];
    r.type = pool[Math.floor(rnd() * pool.length)];
  }
  // 每張圖至少一間噴漆室，才看得到禁入區和爆炸
  if (!rooms.some(r => r.type === SPRAY)) {
    const cand = rooms.filter(r => !r.corr && !start.includes(r.id)).sort((a, b) => a.cells - b.cells || a.id - b.id)[0];
    if (cand) cand.type = SPRAY;
  }
  for (const r of rooms) {
    r.props = [];
    // 牆上的避難路線圖（就是我們的節點）：找一段沒有門的牆掛上去
    const clear = r.corr ? cell + 12 : 30;
    r.sign = { x: r.cx, y: r.y + 14 };
    pick: for (const k of [0, 1, 3, 2]) {
      const p = r.poly[k], q = r.poly[(k + 1) % 4];
      if (r.corr && dist(p, q) < Math.max(r.w, r.h)) continue;      // 走道兩端是開口，不是牆
      const inx = p.x === q.x ? Math.sign(r.cx - p.x) : 0, iny = p.y === q.y ? Math.sign(r.cy - p.y) : 0;
      for (const f of [0.5, 0.3, 0.7, 0.15, 0.85]) {
        const m = lerp(p, q, f), s = { x: m.x + inx * 14, y: m.y + iny * 14 };
        if (s.x < r.x + 100 && s.y < r.y + 36) continue;
        if (doorsOf[r.id].some(d => dist(d, m) < clear)) continue;
        r.sign = s;
        break pick;
      }
    }
    if (r.corr) continue;
    const t = TYPES[r.type], cap = Math.max(2, Math.min(12, Math.round(r.w * r.h / 7000)));
    let nw = 0, nc = 0;
    const place = (s, kind) => {
      if (r.props.length >= cap) return;
      if (s.x < r.x + 100 && s.y < r.y + 36) return;          // 左上角留給房號
      if (dist(s, { x: r.ax, y: r.ay }) < 38) return;
      if (doorsOf[r.id].some(d => dist(d, s) < 38)) return;
      if (r.props.some(o => dist(o, s) < 42) || dist(r.sign, s) < 36) return;
      r.props.push({ kind: kind(), x: s.x, y: s.y, rot: s.rot, sc });
    };
    const slots = [];
    r.poly.forEach((p, k) => {
      const q = r.poly[(k + 1) % 4], len = dist(p, q), cnt = Math.floor(len / 84);
      const inx = Math.sign(r.cx - (p.x + q.x) / 2) * (p.x === q.x ? 1 : 0), iny = Math.sign(r.cy - (p.y + q.y) / 2) * (p.y === q.y ? 1 : 0);
      for (let i = 0; i < cnt; i++) {
        const m = lerp(p, q, (i + 0.5) / cnt);
        slots.push({ x: m.x + inx * 21 * sc, y: m.y + iny * 21 * sc, rot: p.y === q.y ? 0 : 90, long: (i + k) % 2 === 0 });
      }
    });
    for (const s of shuffle(slots, rnd))
      place(s, () => s.long ? t.wall[nw++ % t.wall.length] : t.corner[nc++ % t.corner.length]);
    if (r.w >= 230 && r.h >= 230) {
      for (let y = r.y + 78; y <= r.y + r.h - 78; y += 76) for (let x = r.x + 78; x <= r.x + r.w - 78; x += 80)
        place({ x, y, rot: 0 }, () => t.corner[0]);
    }
  }
  return { n, rooms, exits, nodes, adj, start, inner, shell };
}


function buildMap(seed) {
  const rnd = rng(seed);
  for (let attempt = 0; attempt < 200; attempt++) {
    const m = tryBuild(rnd);
    if (m) { m.seed = seed; derive(m); return m; }
  }
  throw new Error('map generation failed');
}

const edgeOf = (map, u, v) => map.adj[u].find(e => e.v === v);
const isBlast = (map, v) => v < map.n && !!TYPES[map.rooms[v].type].blast;
const flamOf = (map, v) => TYPES[map.rooms[v].type].flam;

// 地圖一產生就固定的衍生資料：灑水區、爆炸半徑、靜態最短路。
function derive(map) {
  const { n, rooms, adj } = map;
  // 灑水區：易燃和會爆炸的房間，加上走道交會處。不能用水的房間不放。最多 6 區，
  // 所以窮舉要開哪幾區最多 64 種組合。
  const zones = [];
  for (const r of rooms) {
    const t = TYPES[r.type];
    if (!r.corr && t.flam < 0.6 && !t.noWater) zones.push(r.id);
  }
  const junctions = rooms.filter(r => r.corr).sort((a, b) => adj[b.id].length - adj[a.id].length || a.id - b.id);
  for (const r of junctions) { if (zones.length >= 6) break; zones.push(r.id); }
  zones.length = Math.min(zones.length, 6);
  const zonePriority = zones.slice();          // 規則的優先順序：危險房間，再來是連接最多的走道
  zones.sort((a, b) => a - b);

  const blastNear = rooms.map(r => !TYPES[r.type].blast ? [] :
    rooms.filter(o => Math.hypot(o.cx - r.cx, o.cy - r.cy) <= P.BLAST_R).map(o => o.id));
  const weight = rooms.map(r => TYPES[r.type].blast ? 6 : r.corr ? 2 : 1);
  map.derived = { zones, zonePriority, blastNear, weight };
}

// ---------- 共用的小工具 ----------
const speedFactor = smoke => smoke <= P.SMOKE_CLEAN ? 1
  : Math.max(P.MIN_SPEED_FACTOR, 1 - (1 - P.MIN_SPEED_FACTOR) * (smoke - P.SMOKE_CLEAN) / (P.SMOKE_BLOCK - P.SMOKE_CLEAN));

// 每秒累積的暴露量。煙是代理指標（ADC 讀數不是濃度），熱照 ISO 13571。
function doseRate(smoke, temp) {
  const s = Math.max(0, smoke - P.SMOKE_CLEAN) / (P.SMOKE_BLOCK - P.SMOKE_CLEAN) / (P.EXPO_SMOKE_MIN * 60);
  const h = temp > P.TEMP_CLEAN ? 1 / (5e7 * Math.pow(temp, -3.4) * 60) : 0;
  return s + h;
}

// 灑水的有效程度。open 是開著的區，supply 是總供水量（可滿足幾區）。
function waterEff(open, zones, supply) {
  let k = 0;
  for (let v = 0; v < open.length; v++) if (open[v]) k++;
  if (!k) return 0;
  const share = Math.min(1, supply / k);
  return share * share;
}
const inMul = e => 1 + (P.SPR_SLOW - 1) * e;            // 火燒進這間房變慢
const outMul = e => 1 / (1 + 0.5 * (P.SPR_SLOW - 1) * e); // 這間房往外燒變慢

// 從所有出口反向跑 Dijkstra，只看距離。blocked[v] 為真的房間不能經過。
function distanceRoutes(map, blocked) {
  const M = map.nodes.length, n = map.n;
  const d = new Float64Array(M).fill(INF), next = new Int16Array(M).fill(-1), done = new Uint8Array(M);
  for (let v = n; v < M; v++) d[v] = 0;
  for (let k = 0; k < M; k++) {
    let v = -1, best = INF;
    for (let i = 0; i < M; i++) if (!done[i] && d[i] < best) { best = d[i]; v = i; }
    if (v < 0) break;
    done[v] = 1;
    if (v < n && blocked && blocked[v]) continue;
    for (const e of map.adj[v]) {
      if (done[e.v] || e.v >= n) continue;
      const nd = d[v] + e.base;
      if (nd < d[e.v]) { d[e.v] = nd; next[e.v] = v; }
    }
  }
  return { next, d };
}

function exitChain(map, next) {
  const exitOf = new Int16Array(map.nodes.length).fill(-1);
  for (let u = 0; u < map.n; u++) {
    let v = u;
    for (let g = 0; v >= 0 && v < map.n && g <= map.n; g++) v = next[v];
    exitOf[u] = v >= map.n ? v : -1;
  }
  for (let v = map.n; v < map.nodes.length; v++) exitOf[v] = v;
  return exitOf;
}

// ---------- 真實層 ----------
class World {
  constructor(map, opt = {}) {
    const n = map.n;
    this.map = map;
    this.s = {
      t: 0, fireSeed: opt.fireSeed >>> 0 || 1, spr: opt.spr || 'heat', supply: opt.supply ?? 2,
      zones: opt.zones ? [...opt.zones] : [...map.derived.zones],
      // passAt：人不肯或不能走進去的時間（人的門檻，比系統門檻寬）
      // cueAt：房間裡的人看得到煙火、會立刻動身的時間；killAt：爆炸波及的時間
      passAt: new Float64Array(n).fill(INF), cueAt: new Float64Array(n).fill(INF), killAt: new Float64Array(n).fill(INF),
      alarm: false,
      burn: new Float32Array(n), smoke: new Float32Array(n), temp: new Float32Array(n).fill(25),
      prog: new Float32Array(n), ignAt: new Float64Array(n).fill(INF),
      blastClock: new Float32Array(n), blasted: new Uint8Array(n), untenAt: new Float64Array(n).fill(INF),
      open: new Uint8Array(n), sprAt: new Float64Array(n).fill(-INF),
      view: { t: -1, smoke: new Float32Array(n), temp: new Float32Array(n).fill(25),
              seenFire: new Float64Array(n).fill(INF), blasted: new Uint8Array(n), hist: [] },
      nextSense: 0, tick: 0, events: [], blasts: [], starts: 0,
    };
  }
  clone() {
    const w = Object.create(World.prototype);
    w.map = this.map; w.s = structuredClone(this.s);
    return w;
  }
  setSupply(q) { this.s.supply = q; }
  label(v) { const r = this.map.rooms[v]; return `房間 ${r.label}（${TYPES[r.type].name}）`; }
  delay(u, v) { return P.SPREAD_MIN + P.SPREAD_SPAN * hash01(this.s.fireSeed, Math.min(u, v), Math.max(u, v)); }
  blastDelay(v) { return P.BLAST_MIN + P.BLAST_SPAN * hash01(this.s.fireSeed, v, 7777); }

  ignite(v, cause = 'start') {
    const s = this.s;
    if (v < 0 || v >= this.map.n || s.burn[v] > 0) return false;
    s.burn[v] = 0.02; s.ignAt[v] = s.t;
    if (cause === 'start') s.starts++;
    const how = cause === 'start' ? '起火' : cause === 'blast' ? '被爆炸波及起火' : '被延燒';
    s.events.push({ t: s.t, type: 'fire', text: `${this.label(v)}${how}` });
    if (!s.alarm) {
      s.alarm = true;
      s.events.push({ t: s.t, type: 'info', text: '警報啟動，所有人開始避難' });
    }
    return true;
  }

  step(dt) {
    const s = this.s, map = this.map, n = map.n, { blastNear } = map.derived, zones = s.zones;
    s.t += dt;
    const e0 = waterEff(s.open, zones, s.supply);
    const eff = v => s.open[v] ? e0 : 0;
    const { burn, smoke, temp } = s;

    // 延燒：隔壁燒得越旺，這間累積得越快；累積到 1 就起火
    for (let v = 0; v < n; v++) {
      if (burn[v] > 0) continue;
      let rate = 0;
      for (const e of map.adj[v]) {
        const u = e.v;
        if (u >= n || burn[u] <= 0) continue;
        rate += Math.min(1, burn[u] / 0.5) * outMul(eff(u)) / (this.delay(u, v) * flamOf(map, v));
      }
      if (!rate) continue;
      s.prog[v] += rate / inMul(eff(v)) * dt;
      if (s.prog[v] >= 1) this.ignite(v, 'spread');
    }

    // 煙沿著門擴散並慢慢散掉；熱只影響起火房間的隔壁
    const ds = new Float32Array(n);
    for (let u = 0; u < n; u++) {
      let heat = 0;
      for (const e of map.adj[u]) {
        if (e.v >= n) { ds[u] -= 0.1 * smoke[u]; continue; }   // 出口的門會排煙
        ds[u] += 0.1 * (smoke[e.v] - smoke[u]);
        if (burn[e.v] > 0) heat += 0.09 * (temp[e.v] - 25);
      }
      ds[u] -= 0.1 * smoke[u];
      const w = eff(u);
      if (burn[u] > 0) {
        burn[u] = Math.min(1, burn[u] + dt / P.BURN_RAMP / inMul(w));
        temp[u] = 25 + 275 * burn[u] * (1 - 0.5 * w);
        ds[u] += 2400 * burn[u];
      } else {
        temp[u] += (25 + heat * (1 - 0.6 * w) - temp[u]) * Math.min(1, 0.3 * dt);
      }
    }
    for (let u = 0; u < n; u++) smoke[u] = Math.max(0, Math.min(4095, smoke[u] + ds[u] * dt));

    // 噴漆室：起火後一段時間爆炸，灑水能拖延
    for (let v = 0; v < n; v++) {
      if (!isBlast(map, v) || burn[v] <= 0 || s.blasted[v]) continue;
      s.blastClock[v] += dt / (this.blastDelay(v) * inMul(eff(v)));
      if (s.blastClock[v] < 1) continue;
      s.events.push({ t: s.t, type: 'fire', text: `${this.label(v)}爆炸，半徑內的房間全部無法通行` });
      s.blasts.push({ t: s.t, room: v });
      for (const o of blastNear[v]) {
        s.blasted[o] = 1;
        if (s.killAt[o] === INF) s.killAt[o] = s.t;
        this.ignite(o, 'blast');
        burn[o] = Math.max(burn[o], 0.5);
        smoke[o] = 4095;
      }
    }

    for (let v = 0; v < n; v++) {
      if (s.untenAt[v] === INF && (smoke[v] >= P.SMOKE_BLOCK || temp[v] >= P.TEMP_BLOCK || burn[v] > 0.12 || s.blasted[v]))
        s.untenAt[v] = s.t;
      if (s.passAt[v] === INF && (burn[v] > 0.12 || s.blasted[v] || smoke[v] >= P.REFUSE_SMOKE || temp[v] >= P.REFUSE_TEMP))
        s.passAt[v] = s.t;
      if (s.cueAt[v] === INF && (burn[v] > 0 || smoke[v] >= P.SMOKE_CLEAN)) s.cueAt[v] = s.t;
    }

    // 感溫式噴頭：自己的房間夠熱就破裂，開了不關
    if (s.spr === 'heat') {
      for (const z of zones) if (!s.open[z] && temp[z] >= P.SPR_HEAD_TEMP) this.setOpen(z, true);
    }

    if (s.t >= s.nextSense - 1e-9) {
      this.sense();
      if ((s.spr === 'optimize' || s.spr === 'escape') && s.tick % P.SPR_PERIOD === 0) optimizeSprinklers(this);
    }
  }

  // 感測層：每秒取樣一次，加上由情境決定的雜訊
  sense() {
    const s = this.s, n = this.map.n, view = s.view;
    for (let v = 0; v < n; v++) {
      const ns = (hash01(s.fireSeed ^ 0x51ED, v, s.tick) - 0.5) * 2 * P.SMOKE_NOISE;
      const nt = (hash01(s.fireSeed ^ 0x7E3A, v, s.tick) - 0.5) * 2 * P.TEMP_NOISE;
      view.smoke[v] = Math.max(0, Math.min(4095, s.smoke[v] + ns));
      view.temp[v] = s.temp[v] + nt;
      if (view.seenFire[v] === INF && view.temp[v] >= P.FIRE_TEMP) view.seenFire[v] = s.t;
      view.blasted[v] = s.blasted[v];                    // 爆炸一定看得到
    }
    view.t = s.t;
    view.hist.push({ t: s.t, smoke: Float32Array.from(view.smoke), temp: Float32Array.from(view.temp) });
    if (view.hist.length > P.HISTORY) view.hist.shift();
    s.tick++;
    s.nextSense = s.t + P.SENSOR_PERIOD;
  }

  setOpen(z, on) {
    const s = this.s;
    if (!!s.open[z] === on) return;
    s.open[z] = on ? 1 : 0; s.sprAt[z] = s.t;
    s.events.push({ t: s.t, type: 'water', text: `${this.label(z)}的灑水區${on ? '開啟' : '關閉'}` });
  }
}

// 從現在起往後模擬，記下每間房實際變得不能通行的時間。全知對照組用它。
function forecast(world, horizon = P.T_MAX, full = false) {
  const w = world.clone(), end = w.s.t + horizon;
  while (w.s.t < end) w.step(P.STEP);
  return full ? w.s : w.s.untenAt;
}

// ---------- 可用逃生時間 ----------
// Lin[v]：最晚什麼時候「走進」v，還能一路在每一站變得無法通過之前走到出口。
//   Lin(出口) = ∞，Lin(v) = min( passAt[v], max_w Lin(w) − τ(v,w) )
// 這是 Hadzic 等人（2011）「走廊失效時間 = min(起點失效, 終點失效 − 走這段的時間)」
// 推廣到整條路徑。Lin 沿路徑嚴格遞減，所以由大到小處理即正確（同 Dijkstra）。
// L0[u]：待在 u 的人最晚什麼時候「離開」還來得及。自己的房間不必趕在它無法通過之前
// 離開（人本來就在裡面，會撐著走出去），但被爆炸波及就來不及（killAt）。
function escapeTimes(map, passAt, killAt = null) {
  const n = map.n, M = map.nodes.length, tau = e => e.base / P.WALK;
  const Lin = new Float64Array(M).fill(-INF), done = new Uint8Array(M);
  for (let v = n; v < M; v++) Lin[v] = INF;
  for (;;) {
    let v = -1, best = -INF;
    for (let i = 0; i < M; i++) if (!done[i] && Lin[i] > best) { best = Lin[i]; v = i; }
    if (v < 0) break;
    done[v] = 1;
    for (const e of map.adj[v]) {
      const u = e.v;
      if (u >= n || done[u]) continue;
      const c = Math.min(passAt[u], Lin[v] - tau(e));
      if (c > Lin[u]) Lin[u] = c;
    }
  }
  const L0 = new Float64Array(n).fill(-INF);
  for (let u = 0; u < n; u++) {
    for (const e of map.adj[u]) L0[u] = Math.max(L0[u], Lin[e.v] - tau(e));
    if (killAt) L0[u] = Math.min(L0[u], killAt[u]);
  }
  return { Lin, L0 };
}

// 房間 u 的人能不能逃：出發時間 = min(反應時間, 看到煙火的時間)，要 ≤ L0[u]。
// 反應時間服從 PRE_MIN 到 PRE_MIN + PRE_SPAN 的均勻分布時，逃出機率可直接算出。
function escapeProb(L0u, cueAtU) {
  if (cueAtU <= L0u) return 1;
  return Math.min(1, Math.max(0, (L0u - P.PRE_MIN) / P.PRE_SPAN));
}

// ---------- 預測：只用感測層 ----------
// 回傳每間房「距離現在幾秒會變得不能通行」，以及哪些房間在噴漆室的禁入區內。
function predict(map, view, now, open, supply, human = false) {
  const n = map.n, { zones, blastNear } = map.derived;
  const T = new Float64Array(n).fill(INF), zone = new Uint8Array(n), blastT = [], blastAt = new Float64Array(n).fill(INF);
  const SB = human ? P.REFUSE_SMOKE : P.SMOKE_BLOCK, TB = human ? P.REFUSE_TEMP : P.TEMP_BLOCK;
  // 1. 現在就超過門檻
  for (let v = 0; v < n; v++) if (view.smoke[v] >= SB || view.temp[v] >= TB || view.blasted[v]) T[v] = 0;
  // 2. 本地趨勢：照最近幾秒的上升斜率外推
  const hist = view.hist;
  if (hist.length >= 3) {
    const a = hist[0], b = hist[hist.length - 1], span = b.t - a.t;
    for (let v = 0; v < n; v++) {
      if (T[v] === 0) continue;
      const ss = (b.smoke[v] - a.smoke[v]) / span, ts = (b.temp[v] - a.temp[v]) / span;
      if (ss > 20) T[v] = Math.min(T[v], (SB - view.smoke[v]) / ss);
      if (ts > 0.5) T[v] = Math.min(T[v], (TB - view.temp[v]) / ts);
    }
  }
  // 3. 蔓延：從判定起火的房間沿門往外推，每道門用平均延燒時間
  const e0 = waterEff(open, zones, supply), eff = v => open[v] ? e0 : 0;
  const ign = new Float64Array(n).fill(INF), done = new Uint8Array(n);
  for (let v = 0; v < n; v++) if (view.seenFire[v] < INF) ign[v] = 0;
  for (let k = 0; k < n; k++) {
    let u = -1, best = INF;
    for (let i = 0; i < n; i++) if (!done[i] && ign[i] < best) { best = ign[i]; u = i; }
    if (u < 0 || best > P.HORIZON) break;
    done[u] = 1;
    for (const e of map.adj[u]) {
      const v = e.v;
      if (v >= n || done[v]) continue;
      const d = ign[u] + 3 + P.SPREAD_MEAN * flamOf(map, v) * inMul(eff(v)) / outMul(eff(u));
      if (d < ign[v]) ign[v] = d;
    }
  }
  for (let v = 0; v < n; v++) T[v] = Math.min(T[v], ign[v]);
  // 4. 噴漆室：預計起火後再過平均延遲就爆炸，半徑內同時失效
  for (let e = 0; e < n; e++) {
    if (!isBlast(map, e) || view.blasted[e] || ign[e] === INF) continue;
    const since = view.seenFire[e] < INF ? now - view.seenFire[e] : 0;
    const tb = ign[e] + Math.max(0, P.BLAST_MEAN * inMul(eff(e)) - since);
    blastT.push(tb);
    for (const v of blastNear[e]) {
      T[v] = Math.min(T[v], tb);
      blastAt[v] = Math.min(blastAt[v], tb);
      if (tb < P.ZONE_LEAD) zone[v] = 1;
    }
  }
  return { T, zone, ign, blastT, blastAt };
}

// ---------- 灑水最佳化 ----------
// 窮舉所有組合（灑水區最多 6 個），用預測的火到達時間評分，選最晚的。
// 剛改過的區 10 秒內不再改；新組合要好 2% 以上才換，免得閥門一直開關。
function sprinklerScore(map, view, now, open, supply) {
  const { T, blastT } = predict(map, view, now, open, supply), w = map.derived.weight;
  let J = 0;
  for (let v = 0; v < map.n; v++) J += w[v] * Math.min(T[v], P.HORIZON);
  for (const tb of blastT) J += P.W_BLAST * Math.min(tb, P.HORIZON);
  return J;
}
// 以逃生為目標：預測每間有人的房間還有幾秒可以走（可用逃生時間），水灑在最能
// 延長「最危險的人」的地方。每間房的值上限 60 秒：已經夠安全的房間不再搶水。
function escapeScore(map, view, now, open, supply) {
  const { T, blastAt } = predict(map, view, now, open, supply, true), n = map.n;
  const passAt = new Float64Array(n), killAt = new Float64Array(n);
  for (let v = 0; v < n; v++) { passAt[v] = now + T[v]; killAt[v] = now + blastAt[v]; }
  const { L0 } = escapeTimes(map, passAt, killAt);
  let J = 0;
  for (let u = 0; u < n; u++) J += occOf(map, u) * Math.min(P.ESCAPE_CAP, Math.max(0, L0[u] - now));
  return J;
}
function optimizeSprinklers(world) {
  const s = world.s, map = world.map, zones = s.zones, view = s.view;
  const score = s.spr === 'escape' ? escapeScore : sprinklerScore;
  let any = false;
  for (let v = 0; v < map.n; v++) if (view.seenFire[v] < INF || view.smoke[v] >= P.SMOKE_BLOCK) any = true;
  if (!any || !zones.length) return;
  const open = Uint8Array.from(s.open);
  const curJ = score(map, view, s.t, open, s.supply);
  let bestJ = -INF, bestMask = -1;
  const trial = new Uint8Array(map.n);
  // 開太多區只會讓水更分散，所以只考慮「最多開 供水量 + 1 區」的組合
  // （仍在保持期內、必須開著的區另計）。灑水區多時這讓窮舉保持在幾百種以內。
  let locked = 0;
  zones.forEach(z => { if (s.open[z] && s.t - s.sprAt[z] < P.SPR_HOLD) locked++; });
  const maxOpen = Math.max(locked, Math.ceil(s.supply) + 1);
  for (let mask = 0; mask < 1 << zones.length; mask++) {
    let bits = 0;
    for (let m = mask; m; m &= m - 1) bits++;
    if (bits > maxOpen) continue;
    let ok = true;
    zones.forEach((z, i) => {
      const on = (mask >> i) & 1;
      if (s.t - s.sprAt[z] < P.SPR_HOLD && on !== s.open[z]) ok = false;
      if (TYPES[map.rooms[z].type].noWater && on) ok = false;
      trial[z] = on;
    });
    if (!ok) continue;
    const J = score(map, view, s.t, trial, s.supply);
    if (J > bestJ + 1e-9) { bestJ = J; bestMask = mask; }
  }
  if (bestMask < 0 || bestJ <= curJ * 1.02) return;
  zones.forEach((z, i) => world.setOpen(z, !!((bestMask >> i) & 1)));
}

// ---------- 路由演算法 ----------
// 每個路由器的 update(world) 回傳 { next, exitOf, amber }：
//   next[u]  房間 u 的箭頭指向哪個節點，-1 表示沒有路（紅色 ✕）
//   amber[u] 這條路必須穿過已超過門檻的房間（最後手段，琥珀色）

class StaticRouter {
  constructor(map) {
    this.map = map;
    const { next } = distanceRoutes(map, null);
    this.route = { next, exitOf: exitChain(map, next), amber: new Uint8Array(map.n) };
  }
  update() { return this.route; }
}

class ThresholdRouter {
  constructor(map) { this.map = map; }
  update(world) {
    const map = this.map, view = world.s.view, blocked = new Uint8Array(map.n);
    for (let v = 0; v < map.n; v++)
      blocked[v] = view.smoke[v] >= P.SMOKE_BLOCK || view.temp[v] >= P.TEMP_BLOCK || view.blasted[v] ? 1 : 0;
    // 超過門檻的房間不能經過，但待在裡面的人照樣會被指向最近的路離開
    const { next } = distanceRoutes(map, blocked);
    return { next, exitOf: exitChain(map, next), amber: new Uint8Array(map.n) };
  }
}

// 走進節點 v 的各項成本。arrive 是到達 v 的時間（距離現在幾秒，已含這段路）。
function edgeTerms(map, view, T, zone, v, base, tStart, allowBlocked) {
  if (v >= map.n) {
    const tau = base / P.WALK;
    return { tau, walk: tau, smoke: 0, heat: 0, zone: 0, block: 0, late: 0, cost: tau, blocked: false };
  }
  const s = view.smoke[v], tp = view.temp[v];
  const blocked = s >= P.SMOKE_BLOCK || tp >= P.TEMP_BLOCK || view.blasted[v] === 1;
  if (blocked && !allowBlocked) return null;
  const tau = base / (P.WALK * speedFactor(s));
  const st = Math.min(1, Math.max(0, (s - P.SMOKE_CLEAN) / (P.SMOKE_BLOCK - P.SMOKE_CLEAN))) * P.W_SMOKE;
  const ht = tp > P.TEMP_CLEAN ? Math.pow(tp / P.TEMP_CLEAN, 3.4) - 1 : 0;
  const zt = zone && zone[v] ? P.ZONE_GAIN : 0;
  const bt = blocked ? P.LAST_RESORT : 0;
  const arrive = tStart + tau;
  const late = T && T[v] < INF ? P.LATE * Math.max(0, arrive + P.MARGIN - T[v]) : 0;
  return { tau, walk: base / P.WALK, smoke: tau * st, heat: tau * ht, zone: tau * zt, block: tau * bt, late,
           cost: tau * (1 + st + ht + zt + bt) + late, blocked };
}

// 從房間 u 出發的時間相依搜尋。標籤是 (成本, 到達時間)，兩者都不輸的才保留，
// 所以「成本稍高但比較早到」的路不會被漏掉。回傳每個第一步的最低成本。
function searchFrom(map, view, T, zone, u, allowBlocked) {
  const n = map.n, settled = map.nodes.map(() => []);
  const best = new Map();                         // 第一步 -> { cost, exit }
  const queue = [];
  for (const e of map.adj[u]) {
    const t = edgeTerms(map, view, T, zone, e.v, e.base, 0, allowBlocked);
    if (t) queue.push({ c: t.cost, tm: t.tau, v: e.v, first: e.v });
  }
  while (queue.length) {
    let k = 0;
    for (let i = 1; i < queue.length; i++) if (queue[i].c < queue[k].c) k = i;
    const L = queue[k]; queue[k] = queue[queue.length - 1]; queue.pop();
    const b = best.get(L.first);
    if (b && L.c >= b.cost) continue;
    if (L.v >= n) { best.set(L.first, { cost: L.c, exit: L.v }); continue; }
    const list = settled[L.v];
    if (list.some(o => o.c <= L.c && o.tm <= L.tm) || list.length >= P.LABEL_CAP) continue;
    list.push(L);
    for (const e of map.adj[L.v]) {
      if (e.v === u) continue;
      const t = edgeTerms(map, view, T, zone, e.v, e.base, L.tm, allowBlocked);
      if (t) queue.push({ c: L.c + t.cost, tm: L.tm + t.tau, v: e.v, first: L.first });
    }
  }
  return best;
}

class SafePathRouter {
  // flags: predict（火到達時間）、zone（禁入區）、hyst（遲滯）、last（最後手段）
  // oracle: 函式 world => 每間房實際不能通行的絕對時間；有的話取代預測
  constructor(map, flags = {}, oracle = null) {
    this.map = map;
    this.flags = { predict: true, zone: true, hyst: true, last: true, ...flags };
    this.oracle = oracle;
    this.cur = new Int16Array(map.n).fill(-2);
    this.since = new Float64Array(map.n);
    this.info = null;
  }
  estimate(world) {
    const s = world.s, n = this.map.n;
    if (this.oracle) {
      const at = this.oracle(world), T = new Float64Array(n);
      for (let v = 0; v < n; v++) T[v] = at[v] === INF ? INF : Math.max(0, at[v] - s.t);
      return { T, zone: new Uint8Array(n) };
    }
    if (!this.flags.predict) return { T: null, zone: null };
    const p = predict(this.map, s.view, s.t, s.open, s.supply);
    if (!this.flags.zone) p.zone = null;
    return p;
  }
  update(world) {
    const map = this.map, n = map.n, view = world.s.view, now = world.s.t;
    const { T, zone } = this.estimate(world);
    const next = new Int16Array(map.nodes.length).fill(-1), amber = new Uint8Array(n);
    const opts = [];
    const choose = (u, o, useHyst) => {
      let bestV = -1, bestC = INF;
      for (const [v, r] of o) if (r.cost < bestC) { bestC = r.cost; bestV = v; }
      const cur = this.cur[u];
      if (!useHyst || !this.flags.hyst || cur < 0 || !o.has(cur) || bestV === cur) return bestV;
      const keep = o.get(cur).cost * (1 - P.HYST) <= bestC || now - this.since[u] < P.HOLD;
      return keep ? cur : bestV;
    };
    for (let u = 0; u < n; u++) {
      let o = searchFrom(map, view, T, zone, u, false);
      if (!o.size && this.flags.last) { o = searchFrom(map, view, T, zone, u, true); if (o.size) amber[u] = 1; }
      opts[u] = o;
      next[u] = choose(u, o, true);
    }
    // 遲滯可能讓兩間房互相指向對方：丟掉遲滯，各自重選
    for (let u = 0; u < n; u++) {
      const v = next[u];
      if (v >= 0 && v < n && next[v] === u) { next[u] = choose(u, opts[u], false); next[v] = choose(v, opts[v], false); }
    }
    for (let u = 0; u < n; u++) if (next[u] !== this.cur[u]) { this.cur[u] = next[u]; this.since[u] = now; }
    this.info = { T, zone, view, opts };
    return { next, exitOf: exitChain(map, next), amber };
  }
  // 沿著目前的箭頭把整條路的成本拆開，給畫面顯示
  explain(u, route) {
    if (!this.info || u >= this.map.n) return null;
    const { T, zone, view } = this.info, sum = { walk: 0, smoke: 0, heat: 0, zone: 0, block: 0, late: 0, cost: 0 };
    let tm = 0, at = u;
    for (let g = 0; at < this.map.n && g <= this.map.n; g++) {
      const v = route.next[at];
      if (v < 0) return { T: T ? T[u] : INF, zone: zone ? zone[u] : 0, sum: null };
      const t = edgeTerms(this.map, view, T, zone, v, edgeOf(this.map, at, v).base, tm, true);
      for (const k in sum) sum[k] += t[k];
      tm += t.tau; at = v;
    }
    return { T: T ? T[u] : INF, zone: zone ? zone[u] : 0, sum, time: tm };
  }
}

// ---------- 人 ----------
// 所有方法的人行為一樣：照所在房間的箭頭走；箭頭指向的房間親眼看到在燒、
// 濃煙或高溫就不進去，記住它，改走自己知道的最短路；走到一半前面變得不能進就
// 折返；箭頭顯示 ✕ 就留在原地等。速度和暴露量用真實層的數值。
class Crowd {
  constructor(world, router, starts, name) {
    this.world = world; this.router = router; this.name = name;
    this.people = starts.map((room, i) => ({
      i, start: room, at: room, to: -1, prog: 0, status: 'waiting', dose: 0, avoid: [],
      go: P.PRE_MIN + P.PRE_SPAN * hash01(world.s.fireSeed, room * 31 + i, 5),
      visits: [{ room, t: 0 }], doneAt: INF, lastRoom: room, exit: -1, self: false,
    }));
    this.route = null; this.routeT = -1; this.flips = 0; this.blastSeen = 0; this.events = [];
  }
  refuse(v) {
    const s = this.world.s;
    return v < this.world.map.n && (s.burn[v] > 0.12 || s.blasted[v] || s.smoke[v] >= P.REFUSE_SMOKE || s.temp[v] >= P.REFUSE_TEMP);
  }
  // 自己知道的最短路：只看距離，避開記住的房間和隔壁看得到的危險房間
  selfHop(p) {
    const map = this.world.map, n = map.n, M = map.nodes.length;
    const bad = new Uint8Array(n);
    for (const v of p.avoid) bad[v] = 1;
    for (const e of map.adj[p.at]) if (this.refuse(e.v)) bad[e.v] = 1;
    const d = new Float64Array(M).fill(INF), first = new Int16Array(M).fill(-1), done = new Uint8Array(M);
    d[p.at] = 0;
    for (let k = 0; k < M; k++) {
      let u = -1, best = INF;
      for (let i = 0; i < M; i++) if (!done[i] && d[i] < best) { best = d[i]; u = i; }
      if (u < 0) return -1;
      if (u >= n) return first[u];
      done[u] = 1;
      for (const e of map.adj[u]) {
        if (done[e.v] || (e.v < n && bad[e.v])) continue;
        if (d[u] + e.base < d[e.v]) { d[e.v] = d[u] + e.base; first[e.v] = u === p.at ? e.v : first[u]; }
      }
    }
    return -1;
  }
  log(type, text) { this.events.push({ t: this.world.s.t, type, text: `${this.name}${text}` }); }
  step(dt) {
    const world = this.world, s = world.s, map = world.map, n = map.n;
    if (s.view.t !== this.routeT) {
      const prev = this.route && this.route.next;
      this.route = this.router.update(world);
      this.routeT = s.view.t;
      if (prev) for (let u = 0; u < n; u++) if (prev[u] >= 0 && this.route.next[u] >= 0 && prev[u] !== this.route.next[u]) this.flips++;
    }
    const route = this.route;
    // 爆炸：當下在半徑內的人倒下
    for (; this.blastSeen < s.blasts.length; this.blastSeen++) {
      const near = map.derived.blastNear[s.blasts[this.blastSeen].room];
      for (const p of this.people) {
        if (p.status === 'safe' || p.status === 'down') continue;
        const here = p.to >= 0 && p.to < n && p.prog > edgeOf(map, p.at, p.to).base / 2 ? p.to : p.at;
        if (here < n && near.includes(here)) { p.status = 'down'; p.dose = Math.max(p.dose, 1); this.log('fire', `${GROUPS[p.i] || p.i} 被爆炸波及`); }
      }
    }
    for (const p of this.people) {
      if (p.status === 'safe' || p.status === 'down') continue;
      const name = GROUPS[p.i] || String(p.i);
      const e = p.to >= 0 ? edgeOf(map, p.at, p.to) : null;
      const here = e && p.prog > e.base / 2 ? p.to : p.at;
      if (here < n) {
        const shelter = p.status === 'trapped' && p.to < 0 && s.burn[here] <= 0 ? P.SHELTER : 1;
        p.dose += doseRate(s.smoke[here], s.temp[here]) * shelter * dt;
        if (p.dose >= 1) { p.status = 'down'; this.log('fire', `${name} 組在房間 ${map.rooms[here].label} 失去行動能力`); continue; }
      }
      // 反應時間：到時間，或自己的房間已經看得到煙火，就開始移動
      if (p.status === 'waiting') {
        if (s.t < p.go && s.smoke[p.at] < P.SMOKE_CLEAN && s.burn[p.at] <= 0) continue;
        p.status = 'moving'; p.departAt = s.t;
      }
      if (p.to < 0) {
        let hop = route.next[p.at];
        p.self = false;
        if (hop >= 0 && (p.avoid.includes(hop) || this.refuse(hop))) {
          if (!p.avoid.includes(hop)) p.avoid.push(hop);
          hop = this.selfHop(p); p.self = true;
        }
        if (hop < 0) {
          if (p.status !== 'trapped') { p.status = 'trapped'; this.log('fire', `${name} 組受困在房間 ${map.rooms[p.at].label}`); }
          continue;
        }
        const ex = route.exitOf[p.at];
        if (p.status === 'trapped') { p.status = 'moving'; this.log('info', `${name} 組找到路，繼續移動`); }
        else if (!p.self && p.exit >= 0 && ex >= 0 && ex !== p.exit) this.log('info', `${name} 組改道，改走${map.exits[ex - n].name}`);
        if (ex >= 0) p.exit = ex;
        p.to = hop; p.prog = 0;
      }
      const edge = edgeOf(map, p.at, p.to);
      if (p.to < n && this.refuse(p.to) && !this.refuse(p.at)) {
        if (!p.avoid.includes(p.to)) p.avoid.push(p.to);
        [p.at, p.to] = [p.to, p.at];
        p.prog = edge.base - p.prog;
      }
      p.prog += P.WALK * speedFactor(here < n ? s.smoke[here] : 0) * dt;
      if (p.prog >= edge.base) {
        p.at = p.to; p.to = -1; p.prog = 0;
        p.visits.push({ room: p.at, t: s.t });
        if (p.at >= n) { p.status = 'safe'; p.doneAt = s.t; this.log('safe', `${name} 組從${map.exits[p.at - n].name}離開`); }
        else p.lastRoom = p.at;
      }
    }
  }
  done() { return this.people.every(p => p.status === 'safe' || p.status === 'down'); }
  // 跑完後的評分。margin：沿途每間房「實際變得不能通行的時間 − 經過的時間」的最小值
  metrics() {
    const s = this.world.s, n = this.world.map.n, ps = this.people;
    const margin = p => {
      let m = INF;
      for (const v of p.visits) if (v.room < n && s.untenAt[v.room] < INF) m = Math.min(m, s.untenAt[v.room] - v.t);
      return m;
    };
    const safe = ps.filter(p => p.status === 'safe');
    return {
      people: ps.length, safe: safe.length, down: ps.filter(p => p.status === 'down').length,
      trapped: ps.filter(p => p.status === 'trapped').length,
      dose: ps.reduce((a, p) => a + Math.min(1, p.dose), 0) / ps.length,
      doseMax: Math.max(...ps.map(p => Math.min(1, p.dose))),
      time: safe.length ? safe.reduce((a, p) => a + p.doneAt, 0) / safe.length : INF,
      margin: Math.min(...ps.map(margin)), flips: this.flips,
    };
  }
}

// ---------- 方法表 ----------
const ROUTERS = {
  static:    { name: '靜態出口標示',     make: map => new StaticRouter(map) },
  threshold: { name: '火警連動動態標示', make: map => new ThresholdRouter(map) },
  safepath:  { name: 'SafePath',         make: map => new SafePathRouter(map) },
  oracle:    { name: '全知路由（上限）', make: (map, ctx) => new SafePathRouter(map, {}, ctx.oracle) },
  'safepath-nopredict': { name: 'SafePath 無預測',   make: map => new SafePathRouter(map, { predict: false, zone: false }) },
  'safepath-nozone':    { name: 'SafePath 無禁入區', make: map => new SafePathRouter(map, { zone: false }) },
  'safepath-nohyst':    { name: 'SafePath 無遲滯',   make: map => new SafePathRouter(map, { hyst: false }) },
  'safepath-nolast':    { name: 'SafePath 無最後手段', make: map => new SafePathRouter(map, { last: false }) },
};
const SPRINKLERS = { heat: '感溫式灑水', optimize: 'SafePath 灑水最佳化', escape: 'SafePath 灑水（逃生目標）', none: '不灑水' };

// 全知對照組用的「未來」。手動多點一把火時要重算。
function makeOracle() {
  let at = null, key = -1;
  return w => {
    if (!at || w.s.starts !== key) { at = forecast(w); key = w.s.starts; }
    return at;
  };
}

// 跑一個情境：同一張地圖、同一個起火點、同一個灑水方式，多個路由方法各帶一組人。
function runScenario({ seed, fireSeed, room = -1, spr = 'heat', supply = 2, routers, starts = null, zones = null }) {
  const map = typeof seed === 'object' ? seed : buildMap(seed);
  const world = new World(map, { fireSeed, spr, supply, zones });
  const rooms = map.rooms.filter(r => !r.corr).map(r => r.id);
  const fire = room >= 0 ? room : rooms[Math.floor(hash01(fireSeed, 99, 1) * rooms.length)];
  world.ignite(fire);
  world.sense();
  const ctx = { oracle: null };
  if (routers.includes('oracle')) { const at = forecast(world); ctx.oracle = () => at; }
  const who = starts || rooms;
  const crowds = routers.map(id => new Crowd(world, ROUTERS[id].make(map, ctx), who, ''));
  while (world.s.t < P.T_MAX && !crowds.every(c => c.done())) {
    world.step(P.STEP);
    for (const c of crowds) c.step(P.STEP);
  }
  const burned = world.s.burn.reduce((a, b) => a + (b > 0 ? 1 : 0), 0);
  return { map, fire, world: { burned, blast: world.s.blasts.length ? world.s.blasts[0].t : INF },
           results: Object.fromEntries(routers.map((id, i) => [id, crowds[i].metrics()])) };
}

return { OCC, occOf, escapeTimes, escapeProb, escapeScore, P, TYPES, GROUPS, INF, W, H, DOOR, COMPASS, rng, hash01, buildMap, edgeOf, World, Crowd, forecast, predict,
         edgeTerms, searchFrom, distanceRoutes, waterEff, doseRate, speedFactor, sprinklerScore,
         StaticRouter, ThresholdRouter, SafePathRouter, ROUTERS, SPRINKLERS, makeOracle, runScenario };
});
