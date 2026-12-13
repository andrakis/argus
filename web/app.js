// Argus's page: /api/state every 2 s, drawn with plain DOM (no innerHTML of data).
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
  for (const c of kids.flat()) if (c != null && c !== false) e.append(c instanceof Node ? c : String(c));
  return e;
}

function age(sec) {
  sec = Math.max(0, Math.floor(sec));
  if (sec < 60) return `${sec}s`;
  const hh = Math.floor(sec / 3600), mm = Math.floor(sec % 3600 / 60);
  return hh ? `${hh}h${String(mm).padStart(2, '0')}m` : `${mm}m`;
}
const clock = ms => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const gb = b => (b / 2 ** 30).toFixed(1);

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
  for (const s of document.querySelectorAll('section')) s.hidden = true;
  $('#logout').hidden = true;
  const { password } = await fetch('/api/login').then(r => r.json()).catch(() => ({}));
  $('#pwform').hidden = !password;
  if (!password) $('#linkhint').textContent = $('#linkhint').textContent.replace(/^Or run/, 'Run');
  const why = new URLSearchParams(location.search).get('login');
  $('#loginmsg').textContent = LOGIN_MSG[why] || '';
  if (password) $('#password').focus();
}

// note: a line under it (an ended job's, e.g. what it left running)
function cmdCell(j, note) {
  const text = j.kind === 'hold' ? `hold ${j.needs.join(', ')}` : (j.argv || []).join(' ');
  return h('td', { class: 'cmd', title: text },
    j.project ? h('span', { class: 'proj' }, j.project) : null,
    text.length > 160 ? text.slice(0, 157) + '…' : text,
    j.label ? h('span', { class: 'dir' }, ` (${j.label})`) : null,
    j.needs.length && j.kind !== 'hold' ? h('span', { class: 'dir' }, ` needs ${j.needs.join(', ')}`) : null,
    note ? h('div', { class: 'why' }, note) : null);
}

function bar(parts) {
  return h('div', { class: 'bar' }, parts.map(([cls, from, width, title]) =>
    h('span', { class: cls, title, style: { left: `${Math.max(0, from) * 100}%`, width: `${Math.max(0, Math.min(1, width)) * 100}%` } })));
}

