// `argus run`: ask for a grant, run the job (here, or over ssh on another host),
// keep its lease, and pass on cancel / stop / continue. The job's output, exit
// status and Ctrl+C are its own, as if it were run directly.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Api } from './api.mjs';
import { age, utcTime, shq, sleep, sizeText, fitMake, parseDuration, HOME } from './util.mjs';
import { sendTree, fetchTree } from './mirror.mjs';
import { stat, session, jobProcs, cmdline, TICKS } from './procs.mjs';

const CAP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'argus-cap');
// argus-remote-run's exit statuses for a job killed at its memory cap, or because its host ran out
const OOM_STATUS = { 212: 'cap', 213: 'host' };
const CONFLICT = 211;     // flock's exit status when a lock file is taken (-E)
// a stopped job's processes get SIGTERM, then SIGKILL this long after if any are left
const GRACE = Number(process.env.ARGUS_KILL_GRACE_MS) || 10000;
// what a job that ended leaves running is stopped after this long (time for it to finish on its own)
const TIDY = Number(process.env.ARGUS_TIDY_MS) || 2000;
const PROGRESS = Number(process.env.ARGUS_PROGRESS_MS) || 30000;   // how often its output is told (hang warnings)
const MIN = 60000;

export async function run(o, cfg) {
  const api = new Api(cfg);
  const name = o.name || 'argus';
  const say = s => process.stderr.write(`${name}: ${s}\n`);
  const spec = {
    kind: o.kind || 'run', argv: o.argv, dir: o.dir, project: o.project, label: o.label,
    needs: o.needs, cores: o.cores, slot: o.slot, remoteOk: o.remoteOk, here: o.here, hangWarn: o.hangWarn, onlyHost: o.onlyHost, heavy: o.heavy, mem: o.mem,
    gitTop: o.kind === 'hold' ? null : gitTop(o.dir), envPass: o.envPass, tags: o.tags,
    folderLock: o.folderLock, limit: o.limit, report: o.report, seconds: o.seconds,
    // started from inside another job (its ARGUS_JOB is ID.PID.START): that job waits on
    // this one, and lends it its slot meanwhile
    parent: /^j\d+\./.test(process.env.ARGUS_JOB || '') ? process.env.ARGUS_JOB.split('.')[0] : undefined,
    client: { host: os.hostname(), user: os.userInfo().username, pid: process.pid, who: o.who || cfg.who || undefined },
  };

  // ---- queue it ----
  let job;
  for (let tries = 0; ; tries++) {
    try { job = await api.post('/api/jobs', spec); break; } catch (e) {
      if (e.status) { say(e.message); return 2; }
      // (a restarting coordinator is back within seconds: the fallback waits 10 s)
      if (o.fallback && tries >= 5) return fallback(o, say, e.message);
      if (tries === 0) say(`${e.message}; trying again for ${o.fallback ? '10 s' : 'a minute'}`);
      if (tries >= 30) { say('the coordinator is not answering: giving up'); return 75; }
      await sleep(2000);
    }
  }
  let id = job.id;
  // ARGUS_ID_FILE: where its job id goes (again whenever it changes), for `argus wait --id-file`
  const idFile = process.env.ARGUS_ID_FILE || null;
  const tellId = () => { if (idFile) try { fs.writeFileSync(idFile, `${id}\n`); } catch (e) { say(`could not write ${idFile}: ${e.message}`); } };
  tellId();
  let state = 'waiting';
  let child = null, remote = false, jobStart = 0, stopped = false;
  let cancelled = false, signalled = 0;
  let killing = null;         // a stop under way here: the job is reported ended once it is done
  let mirror = null;          // the job works on the worker's copy of its repository: what to bring back against
  let mark = null;            // ARGUS_JOB in the job's environment: what finds its processes
  // A job that leaves programs running after it ends has them stopped, unless
  // it was run with --leave-running (or ARGUS_LEAVE_RUNNING=1): they would keep
  // its slot's lock file open, and the slot, for as long as they live.
  const leave = o.leaveRunning || process.env.ARGUS_LEAVE_RUNNING === '1';

  const onSignal = sig => {
    signalled = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }[sig];
    if (state === 'waiting') {
      api.post(`/api/jobs/${id}/cancel`, { by: `${sig} to its client` }, 3000).catch(() => {}).finally(() => process.exit(signalled));
      return;
    }
    if (child) stopChild('stopped by ' + sig);
  };
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, onSignal);

  function stopChild(why) {
    if (!child || child.exitCode != null || cancelled) return;
    cancelled = true;
    say(`${id}: ${why}`);
    if (stopped) signal('SIGCONT');
    if (remote) {
      child.stdin.end();                 // the far side kills the job's session
      setTimeout(() => signal('SIGKILL'), 20000).unref();
    } else {
      killing = killSession(child.pid);
    }
  }

  // Stop every process of the job (jobProcs: its session, and any that carry
  // its mark), not only its group: a program that ignores SIGTERM, or one
  // moved to a group or session of its own, would otherwise live on after the
  // job (re-parented to init) and keep its slot's lock file open. SIGTERM
  // first, then SIGKILL after GRACE for whatever is left.
  async function killSession(sid) {
    const left = () => jobProcs(sid, mark).map(p => p.pid);
    const send = sig => {
      try { process.kill(-sid, sig); } catch {}
      for (const p of left()) { try { process.kill(p, sig); } catch {} }
    };
    send('SIGTERM');
    const end = Date.now() + GRACE;
    while (left().length && Date.now() < end) await sleep(100);
    const rest = left();
    if (!rest.length) return;
    say(`${id}: ${rest.length} of its processes outlived SIGTERM (${rest.join(' ')}): killing them`);
    send('SIGKILL');
    for (let i = 0; i < 50 && left().length; i++) await sleep(100);
    const still = left();
    if (still.length) say(`${id}: still there after SIGKILL: ${still.join(' ')}`);
  }

  // After the job's own process has ended: what it left running (a VM started
  // in the background and never stopped, say) gets TIDY to end by itself, then
  // is stopped as a cancelled job's processes are. Returns a note for the
  // job's record, or null when it left nothing.
  async function tidy(sid) {
    const left = () => jobProcs(sid, mark);
    if (!left().length) return null;
    const end = Date.now() + (leave ? 0 : TIDY);     // (kept: nothing to wait for)
    while (left().length && Date.now() < end) await sleep(100);
    const rest = left();
    if (!rest.length) return null;
    const names = [...new Set(rest.map(p => p.comm))].join(', ');
    const what = `left ${rest.length} running (${names}; ${rest.map(p => p.pid).join(' ')})`;
    if (leave) { say(`${id}: ${what}: left running (--leave-running)`); return `${what}, kept`; }
    say(`${id}: ${what}: stopping them`);
    await killSession(sid);
    return `${what}, stopped`;
  }

  // Killed for memory? Said plainly, since it would look like a failing test.
  function outOfMemory(ended, why, g) {
    ended.oom = why;
    ended.note = why === 'cap' ? `stopped at its memory cap (${sizeText(g.cap)})` : `killed: ${g.host} ran out of memory`;
    say(why === 'cap'
      ? `${id}: STOPPED AT ITS MEMORY CAP: it and what it started reached ${sizeText(g.cap)} on ${g.host}. This is not a test failure. If it really needs more: ${o.memHint || '--mem SIZE'}`
      : `${id}: KILLED: ${g.host} RAN OUT OF MEMORY (the job was under its cap of ${sizeText(g.cap)}). This is not a test failure.`);
  }

  function signal(sig) {
    if (!child) return;
    if (remote && (sig === 'SIGSTOP' || sig === 'SIGCONT')) {
      const sh = `p=$(cat /tmp/argus-run/${id}.pgid 2>/dev/null) && kill -${sig.slice(3)} -- -$p`;
      execFile('ssh', [...SSHOPT, job.ssh, sh], { timeout: 15000 }, () => {});
      return;
    }
    try { process.kill(-child.pid, sig); } catch {}
  }

  // ---- wait for the grant, then run; poll for orders until it ends ----
  let v = 0;
  let firstSaid = false, lastSaid = Date.now(), waitStart = Date.now();
  const firstAt = Date.now() + 1500;
  let exit = null;
  let reportTimer = null, limitTimer = null;
  let outWatch = null, outTimer = null, suspectSaid = 0, waitSaid = 0;   // hang warnings: its output, and what was said
  // --heartbeat D (or ARGUS_HEARTBEAT): a line on stderr every D while it runs, saying how it is doing
  const beat = Number(o.heartbeat ?? (process.env.ARGUS_HEARTBEAT ? parseDuration(process.env.ARGUS_HEARTBEAT) : 0)) * 1000;
  let beatSaid = 0;
  let poll = null;            // the poll in flight: aborted when the job ends

  while (true) {
    if (exit?.conflict) {     // its slot was taken outside Argus: it waits again
      state = 'waiting'; child = null; remote = false; mirror = null; exit = null; cancelled = false; stopped = false;
      clearTimeout(reportTimer); clearTimeout(limitTimer); clearInterval(outTimer); outWatch?.close(); outWatch = null;
      v = 0;
      continue;
    }
    if (exit) {
      if (killing) {     // (the slot is not given out while anything of the job lives)
        // its lease is kept meanwhile (a short poll at a time), as a stop may take its grace and more
        let busy = true;
        (async () => {
          let kv = v;
          while (busy) {
            try { kv = (await api.call('GET', `/api/jobs/${id}/wait?v=${kv}&ms=1000`, undefined, 10000)).version; } catch { await sleep(500); }
          }
        })().catch(() => {});
        await killing;
        busy = false;
      }
      for (let i = 0; i < 15; i++) {
        try { await api.post(`/api/jobs/${id}/done`, exit, 5000); break; } catch (e) { if (e.status) break; await sleep(2000); }
      }
      break;
    }
    let view;
    try {
      poll = new AbortController();
      const ms = child ? Math.min(15000, beat > 0 ? beat : 15000) : firstSaid ? 15000 : 1500;
      view = await api.call('GET', `/api/jobs/${id}/wait?v=${v}&ms=${ms}`, undefined, 40000, poll.signal);
    } catch (e) {
      if (exit) continue;
      if (e.status === 404) {
        if (state === 'running') {
          // let go while we could not answer: bring it back as it is
          try {
            const back = await api.post('/api/jobs', { ...spec, resume: { host: job.host, slotIndex: job.slotIndex, startedAt: jobStart, pid: child?.pid, sid: child?.pid, pstart: job.pstart, oldId: id } });
            say(`${id} was let go by the coordinator; it is ${back.id} now`);
            id = back.id; v = 0; tellId(); continue;
          } catch {}
        } else if (state === 'waiting') {
          say(`${id} was let go by the coordinator: queueing it again`);
          try { job = await api.post('/api/jobs', spec); id = job.id; v = 0; tellId(); continue; } catch {}
        }
      }
      await sleep(2000);
      continue;
    }
    v = view.version;
    job = { ...job, ...view };
    if ('onlyHost' in view) spec.onlyHost = view.onlyHost || undefined;   // unpinned or re-pinned since
    if (exit) continue;

    if (state === 'waiting') {
      // (one Argus ended because no host can ever take it: status 2, as when refused at once)
      const refused = view.refused || (view.cancelledBy === 'Argus' && /^refused: /.test(view.note || '') ? view.note.slice(9) : null);
      if (refused && view.state === 'cancelled') {
        say(`${id} refused while waiting: it can never run${view.movedTo || view.onlyHost ? ` on ${view.movedTo || view.onlyHost}` : ''}: ${refused}`);
        return signalled || 2;
      }
      if (view.state === 'cancelled' || view.state === 'lost' || view.state === 'done') {
        say(`${id} ${view.state} while waiting${view.note ? ` (${view.note})` : ''}`);
        return signalled || 130;
      }
      if (view.state === 'running' && view.kind === 'hold') return holdGranted(view, say);
      if (view.state === 'running') {
        // it says the job runs, but nothing runs here (a conflict it did not take): say so again
        await api.post(`/api/jobs/${id}/conflict`, { why: 'not running at its client' }).catch(() => {});
        continue;
      }
      if (view.state === 'granted') {
        state = 'running';
        if (view.copy) {
          const why = await copyThere(view);
          if (why) {
            say(`${id}: ${why}`);
            await api.post(`/api/jobs/${id}/done`, { rc: 75, note: why }).catch(() => {});
            return 75;
          }
        }
        if (view.mirror) {
          mirror = await mirrorThere(view);
          if (mirror === 'cancelled') {
            await api.post(`/api/jobs/${id}/done`, { rc: signalled || 130, note: 'cancelled' }).catch(() => {});
            return signalled || 130;
          }
          if (mirror === 'elsewhere') {     // no copy there, and the shared folder is too far: back in line
            mirror = null;
            await api.post(`/api/jobs/${id}/conflict`, { why: `${view.host} had no copy for it`, avoid: true }).catch(() => {});
            exit = { conflict: true };
            continue;
          }
        }
        try { launch(view); } catch (e) {
          say(`${id}: could not start: ${e.message}`);
          await api.post(`/api/jobs/${id}/done`, { rc: 127, note: e.message }).catch(() => {});
          return 127;
        }
        continue;
      }
      const t = Date.now();
      if ((!firstSaid && t >= firstAt) || t - lastSaid >= 600000) {
        const pos = view.position ? ` (${view.position} of ${view.waitingCount} waiting)` : '';
        say(`${id} waiting${firstSaid ? ` ${age((t - waitStart) / 1000)}` : ''}: ${view.reason || 'its turn'}${pos}`);
        firstSaid = true; lastSaid = t;
      }
      // a long wait with a host idle that it could use: a warning, again every 10 minutes
      if (view.waitWarn && (!waitSaid || t - waitSaid >= 600000)) {
        say(`${id} has ${view.waitWarn.text} (a warning: nothing is done to it)`);
        waitSaid = t;
      } else if (!view.waitWarn) waitSaid = 0;
      continue;
    }

    // running
    if (beat > 0 && jobStart && Date.now() - (beatSaid || jobStart) >= beat) {
      say(heartbeat(view, Date.now() - jobStart, outWatch?.known ? outWatch.quiet().lineQuiet : null));
      beatSaid = Date.now();
    }
    if (view.suspect && (!suspectSaid || Date.now() - suspectSaid >= 600000)) {
      say(`${id} may be stuck (a warning: nothing is stopped for it): ${view.suspect.text}`);
      suspectSaid = Date.now();
    } else if (!view.suspect && suspectSaid) {
      say(`${id} gets somewhere again`);
      suspectSaid = 0;
    }
    if (view.cancel && !cancelled) stopChild(`cancelled${view.cancelledBy ? ` by ${view.cancelledBy}` : ''}`);
    if (view.stop !== stopped && !cancelled) {
      stopped = view.stop;
      say(`${id} ${stopped ? 'stopped (its host is paused or kept quiet)' : 'continues'}`);
      signal(stopped ? 'SIGSTOP' : 'SIGCONT');
    }
  }
  clearTimeout(reportTimer); clearTimeout(limitTimer); clearInterval(outTimer); outWatch?.close();
  return signalled || exit?.rc || 0;

  // ---- starting it ----
  // A copy worker (one far away, with no shared folders) gets the repository's
  // tracked files only -- what `git ls-files` lists, never ignored or untracked
  // ones -- by rsync over the same ssh, before the job runs there. The lease is
  // kept meanwhile; a cancel stops the copy. Returns why it failed, or null.
  async function copyThere(g) {
    const c = g.copy;
    const list = execFileSync('git', ['-C', c.from, 'ls-files', '-z', '--recurse-submodules'], { maxBuffer: 256 << 20 });
    const n = list.toString('latin1').split('\0').filter(Boolean).length;
    say(`${id}: copying ${n} tracked files of ${c.from} to ${g.host}:${c.to}`);
    const t0 = Date.now();
    let rsync = null;
    const done = keepLease(() => { if (rsync) { say(`${id}: cancelled while copying`); rsync.kill('SIGTERM'); } });
    const rc = await new Promise(resolve => {
      rsync = spawn('rsync', ['-rlptz', '--from0', '--files-from=-', '--delete-missing-args', '--mkpath', '--stats',
        '-e', ['ssh', ...SSHOPT].join(' '), `${c.from}/`, `${g.ssh}:${c.to}/`], { stdio: ['pipe', 'pipe', 'inherit'] });
      let out = '';
      rsync.stdout.on('data', d => { out += d; });
      rsync.on('error', e => { out += e.message; resolve(127); });
      rsync.on('exit', code => { rsync.out = out; resolve(code ?? 1); });
      rsync.stdin.on('error', () => {});
      rsync.stdin.end(list);
    });
    done();
    if (rc !== 0) return `copying to ${g.host} failed (rsync status ${rc})`;
    const sent = /Total bytes sent: ([\d,.]+)/.exec(rsync.out || '')?.[1];
    say(`${id}: copied in ${age((Date.now() - t0) / 1000)}${sent ? ` (${sent} bytes sent)` : ''}`);
    return null;
  }

  // keep the lease (a long poll each 15 s) while files are copied, and watch for a
  // cancel; returns what ends that
  function keepLease(onCancel) {
    let done = false;
    (async () => {
      let kv = job.version || 0;
      while (!done) {
        try {
          const w = await api.call('GET', `/api/jobs/${id}/wait?v=${kv}&ms=15000`, undefined, 40000);
          kv = w.version;
          if (w.cancel && !done) onCancel();
        } catch { await sleep(2000); }
      }
    })().catch(() => {});
    return () => { done = true; };
  }

  // A mirror worker: its own copy of the job's repository is made like this one.
  // Returns what bringing the changes back needs; null when the job is to work on
  // the shared folder after all (and why is said); 'elsewhere' when it can not have
  // a copy and the worker is slow at the network, where the shared folder is slow
  // and not a whole file system (no unix sockets on sshfs, say), unless it was sent
  // there by name; or 'cancelled'.
  async function mirrorThere(g) {
    const t0 = Date.now();
    let there = null, off = false;
    const stop = () => { if (!off) { off = true; say(`${id}: cancelled while copying`); } there?.kill(); };
    const done = keepLease(stop);
    const sig = setInterval(() => { if (signalled) stop(); }, 200);
    let r;
    try {
      r = await sendTree({ ssh: ['ssh', ...SSHOPT, g.ssh], cmd: g.mirror.cmd, top: g.mirror.top, own: g.mirror.own, keepFree: g.mirror.keepFree, maxCache: g.mirror.maxCache, onChild: c => { there = c; } });
    } catch (e) { r = { no: e.message }; }
    done(); clearInterval(sig);
    if (off || signalled) return 'cancelled';
    if (r.no && (g.slow || []).includes('network') && !g.onlyHost && g.movedTo !== g.host) {
      say(`${id}: ${g.host} has no copy for it (${r.no}), and its shared folder is far: back in line, for another machine`);
      return 'elsewhere';
    }
    if (r.no) { say(`${id}: ${g.host} works on the shared folder itself, not a copy: ${r.no}`); return null; }
    say(`${id}: ${r.files} of ${r.total} files differed on ${g.host}: copied in ${age((Date.now() - t0) / 1000)} (${sizeText(r.bytes)})`);
    if (r.wrong.length) say(`${id}: changed while they were copied, so the job may see them half written: ${some(r.wrong)}`);
    if (Math.abs(r.skew) > 5000) say(`${id}: the clock of ${g.host} is ${Math.round(Math.abs(r.skew) / 1000)} s ${r.skew > 0 ? 'ahead' : 'behind'}: make may be misled`);
    return { sent: r.sent, g };
  }

  // After the job: what it changed there is brought back. If that can not be done the
  // job has failed, whatever its status: what it built is not here.
  async function mirrorBack(m, ended) {
    const t0 = Date.now();
    for (let tries = 1; ; tries++) {
      try {
        const r = await fetchTree({ ssh: ['ssh', ...SSHOPT, m.g.ssh], cmd: m.g.mirror.cmd, top: m.g.mirror.top, own: m.g.mirror.own, sent: m.sent, tag: id });
        if (r.files || r.deleted) say(`${id}: brought back ${r.files} changed files${r.deleted ? `, deleted ${r.deleted}` : ''} in ${age((Date.now() - t0) / 1000)} (${sizeText(r.bytes)})`);
        if (r.kept.length) say(`${id}: changed here too while the job ran, so left as they are here: ${some(r.kept)}`);
        return;
      } catch (e) {
        say(`${id}: what the job changed on ${m.g.host} could not be brought back: ${e.message}${tries < 4 ? '; trying again' : ''}`);
        if (tries >= 4) { ended.rc ||= 75; ended.note = [ended.note, 'its changes were not brought back'].filter(Boolean).join('; '); return; }
        await sleep(5000 * tries);
      }
    }
  }

  function some(list) { return list.slice(0, 8).join(', ') + (list.length > 8 ? ` and ${list.length - 8} more` : ''); }

  function launch(g) {
    // The folder's lock is held by flock alone (-o). The slot's is left open in
    // the job, as `flock FILE CMD` does, for builds that check they hold a slot
    // (an open lock file under /proc/self/fd), as the older lock script's did.
    const slotLock = g.slotIndex != null ? g.slotLock : null;
    const locks = [g.folderLockFile, slotLock].filter(Boolean);
    const wrap = [
      ...(g.folderLockFile ? ['flock', '-n', '-o', '-E', String(CONFLICT), g.folderLockFile] : []),
      ...(slotLock ? ['flock', '-n', '-E', String(CONFLICT), slotLock] : []),
    ];
    const unit = `argus-job-${id}-${process.pid}`;
    let argv, stdio;
    let cmd = o.argv, fitted = null;
    const fitTo = n => { if (o.fitMake && g.slot && n > 0) { const f = fitMake(o.argv, n); if (f.from) { cmd = f.argv; fitted = `make's ${f.from} is -j${n}, its processors`; } } };
    if (g.ssh) {
      remote = true;
      const farDir = g.copy ? g.copy.runDir : o.dir;
      fitTo(g.pin && /^[\d,-]+$/.test(g.pin) ? countCpus(g.pin) : g.cores);
      const far = `exec ${g.runner} ${shq(id)} ${g.slot ? g.cores : 0} ${g.slotIndex ?? 0} ${shq(farDir)} ${g.slot ? g.nice : 0} ${cmd.map(shq).join(' ')}`;
      argv = [...wrap, 'ssh', ...SSHOPT, g.ssh, far];
      stdio = ['pipe', 'inherit', 'inherit'];
    } else {
      let pin = [];
      if (g.slot && g.pin && /^[\d,-]+$/.test(g.pin)) { pin = ['taskset', '-c', g.pin]; job.pinText = g.pin; }   // the coordinator's choice
      else if (g.slot && g.slotIndex != null) {
        const total = os.cpus().length;
        const hi = total - 1 - g.slotIndex * g.cores, lo = Math.max(0, hi - g.cores + 1);
        if (g.cores > 0 && g.cores < total && hi >= 0) { pin = ['taskset', '-c', `${lo}-${hi}`]; job.pinText = `${lo}-${hi}`; }
      }
      const nice = g.slot && g.nice ? ['nice', '-n', String(g.nice)] : [];
      const cap = g.cap ? [CAP, unit, String(g.cap), String(g.swap || 0)] : [];
      fitTo(job.pinText ? countCpus(job.pinText) : 0);
      argv = [...wrap, ...pin, ...nice, ...cap, ...cmd];
      stdio = [process.stdin.isTTY ? 'ignore' : 'inherit', 'inherit', 'inherit'];
    }
    const where = g.slotIndex != null ? `slot ${g.slotIndex} on ${g.host}` : `on ${g.host}`;
    say(`${id} ${where}, ${o.dir}, ${utcTime()} UTC${job.pinText ? `, processors ${job.pinText}` : ''}${g.cap ? `, memory cap ${sizeText(g.cap)}` : ''}${g.typical ? `, usually ${age(g.typical)}${g.typicalFrom?.length ? ` (from ${g.typicalFrom.join(', ')})` : ''}` : ''}${fitted ? `; ${fitted}` : ''}`);
    jobStart = Date.now();
    mark = `${id}.${process.pid}.${jobStart}`;
    // (not ARGUS_ID_FILE: an `argus run` inside the job would write its own id there)
    const { ARGUS_ID_FILE: _idf, ...env0 } = process.env;
    child = spawn(argv[0], argv.slice(1), { cwd: o.dir, stdio, detached: true, env: { ...env0, ARGUS_JOB: mark, ...(!remote && job.pinText ? { ARGUS_CORES: String(countCpus(job.pinText)) } : {}) } });
    child.on('error', e => { exit = { rc: 127, note: e.message }; say(`${id}: ${e.message}`); poll?.abort(); });
    outWatch = outputWatch(`${name}:`);
    if (outWatch.known) {
      outTimer = setInterval(() => {
        if (exit) return;
        api.post(`/api/jobs/${id}/output`, outWatch.quiet(), 10000).catch(() => {});
      }, PROGRESS);
      outTimer.unref?.();
    }
    if (remote) {
      child.stdin.on('error', () => {});
      // a copy worker is far away and less trusted: only the variables named for it go there
      const env = envBlock(process.env, g.copy ? new Set([...(g.copy.env || []), ...(o.envPass || [])]) : null);
      // (ARGUS_* are not sent with the rest: this one tells the far side to keep what the job leaves running)
      child.stdin.write((leave ? 'export ARGUS_LEAVE_RUNNING=1\n' : '') + (g.slot && g.pin && /^[\d,-]+$/.test(g.pin) ? `export ARGUS_PIN=${g.pin}\n` : '') + (g.cap ? `export ARGUS_MEM=${g.cap} ARGUS_SWAP=${g.swap || 0}\n` : '') + (mirror ? `export ARGUS_MIRROR=${shq(g.mirror.top)}${g.mirror.own ? ` ARGUS_MIRROR_OWN=${shq(g.mirror.own)}` : ''}\n` : '') + env);     // then held open: it closing is the far side's signal to stop
    }
    const s = stat(child.pid);
    job.pstart = s?.start;
    api.post(`/api/jobs/${id}/started`, { pid: child.pid, sid: child.pid, pstart: s?.start }).catch(() => {});
    child.on('exit', (code, sig) => {
      const rc = code ?? 128 + (os.constants.signals[sig] || 0);
      const quick = Date.now() - jobStart < 3000;
      if (rc === CONFLICT && quick && locks.length) {
        say(`${id}: its slot or folder was taken outside Argus; waiting again`);
        api.post(`/api/jobs/${id}/conflict`, { why: 'a lock file was taken' }).catch(() => {}).finally(() => {
          exit = { conflict: true };
          poll?.abort();
        });
        return;
      }
      const ended = { rc, note: cancelled ? 'cancelled' : null };
      if (remote && g.cap && OOM_STATUS[rc] && !cancelled) { ended.rc = 137; outOfMemory(ended, OOM_STATUS[rc], g); }
      exit = ended;
      if (mirror) killing = mirrorBack(mirror, ended);
      if (!remote) {     // (the far side's runner sees to a job on another host)
        const sid = child.pid, before = killing;
        killing = (async () => {
          await before;
          if (g.cap && rc === 137 && !cancelled) {
            const why = await new Promise(r => execFile(CAP, ['--why', unit], { timeout: 10000 }, (e, out) => r(String(out || '').trim())));
            if (why === 'cap' || why === 'host') outOfMemory(ended, why, g);
          }
          const n = await tidy(sid);
          if (n) ended.note = ended.note ? `${ended.note}; ${n}` : n;
        })();
      }
      poll?.abort();     // tell the coordinator now, not at the next poll
    });
    const rep = Number(g.report || 0), lim = Number(g.limit || 0);
    if (rep > 0) reportTimer = setTimeout(() => stall(`running over ${age(rep)}`), rep * 1000);
    if (lim > 0) limitTimer = setTimeout(async () => { await stall(`stopped at ${age(lim)}`); stopChild(`time limit ${age(lim)}`); }, lim * 1000);
    reportTimer?.unref?.(); limitTimer?.unref?.();
  }

  async function stall(what) {
    const dir = o.stalls || path.join(HOME, '.local', 'state', 'argus', 'stalls');
    fs.mkdirSync(dir, { recursive: true });
    const d = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    const file = path.join(dir, `${d}-${id}.txt`);
    let text = `${name}: ${what}\n${id} ${job.slotIndex != null ? `slot ${job.slotIndex} ` : ''}on ${job.host}, ${o.dir}, ` +
      `running ${age((Date.now() - jobStart) / 1000)} since ${utcTime(jobStart)} UTC\ncommand: ${o.argv.join(' ')}\n\n`;
    try {
      text += remote ? await remoteProcs(job.ssh, id) : await localReport(child.pid);
    } catch (e) { text += `(could not look: ${e.message})\n`; }
    fs.writeFileSync(file, text);
    say(`${what}: ${file}`);
    api.post(`/api/jobs/${id}/event`, { kind: 'stall', text: `${what}: ${file}` }).catch(() => {});
  }

  function holdGranted(view, say) {
    const until = view.expiresAt ? `${utcTime(view.expiresAt)} UTC` : 'released';
    say(`${view.id} holds ${view.needs.join(', ')} until ${until}: \`argus release ${view.id}\` when done`);
    process.stdout.write(view.id + '\n');
    return 0;
  }
}

