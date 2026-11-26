// SafePath 火災模擬：畫面
//
// 模擬本身在 sim-engine.js。這裡只負責把它畫出來：一場火，兩組人。彩色的
// 三組人照 SafePath 的路線走，灰色的三組人照選定的對照組走，起點和反應時間都
// 一樣，所以誰先出去、誰被困住，差別只來自路由。灑水方式另外選，兩組人共用。

(() => {
'use strict';
const S = window.SafePathSim;
const { P, TYPES, GROUPS, INF, DOOR, edgeOf } = S;

const SVG = 'http://www.w3.org/2000/svg';
const $ = id => document.getElementById(id);
const el = (tag, attrs = {}, parent) => {
  const node = document.createElementNS(SVG, tag);
  for (const k in attrs) node.setAttribute(k, attrs[k]);
  if (parent) parent.appendChild(node);
  return node;
};
const f1 = v => v.toFixed(1);
const dOf = pts => pts ? pts.map((p, i) => `${i ? 'L' : 'M'}${f1(p.x)} ${f1(p.y)}`).join('') : '';
const clock = t => `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const lerp = (a, b, k) => ({ x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k });
const polyLen = pts => pts.reduce((s, p, i) => i ? s + dist(pts[i - 1], p) : 0, 0);
const metres = pts => Math.max(1, Math.round(polyLen(pts) * P.M_PER_UNIT));
const pct = x => `${(100 * x).toFixed(1)}%`;

// 設備的線稿，原點在中心，朝 +x 方向擺。
const PROPS = {
  machine: '<rect class="p f" x="-15" y="-11" width="30" height="22" rx="2"/><rect class="p" x="-11" y="-7" width="11" height="14"/><g class="spin"><circle class="p" cx="7" cy="0" r="5.5"/><path class="p" d="M7-5.5v11M1.5 0h11"/></g><circle class="led" cx="-13" cy="-13.5" r="1.7"/>',
  conveyor: '<rect class="p f" x="-25" y="-7" width="50" height="14" rx="7"/><path class="belt" d="M-19 0H19"/><rect class="p f" x="-4" y="-4" width="8" height="8"/>',
  tank: '<circle class="p f" r="13"/><circle class="p" r="8"/><path class="p" d="M-13 0h5M8 0h5M0-13v5M0 8v5"/>',
  drums: '<circle class="p f" cx="-6" cy="-4" r="5.5"/><circle class="p f" cx="6" cy="-4" r="5.5"/><circle class="p f" cx="0" cy="6" r="5.5"/><path class="p" d="M-6-4h.1M6-4h.1M0 6h.1"/>',
  pallet: '<rect class="p f" x="-11" y="-11" width="22" height="22"/><path class="p" d="M-11-4h22M-11 4h22M-4-11v22"/>',
  shelf: '<rect class="p f" x="-21" y="-10" width="42" height="5"/><rect class="p f" x="-21" y="-2.5" width="42" height="5"/><rect class="p f" x="-21" y="5" width="42" height="5"/>',
  desk: '<rect class="p f" x="-13" y="-9" width="26" height="12" rx="1"/><rect class="p" x="-5" y="-7" width="10" height="4"/><circle class="p f" cx="0" cy="8.5" r="4"/>',
  panel: '<rect class="p f" x="-17" y="-6" width="34" height="12" rx="1"/><path class="p" d="M-6-6v12M5-6v12"/><circle class="led" cx="-12" cy="0" r="1.7"/><circle class="led" cx="0" cy="0" r="1.7"/><circle class="led" cx="11" cy="0" r="1.7"/>',
  forklift: '<rect class="p f" x="-9" y="-7" width="16" height="14" rx="2"/><path class="p" d="M7-5h12M7 5h12"/><circle class="p" cx="-2" cy="0" r="3"/>',
  fan: '<circle class="p f" r="11.5"/><g class="spin"><circle r="9" fill="none"/><path class="p" d="M0 0V-9M0 0L7.8 4.5M0 0L-7.8 4.5"/></g>',
};
const DROP = 'M0-11C5-4 7 0 7 3.5A7 7 0 0 1-7 3.5C-7 0-5-4 0-11Z';

let map, world, ours, rival, ui;
let paused = false, speed = 2, hover = null, follow = 0, acc = 0, lastSig = '';
let logged = {};
const opt = { rival: 'threshold', spr: 'optimize', supply: 2 };

function wallPath(walls) {
  let d = '';
  for (const w of walls) {
    if (w.open) continue;
    if (!w.gap) { d += `M${f1(w.p.x)} ${f1(w.p.y)}L${f1(w.q.x)} ${f1(w.q.y)}`; continue; }
    const ux = (w.q.x - w.p.x) / w.len * DOOR / 2, uy = (w.q.y - w.p.y) / w.len * DOOR / 2;
    d += `M${f1(w.p.x)} ${f1(w.p.y)}L${f1(w.gap.x - ux)} ${f1(w.gap.y - uy)}`
       + `M${f1(w.gap.x + ux)} ${f1(w.gap.y + uy)}L${f1(w.q.x)} ${f1(w.q.y)}`;
  }
  return d;
}

// ---------- 路線 ----------
function pathOf(route, u) {
  const pts = [map.nodes[u]];
  let rooms = 0, amber = false;
  for (let guard = 0; u < map.n && guard <= map.n; guard++) {
    const v = route.next[u];
    if (v < 0) return null;
    if (route.amber[u]) amber = true;
    pts.push(edgeOf(map, u, v).door, map.nodes[v]);
    u = v; rooms++;
  }
  return { pts, exit: u, rooms, amber };
}

function personPos(p) {
  const a = map.nodes[p.at];
  if (p.to < 0) return { x: a.x, y: a.y, pastDoor: true };
  const e = edgeOf(map, p.at, p.to), b = map.nodes[p.to];
  const d1 = dist(a, e.door);
  if (p.prog < d1) return { ...lerp(a, e.door, p.prog / d1), pastDoor: false };
  return { ...lerp(e.door, b, Math.min(1, (p.prog - d1) / (e.base - d1))), pastDoor: true };
}

function personRoute(crowd, p) {
  if (p.status !== 'moving' || !crowd.route) return null;
  const pos = personPos(p);
  if (p.to < 0) { const r = pathOf(crowd.route, p.at); return r && r.pts; }
  const pts = [pos];
  if (!pos.pastDoor) pts.push(edgeOf(map, p.at, p.to).door);
  pts.push(map.nodes[p.to]);
  if (p.to < map.n) {
    const rest = pathOf(crowd.route, p.to);
    if (rest) pts.push(...rest.pts.slice(1));
  }
  return pts;
}

// ---------- 地圖 ----------
function renderMap() {
  for (const id of ['l-rooms', 'l-zone', 'l-water', 'l-glow', 'l-sparks', 'l-exits', 'l-minis', 'l-people', 'mini-exits', 'mini-fire']) $(id).replaceChildren();
  for (const p of document.querySelectorAll('.g-route')) p.remove();
  const inner = wallPath(map.inner), shell = wallPath(map.shell);
  $('walls').setAttribute('d', inner); $('shell').setAttribute('d', shell);
  $('mini-walls').setAttribute('d', inner); $('mini-shell').setAttribute('d', shell);
  $('seed').textContent = map.seed.toString(16).toUpperCase().padStart(4, '0');
  setText($('roomcount'), `${map.n} 間房間，${map.exits.length} 個出口，${map.derived.zones.length} 個灑水區`);
  $('in-supply').max = String(Math.max(1, map.derived.zones.length));

  const plan = $('plan');
  plan.classList.remove('intro'); void plan.getBoundingClientRect(); plan.classList.add('intro');

  ui = { rooms: [], minis: [], miniFire: [], glow: [], sparks: [], zone: [], water: new Map(),
         routes: [], rivalRoutes: [], people: [], rivalPeople: [], groups: [] };
  for (const r of map.rooms) {
    const points = r.poly.map(p => `${f1(p.x)},${f1(p.y)}`).join(' ');
    const g = el('g', { class: 'room', tabindex: 0, role: 'button', 'aria-label': `房間 ${r.label}，點火`,
                        style: `animation-delay:${Math.round(r.cy * 0.5 + r.cx * 0.15)}ms` }, $('l-rooms'));
    el('polygon', { class: 'room-bg', points }, g);
    const type = TYPES[r.type];
    const pg = el('g', { class: 'props' }, g);
    for (const p of r.props) {
      el('g', { transform: `translate(${f1(p.x)} ${f1(p.y)}) rotate(${f1(p.rot)}) scale(${p.sc.toFixed(2)})` }, pg)
        .innerHTML = PROPS[p.kind];
    }
    const smoke = el('polygon', { class: 'room-smoke', opacity: 0, points }, g);
    const fire = el('g', { class: 'room-fire', opacity: 0 }, g);
    el('polygon', { points }, fire);
    g.addEventListener('pointerenter', () => { hover = r.id; });
    g.addEventListener('pointerleave', () => { if (hover === r.id) hover = null; });
    g.addEventListener('focus', () => { hover = r.id; });
    g.addEventListener('blur', () => { if (hover === r.id) hover = null; });
    g.addEventListener('click', () => light(r.id));
    g.addEventListener('keydown', ev => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); light(r.id); } });
    ui.rooms.push({ g, smoke, fire });
    ui.zone.push(el('polygon', { class: 'zone', points }, $('l-zone')));
    ui.glow.push(el('polygon', { points, opacity: 0 }, $('l-glow')));
    const sp = el('g', { class: 'sparks', transform: `translate(${f1(r.cx)} ${f1(r.cy)})` }, $('l-sparks'));
    for (let k = 0; k < 7; k++) {
      el('circle', { r: 1.6 + (k % 3) * 0.7, cx: f1((k - 3) * r.inr * 0.26), cy: f1((k * 37) % 46 - 6),
                     style: `animation-delay:${(-k * 0.37).toFixed(2)}s;animation-duration:${1.5 + (k % 3) * 0.5}s` }, sp);
    }
    ui.sparks.push(sp);

    // 房號和用途放左上角；預計受火的倒數放右下角；沒路可走時畫紅色 ✕
    const lab = el('text', { class: `room-no${type.flam < 0.6 ? ' flam' : ''}`, x: f1(r.x + 10), y: f1(r.y + 21) }, $('l-minis'));
    el('tspan', { class: 'no' }, lab).textContent = r.label;
    el('tspan', { class: 'nm', dx: 5 }, lab).textContent = type.name;
    const eta = el('text', { class: 'eta', x: f1(r.x + r.w - 10), y: f1(r.y + r.h - 10) }, $('l-minis'));
    const trap = el('path', { class: 'trap-x', d: 'M-13-13L13 13M13-13L-13 13',
                              transform: `translate(${f1(r.ax)} ${f1(r.ay + 30)})` }, $('l-minis'));
    const sign = el('g', { class: 'wall-sign', transform: `translate(${f1(r.sign.x)} ${f1(r.sign.y)})` }, $('l-minis'));
    el('rect', { class: 'ws-frame', x: -12, y: -10, width: 24, height: 20, rx: 2.5 }, sign);
    el('path', { class: 'ws-plan', d: 'M-8-6H8V6H-8ZM-2-6V1M-2 1H8M-8 1H-5' }, sign);
    el('title', {}, sign).textContent = `房間 ${r.label} 的避難路線圖`;
    ui.minis.push({ lab, trap, sign, eta });
    ui.miniFire.push(el('polygon', { points, class: '', opacity: 0 }, $('mini-fire')));
  }
  // 灑水區：右上角一滴水，開啟時房間罩上一層水霧
  for (const z of map.derived.zones) {
    const r = map.rooms[z], points = r.poly.map(p => `${f1(p.x)},${f1(p.y)}`).join(' ');
    const mist = el('polygon', { class: 'mist', points }, $('l-water'));
    const g = el('g', { class: 'spr', transform: `translate(${f1(r.x + r.w - 16)} ${f1(r.y + 20)})` }, $('l-minis'));
    el('path', { d: DROP }, g);
    el('title', {}, g).textContent = `房間 ${r.label} 的灑水區`;
    ui.water.set(z, { mist, g });
  }
  for (const e of map.exits) {
    const g = el('g', { class: 'exit-sign', transform: `translate(${f1(e.sign.x)} ${f1(e.sign.y)})` }, $('l-exits'));
    el('circle', { class: 'ring', r: 22 }, g);
    el('rect', { x: -27, y: -15, width: 54, height: 30, rx: 4 }, g);
    el('text', {}, g).textContent = '出口';
    el('title', {}, g).textContent = e.name;
    el('circle', { class: 'mini-exit', cx: f1(e.door.x), cy: f1(e.door.y), r: 30 }, $('mini-exits'));
  }

  $('groups').replaceChildren();
  GROUPS.forEach((name, i) => {
    const cls = `c-${name.toLowerCase()}`;
    ui.rivalRoutes.push(el('path', { class: `g-route rival ${cls}`, d: '', transform: `translate(${(i - 1) * 6 + 4} ${(i - 1) * 6 + 4})` }, $('l-routes')));
    ui.routes.push(el('path', { class: `g-route ${cls}`, d: '', transform: `translate(${(i - 1) * 6} ${(i - 1) * 6})` }, $('l-routes')));
    const gr = el('g', { class: `person rival ${cls}` }, $('l-people'));
    el('circle', { r: 12 }, gr);
    el('text', {}, gr).textContent = name;
    ui.rivalPeople.push(gr);
    const g = el('g', { class: `person ${cls}` }, $('l-people'));
    el('circle', { r: 14 }, g);
    el('text', {}, g).textContent = name;
    ui.people.push(g);

    const b = document.createElement('button');
    b.type = 'button'; b.className = `group ${cls}`;
    const dot = document.createElement('span'); dot.className = 'dot'; dot.textContent = name;
    const nm = document.createElement('span'); nm.className = 'g-name'; nm.textContent = `${name} 組`;
    const st = document.createElement('span'); st.className = 'g-state';
    const rv = document.createElement('span'); rv.className = 'g-rival';
    b.append(dot, nm, st, rv);
    b.addEventListener('click', () => { follow = i; });
    $('groups').appendChild(b);
    ui.groups.push({ b, text: st, rival: rv });
  });
}

// ---------- 情境 ----------
function makeCrowd(id, name) {
  if (!id) return null;
  const ctx = { oracle: id === 'oracle' ? S.makeOracle() : null };
  return new S.Crowd(world, S.ROUTERS[id].make(map, ctx), map.start, name);
}

function reset() {
  world = new S.World(map, { fireSeed: map.seed * 2654435761 >>> 0, spr: opt.spr, supply: opt.supply });
  world.sense();
  ours = makeCrowd('safepath', '');
  rival = makeCrowd(opt.rival, '對照組 ');
  ours.step(0); if (rival) rival.step(0);
  paused = false; acc = 0; lastSig = ''; logged = {};
  $('btn-play').textContent = '暫停';
  const li = document.createElement('li');
  li.className = 'empty'; li.textContent = '還沒有事件。點一間房間開始。';
  $('log').replaceChildren(li);
  const name = opt.rival ? S.ROUTERS[opt.rival].name : '';
  setText($('legend-rival'), name || '對照組');
  $('legend').classList.toggle('no-rival', !rival);
  setText($('tally-rival'), name);
  setText($('vs-head'), rival ? `彩色 SafePath，灰色 ${name}` : '');
}

function load(seed) {
  map = S.buildMap(seed);
  history.replaceState(null, '', `#${seed.toString(16)}`);
  follow = 0; hover = null;
  opt.supply = Math.min(opt.supply, Math.max(1, map.derived.zones.length));
  $('in-supply').value = String(opt.supply);
  setText($('supply-out'), `${opt.supply} 區`);
  renderMap();
  reset();
}

function light(room) {
  if (world.ignite(room, 'start')) { paused = false; $('btn-play').textContent = '暫停'; }
}

function setText(node, text) { if (node.textContent !== text) node.textContent = text; }

function statusText(crowd, p) {
  const n = map.n, room = map.rooms[p.lastRoom].label;
  if (!world.s.alarm) return `在房間 ${room}，待命`;
  if (p.status === 'waiting') return `在房間 ${room}，反應中（${Math.max(0, Math.ceil(p.go - world.s.t))} 秒後動身）`;
  if (p.status === 'trapped') return `受困在房間 ${room}，關門待援`;
  if (p.status === 'down') return `在房間 ${room} 失去行動能力`;
  if (p.status === 'safe') return `已從${map.exits[p.at - n].name}離開，用時 ${clock(p.doneAt)}`;
  const pts = personRoute(crowd, p);
  const ex = p.exit >= 0 ? p.exit : crowd.route.exitOf[p.at];
  if (p.self) return '箭頭指向危險，自己找路';
  return ex >= n && pts ? `前往${map.exits[ex - n].name}，還有 ${metres(pts)} 公尺` : '正在找路';
}

// ---------- 每一格畫面 ----------
function render() {
  const s = world.s, n = map.n, route = ours.route, info = ours.router.info;
  const T = info && info.T, zone = info && info.zone;
  document.body.classList.toggle('alarm', s.alarm);
  $('btn-play').disabled = !s.alarm;
  setText($('clock'), clock(s.t));
  const shown = hover ?? ours.people[follow].lastRoom;

  let sig = s.alarm ? '1' : '0';
  for (let v = 0; v < n; v++) {
    const r = ui.rooms[v], b = s.burn[v];
    r.fire.setAttribute('opacity', f1(Math.min(1, b * 1.4)));
    ui.glow[v].setAttribute('opacity', f1(Math.min(1, b * 1.2)));
    r.smoke.setAttribute('opacity', (Math.min(0.62, s.smoke[v] / 4095 * 0.75)).toFixed(2));
    r.g.classList.toggle('shown', v === shown);
    const blocked = s.view.smoke[v] >= P.SMOKE_BLOCK || s.view.temp[v] >= P.TEMP_BLOCK || s.view.blasted[v];
    const warn = s.view.smoke[v] > P.SMOKE_CLEAN || s.view.temp[v] > P.TEMP_CLEAN;
    sig += (b > 0.12 ? 'f' : blocked ? 'b' : warn ? 'w' : '-') + route.next[v] + (route.amber[v] ? 'a' : '') +
           (rival ? rival.route.next[v] : '') + ',';
    // 預計受火倒數與禁入區
    const m = ui.minis[v], t = T ? T[v] : INF;
    const showEta = s.alarm && b <= 0.12 && t > 0 && t < 90;
    setText(m.eta, showEta ? `火 ${Math.ceil(t)} 秒` : '');
    m.eta.classList.toggle('soon', showEta && t < 30);
    ui.zone[v].classList.toggle('on', !!(zone && zone[v]) && s.alarm);
  }
  for (const [z, w] of ui.water) {
    w.g.classList.toggle('on', !!s.open[z]);
    w.mist.classList.toggle('on', !!s.open[z]);
  }
  const eff = S.waterEff(s.open, map.derived.zones, s.supply);
  document.documentElement.style.setProperty('--mist', (0.15 + 0.4 * eff).toFixed(2));

  if (sig !== lastSig) {
    lastSig = sig;
    let flow = '', amber = '', rflow = '';
    for (let v = 0; v < n; v++) {
      const b = s.burn[v], m = ui.minis[v];
      const blocked = s.view.smoke[v] >= P.SMOKE_BLOCK || s.view.temp[v] >= P.TEMP_BLOCK || s.view.blasted[v];
      const warn = s.view.smoke[v] > P.SMOKE_CLEAN || s.view.temp[v] > P.TEMP_CLEAN;
      const cls = b > 0.12 ? 'mf-fire' : blocked ? 'mf-block' : warn ? 'mf-warn' : '';
      ui.miniFire[v].setAttribute('class', cls);
      ui.miniFire[v].setAttribute('opacity', cls ? 1 : 0);
      m.lab.classList.toggle('burning', b > 0.3);
      ui.rooms[v].g.classList.toggle('burning', b > 0.3);
      ui.sparks[v].classList.toggle('on', b > 0.3);
      const nx = s.alarm ? route.next[v] : -1;
      m.trap.classList.toggle('on', s.alarm && nx < 0);
      if (nx >= 0) {
        const d = dOf([map.nodes[v], edgeOf(map, v, nx).door, map.nodes[nx]]);
        if (route.amber[v]) amber += d; else flow += d;
      }
      const rx = s.alarm && rival ? rival.route.next[v] : -1;
      if (rx >= 0 && rx !== nx) rflow += dOf([map.nodes[v], edgeOf(map, v, rx).door, map.nodes[rx]]);
    }
    $('flow').setAttribute('d', flow);
    $('flow-amber').setAttribute('d', amber);
    $('flow-rival').setAttribute('d', rflow);
  }

  // 兩組人
  const drawCrowd = (crowd, people, routes, dx, dy) => {
    crowd.people.forEach((p, i) => {
      const pos = personPos(p), g = people[i];
      g.setAttribute('transform', `translate(${f1(pos.x + (i - 1) * 13 + dx)} ${f1(pos.y + dy)})`);
      g.setAttribute('opacity', p.status === 'safe' ? 0 : 1);
      g.classList.toggle('trapped', p.status === 'trapped');
      g.classList.toggle('down', p.status === 'down');
      routes[i].setAttribute('d', dOf(personRoute(crowd, p)));
    });
  };
  drawCrowd(ours, ui.people, ui.routes, 0, 0);
  if (rival) drawCrowd(rival, ui.rivalPeople, ui.rivalRoutes, 7, 16);
  for (const g of ui.rivalPeople) g.style.display = rival ? '' : 'none';
  for (const g of ui.rivalRoutes) g.style.display = rival ? '' : 'none';

  ours.people.forEach((p, i) => {
    const card = ui.groups[i];
    setText(card.text, statusText(ours, p));
    setText(card.rival, rival ? `對照組：${statusText(rival, rival.people[i])}` : '');
    card.b.className = `group c-${GROUPS[i].toLowerCase()} ${p.status}${rival ? ' r-' + rival.people[i].status : ''}`;
    card.b.setAttribute('aria-pressed', String(i === follow));
  });
  renderTally();

  // 右側：目前這間房的路線圖
  const sr = map.rooms[shown];
  const path = pathOf(route, shown);
  const routeD = s.alarm ? dOf(path && path.pts) : '';
  setText($('sign-room'), `${sr.label} ${TYPES[sr.type].name}`);
  $('big-here').setAttribute('transform', `translate(${f1(sr.ax)} ${f1(sr.ay)})`);
  $('big-route').setAttribute('d', routeD);
  $('big-route').classList.toggle('amber', !!(path && path.amber));
  $('hover-route').setAttribute('d', hover != null ? routeD : '');
  $('hover-route').classList.toggle('amber', !!(path && path.amber));
  const sign = document.querySelector('.sign');
  sign.classList.toggle('trapped', s.alarm && !path);
  sign.classList.toggle('amber', s.alarm && !!path && path.amber);
  let msg;
  if (!s.alarm) msg = '平時只顯示平面圖。點一間房間起火後，地板上會出現逃生動線，這裡顯示從這間房間出發的路線。';
  else if (!path) msg = '沒有任何能走的路。留在房內，關上門，等待救援。';
  else {
    const where = `${map.exits[path.exit - n].name}，約 ${metres(path.pts)} 公尺`;
    msg = path.amber ? `所有路線都有濃煙。沿琥珀色路線前往${where}，壓低身體快速通過。`
        : s.burn[shown] > 0.12 ? `這間房間已經起火。立刻沿綠線離開，前往${where}。`
        : zone && zone[shown] ? `這裡在噴漆室的爆炸範圍內。立刻沿綠線離開，前往${where}。`
        : path.rooms === 1 ? `出口就在這間房間。沿綠線前往${where}。`
        : `沿綠線前往${where}，途中經過 ${path.rooms - 1} 間房間。`;
  }
  setText($('sign-text'), msg);
  const vs = s.view.smoke[shown], vt = s.view.temp[shown], t = T ? T[shown] : INF;
  setText($('r-smoke'), String(Math.round(vs)));
  setText($('r-temp'), `${Math.round(vt)}°C`);
  setText($('r-eta'), !s.alarm ? '—' : t === 0 ? '已到' : t < P.HORIZON ? `${Math.ceil(t)} 秒` : '不會');
  $('r-smoke').className = vs >= P.SMOKE_BLOCK ? 'bad' : vs > P.SMOKE_CLEAN ? 'warn' : '';
  $('r-temp').className = vt >= P.TEMP_BLOCK ? 'bad' : vt > P.TEMP_CLEAN ? 'warn' : '';
  $('r-eta').className = t < 30 ? 'bad' : t < 90 ? 'warn' : '';
  renderCosts(shown);
  renderLog();
}

// 這條路線的成本拆成幾項：走路的秒數，加上煙、熱、禁入區、晚到的懲罰
function renderCosts(u) {
  const box = $('costs'), ex = world.s.alarm ? ours.router.explain(u, ours.route) : null;
  box.hidden = !ex || !ex.sum;
  if (box.hidden) return;
  const rows = [['步行', ex.sum.walk], ['煙中減速', ex.sum.cost - ex.sum.walk - ex.sum.smoke - ex.sum.heat - ex.sum.zone - ex.sum.block - ex.sum.late],
                ['煙', ex.sum.smoke], ['熱', ex.sum.heat], ['禁入區', ex.sum.zone], ['穿越封鎖', ex.sum.block], ['比火晚到', ex.sum.late]];
  const sig = rows.map(r => Math.round(r[1])).join(',');
  if (box.dataset.sig === sig) return;
  box.dataset.sig = sig;
  const dl = $('cost-list');
  dl.replaceChildren();
  for (const [k, v] of rows) {
    if (k !== '步行' && v < 0.5) continue;
    const div = document.createElement('div');
    const dt = document.createElement('dt'); dt.textContent = k;
    const dd = document.createElement('dd'); dd.textContent = k === '步行' ? Math.round(v) : `+${Math.round(v)}`;
    if (k !== '步行' && k !== '煙中減速') dd.className = 'warn';
    div.append(dt, dd); dl.appendChild(div);
  }
  const div = document.createElement('div'); div.className = 'total';
  const dt = document.createElement('dt'); dt.textContent = '合計';
  const dd = document.createElement('dd'); dd.textContent = Math.round(ex.sum.cost);
  div.append(dt, dd); dl.appendChild(div);
}

function renderTally() {
  const t = $('tally');
  t.hidden = !rival || !world.s.alarm;
  if (t.hidden) return;
  const count = (c, st) => c.people.filter(p => p.status === st).length;
  const dose = c => `${Math.round(100 * c.people.reduce((a, p) => a + Math.min(1, p.dose), 0) / c.people.length)}%`;
  const rows = [['已逃出', c => count(c, 'safe')], ['受困', c => count(c, 'trapped')], ['倒下', c => count(c, 'down')], ['平均暴露', dose]];
  const sig = rows.map(([, f]) => `${f(ours)}|${f(rival)}`).join(',');
  if (t.dataset.sig === sig) return;
  t.dataset.sig = sig;
  const body = $('tally-body');
  body.replaceChildren();
  for (const [k, f] of rows) {
    const tr = document.createElement('tr');
    for (const v of [k, f(ours), f(rival)]) { const td = document.createElement(v === k ? 'th' : 'td'); td.textContent = v; tr.appendChild(td); }
    body.appendChild(tr);
  }
}

function renderLog() {
  const sources = [['w', world.s.events], ['o', ours.events]];
  if (rival) sources.push(['r', rival.events]);
  const fresh = [];
  for (const [k, evs] of sources) {
    for (let i = logged[k] || 0; i < evs.length; i++) fresh.push({ ...evs[i], rival: k === 'r' });
    logged[k] = evs.length;
  }
  if (!fresh.length) return;
  const list = $('log');
  if (list.firstChild && list.firstChild.classList.contains('empty')) list.replaceChildren();
  fresh.sort((a, b) => a.t - b.t);
  for (const ev of fresh) {
    const li = document.createElement('li');
    li.className = ev.type + (ev.rival ? ' rival' : '');
    const time = document.createElement('time'); time.textContent = clock(ev.t);
    const span = document.createElement('span'); span.textContent = ev.text;
    li.append(time, span);
    list.prepend(li);
  }
  while (list.children.length > 60) list.lastChild.remove();
}

// 批次評估的結果（node tools/evaluate_sim.js --out frontend/sim-results.json）
async function loadResults() {
  try {
    const res = await fetch('sim-results.json', { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    $('results-note').textContent = `${data.runs} 個情境，供水 ${data.supply} 區，火速 ×${data.spread}。`;
    const body = document.querySelector('#results-table tbody');
    body.replaceChildren();
    for (const r of data.table) {
      if (r.id.includes('-')) continue;                       // 消融實驗只放在輸出檔裡
      const tr = document.createElement('tr');
      if (r.id === 'safepath' && r.spr === 'optimize') tr.className = 'ours';
      for (const v of [r.label, pct(r.escaped), pct(r.down), r.dose.toFixed(3)]) {
        const td = document.createElement('td'); td.textContent = v; tr.appendChild(td);
      }
      body.appendChild(tr);
    }
    $('results').hidden = false;
  } catch (_) { /* 沒有結果檔就不顯示 */ }
}

let last = 0;
function frame(now) {
  requestAnimationFrame(frame);
  const dt = Math.min(0.1, (now - last) / 1000 || 0);
  last = now;
  if (world.s.alarm && !paused) {
    acc += dt * speed;
    while (acc >= P.STEP) {
      world.step(P.STEP);
      ours.step(P.STEP);
      if (rival) rival.step(P.STEP);
      acc -= P.STEP;
    }
  }
  render();
}

$('btn-play').addEventListener('click', () => {
  paused = !paused;
  $('btn-play').textContent = paused ? '繼續' : '暫停';
});
$('btn-reset').addEventListener('click', reset);
$('btn-new').addEventListener('click', () => load(Math.floor(Math.random() * 0xFFFF) + 1));
$('sel-rival').addEventListener('change', e => { opt.rival = e.target.value; reset(); });
$('sel-spr').addEventListener('change', e => { opt.spr = e.target.value; reset(); });
$('in-supply').addEventListener('input', e => {
  opt.supply = Number(e.target.value);
  setText($('supply-out'), `${opt.supply} 區`);
  world.setSupply(opt.supply);
});
for (const b of document.querySelectorAll('.speed button')) {
  b.addEventListener('click', () => {
    speed = Number(b.dataset.speed);
    for (const o of document.querySelectorAll('.speed button')) o.setAttribute('aria-pressed', String(o === b));
  });
}
window.addEventListener('hashchange', () => {
  const s = parseInt(location.hash.slice(1), 16);
  if (s && s !== map.seed) load(s);
});

// 給測試和展示用：快轉模擬時間，或直接在某間房點火
window.SafePathDemo = {
  advance(seconds) {
    for (let k = 0; k < Math.round(seconds / P.STEP); k++) {
      world.step(P.STEP); ours.step(P.STEP); if (rival) rival.step(P.STEP);
    }
    render();
    return { t: world.s.t, ours: ours.metrics(), rival: rival && rival.metrics() };
  },
  ignite: room => light(room),
  get state() { return { map, world, ours, rival }; },
};

load(parseInt(location.hash.slice(1), 16) || Math.floor(Math.random() * 0xFFFF) + 1);
loadResults();
requestAnimationFrame(frame);
})();
