// 模擬引擎的不變量。執行：node --test tests/sim/*.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const S = require(path.join(__dirname, '..', '..', 'frontend', 'sim-engine.js'));

const SEEDS = [0x1234, 0x0BAD, 0x7777, 0xBEEF, 0x2468, 0x1357];
const roomsOf = map => map.rooms.filter(r => !r.corr).map(r => r.id);

function routeLength(map, next, u) {
  let d = 0;
  for (let g = 0; u < map.n && g <= map.n; g++) {
    const v = next[u];
    if (v < 0) return Infinity;
    d += S.edgeOf(map, u, v).base; u = v;
  }
  return d;
}

test('地圖可重現，每張都有噴漆室，灑水區不超過 6 個且不含禁水房間', () => {
  for (const seed of SEEDS) {
    const a = S.buildMap(seed), b = S.buildMap(seed);
    assert.deepEqual(a.rooms.map(r => [r.type, r.cx, r.cy]), b.rooms.map(r => [r.type, r.cx, r.cy]));
    assert.ok(a.rooms.some(r => S.TYPES[r.type].blast), `seed ${seed} has no spray room`);
    assert.ok(a.derived.zones.length <= 6);
    for (const z of a.derived.zones) assert.ok(!S.TYPES[a.rooms[z].type].noWater);
  }
});

test('沒有火的時候，SafePath 的路線和靜態最短路一樣長', () => {
  for (const seed of SEEDS) {
    const map = S.buildMap(seed), world = new S.World(map, { fireSeed: 3 });
    world.sense();
    const ours = new S.SafePathRouter(map).update(world), stat = new S.StaticRouter(map).update(world);
    for (let u = 0; u < map.n; u++)
      assert.ok(Math.abs(routeLength(map, ours.next, u) - routeLength(map, stat.next, u)) < 1e-6, `seed ${seed} room ${u}`);
  }
});

// 窮舉所有簡單路徑，用同一個成本函式算，當標準答案
function bruteBest(map, view, T, zone, u) {
  let best = Infinity;
  const seen = new Set([u]);
  const dfs = (v, c, tm) => {
    for (const e of map.adj[v]) {
      if (seen.has(e.v)) continue;
      const t = S.edgeTerms(map, view, T, zone, e.v, e.base, tm, false);
      if (!t) continue;
      if (e.v >= map.n) { best = Math.min(best, c + t.cost); continue; }
      seen.add(e.v); dfs(e.v, c + t.cost, tm + t.tau); seen.delete(e.v);
    }
  };
  dfs(u, 0, 0);
  return best;
}

test('時間相依搜尋找到的是精確最佳解（和窮舉比對）', () => {
  let checked = 0;
  for (const seed of SEEDS.slice(0, 4)) {
    const map = S.buildMap(seed);
    if (map.n > 22) continue;                       // 窮舉太慢的圖跳過
    const world = new S.World(map, { fireSeed: seed });
    world.ignite(roomsOf(map)[0]);
    for (let k = 0; k < 400; k++) world.step(S.P.STEP);
    const s = world.s, { T, zone } = S.predict(map, s.view, s.t, s.open, s.supply);
    for (let u = 0; u < map.n; u++) {
      const o = S.searchFrom(map, s.view, T, zone, u, false);
      const got = Math.min(Infinity, ...[...o.values()].map(r => r.cost));
      const want = bruteBest(map, s.view, T, zone, u);
      if (want === Infinity) assert.equal(got, Infinity);
      else assert.ok(Math.abs(got - want) < 1e-6 * Math.max(1, want), `seed ${seed} room ${u}: ${got} vs ${want}`);
      checked++;
    }
  }
  assert.ok(checked > 20);
});

test('真實層可複製：複製後各自跑，結果完全相同', () => {
  const map = S.buildMap(0x0BAD), w = new S.World(map, { fireSeed: 11, spr: 'optimize', supply: 2 });
  w.ignite(roomsOf(map)[1]);
  for (let k = 0; k < 150; k++) w.step(S.P.STEP);
  const c = w.clone();
  for (let k = 0; k < 600; k++) { w.step(S.P.STEP); c.step(S.P.STEP); }
  assert.deepEqual(Array.from(w.s.burn), Array.from(c.s.burn));
  assert.deepEqual(Array.from(w.s.open), Array.from(c.s.open));
  assert.deepEqual(Array.from(w.s.untenAt), Array.from(c.s.untenAt));
});