// What a job prints, where its client can see it: its stdout and stderr when they
// are files (often the same one; read again through /proc, as they are open for
// writing). For hang warnings: when a line came that it had not printed lately, when
// any byte of its own came, and how much the files grew (outBytes: what its I/O counts
// that is only its log). Lines starting with `own` are the client's (its warnings and
// heartbeats), and are neither new lines nor bytes.
export function outputWatch(own, fds = [1, 2], now = () => Date.now()) {
  const files = [], ids = new Set();
  for (const fd of fds) {
    try {
      const st = fs.fstatSync(fd), k = `${st.dev}:${st.ino}`;
      if (!st.isFile() || ids.has(k)) continue;
      ids.add(k);
      files.push({ fd, rfd: fs.openSync(`/proc/self/fd/${fd}`, 'r'), size: st.size, carry: '' });
    } catch {}
  }
  const recent = new Map();   // lines printed lately, the oldest first
  let lineAt = now(), bytesAt = now(), grown = 0;
  const look = () => {
    for (const f of files) {
      let size;
      try { size = fs.fstatSync(f.rfd).size; } catch { continue; }
      if (size < f.size) { f.size = size; f.carry = ''; }   // cut back
      if (size === f.size) continue;
      const from = Math.max(f.size, size - 65536);
      const buf = Buffer.alloc(size - from);
      try { fs.readSync(f.rfd, buf, 0, buf.length, from); } catch { continue; }
      if (from > f.size) { f.carry = ''; bytesAt = now(); }   // (more than it reads: not all the client's)
      grown += size - f.size;
      f.size = size;
      const parts = (f.carry + buf.toString('utf8')).split('\n');
      f.carry = parts.pop().slice(-4096);
      if (f.carry && !f.carry.startsWith(own)) bytesAt = now();
      for (const raw of parts) {
        const line = raw.replace(/\r/g, '').trimEnd();
        if (!line || line.startsWith(own)) continue;
        bytesAt = now();
        const old = recent.has(line);
        recent.delete(line);
        recent.set(line, true);
        if (recent.size > 500) recent.delete(recent.keys().next().value);
        if (!old) lineAt = now();
      }
    }
  };
  return {
    known: files.length > 0,
    quiet() { look(); const t = now(); return { lineQuiet: (t - lineAt) / 1000, bytesQuiet: (t - bytesAt) / 1000, outBytes: grown }; },
    close() { for (const f of files) try { fs.closeSync(f.rfd); } catch {} },
  };
}

