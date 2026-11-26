#!/usr/bin/env node
// 實驗 1：可用逃生時間 L 能不能預測人群模擬的結果？
//   對每個人：預測「逃得出」⇔ min(反應時間, 看到煙火的時間) ≤ L0[起點房間]
//   和各路由方法的人群模擬實際結果比對。全知路由應該最接近（L 假設走最佳路線）。
//   node tools/validate_escape.js [--runs 200] [--spr heat]
'use strict';
const path = require('path');
const S = require(path.join(__dirname, '..', 'frontend', 'sim-engine.js'));
const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, all) => x.startsWith('--') ? a.concat([[x.slice(2), all[i + 1]]]) : a, []));
const RUNS = Number(args.runs || 200), SPR = args.spr || 'heat';
const ROUTERS = ['oracle', 'safepath', 'threshold', 'static'];

const rnd = S.rng(Number(args.seed || 7));
const tally = Object.fromEntries(ROUTERS.map(r => [r, { tp: 0, fp: 0, fn: 0, tn: 0, safe: 0 }]));
let people = 0, predSafe = 0, probSum = 0, departDiff = 0, departN = 0;
const fpCause = {};
for (let k = 0; k < RUNS; k++) {
  const map = S.buildMap(1 + Math.floor(rnd() * 0xFFFF)), fireSeed = 1 + Math.floor(rnd() * 0x7FFFFFFF);
  const rooms = map.rooms.filter(r => !r.corr).map(r => r.id);
  const world = new S.World(map, { fireSeed, spr: SPR, supply: 2 });
  world.ignite(rooms[Math.floor(S.hash01(fireSeed, 99, 1) * rooms.length)]);
  world.sense();
  const f = S.forecast(world, S.P.T_MAX, true);
  const { L0 } = S.escapeTimes(map, f.passAt, f.killAt);
  const at = f.untenAt, ctx = { oracle: () => at };
  const crowds = ROUTERS.map(id => new S.Crowd(world, S.ROUTERS[id].make(map, ctx), rooms, ''));
  while (world.s.t < S.P.T_MAX && !crowds.every(c => c.done())) {
    world.step(S.P.STEP);
    for (const c of crowds) c.step(S.P.STEP);
  }
  crowds[0].people.forEach((p0, i) => {
    const u = p0.start, depart = Math.min(p0.go, f.cueAt[u]), pred = depart <= L0[u];
    people++; if (pred) predSafe++;
    probSum += S.escapeProb(L0[u], f.cueAt[u]);
    if (p0.departAt != null) { departDiff += Math.abs(p0.departAt - depart); departN++; }
    ROUTERS.forEach((id, j) => {
      const p = crowds[j].people[i], ok = p.status === 'safe', t = tally[id];
      if (ok) t.safe++;
      if (pred && ok) t.tp++; else if (pred && !ok) t.fp++; else if (!pred && ok) t.fn++; else t.tn++;
      if (id === 'oracle' && pred && !ok) fpCause[p.status] = (fpCause[p.status] || 0) + 1;
    });
  });
}
const pct = x => (100 * x).toFixed(1) + '%';
console.log(`情境 ${RUNS} 個，${people} 人，灑水：${S.SPRINKLERS[SPR]}`);
console.log(`L 預測逃出：${pct(predSafe / people)}（依反應時間分布算的期望值：${pct(probSum / people)}）`);
console.log(`預測的出發時間和實際出發時間平均差 ${(departDiff / Math.max(1, departN)).toFixed(2)} 秒`);
console.log('路由方法          實際逃出   一致率   預測逃出但沒逃出   預測逃不出但逃出');
for (const id of ROUTERS) {
  const t = tally[id];
  console.log(`${S.ROUTERS[id].name.padEnd(12, '　')} ${pct(t.safe / people).padStart(7)} ${pct((t.tp + t.tn) / people).padStart(8)} ${String(t.fp).padStart(12)} ${String(t.fn).padStart(16)}`);
}
console.log('全知路由裡「預測逃出但沒逃出」的人最後狀態：', JSON.stringify(fpCause));
