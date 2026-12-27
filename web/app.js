// Argus's page: /api/state every 2 s, drawn with plain DOM (no innerHTML of data).
// Two views: machines (after btop: a box a machine, then the jobs) and a timeline
// of every slot over the last few hours.
'use strict';

const $ = s => document.querySelector(s);

function h(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'style') Object.assign(e.style, v);
    else if (k === 'class') e.className = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat(Infinity)) if (c != null && c !== false) e.append(c instanceof Node ? c : String(c));
  return e;
}
const sp = (cls, ...kids) => h('span', { class: cls }, ...kids);

function age(sec) {
  sec = Math.max(0, Math.floor(sec));
  if (sec < 60) return `${sec}s`;
  const hh = Math.floor(sec / 3600), mm = Math.floor(sec % 3600 / 60);
  return hh ? `${hh}h${String(mm).padStart(2, '0')}m` : `${mm}m`;
}
const hm = ms => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const hms = ms => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const gb = b => (b / 2 ** 30).toFixed(1);
const clamp = (v, a = 0, b = 1) => Math.max(a, Math.min(b, v));

async function api(method, path, body) {
  const r = await fetch(path, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (r.status === 401) { showLogin(); throw new Error('not logged in'); }
  if (!r.ok) throw new Error(j.error || r.status);
  return j;
}
const act = (method, path, body) => api(method, path, body || {}).then(refresh).catch(e => alert(e.message));

const LOGIN_MSG = {
  wrong: 'That password is not right.',
  wait: 'Too many wrong passwords: try again in 15 minutes.',
  off: 'This Argus has no password set: use a login link.',
};
async function showLogin() {
  if (!$('#login').hidden) return;
  $('#login').hidden = false;
  for (const v of document.querySelectorAll('.view')) v.hidden = true;
  $('#logout').hidden = true;
  const { password } = await fetch('/api/login').then(r => r.json()).catch(() => ({}));
  $('#pwform').hidden = !password;
  if (!password) $('#linkhint').textContent = $('#linkhint').textContent.replace(/^Or run/, 'Run');
  const why = new URLSearchParams(location.search).get('login');
  $('#loginmsg').textContent = LOGIN_MSG[why] || '';
  if (password) $('#password').focus();
}

// ---- pieces both views use ----------------------------------------------

// btop's colours: green, then yellow, then red
const STOPS = [[0x77, 0xca, 0x9b], [0xcb, 0xc0, 0x6c], [0xdc, 0x4c, 0x4c]];
function grad(t) {
  t = clamp(t); const seg = t < .5 ? 0 : 1, u = t < .5 ? t * 2 : (t - .5) * 2;
  const a = STOPS[seg], b = STOPS[seg + 1];
  return `rgb(${a.map((x, i) => Math.round(x + (b[i] - x) * u)).join(',')})`;
}
// a row of n cells, filled to v (0..1); coloured along the gradient, or all one colour
function meter(v, n, color) {
  const f = Math.round(clamp(v ?? 0) * n);
  return sp('meter', Array.from({ length: n }, (_, i) =>
    h('span', { style: { color: i < f ? color || grad(i / (n - 1)) : 'var(--faint)' } }, '■')));
}
// an area graph in braille: two samples a character, four dots a row; null is no sample
function braille(vals, w, rows) {
  const H = rows * 4, out = [];
  for (let r = 0; r < rows; r++) {
    let line = '';
    for (let c = 0; c < w; c++) {
      let code = 0;
      for (let k = 0; k < 2; k++) {
        const v = vals[c * 2 + k];
        if (v == null) continue;
        const f = Math.max(1, Math.round(clamp(v) * H));   // a dot at the foot even when idle
        for (let d = 0; d < 4; d++) {
          if (H - 1 - (r * 4 + d) < f) code |= k === 0 ? [0x01, 0x02, 0x04, 0x40][d] : [0x08, 0x10, 0x20, 0x80][d];
        }
      }
      line += String.fromCharCode(0x2800 + code);
    }
    out.push(h('div', { style: { color: grad(1 - r / Math.max(1, rows - 1)) } }, line));
  }
  return out;
}
// how wide one braille character is here, to fit a graph to its box
let brailleW = 0;
function charWidth() {
  if (brailleW) return brailleW;
  const probe = h('span', { style: { position: 'absolute', visibility: 'hidden', whiteSpace: 'pre' } }, '⣿'.repeat(40));
  document.body.append(probe);
  const w = probe.getBoundingClientRect().width / 40;
  probe.remove();
  if (w > 0) brailleW = w;
  return w || 8;
}

const LONG = 30 * 60;   // a run over 30 minutes is worth a look, whatever its usual time
const cmdOf = j => j.kind === 'hold' ? `hold ${j.needs.join(', ')}` : (j.label || (j.argv || []).join(' '));
const fullCmd = j => [j.kind === 'hold' ? `hold ${j.needs.join(', ')}` : (j.argv || []).join(' '),
  j.label ? `(${j.label})` : '', j.needs.length && j.kind !== 'hold' ? `needs ${j.needs.join(', ')}` : '', j.dir || ''].filter(Boolean).join('\n');
const dirOf = j => (j.dir || '').split('/').filter(Boolean).slice(-1)[0] || '';
function cmdText(j) {
  return [j.project ? sp('proj', `${j.project} `) : null, cmdOf(j),
    j.needs.length && j.kind !== 'hold' ? sp('dim', ` needs ${j.needs.join(', ')}`) : null];
}

let NOW = Date.now();
// an estimate made from the job's runs on other hosts says so
const fromText = j => (j.typicalFrom?.length ? ` (from ${j.typicalFrom.join(', ')})` : '');
const elapsed = j => (NOW - (j.startedAt || j.grantedAt || NOW)) / 1000;
// how a running job stands against its usual time, and against the 30-minute line
function pace(j) {
  const e = elapsed(j), t = j.typical, ratio = t ? e / t : null;
  const level = j.kind === 'hold' ? 0 : e > LONG || (ratio && ratio > 2) ? 2 : ratio && ratio > 1.2 ? 1 : 0;
  return { e, t, ratio, level, fill: t ? clamp(e / t) : clamp(e / LONG) };
}
const LEVEL_CLS = ['ok', 'wn', 'bad'], LEVEL_COL = ['var(--g0)', 'var(--warn)', 'var(--g2)'];
function paceCell(j, n) {
  const p = pace(j);
  const what = j.kind === 'hold' ? (j.expiresAt ? `until ${hm(j.expiresAt)}` : 'held')
    : p.t ? (p.ratio > 1.2 ? `${p.ratio.toFixed(1)}× usual${fromText(j)}` : `of ~${age(p.t)}${fromText(j)}`) : 'no history';
  return [sp(['', 'wn', 'bad'][p.level], age(p.e).padStart(6)), ' ', meter(p.fill, n, LEVEL_COL[p.level]), ' ', sp('dim', what)];
}
function result(j) {
  if (j.oom) return ['bad', j.oom === 'cap' ? '✗ mem cap' : '✗ host OOM'];
  if (j.state === 'done') return j.rc === 0 || j.rc == null ? ['ok', '✓ done'] : ['bad', `✗ ${j.rc}`];
  return j.state === 'cancelled' ? ['wn', '− cancelled'] : ['bad', `✗ ${j.state}`];
}
function hostInfo(hst) {
  const down = !hst.fresh && !hst.main;
  const st = hst.state !== 'active' ? hst.state : hst.quiet ? 'quiet' : down ? 'down' : 'active';
  const label = { active: 'active', drain: 'drained', pause: 'paused', quiet: 'kept quiet', down: 'not reporting' }[st];
  const memUsed = hst.mem ? hst.mem.total - hst.mem.available : 0;
  return {
    down, cls: { drain: 'drained', pause: 'paused' }[st] || st,
    label: down && hst.state !== 'active' ? `${label}, not reporting` : label,
    cpu: hst.busy != null && hst.cpus ? hst.busy / hst.cpus : null,
    mem: hst.mem ? memUsed / hst.mem.total : null, memUsed,
    disk: hst.disk ? 1 - hst.disk.free / hst.disk.total : null,
  };
}
function doneTable(s, n) {
  if (!s.recent.length) return h('div', { class: 'empty' }, 'nothing yet');
  return h('table', {},
    h('colgroup', {}, ['7ch', '12ch', '7ch', '10ch', '6ch', ''].map(w => h('col', { style: w ? { width: w } : {} }))),
    h('tr', {}, ['job', 'how', 'took', 'where', 'ended', 'command'].map(t => h('th', {}, t))),
    s.recent.slice(0, n).map(j => {
      const [c, t] = result(j), took = j.startedAt && j.endedAt ? (j.endedAt - j.startedAt) / 1000 : null;
      return h('tr', {}, h('td', {}, j.id), h('td', { class: c }, t),
        h('td', { class: took > LONG ? 'bad' : '' }, took != null ? age(took) : '–'),
        h('td', {}, j.host || '–', j.slotIndex != null ? sp('dim', `·${j.slotIndex}`) : null),
        h('td', { class: 'dim' }, j.endedAt ? hm(j.endedAt) : ''),
        h('td', { title: fullCmd(j) }, cmdText(j), j.note ? h('div', { class: 'sub ln wn' }, j.note) : null));
    }));
}
const logList = (s, n) => s.events.slice(0, n).map(e => h('div', { class: 'ln', title: e.text }, sp('dim', hms(e.at)), ' ', e.text));

// ---- the machines view ------------------------------------------------------

function slotChips(hst, run) {
  return Array.from({ length: slotCount(hst, run) }, (_, k) => {
    const j = run.find(r => r.host === hst.name && r.slotIndex === k);
    if (j) return [sp(LEVEL_CLS[pace(j).level], `[${j.id}]`), ' '];
    return hst.heldOutside.includes(k) ? [h('span', { class: 'wn', title: 'held outside Argus (an older lock script)' }, '[held]'), ' '] : [sp('dim', '[free]'), ' '];
  });
}

// Machines minimized here: kept in this browser, so it changes nobody else's page
// (and nothing about the machine, which takes jobs as before).
const MINI = 'argus.minimized';
function minimized() {
  try { const a = JSON.parse(localStorage.getItem(MINI)); return Array.isArray(a) ? a : []; } catch { return []; }
}
function setMini(name, on) {
  localStorage.setItem(MINI, JSON.stringify([...minimized().filter(n => n !== name), ...(on ? [name] : [])]));
  if (last) render(last);
}
addEventListener('storage', e => { if ((e.key === MINI || e.key === LINES) && last) render(last); });   // another tab did

// How many of its busiest processes each machine box lists (its − and + buttons): kept in
// this browser, like the minimized machines.
const LINES = 'argus.procLines';
const procLines = () => Math.min(20, Math.max(1, Number(localStorage.getItem(LINES)) || 6));
function setLines(n) {
  localStorage.setItem(LINES, String(Math.min(20, Math.max(1, n))));
  if (last) render(last);
}

// Boxes folded to their title (ended, what happened: a click on the title), kept in this
// browser too; folded until opened.
const FOLD = 'argus.folded';
function folded() {
  try { const a = JSON.parse(localStorage.getItem(FOLD)); return Array.isArray(a) ? a : ['done', 'log']; } catch { return ['done', 'log']; }
}
function showFolds() {
  const f = folded();
  for (const box of document.querySelectorAll('[data-fold]')) {
    const on = f.includes(box.dataset.fold);
    box.classList.toggle('folded', on);
    const t = box.querySelector('.bt');
    t.title = on ? 'show it' : 'fold it away';
    t.dataset.name ??= t.textContent;
    t.textContent = `${t.dataset.name} ${on ? '▸' : '▾'}`;
  }
}
for (const box of document.querySelectorAll('[data-fold]')) {
  box.querySelector('.bt').addEventListener('click', () => {
    const k = box.dataset.fold, f = folded();
    localStorage.setItem(FOLD, JSON.stringify(f.includes(k) ? f.filter(x => x !== k) : [...f, k]));
    showFolds();
  });
}
addEventListener('storage', e => { if (e.key === FOLD) showFolds(); });
showFolds();

// a load average, coloured by how it stands against the processors there are
const loadText = (l, cpus) => sp(l > cpus ? 'bad' : l > cpus * .7 ? 'wn' : 't', l.toFixed(2));

// a minimized machine: its name, its slots and what is not as usual, its load, its graph, and its free disk
function miniHost(hst, run) {
  const x = hostInfo(hst), mine = run.filter(j => j.host === hst.name), off = x.down && !mine.length;
  const slots = Array.from({ length: slotCount(hst, mine) }, (_, k) => {
    const j = mine.find(r => r.slotIndex === k);
    return h('span', { style: { color: j ? LEVEL_COL[pace(j).level] : hst.heldOutside.includes(k) ? 'var(--warn)' : 'var(--faint)' } }, '▮');
  });
  return h('button', { class: `mini${x.down ? ' off' : ''}`, onclick: () => setMini(hst.name, false),
    title: [`${hst.name}: ${x.label}`, ...mine.map(j => `${j.id}: ${cmdOf(j)}`), 'click to bring it back'].join('\n') },
  h('div', { class: 'nm' }, sp('t', hst.name), sp('dim plus', '+')),
  h('div', { class: 'nm' }, off ? sp('dim', 'not reporting') : [
    h('span', { class: 'ln' }, slots, ' ', x.cls !== 'active' ? h('span', { class: `tag ${x.cls}` }, x.down ? 'down' : x.label) : null),
    !x.down && hst.load ? h('span', { title: 'load over the last minute' }, x.cls === 'active' ? sp('dim', 'load ') : null, loadText(hst.load[0], hst.cpus)) : null]),
  off ? null : h('div', { class: 'graph', 'data-host': hst.name, 'data-rows': 2 }),
  !x.down && hst.disk ? h('div', { class: 'nm' }, sp('dim', 'disk'), h('span', {}, sp(x.disk > .9 ? 'bad' : 't', `${gb(hst.disk.free)}G`), sp('dim', ' free'))) : null);
}

function hostBox(hst, i, s, run) {
  const x = hostInfo(hst);
  const tags = [h('span', { class: `tag ${x.cls}` }, x.label), hst.main ? sp('dim', ' main') : null,
    (hst.slow || []).map(k => h('span', { class: 'wn', title: `jobs marked --heavy ${k} go elsewhere${hst.mirror && k === 'network' ? ', unless they are in a repository: those work on a copy' : ''}` }, ` slow ${k}`)),
    hst.copy ? h('span', { class: 'dim', title: 'its jobs work on a copy of the folder' }, ' copies') : null,
    hst.mirror ? h('span', { class: 'dim', title: "its jobs work on its own copy of their repository; what they change is brought back" }, ' mirrors') : null];
  const lines = procLines();
  const tops = (hst.top || []).filter(p => p.cpu >= 0.2).slice(0, lines).map(p => {
    const j = p.job && s.jobs.find(q => q.id === p.job);
    const short = p.short || (p.cmd.split(' ')[0].split('/').pop() || p.cmd);
    return h('div', { class: 'ln', title: [j && `${p.job}: ${cmdOf(j)}`, p.cmd, p.cwd].filter(Boolean).join('\n') },
      sp('dim', p.cpu.toFixed(1).padStart(4)), ' ', p.job ? sp('inf', p.job) : sp('wn', 'other'), ' ', short,
      j && cmdOf(j) !== short ? sp('dim', `  ${cmdOf(j)}`) : null);
  });
  while (tops.length < lines) tops.push(h('div', { class: 'ln dim' }, tops.length ? ' ' : 'nothing busy'));
  const graph = h('div', { class: 'graph', 'data-host': hst.name });
  const body = x.down ? [
    graph,
    h('div', { class: 'ln' }, sp('lbl', 'slots'), slotChips(hst, run)),
    h('div', { class: 'ln dim' }, 'no report lately: its agent or the machine is off'),
    // its size, kept from its last report (across a restart of Argus too)
    hst.memKnown ? h('div', { class: 'ln dim', title: 'kept from its last report, also across a restart of Argus: a job too big for it is refused' },
      sp('lbl', 'mem'), `${gb(hst.memKnown.total)}G, as it reported ${age((NOW - hst.memKnown.at) / 1000)} ago`) : null,
    h('div', {}, ' '), h('div', {}, ' '), h('div', { class: 'procs' }, tops.map(() => h('div', {}, ' '))),
  ] : [
    h('div', { class: 'ln' }, sp('lbl', 'cpu'), sp('t', hst.busy.toFixed(1)), sp('dim', `/${hst.cpus}`), '  ', h('span', { class: 'dim', title: 'the processor' }, hst.cpuModel || '')),
    graph,
    h('div', { title: `${hst.slots} slots, ${hst.cores} processors each` }, sp('lbl', 'slots'), sp('slotset', slotChips(hst, run))),
    h('div', { class: 'ln' }, sp('lbl', 'cpu'), meter(x.cpu, 16), ' ', sp('t', `${Math.round(x.cpu * 100)}%`.padStart(4)), ' ',
      h('span', { class: 'dim', title: 'processors busy outside Argus' }, `${Math.max(0, hst.busy - hst.argusCores).toFixed(1)} other`)),
    h('div', { class: 'ln' }, sp('lbl', 'mem'), meter(x.mem, 16), ' ', hst.mem ? [sp('t', gb(x.memUsed)), sp('dim', `/${gb(hst.mem.total)}G`)] : '?'),
    // what Argus holds back for the jobs running there, and what it can still give a job
    hst.memGive != null ? h('div', { class: 'ln', title: 'kept: what the jobs running here may still grow into, under their caps (a job that has run five minutes is kept twice the most it has used); to give: free memory and what swap may carry, less that and a little held back. A job starts here when what it needs is no more than that.' },
      sp('lbl', 'jobs'), sp('t', `${gb(hst.memKept || 0)}G`), sp('dim', ' kept · '),
      sp(hst.memGive < 512 * 2 ** 20 ? 'wn' : 't', `${gb(hst.memGive)}G`), sp('dim', ' to give')) : null,
    h('div', { class: 'ln' }, sp('lbl', 'disk'), hst.disk ? [meter(x.disk, 16), ' ', sp(x.disk > .9 ? 'bad' : 't', `${gb(hst.disk.free)}G`), sp('dim', ' free')] : sp('dim', '–'),
      hst.mountsOk === false ? sp('bad', ' shares not mounted') : null),
    h('div', { class: 'ln' }, sp('lbl', 'load'), (hst.load || []).map(l => [loadText(l, hst.cpus), ' ']),
      hst.uptime ? sp('dim', `· up ${age(hst.uptime)}`) : null),
    // its busiest tasks, Argus's and others': how many, in every machine's box (above the
    // list, so the buttons stay put as it grows)
    h('div', { class: 'ln tasks' }, sp('lbl', 'tasks'), sp('dim', String(lines)),
      h('button', { onclick: () => setLines(lines - 1), title: 'list fewer of the busiest tasks, in every machine\'s box' }, '−'),
      h('button', { onclick: () => setLines(lines + 1), title: 'list more of the busiest tasks, in every machine\'s box' }, '+')),
    h('div', { class: 'procs' }, tops),
  ];
  const post = state => () => act('POST', `/api/hosts/${hst.name}/state`, { state });
  // (as a window's: its buttons at the top right, minimize last; what it is, at the foot)
  const keys = h('div', { class: 'bk' },
    hst.state !== 'active' ? h('button', { onclick: post('active'), title: 'take jobs again' }, 'resume') : null,
    hst.state === 'active' ? h('button', { onclick: post('drain'), title: 'take no new jobs; running ones finish' }, 'drain') : null,
    hst.state !== 'pause' ? h('button', { class: 'danger', onclick: post('pause'), title: 'take no new jobs, and stop the running ones until resumed' }, 'pause') : null,
    h('button', { onclick: () => setMini(hst.name, true), title: 'make it small, at the side of this page; it takes jobs as before' }, 'minimize'));
  return h('section', { class: `box mach${x.down ? ' off' : ''}` },
    h('div', { class: 'bt' }, hst.name), keys, body, h('div', { class: 'bb tags' }, tags));
}

// fit each machine's graph to its box: the newest samples at the right
function drawGraphs(s) {
  const cw = charWidth();
  for (const g of document.querySelectorAll('#view-machines .graph')) {
    const hst = s.hosts.find(x => x.name === g.dataset.host);
    const cols = Math.max(8, Math.floor(g.clientWidth / cw));
    const hist = hst && (hst.fresh || hst.main) ? (hst.hist || []).slice(-cols * 2) : [];
    const vals = new Array(cols * 2 - hist.length).fill(null).concat(hist);
    g.replaceChildren(...braille(vals, cols, Number(g.dataset.rows) || 3));
  }
}

// what it uses of its memory cap
function memCell(j) {
  if (!j.cap) return h('td', { class: 'dim' }, '–');
  const g = b => (b / 2 ** 30).toFixed(1), f = j.used != null ? j.used / j.cap : 0;
  return h('td', { class: f > 0.95 ? 'bad' : f > 0.8 ? 'wn' : '', title: 'memory used, of its cap: at the cap the whole job is stopped' },
    j.used != null ? g(j.used) : '?', sp('dim', `/${g(j.cap)}G`));
}

// a host's slots, and any more its jobs run in: those lent by a job that waits on jobs of its own
const slotCount = (hst, jobs) => Math.max(hst.slots, ...jobs.filter(r => r.host === hst.name && r.slotIndex != null).map(r => r.slotIndex + 1));

function runningTable(s, run) {
  if (!run.length) return h('div', { class: 'empty' }, 'nothing running');
  const mem = run.some(j => j.cap);       // a column only where jobs have caps
  return h('table', {},
    h('colgroup', {}, ['2ch', '7ch', '10ch', '30ch', ...(mem ? ['10ch'] : []), '', '12ch', '9ch'].map(w => h('col', { style: w ? { width: w } : {} }))),
    h('tr', {}, ['', 'job', 'where', 'for', ...(mem ? ['memory'] : []), 'command', 'folder', ''].map(t => h('th', {}, t))),
    run.map(j => {
      const p = pace(j);
      return h('tr', { class: p.level === 2 ? 'alarm' : '' },
        h('td', { title: p.level === 2 ? 'over 30 minutes, or twice its usual time' : '' }, p.level === 2 ? '◆' : ''),
        h('td', { class: 't' }, j.id),
        h('td', {}, j.host || '–', j.slotIndex != null ? sp('dim', `·${j.slotIndex}`) : null),
        h('td', {}, paceCell(j, 10)),
        mem ? memCell(j) : null,
        h('td', { title: fullCmd(j) }, j.stop ? h('span', { class: 'tag paused' }, 'stopped') : null, j.cancel ? h('span', { class: 'tag quiet' }, 'cancelling') : null,
          j.suspect ? h('span', { class: 'tag quiet', title: 'a warning only: nothing is stopped for it' }, 'suspect') : null,
          j.stop || j.cancel || j.suspect ? ' ' : null, cmdText(j),
          j.suspect ? h('div', { class: 'sub why wn' }, `may be stuck: ${j.suspect.text}`) : null,
          j.lent ? h('div', { class: 'sub why' }, `waits on ${j.lent} job${j.lent > 1 ? 's' : ''} of its own, and lends ${j.lent > 1 ? 'them' : 'it'} its slot`) : null),
        h('td', { class: 'dim', title: j.dir || '' }, dirOf(j)),
        h('td', { class: 'acts' }, h('button', { class: 'danger',
          onclick: () => confirm(`${j.kind === 'hold' ? 'Release' : 'Cancel'} ${j.id}?`) && act('POST', `/api/jobs/${j.id}/${j.kind === 'hold' ? 'release' : 'cancel'}`) },
        j.kind === 'hold' ? 'release' : 'cancel')));
    }));
}

function waitingTable(s, wait) {
  if (!wait.length) return h('div', { class: 'empty' }, 'nothing waiting');
  return h('table', {},
    h('colgroup', {}, ['3ch', '7ch', '7ch', '', '19ch'].map(w => h('col', { style: w ? { width: w } : {} }))),
    h('tr', {}, ['#', 'job', 'waited', 'command / why', ''].map(t => h('th', {}, t))),
    wait.map(j => {
      const waited = (NOW - j.createdAt) / 1000;
      // only where it may go: the main host, or others when it was queued with --remote-ok.
      // One queued for a host (--host) is pinned to the one chosen instead (move --force).
      const pinned = j.onlyHost || j.movedTo;
      const to = s.hosts.filter(x => x.name !== pinned && (x.main || j.remoteOk));
      const sel = !to.length && !pinned ? h('span', { class: 'sub', title: 'queued without --remote-ok' }, 'stays') : h('select', {
        title: 'run it only on this host, or let it go anywhere',
        onchange: e => {
          const host = e.target.value; e.target.blur();
          if (host === '*') act('POST', `/api/jobs/${j.id}/unpin`);
          else if (host) act('POST', `/api/jobs/${j.id}/move`, { host, force: !!j.onlyHost });
        },
        onkeydown: e => { if (e.key === 'Escape') e.target.blur(); },
      },
      h('option', { value: '' }, pinned ? `on ${pinned}` : 'move to…'),
      pinned ? h('option', { value: '*' }, 'unpin (any host)') : null,
      to.map(x => h('option', { value: x.name }, `${x.name} (${x.busy != null ? x.busy.toFixed(1) : '?'}/${x.cpus || '?'} busy)`)));
      return h('tr', {},
        h('td', { class: 'hi' }, j.position ?? ''), h('td', { class: 't' }, j.id),
        h('td', { class: waited > LONG ? 'wn' : '' }, age(waited)),
        h('td', { title: `${fullCmd(j)}\n${j.reason || ''}` },
          j.waitWarn ? h('span', { class: 'tag quiet', title: 'a warning only: nothing is done to it' }, 'long wait') : null,
          j.waitWarn ? ' ' : null, cmdText(j),
          h('div', { class: 'sub why' }, j.reason || '', j.typical ? ` · usually ${age(j.typical)}${fromText(j)}` : ''),
          j.waitWarn ? h('div', { class: 'sub why wn' }, `long wait: ${j.waitWarn.text}`) : null),
        h('td', { class: 'acts' }, sel, ' ', h('button', { class: 'danger', title: 'cancel', onclick: () => act('POST', `/api/jobs/${j.id}/cancel`) }, '✕')));
    }));
}

function resourceList(s) {
  if (!s.resources.length) return h('div', { class: 'empty' }, 'none configured');
  return h('div', { class: 'res-list' }, s.resources.map(r => {
    const up = !r.answer || r.answer.up;
    const where = r.host ? `${r.host}${r.port ? `:${r.port}` : ''}` : 'any host';
    const title = [r.about, `reached at ${where}`, r.answer ? (r.answer.up ? `answers: ${r.answer.browser}` : `does not answer: ${r.answer.why}`) : null,
      r.quiet.length ? `keeps ${r.quiet.join(', ')} quiet (${r.onBusy})` : null].filter(Boolean).join('\n');
    const holders = r.holders.map(id => {
      const j = s.jobs.find(x => x.id === id);
      return [sp('wn', `● ${id}`), j?.startedAt ? sp('dim', ` ${age((NOW - j.startedAt) / 1000)}`) : null,
        j?.expiresAt ? sp('dim', ` until ${hm(j.expiresAt)}`) : null,
        j?.kind === 'hold' ? h('button', { onclick: () => act('POST', `/api/jobs/${id}/release`) }, 'release') : null, ' '];
    });
    return h('span', { title },
      sp('t', r.name), ' ',
      !up ? sp('bad', `✗ ${r.answer.why}`) : null,
      up && !r.holders.length && !r.outside.length ? sp('ok', '● free') : null,
      holders,
      r.outside.map(u => h('span', { class: 'bad', title: `${u.cmd}\n${u.cwd}` }, `● outside Argus: pid ${u.pid} `)),
      r.runsOn ? sp('dim', ` ${r.runsOn}`) : null);
  }));
}

function renderMachines(s, run, wait) {
  const small = minimized(), minis = s.hosts.filter(x => small.includes(x.name));
  $('#hosts').replaceChildren(...s.hosts.filter(x => !small.includes(x.name)).map((x, i) => hostBox(x, i, s, run)));
  $('#minis').hidden = !minis.length;
  $('#mini-list').replaceChildren(...minis.map(x => miniHost(x, run)));
  drawGraphs(s);
  const alarms = run.filter(j => pace(j).level === 2).length;
  $('#run-right').replaceChildren(h('span', {}, String(run.length), alarms ? sp('bad', ` · ◆ ${alarms} over 30m or 2× usual`) : null));
  $('#running').replaceChildren(runningTable(s, run));
  $('#wait-right').textContent = wait.length;
  if (!menuInUse()) $('#waiting').replaceChildren(waitingTable(s, wait));
  $('#resources').replaceChildren(resourceList(s));
  $('#recent').replaceChildren(doneTable(s, 15));
  $('#events').replaceChildren(...logList(s, 60));
}

// ---- the timeline view ----------------------------------------------------

function hostStrip(s, run) {
  return s.hosts.map(hst => {
    const x = hostInfo(hst);
    if (x.down) return h('div', { class: 'ln off' }, sp('strip-name', hst.name), h('span', { class: `tag ${x.cls}` }, x.label));
    const slots = Array.from({ length: slotCount(hst, run) }, (_, k) => {
      const j = run.find(r => r.host === hst.name && r.slotIndex === k);
      return h('span', { style: { color: j ? LEVEL_COL[pace(j).level] : 'var(--faint)' }, title: j ? `${j.id}: ${cmdOf(j)}` : 'free' }, '▮');
    });
    return h('div', { class: 'ln' }, sp('strip-name', hst.name), slots, ' ',
      x.cls !== 'active' ? [h('span', { class: `tag ${x.cls}` }, x.label), ' '] : null,
      sp('dim', 'cpu '), meter(x.cpu, 14), ' ', sp('t', hst.busy.toFixed(1)), sp('dim', `/${hst.cpus}`), '  ',
      sp('dim', 'mem '), meter(x.mem, 10), '  ',
      sp('dim', 'disk '), hst.disk ? [meter(x.disk, 10), ' ', sp(x.disk > .9 ? 'bad' : '', `${gb(hst.disk.free)}G free`)] : '–',
      (hst.slow || []).map(k => sp('wn', ` slow ${k}`)));
  });
}

function renderTimeline(s, run, wait) {
  $('#strip').replaceChildren(...hostStrip(s, run));
  const AHEAD = 30 * 60e3;
  let t0 = NOW - 4 * 3600e3;
  // the page is sent the last 200 ended jobs (50 before the first refresh in this view):
  // start no earlier than they reach back, so a quiet stretch on the left is really quiet
  if (s.recent.length >= 50) { const oldest = s.recent[s.recent.length - 1]; if (oldest.endedAt) t0 = Math.max(t0, oldest.endedAt); }
  const t1 = NOW + AHEAD, span = t1 - t0;
  const X = t => `${clamp((t - t0) / span) * 100}%`;
  const W = (a, b) => `${clamp((Math.min(b, t1) - Math.max(a, t0)) / span) * 100}%`;
  const bar = (cls, a, b, title, text) => h('div', { class: `jb ${cls}`, style: { left: X(a), width: W(a, b) }, title }, text || '');

  const lanes = [];
  for (const hst of s.hosts) for (let k = 0; k < slotCount(hst, [...s.jobs, ...s.recent]); k++) lanes.push({ host: hst.name, k, off: hostInfo(hst).down });
  const bars = lane => {
    const out = [];
    for (const j of s.recent) {
      if (j.host !== lane.host || j.slotIndex !== lane.k || !j.startedAt || !j.endedAt || j.endedAt < t0) continue;
      const [c, how] = result(j), cls = c === 'ok' ? 'ok' : c === 'wn' ? 'cxl' : 'fail';
      const lim = j.startedAt + LONG * 1000;
      const tip = `${j.id} ${how} after ${age((j.endedAt - j.startedAt) / 1000)}, ended ${hm(j.endedAt)}\n${fullCmd(j)}`;
      out.push(bar(cls, j.startedAt, Math.min(j.endedAt, lim), tip, `${j.id} ${cmdOf(j)}`));
      if (j.endedAt > lim) out.push(bar('over', lim, j.endedAt, `${tip}\n${age((j.endedAt - lim) / 1000)} past 30 minutes`));
    }
    for (const j of run) {
      if (j.host !== lane.host || j.slotIndex !== lane.k) continue;
      const st = j.startedAt || j.grantedAt, p = pace(j), due = j.typical ? st + j.typical * 1000 : null;
      const tip = `${j.id} running ${age(p.e)}${j.typical ? `, usually ${age(j.typical)}${fromText(j)}` : ''}\n${fullCmd(j)}`;
      if (due && due > NOW) out.push(bar('due', NOW, due, `usually ends about ${hm(due)}`));
      // the red tail starts where the job turns ◆: 30 minutes in, or at twice its usual time
      const twice = j.typical ? st + 2 * j.typical * 1000 : Infinity, cut = Math.min(twice, st + LONG * 1000);
      out.push(bar('live', st, Math.min(cut, NOW), tip, `${j.id} ${cmdOf(j)}`));
      if (cut < NOW) out.push(bar('over', cut, NOW, `${tip}\n${age((NOW - cut) / 1000)} past ${cut === twice ? 'twice its usual time' : '30 minutes'}`, p.ratio ? `${p.ratio.toFixed(1)}×` : ''));
    }
    return out;
  };
  const ticks = [];
  for (let t = Math.ceil(t0 / 1800e3) * 1800e3; t <= t1; t += 1800e3) ticks.push(t);
  $('#timeline').replaceChildren(
    h('div', { class: 'axis' }, ticks.filter(t => Math.abs(t - NOW) > span * .03).map(t => h('span', { style: { left: X(t) } }, hm(t)))),
    h('div', { class: 'tl' },
      h('div', { class: 'tl-grid' }, h('div', { class: 'track' }, ticks.map(t => h('div', { class: 'tick', style: { left: X(t) } })), h('div', { class: 'now', style: { left: X(NOW) } }))),
      lanes.map(l => h('div', { class: `lane${l.off ? ' off' : ''}` }, h('div', { class: 'nm' }, h('b', {}, l.host), ` ${l.k}`), h('div', { class: 'track' }, bars(l))))),
    h('div', { class: 'keys' }, sp('k-live', '■'), ' running  ', sp('k-ok', '■'), ' done  ', sp('k-fail', '■'), ' failed  ', sp('k-cxl', '■'), ' cancelled  ',
      sp('bad', '▨'), ' past 30 minutes, or twice its usual time  ', sp('dim', '┆ when it usually ends')));
  $('#tl-title').textContent = `slots, last ${age((NOW - t0) / 1000)}`;
  const alarms = run.filter(j => pace(j).level === 2).length;
  $('#tl-right').replaceChildren(h('span', {}, `${run.length} running`, alarms ? sp('bad', ` · ◆ ${alarms} over 30m or 2× usual`) : null));
  $('#chips-right').textContent = wait.length;
  $('#chips').replaceChildren(...(wait.length ? wait.map(j => h('span', { class: 'chip', title: `${fullCmd(j)}\n${j.reason || ''}` },
    h('sup', {}, j.position ?? ''), ' ', sp('t', j.id), ' ', sp('dim', age((NOW - j.createdAt) / 1000)), ' ', cmdText(j)))
    : [h('span', { class: 'empty' }, 'nothing waiting')]));
  $('#recent2').replaceChildren(doneTable(s, 8));
  $('#events2').replaceChildren(...logList(s, 40));
}

// ---- views, drawing, refreshing -------------------------------------------

const VIEWS = ['machines', 'timeline'];
let view = VIEWS.includes(location.hash.slice(1)) ? location.hash.slice(1) : localStorage.getItem('argus.view') || 'machines';
if (!VIEWS.includes(view)) view = 'machines';
function setView(v) {
  if (!VIEWS.includes(v)) return;
  view = v;
  localStorage.setItem('argus.view', v);
  if (location.hash.slice(1) !== v) history.replaceState(null, '', `#${v}`);
  for (const a of document.querySelectorAll('#tabs a')) a.className = a.dataset.view === v ? 'on' : '';
  if (last) render(last);
  if (v === 'timeline' && last && last.recent.length < 200) refresh();
}
addEventListener('hashchange', () => setView(location.hash.slice(1)));
addEventListener('keydown', e => {
  if (e.ctrlKey || e.metaKey || e.altKey || /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName)) return;
  if (e.key === '1' || e.key === '2') setView(VIEWS[+e.key - 1]);
});