function hostCard(hst, s) {
  const jobs = s.jobs.filter(j => j.host === hst.name && j.state !== 'waiting');
  const down = !hst.fresh && !hst.main;
  const state = hst.state !== 'active' ? hst.state : hst.quiet ? 'quiet' : down ? 'down' : 'active';
  const label = { active: 'active', drain: 'drained', pause: 'paused', quiet: 'kept quiet', down: 'not reporting' }[state];
  const cpus = hst.cpus || 1;
  const argus = Math.min(hst.argusCores, hst.busy ?? 0);
  const outside = Math.max(0, (hst.busy ?? 0) - hst.argusCores);
  const used = new Map(jobs.filter(j => j.slot).map(j => [j.slotIndex, j]));
  const memUsed = hst.mem ? hst.mem.total - hst.mem.available : 0;
  const tops = (hst.top || []).filter(p => p.cpu >= 0.2).slice(0, 4);
  return h('div', { class: `card${down ? ' off' : ''}` },
    h('h3', {}, hst.name, h('span', { class: `pill ${state}` }, label), hst.main ? h('span', { class: 'pill' }, 'main') : null,
      (hst.slow || []).map(k => h('span', { class: 'pill slow', title: `jobs marked --heavy ${k} go elsewhere` }, `slow ${k}`))),
    h('div', { class: 'row' }, h('b', {}, 'Slots'), h('div', { class: 'slots' },
      Array.from({ length: hst.slots }, (_, i) => {
        const j = used.get(i), old = !j && hst.heldOutside.includes(i);
        return h('div', { class: `slot${j ? ' used' : old ? ' old' : ''}`, title: j ? `${j.id}: ${(j.argv || []).join(' ')}` : old ? 'held outside Argus (an older lock script)' : 'free' });
      })), h('span', {}, `${hst.cores} processors each`)),
    h('div', { class: 'row' }, h('b', {}, 'CPU'),
      bar([['argus', 0, argus / cpus, `Argus jobs: ${argus.toFixed(1)}`], ['outside', argus / cpus, outside / cpus, `outside Argus: ${outside.toFixed(1)}`]]),
      h('span', {}, hst.busy != null ? `${hst.busy.toFixed(1)} / ${cpus}` : '?')),
    hst.cpuModel ? h('div', { class: 'row model' }, h('b', {}, ''), h('span', { title: 'the processor' }, hst.cpuModel)) : null,
    h('div', { class: 'row' }, h('b', {}, 'Memory'),
      bar([['mem', 0, hst.mem ? memUsed / hst.mem.total : 0]]),
      h('span', {}, hst.mem ? `${gb(memUsed)} / ${gb(hst.mem.total)} GB` : '?')),
    h('div', { class: 'row' }, h('b', {}, 'Load'), h('span', {}, hst.load ? hst.load.join('  ') : '?'),
      hst.disk ? h('span', {}, ` · disk ${gb(hst.disk.free)} GB free`) : null,
      hst.mountsOk === false ? h('span', { class: 'outside-use' }, ' · shares not mounted') : null),
    // always four lines tall, so the buttons below stay where they are as jobs come and go
    h('div', { class: 'top' }, tops.length ? tops.map(p => {
      const j = p.job && s.jobs.find(x => x.id === p.job);
      const jobCmd = j ? (j.label || (j.argv || []).join(' ')) : '';
      // an older agent sends no short name: the program's own name, at least
      const short = p.short || (p.cmd.split(' ')[0].split('/').pop() || p.cmd);
      return h('div', { class: p.job ? '' : 'o', title: [jobCmd && `${p.job}: ${jobCmd}`, p.cmd, p.cwd].filter(Boolean).join('\n') },
        `${p.cpu.toFixed(1)}  ${p.job ? p.job : 'outside'}  `, h('b', {}, short),
        jobCmd && jobCmd !== short ? h('span', { class: 'jobcmd' }, `  ${j.project ? `[${j.project}] ` : ''}${jobCmd}`) : null);
    }) : h('div', { class: 'idle' }, 'nothing busy')),
    h('div', { class: 'actions' },
      hst.state !== 'active' ? h('button', { onclick: () => act('POST', `/api/hosts/${hst.name}/state`, { state: 'active' }) }, 'Resume') : null,
      hst.state === 'active' ? h('button', { onclick: () => act('POST', `/api/hosts/${hst.name}/state`, { state: 'drain' }), title: 'take no new jobs; running ones finish' }, 'Drain') : null,
      hst.state !== 'pause' ? h('button', { class: 'danger', onclick: () => act('POST', `/api/hosts/${hst.name}/state`, { state: 'pause' }), title: 'take no new jobs, and stop the running ones until resumed' }, 'Pause') : null));
}

