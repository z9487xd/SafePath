#!/usr/bin/env node
// 實驗 3：灑水區裝在哪裡最能爭取逃生時間？
//
// 設計目標 S(F)：在一組起火情境下，每間（非走道）房間的人能逃出的期望比例，
// 用可用逃生時間 L 和反應時間分布直接算，只需要模擬火（實驗 1 驗證過這和人群模擬一致）。
// 搜尋：貪婪法（每次加入 S 增加最多的一區）+ 交換改良（換掉一區能變好就換）。
// 公平：所有方案用同一組情境；用 A 組情境挑方案，用沒看過的 B 組情境評分，
// 最後再用完整人群模擬（SafePath 路由）確認。
//
//   node tools/optimize_layout.js [--maps 12] [--spr heat] [--out frontend/layout-results.json]
'use strict';
const path = require('path');
const fs = require('fs');
const S = require(path.join(__dirname, '..', 'frontend', 'sim-engine.js'));
const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, all) => x.startsWith('--') ? a.concat([[x.slice(2), all[i + 1]]]) : a, []));
const MAPS = Number(args.maps || 12), SPR = args.spr || 'heat', SUPPLY = Number(args.supply || 2);
const SEEDS_A = 2, SEEDS_B = 3;
if (args.slow != null) S.P.SPR_SLOW = Number(args.slow);          // 灑水讓延燒慢幾倍（敏感度）

const roomsOf = map => map.rooms.filter(r => !r.corr).map(r => r.id);
const candidatesOf = map => map.rooms.filter(r => !S.TYPES[r.type].noWater).map(r => r.id);

function scenarios(map, salt, k) {
  const out = [];
  for (const room of roomsOf(map)) for (let j = 0; j < k; j++) out.push({ room, fireSeed: (S.hash01(map.seed, room * 7 + j, salt) * 0x7FFFFFFF) >>> 0 || 1 });
  return out;
}

// 設計目標：只模擬火，用 L 算每間房的人逃出的期望比例，所有情境平均
const cache = new Map();
function score(map, zones, scen, spr = SPR) {
  const key = `${map.seed}|${spr}|${scen.salt}|${[...zones].sort((a, b) => a - b).join(',')}`;
  if (cache.has(key)) return cache.get(key);
  const rooms = roomsOf(map);
  let total = 0;
  for (const sc of scen) {
    const w = new S.World(map, { fireSeed: sc.fireSeed, spr, supply: SUPPLY, zones });
    w.ignite(sc.room); w.sense();
    const f = S.forecast(w, S.P.T_MAX, true);
    const { L0 } = S.escapeTimes(map, f.passAt, f.killAt);
    for (const u of rooms) total += S.escapeProb(L0[u], f.cueAt[u]);
  }
  const v = total / (scen.length * rooms.length);
  cache.set(key, v);
  return v;
}

function optimize(map, k, scen) {
  const cand = candidatesOf(map);
  let F = [];
  while (F.length < k) {                                        // 貪婪
    let best = null, bv = -Infinity;
    for (const c of cand) if (!F.includes(c)) { const v = score(map, [...F, c], scen); if (v > bv) { bv = v; best = c; } }
    F.push(best);
  }
  for (let improved = true; improved;) {                        // 交換改良
    improved = false;
    const cur = score(map, F, scen);
    outer: for (const out of F) for (const c of cand) {
      if (F.includes(c)) continue;
      const G = F.map(x => x === out ? c : x);
      if (score(map, G, scen) > cur + 1e-9) { F = G; improved = true; break outer; }
    }
  }
  return F;
}

// 完整人群模擬：SafePath 路由，每間非走道房間一人
function crowdEscape(map, zones, scen, spr) {
  let safe = 0, people = 0;
  for (const sc of scen) {
    const r = S.runScenario({ seed: map, fireSeed: sc.fireSeed, room: sc.room, spr, supply: SUPPLY, routers: ['safepath'], zones });
    safe += r.results.safepath.safe; people += r.results.safepath.people;
  }
  return safe / people;
}