function render(s) {
  NOW = s.now;
  $('#login').hidden = true;
  const run = s.jobs.filter(j => j.state !== 'waiting');
  const wait = s.jobs.filter(j => j.state === 'waiting').sort((a, b) => (a.position ?? 1e9) - (b.position ?? 1e9));
  const alarms = run.filter(j => pace(j).level === 2).length;
  $('#summary').replaceChildren(h('span', {}, sp('t', run.length), sp('dim', ' running · '), sp('t', wait.length), sp('dim', ' waiting'),
    alarms ? sp('bad', ` · ◆ ${alarms} long`) : null, sp('dim', ' · db '), sp(s.db.ok ? 'ok' : 'bad', s.db.ok ? 'ok' : 'down')));
  $('#clock').textContent = hms(s.now);
  $('#dberr').hidden = s.db.ok;
  $('#dberr').textContent = s.db.ok ? '' : `The database is not answering (${s.db.error}); ${s.db.queued} write(s) wait. Jobs are still placed.`;
  for (const v of VIEWS) $(`#view-${v}`).hidden = v !== view;
  if (view === 'machines') renderMachines(s, run, wait);
  else renderTimeline(s, run, wait);
}

// A redraw replaces the tables' rows. A native <select> that is replaced
// closes at once, and a click whose button is replaced between the press
// and the release is lost. So the waiting table is kept while one of its
// Move menus has focus (picking a host or Escape gives the focus up), and
// nothing is redrawn while a mouse button is down. A press on a <select>
// is not counted: its menu may swallow the release, and the focus rule
// covers it. A press older than 10 s no longer holds redraws back.
let last = null, stale = false, pressedAt = 0;
const pressed = () => Date.now() - pressedAt < 10000;
function menuInUse() {
  const a = document.activeElement;
  return !!a && a.tagName === 'SELECT' && $('#waiting').contains(a);
}
addEventListener('pointerdown', e => { if (!e.target.closest('select')) pressedAt = Date.now(); }, true);
for (const ev of ['pointerup', 'pointercancel']) addEventListener(ev, () => {
  pressedAt = 0;
  // after the click this release makes has run
  if (stale) setTimeout(() => { if (stale && !pressed()) { stale = false; render(last); } });
}, true);
document.addEventListener('focusout', e => {
  if (e.target.tagName === 'SELECT' && last) setTimeout(() => { if (!pressed()) render(last); });
});
// the graphs follow their boxes' width
let resizeTimer;
addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { if (last && view === 'machines') drawGraphs(last); }, 150); });

let timer;
async function refresh() {
  clearTimeout(timer);
  try {
    last = await api('GET', view === 'timeline' ? '/api/state?recent=200' : '/api/state');
    if (pressed()) stale = true; else { stale = false; render(last); }
  } catch (e) { if (e.message !== 'not logged in') $('#summary').textContent = `no answer (${e.message})`; }
  timer = setTimeout(refresh, document.hidden ? 15000 : 2000);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
setView(view);
refresh();