function render(s) {
  $('#login').hidden = true;
  const running = s.jobs.filter(j => j.state !== 'waiting');
  const waiting = s.jobs.filter(j => j.state === 'waiting');
  $('#summary').textContent = `${running.length} running · ${waiting.length} waiting`;
  $('#clock').textContent = clock(s.now);
  $('#dberr').hidden = s.db.ok;
  $('#dberr').textContent = s.db.ok ? '' : `The database is not answering (${s.db.error}); ${s.db.queued} write(s) wait. Jobs are still placed.`;

  $('#hosts').replaceChildren(...s.hosts.map(x => hostCard(x, s)));
  $('#hosts').append(h('div', { class: 'legend' }, h('i', { style: { background: 'var(--argus)' } }), 'Argus jobs', h('i', { style: { background: 'var(--outside)' } }), 'outside Argus'));

  $('#resources tbody').replaceChildren(...(s.resources.length ? s.resources.map(r => h('tr', {},
    h('td', { title: r.about || '' }, r.name, r.about ? h('div', { class: 'dir' }, r.about) : null),
    h('td', {}, r.runsOn || '–'),
    h('td', {}, r.host ? `${r.host}${r.port ? `:${r.port}` : ''}` : 'any'),
    h('td', {}, !r.answer ? h('span', { class: 'dir', title: r.port ? `add ${r.port} to cdpPorts in ${r.host}'s client.json to have it asked` : 'no port to ask' }, '–')
      : r.answer.up ? h('span', { class: 'st-done', title: 'its /json/version answered' }, `yes, ${r.answer.browser}`)
        : h('span', { class: 'st-failed' }, `no: ${r.answer.why}`)),
    h('td', {}, r.quiet.length ? `${r.quiet.join(', ')} (${r.onBusy})` : '–'),
    h('td', {},
      r.holders.map(id => { const j = s.jobs.find(x => x.id === id); return h('div', {}, `held by ${id}${j?.startedAt ? ` for ${age((s.now - j.startedAt) / 1000)}` : ''}${j?.expiresAt ? ` until ${clock(j.expiresAt)}` : ''}`, j?.kind === 'hold' ? h('button', { onclick: () => act('POST', `/api/jobs/${id}/release`) }, 'Release') : null); }),
      r.outside.map(u => h('div', { class: 'outside-use', title: u.cmd }, `in use outside Argus: pid ${u.pid} ${u.cmd.slice(0, 50)} (${u.cwd})`)),
      !r.holders.length && !r.outside.length ? 'free' : null))) : [h('tr', {}, h('td', { colspan: 6, class: 'empty' }, 'none configured'))]));

  $('#nrun').textContent = running.length;
  $('#running tbody').replaceChildren(...(running.length ? running.map(j => h('tr', {},
    h('td', {}, j.id, j.stop ? h('div', { class: 'pill pause' }, 'stopped') : null, j.cancel ? h('div', { class: 'pill drain' }, 'cancelling') : null),
    h('td', {}, j.host, j.slotIndex != null ? ` slot ${j.slotIndex}` : ''),
    h('td', {}, age((s.now - (j.startedAt || j.grantedAt)) / 1000), j.typical ? h('div', { class: 'dir' }, `usually ${age(j.typical)}`) : null),
    cmdCell(j), h('td', { class: 'dir' }, j.dir || ''),
    h('td', {}, h('button', { class: 'danger', onclick: () => confirm(`Cancel ${j.id}?`) && act('POST', `/api/jobs/${j.id}/${j.kind === 'hold' ? 'release' : 'cancel'}`) }, j.kind === 'hold' ? 'Release' : 'Cancel'))))
    : [h('tr', {}, h('td', { colspan: 6, class: 'empty' }, 'nothing running'))]));

  $('#nwait').textContent = waiting.length;
  if (!menuInUse()) $('#waiting tbody').replaceChildren(...(waiting.length ? waiting.map(j => {
    const sel = h('select', {
      title: 'run it only on this host',
      onchange: e => { const host = e.target.value; e.target.blur(); if (host) act('POST', `/api/jobs/${j.id}/move`, { host }); },
      onkeydown: e => { if (e.key === 'Escape') e.target.blur(); },
    },
      h('option', { value: '' }, j.movedTo ? `on ${j.movedTo}` : 'Move to…'),
      s.hosts.filter(x => x.name !== j.movedTo).map(x => h('option', { value: x.name }, `${x.name} (${x.busy != null ? x.busy.toFixed(1) : '?'}/${x.cpus || '?'} busy)`)));
    return h('tr', {},
      h('td', {}, j.position), h('td', {}, j.id), h('td', {}, age((s.now - j.createdAt) / 1000)),
      cmdCell(j), h('td', { class: 'why' }, j.reason || ''),
      h('td', {}, sel, ' ', h('button', { class: 'danger', onclick: () => act('POST', `/api/jobs/${j.id}/cancel`) }, 'Cancel')));
  }) : [h('tr', {}, h('td', { colspan: 6, class: 'empty' }, 'nothing waiting'))]));

  $('#recent tbody').replaceChildren(...s.recent.slice(0, 25).map(j => {
    const how = j.state === 'done' ? (j.rc === 0 || j.rc == null ? 'done' : `status ${j.rc}`) : j.state;
    const cls = j.state === 'done' ? (j.rc ? 'st-failed' : 'st-done') : `st-${j.state}`;
    return h('tr', {}, h('td', {}, j.id), h('td', { class: cls }, how),
      h('td', {}, j.startedAt && j.endedAt ? age((j.endedAt - j.startedAt) / 1000) : '–'),
      h('td', {}, j.host || '–'), h('td', {}, j.endedAt ? clock(j.endedAt) : ''), cmdCell(j, j.note));
  }));

  $('#events').replaceChildren(...s.events.map(e => h('li', {}, h('time', {}, clock(e.at)), e.text)));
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

let timer;
async function refresh() {
  clearTimeout(timer);
  try {
    last = await api('GET', '/api/state');
    if (pressed()) stale = true; else { stale = false; render(last); }
  } catch (e) { if (e.message !== 'not logged in') $('#summary').textContent = `no answer (${e.message})`; }
  timer = setTimeout(refresh, document.hidden ? 15000 : 2000);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
refresh();
