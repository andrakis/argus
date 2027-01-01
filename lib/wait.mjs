// `argus wait ID`: wait on a job another process runs, and exit when there is
// something to look at: it ended, it looks stuck, it has run well past its usual
// time, or it has waited long while a host it could use is idle. For whoever started
// the job in the background and waits for a process to exit (an AI session, say):
// the job's own `argus run` can not exit early, as its exit would end the job.
// It only watches: its polls keep no lease, so the job still ends when its client goes.
import fs from 'node:fs';
import { age, sleep } from './util.mjs';

export const WAIT_STATUS = { ended: 0, missing: 2, suspect: 3, overdue: 4, longwait: 5, timeout: 124 };
const ENDED = new Set(['done', 'cancelled', 'lost']);

// what a view of the job says now: null, or { why, code, line }.
// o: { over (times its usual time), fresh (--new) }; first: what stood when the wait began
export function judge(view, o = {}, first = null) {
  const over = o.over ?? 2;
  const id = view.id;
  if (ENDED.has(view.state)) {
    const took = view.startedAt != null && view.endedAt != null ? ` after ${age((view.endedAt - view.startedAt) / 1000)}` : view.startedAt != null ? '' : ' before it started';
    const rc = view.rc != null ? `, status ${view.rc}` : '';
    return { why: 'ended', code: WAIT_STATUS.ended, line: `${id} ended: ${view.state}${rc}${took}${view.host ? ` on ${view.host}` : ''}${view.note ? ` (${view.note})` : ''}` };
  }
  if (view.state === 'running' && view.suspect && !(o.fresh && first?.suspect === view.suspect.since)) {
    return { why: 'suspect', code: WAIT_STATUS.suspect, line: `${id} may be stuck on ${view.host}: ${view.suspect.text}` };
  }
  const ran = ranMs(view);
  if (ran != null && overdue(view, over) && !(o.fresh && first?.overdue)) {
    return { why: 'overdue', code: WAIT_STATUS.overdue, line: `${id} is overdue on ${view.host}: ${age(ran / 1000)} so far, usually done in ${age(view.typical)}${view.typicalFrom?.length ? ` (from ${view.typicalFrom.join(', ')})` : ''}` };
  }
  if (view.state === 'waiting' && view.waitWarn && !(o.fresh && first?.waitWarn === view.waitWarn.since)) {
    return { why: 'longwait', code: WAIT_STATUS.longwait, line: `${id} has ${view.waitWarn.text}` };
  }
  return null;
}

// how long it has run (by the coordinator's clock, which the view carries), or null
function ranMs(view) {
  if (view.state !== 'running' || view.startedAt == null) return null;
  return (view.now ?? Date.now()) - view.startedAt;
}

function overdue(view, over) {
  const ran = ranMs(view);
  return ran != null && !!view.typical && ran > over * view.typical * 1000;
}

// what stands when the wait begins (--new lets these be)
export function standing(view, over = 2) {
  return { suspect: view.suspect?.since ?? null, overdue: overdue(view, over), waitWarn: view.waitWarn?.since ?? null };
}

// the job to wait on: ID, or the one named in --id-file (waited for a minute, as its
// `argus run` writes it once queued), or the newest live one in --dir's folder
export async function findJob(api, o, say) {
  if (o.id) return o.id;
  if (o.idFile) {
    const end = Date.now() + (o.idWait ?? 60000);
    for (;;) {
      let t = '';
      try { t = fs.readFileSync(o.idFile, 'utf8').trim(); } catch {}
      if (/^j\d+$/.test(t)) return t;
      if (Date.now() >= end) { say(`no job id in ${o.idFile}${t ? ` (it holds "${t.slice(0, 40)}")` : ''}`); return null; }
      await sleep(500);
    }
  }
  if (o.dir) {
    const s = await api.get('/api/state');
    const mine = s.jobs.filter(j => j.dir === o.dir && j.kind !== 'hold' && !j.parent).sort((a, b) => b.createdAt - a.createdAt);
    if (!mine.length) { say(`no job waiting or running in ${o.dir}`); return null; }
    if (mine.length > 1) say(`${mine.length} jobs in ${o.dir}: waiting on the newest, ${mine[0].id} (${mine.map(j => j.id).join(', ')})`);
    return mine[0].id;
  }
  say('wait on which job? (argus wait ID, --id-file FILE or --dir DIR)');
  return null;
}

// Wait, then print one line (stdout) and return its status.
export async function waitJob(api, o, { say = s => process.stderr.write(`argus: ${s}\n`), print = s => process.stdout.write(`${s}\n`), pollMs = 25000 } = {}) {
  const id = await findJob(api, o, say);
  if (!id) return WAIT_STATUS.missing;
  const deadline = o.timeout ? Date.now() + o.timeout * 1000 : Infinity;
  let view = null, first = null, away = 0;
  for (;;) {
    try {
      view = view
        ? await api.call('GET', `/api/jobs/${id}/wait?v=${view.version}&ms=${Math.max(1000, Math.min(pollMs, deadline - Date.now()))}&watch=1`, undefined, pollMs + 15000)
        : await api.get(`/api/jobs/${id}`);
      if (away) { say('the coordinator answers again'); away = 0; }
    } catch (e) {
      if (e.status === 404) { print(`${id}: no such job${first ? ' any more (the coordinator has let it go)' : ''}`); return WAIT_STATUS.missing; }
      if (!away++) say(`${e.message}; trying again`);
      if (Date.now() >= deadline) { print(`${id}: the coordinator did not answer before the timeout`); return WAIT_STATUS.timeout; }
      await sleep(5000);
      continue;
    }
    first ??= standing(view, o.over);
    const v = judge(view, o, first);
    if (v) { print(v.line); return v.code; }
    if (Date.now() >= deadline) {
      print(`${id} still ${view.state}${view.host ? ` on ${view.host}` : ''}${view.startedAt ? ` after ${age(((view.now ?? Date.now()) - view.startedAt) / 1000)}` : ''}: --timeout reached`);
      return WAIT_STATUS.timeout;
    }
  }
}