// a heartbeat: how long it has run (and usually takes), when its output last had a
// new line, when it last got anywhere (hang.mjs: a line, a process, I/O), its
// processors on average, and its disk and network rates lately
export function heartbeat(view, ranMs, lineQuiet = null) {
  const a = view.activity || {};
  const parts = [`${age(ranMs / 1000)}${view.typical ? ` (usually ${age(view.typical)})` : ''}`];
  if (lineQuiet != null) parts.push(`last new line ${age(lineQuiet)} ago`);
  if (a.lastProgress != null) parts.push(`last progress ${age(a.lastProgress / 1000)} ago`);
  if (view.cpuSec != null && ranMs >= 1000) parts.push(`cpu ${(view.cpuSec / (ranMs / 1000)).toFixed(1)}`);
  if (a.diskRate != null) parts.push(`disk ${rateText(a.diskRate)}`);
  if (a.netRate != null) parts.push(`net ${rateText(a.netRate)}`);
  if (view.suspect) parts.push(`SUSPECT: ${view.suspect.text}`);
  return `${view.id} still running on ${view.host}: ${parts.join(', ')}`;
}

// bytes a minute, as "40 MB/min", "12 KB/min" or "0/min"
export function rateText(b) {
  return b >= 2 ** 20 ? `${sizeText(b)}/min` : b >= 1024 ? `${Math.round(b / 1024)} KB/min` : `${Math.round(b)} B/min`;
}