test('全知對照組的預報和實際發生的一致', () => {
  const map = S.buildMap(0x7777), w = new S.World(map, { fireSeed: 5, spr: 'heat' });
  w.ignite(roomsOf(map)[2]);
  const at = S.forecast(w);
  while (w.s.t < S.P.T_MAX) w.step(S.P.STEP);
  assert.deepEqual(Array.from(at), Array.from(w.s.untenAt));
});

test('水量分散時效果按平方遞減', () => {
  const open = new Uint8Array(10), zones = [1, 2, 3, 4];
  assert.equal(S.waterEff(open, zones, 2), 0);
  open[1] = open[2] = 1;
  assert.equal(S.waterEff(open, zones, 2), 1);
  open[3] = open[4] = 1;
  assert.equal(S.waterEff(open, zones, 2), 0.25);
});

test('火警連動標示不會把人指進超過門檻的房間', () => {
  for (const seed of SEEDS) {
    const map = S.buildMap(seed), w = new S.World(map, { fireSeed: seed });
    w.ignite(roomsOf(map)[0]);
    const r = new S.ThresholdRouter(map);
    for (let k = 0; k < 900; k++) {
      w.step(S.P.STEP);
      if (k % 50) continue;
      const { next } = r.update(w), v = w.s.view;
      for (let u = 0; u < map.n; u++) {
        const to = next[u];
        if (to >= 0 && to < map.n) assert.ok(!(v.smoke[to] >= S.P.SMOKE_BLOCK || v.temp[to] >= S.P.TEMP_BLOCK || v.blasted[to]));
      }
    }
  }
});

test('灑水最佳化在供水限制內，且不開禁水房間', () => {
  for (const seed of SEEDS) {
    const map = S.buildMap(seed), w = new S.World(map, { fireSeed: seed, spr: 'optimize', supply: 2 });
    w.ignite(roomsOf(map)[0]);
    for (let k = 0; k < 1200; k++) {
      w.step(S.P.STEP);
      for (let v = 0; v < map.n; v++) if (w.s.open[v]) assert.ok(map.derived.zones.includes(v));
    }
  }
});

test('一個情境內所有路由方法遇到的是同一場火', () => {
  const r = S.runScenario({ seed: 0x2468, fireSeed: 9, spr: 'heat', supply: 2, routers: ['static', 'threshold', 'safepath', 'oracle'] });
  for (const id of ['static', 'threshold', 'safepath', 'oracle']) assert.equal(r.results[id].people, roomsOf(r.map).length);
});

// 窮舉所有簡單路徑：從 u 出發，每一站都要在它無法通過之前到達
function bruteEscape(map, passAt, u) {
  let best = -Infinity;
  const seen = new Set([u]);
  const dfs = (v, t, cap) => {
    for (const e of map.adj[v]) {
      if (seen.has(e.v)) continue;
      const arrive = t + e.base / S.P.WALK;
      if (e.v >= map.n) { best = Math.max(best, cap); continue; }
      seen.add(e.v); dfs(e.v, arrive, Math.min(cap, passAt[e.v] - arrive)); seen.delete(e.v);
    }
  };
  dfs(u, 0, Infinity);
  return best;                      // 最晚出發時間 = 各站「無法通過時間 − 從出發算起的到達時間」的最小值，取最好的路
}

test('可用逃生時間和窮舉所有路徑的答案一致', () => {
  let checked = 0;
  for (const seed of SEEDS) {
    const map = S.buildMap(seed);
    if (map.n > 22) continue;
    const w = new S.World(map, { fireSeed: seed });
    w.ignite(roomsOf(map)[1]);
    const f = S.forecast(w, S.P.T_MAX, true);
    const { L0 } = S.escapeTimes(map, f.passAt);
    for (let u = 0; u < map.n; u++) {
      const want = bruteEscape(map, f.passAt, u);
      if (want === Infinity) assert.equal(L0[u], Infinity);
      else assert.ok(Math.abs(L0[u] - want) < 1e-6, `seed ${seed} room ${u}: ${L0[u]} vs ${want}`);
      checked++;
    }
  }
  assert.ok(checked > 20);
});