if (require.main === module) {
  const t0 = Date.now(), rnd = S.rng(Number(args.seed || 3)), rows = [];
  const pct = x => (100 * x).toFixed(1).padStart(5) + '%';
  while (rows.length < MAPS) {
    const map = S.buildMap(1 + Math.floor(rnd() * 0xFFFF));
    if (map.n < 12 || map.n > 26) continue;
    const k = args.k ? Math.min(Number(args.k), map.derived.zones.length) : map.derived.zones.length;
    const rule = map.derived.zonePriority.slice(0, k);                 // 預算較少時，規則照原本的優先順序取前 k 個
    const A = Object.assign(scenarios(map, 101, SEEDS_A), { salt: 101 }), B = Object.assign(scenarios(map, 202, SEEDS_B), { salt: 202 });
    const best = optimize(map, k, A);
    const cand = candidatesOf(map), rand = [0, 1, 2].map(j => {
      const order = cand.slice().sort((a, b) => S.hash01(map.seed, a, 500 + j) - S.hash01(map.seed, b, 500 + j));
      return order.slice(0, k);
    });
    const row = {
      seed: map.seed, rooms: map.n, k,
      zones: { rule, best },
      L: { none: score(map, [], B), rule: score(map, rule, B), best: score(map, best, B),
           random: rand.reduce((a, z) => a + score(map, z, B), 0) / rand.length, all: score(map, cand, B) },
      crowd: { rule: crowdEscape(map, rule, B, 'heat'), best: crowdEscape(map, best, B, 'heat'),
               ruleEscape: crowdEscape(map, rule, B, 'escape'), bestEscape: crowdEscape(map, best, B, 'escape') },
      kinds: best.map(z => map.rooms[z].corr ? '走道' : S.TYPES[map.rooms[z].type].name),
    };
    rows.push(row);
    console.log(`地圖 ${map.seed.toString(16).padStart(4, '0')}（${map.n} 間，${k} 區）`
      + ` L 估計：無 ${pct(row.L.none)} 隨機 ${pct(row.L.random)} 現行規則 ${pct(row.L.rule)} 最佳化 ${pct(row.L.best)} 全裝 ${pct(row.L.all)}`
      + ` ｜ 人群模擬（感溫）：規則 ${pct(row.crowd.rule)} 最佳化 ${pct(row.crowd.best)}`
      + ` ｜ 人群模擬（逃生目標控制）：規則 ${pct(row.crowd.ruleEscape)} 最佳化 ${pct(row.crowd.bestEscape)}`
      + ` ｜ 選到：${row.kinds.join('、')}`);
  }
  const avg = f => rows.reduce((a, r) => a + f(r), 0) / rows.length;
  console.log('\n平均（沒看過的 B 組情境）');
  console.log(`  L 估計    無灑水 ${pct(avg(r => r.L.none))}  隨機擺 ${pct(avg(r => r.L.random))}  現行規則 ${pct(avg(r => r.L.rule))}  最佳化 ${pct(avg(r => r.L.best))}  全部可裝處都裝 ${pct(avg(r => r.L.all))}`);
  console.log(`  人群模擬  感溫控制：現行規則 ${pct(avg(r => r.crowd.rule))} → 最佳化擺放 ${pct(avg(r => r.crowd.best))}`);
  console.log(`            逃生目標控制：現行規則 ${pct(avg(r => r.crowd.ruleEscape))} → 最佳化擺放 ${pct(avg(r => r.crowd.bestEscape))}`);
  const kinds = {};
  for (const r of rows) for (const x of r.kinds) kinds[x] = (kinds[x] || 0) + 1;
  console.log('  最佳化選到的位置類型：', JSON.stringify(kinds));
  console.log(`耗時 ${((Date.now() - t0) / 1000).toFixed(0)} 秒`);
  if (args.out) fs.writeFileSync(args.out, JSON.stringify({ spr: SPR, supply: SUPPLY, rows }, null, 1));
}
module.exports = { score, optimize, scenarios };
