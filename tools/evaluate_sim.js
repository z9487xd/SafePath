#!/usr/bin/env node
// 批次評估：隨機地圖 × 隨機起火點，比較各路由與灑水方法。
//
//   node tools/evaluate_sim.js [--runs 200] [--seed 1] [--supply 2] [--out frontend/sim-results.json]
//
// 每個情境用同一張地圖、同一個起火點、同一組隨機數。路由方法彼此共用同一場火
// （火只受灑水影響），灑水方法各跑一場。結果是在我們自己的火災模型下得到的。
'use strict';
const path = require('path');
const fs = require('fs');
const S = require(path.join(__dirname, '..', 'frontend', 'sim-engine.js'));

const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, all) =>
  x.startsWith('--') ? a.concat([[x.slice(2), all[i + 1]]]) : a, []));
const RUNS = Number(args.runs || 200), SEED = Number(args.seed || 1);
const SUPPLY = args.supply != null ? Number(args.supply) : 2;
const SPREAD = args.spread != null ? Number(args.spread) : 1;   // 實際蔓延速度倍率（敏感度分析）
if (args.slow != null) S.P.SPR_SLOW = Number(args.slow);          // 灑水讓延燒慢幾倍（敏感度分析）

// 每一列：路由方法 + 灑水方法
const ROWS = [
  { id: 'static',    spr: 'heat',     label: '現況：靜態標示 + 感溫灑水' },
  { id: 'threshold', spr: 'heat',     label: '商用：火警連動標示 + 感溫灑水' },
  { id: 'safepath',  spr: 'heat',     label: 'SafePath 路由 + 感溫灑水' },
  { id: 'safepath',  spr: 'optimize', label: 'SafePath 路由 + 灑水最佳化' },
  { id: 'oracle',    spr: 'optimize', label: '全知路由 + 灑水最佳化（上限）' },
  { id: 'safepath-nopredict', spr: 'optimize', label: '消融：無預測' },
  { id: 'safepath-nozone',    spr: 'optimize', label: '消融：無禁入區' },
  { id: 'safepath-nohyst',    spr: 'optimize', label: '消融：無遲滯' },
  { id: 'safepath-nolast',    spr: 'optimize', label: '消融：無最後手段' },
];

function quantile(xs, q) {
  const a = xs.filter(Number.isFinite).sort((x, y) => x - y);
  if (!a.length) return NaN;
  return a[Math.min(a.length - 1, Math.floor(q * a.length))];
}

function evaluate({ runs = RUNS, seed = SEED, supply = SUPPLY, spread = SPREAD, rows = ROWS } = {}) {
  const save = { min: S.P.SPREAD_MIN, span: S.P.SPREAD_SPAN };
  S.P.SPREAD_MIN = save.min / spread; S.P.SPREAD_SPAN = save.span / spread;
  const rnd = S.rng(seed), acc = rows.map(() => []), world = { heat: [], optimize: [], escape: [], none: [] };
  try {
    for (let k = 0; k < runs; k++) {
      const mapSeed = 1 + Math.floor(rnd() * 0xFFFF), fireSeed = 1 + Math.floor(rnd() * 0x7FFFFFFF);
      const map = S.buildMap(mapSeed);
      for (const spr of [...new Set(rows.map(r => r.spr))]) {
        const ids = [...new Set(rows.filter(r => r.spr === spr).map(r => r.id))];
        if (!ids.length) continue;
        const r = S.runScenario({ seed: map, fireSeed, spr, supply, routers: ids });
        world[spr].push(r.world);
        rows.forEach((row, i) => { if (row.spr === spr) acc[i].push(r.results[row.id]); });
      }
    }
  } finally { S.P.SPREAD_MIN = save.min; S.P.SPREAD_SPAN = save.span; }

  const table = rows.map((row, i) => {
    const ms = acc[i], people = ms.reduce((a, m) => a + m.people, 0);
    const lostRate = ms.map(m => 1 - m.safe / m.people);
    return {
      label: row.label, id: row.id, spr: row.spr,
      escaped: ms.reduce((a, m) => a + m.safe, 0) / people,
      down: ms.reduce((a, m) => a + m.down, 0) / people,
      trapped: ms.reduce((a, m) => a + m.trapped, 0) / people,
      worstLost: quantile(lostRate, 0.95),
      dose: ms.reduce((a, m) => a + m.dose * m.people, 0) / people,
      doseP95: quantile(ms.map(m => m.doseMax), 0.95),
      marginP05: quantile(ms.map(m => m.margin), 0.05),
      flips: ms.reduce((a, m) => a + m.flips, 0) / ms.length,
    };
  });
  const fireStats = spr => ({
    burned: world[spr].reduce((a, w) => a + w.burned, 0) / Math.max(1, world[spr].length),
    blastRate: world[spr].filter(w => Number.isFinite(w.blast)).length / Math.max(1, world[spr].length),
  });
  return { runs, seed, supply, spread, table, fire: { heat: fireStats('heat'), optimize: fireStats('optimize') } };
}

function print(res) {
  const pct = x => Number.isFinite(x) ? (100 * x).toFixed(1).padStart(5) + '%' : '    — ';
  const num = (x, d = 1) => Number.isFinite(x) ? x.toFixed(d).padStart(6) : '     —';
  console.log(`情境 ${res.runs} 個，種子 ${res.seed}，供水 ${res.supply} 區，蔓延速度 ×${res.spread}，灑水減速 ×${S.P.SPR_SLOW}`);
  console.log('方法'.padEnd(26, '　'), ' 逃出    倒下    受困  最差5%損失 平均暴露 最差5%暴露 最小餘裕P5 翻轉');
  for (const r of res.table)
    console.log(r.label.padEnd(26, '　'), pct(r.escaped), pct(r.down), pct(r.trapped), pct(r.worstLost),
                num(r.dose, 3), num(r.doseP95, 3), num(r.marginP05), num(r.flips));
  for (const k of ['heat', 'optimize'])
    console.log(`${S.SPRINKLERS[k]}：平均延燒 ${res.fire[k].burned.toFixed(1)} 間，噴漆室爆炸比例 ${pct(res.fire[k].blastRate)}`);
}

if (require.main === module) {
  const t0 = Date.now();
  const res = evaluate();
  print(res);
  console.log(`耗時 ${((Date.now() - t0) / 1000).toFixed(1)} 秒`);
  if (args.out) {
    // 供水量曲線：同一批情境，供水從 1 掃到 6 區，只比兩種灑水方式
    if (args.curve) {
      res.curve = [];
      for (let q = 1; q <= 6; q++) {
        const r = evaluate({ runs: Math.min(RUNS, 120), supply: q, rows: [ROWS[2], ROWS[3]] });
        res.curve.push({ supply: q, heat: r.table[0], optimize: r.table[1], fire: r.fire });
        console.log(`供水 ${q} 區：感溫 逃出 ${(r.table[0].escaped * 100).toFixed(1)}%，最佳化 ${(r.table[1].escaped * 100).toFixed(1)}%`);
      }
    }
    fs.writeFileSync(args.out, JSON.stringify(res, (k, v) => Number.isFinite(v) || typeof v !== 'number' ? v : null, 1));
    console.log(`已寫入 ${args.out}`);
  }
}
module.exports = { evaluate, ROWS };