// processors in taskset's form, "2-3,6" -> 3
function countCpus(text) {
  return String(text).split(',').reduce((n, r) => { const [a, b] = r.split('-').map(Number); return n + (Number.isInteger(b) ? b - a + 1 : 1); }, 0);
}

const SSHOPT = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=4'];

// the job's environment for the far side, as shell `export`s, then a marker
const SKIP = /^(PWD|OLDPWD|SHLVL|_|TERM|DISPLAY|MAIL|LS_COLORS|MOTD_SHOWN|HOME|USER|LOGNAME|SHELL|HOSTNAME|ARGUS_.*|C4_LOCK_.*|SSH_.*|XDG_.*|DBUS_.*)$/;
// only: a Set of the names to send (a copy worker's), or null for all but SKIP's
export function envBlock(env = process.env, only = null) {
  let s = '';
  for (const [k, v] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || SKIP.test(k)) continue;
    if (only && !only.has(k)) continue;
    s += `export ${k}='${String(v).replace(/'/g, "'\\''")}'\n`;
  }
  return s + '#argus-env-end\n';
}

// the git repository's top folder DIR is in, or null
export function gitTop(dir) {
  try {
    return execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() || null;
  } catch { return null; }
}

function fallback(o, say, why) {
  say(`${why}: running ${o.fallback} instead`);
  return new Promise(resolve => {
    const c = spawn(o.fallback, o.argv, { stdio: 'inherit' });
    for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => { try { c.kill(s); } catch {} });
    c.on('exit', (code, sig) => resolve(code ?? 128 + (os.constants.signals[sig] || 0)));
    c.on('error', e => { say(e.message); resolve(127); });
  });
}

function sh(cmd, args, timeout = 20000) {
  return new Promise(resolve => execFile(cmd, args, { timeout, maxBuffer: 4 << 20 }, (e, out, err) => resolve(String(out || '') + String(err || ''))));
}

function remoteProcs(target, id) {
  return sh('ssh', [...SSHOPT, target,
    `p=$(cat /tmp/argus-run/${id}.pgid 2>/dev/null) && echo "-- processes there (pid, elapsed, cpu, state, command)" && ps -o pid=,etime=,time=,stat=,args= -s "$p" | cut -c1-220`]);
}

// processes, CPU over a minute, files open for writing and their last lines
async function localReport(sid) {
  const procs = session(sid);
  let out = '-- processes (pid, elapsed, cpu, state, command)\n';
  out += await sh('ps', ['-o', 'pid=,etime=,time=,stat=,args=', '-s', String(sid)]);
  const t0 = new Map(procs.map(p => [p.pid, p.ticks]));
  await sleep(60000);
  out += `\n-- cpu over a minute: ticks used of ${TICKS}/s (about ${TICKS * 60} is one processor flat out)\n`;
  for (const [pid, t] of t0) {
    const s = stat(pid);
    if (s) out += `${pid} ${s.ticks - t} ${cmdline(pid).slice(0, 120)}\n`;
  }
  out += '\n-- files open for writing, and their last lines\n';
  const seen = new Set();
  for (const p of session(sid)) {
    let fds = [];
    try { fds = fs.readdirSync(`/proc/${p.pid}/fd`); } catch { continue; }
    for (const fd of fds) {
      let target, info;
      try { target = fs.readlinkSync(`/proc/${p.pid}/fd/${fd}`); info = fs.readFileSync(`/proc/${p.pid}/fdinfo/${fd}`, 'utf8'); } catch { continue; }
      if (!target.startsWith('/') || /^\/(dev|proc)\//.test(target) || /\.lock(\.\d+)?$/.test(target) || seen.has(target)) continue;
      const flags = parseInt(/flags:\s*(\d+)/.exec(info)?.[1] || '0', 8);
      if ((flags & 3) === 0) continue;   // read only
      let st; try { st = fs.statSync(target); } catch { continue; }
      if (!st.isFile()) continue;
      seen.add(target);
      out += `== ${target} (pid ${p.pid}, modified ${utcTime(st.mtimeMs)} UTC)\n`;
      out += await sh('tail', ['-5', target]);
    }
  }
  return out;
}
