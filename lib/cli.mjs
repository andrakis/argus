// argus: the command line. `argus help` for the list.
import fs from 'node:fs';
import path from 'node:path';
import { Api } from './api.mjs';
import { run } from './run.mjs';
import { waitJob } from './wait.mjs';
import { agent } from './agent.mjs';
import { clientConfig, parseDuration, parseSize, sizeText, age, utcTime } from './util.mjs';

const HELP = `argus -- run heavy jobs where and when there is room for them

  argus run [OPTIONS] [--] CMD [ARGS...]   wait for a grant, run CMD, exit with its status
      --needs RES[,RES]   resources it needs too (e.g. a Chrome's CDP port)
      --host H            only on host H (refused at once, status 2, if H can never take it)
      --remote-ok         may run on another host that shares its folder
      --here-why TEXT     without --remote-ok: why, said while it waits and others are idle
      --fit-make          a make in the command gets -jN, N its processors, for its -j
      --no-hang-warn      never warn that it looks stuck (when the coordinator has hangWarnings on)
      --cores N           processors to pin it to (default: the host's)
      --mem SIZE          the most memory it may use, with all it starts (e.g. 3G; default:
                          the host's); past it the whole job is stopped
      --heavy cpu,network what it leans on: kept off workers slow at it
      --env NAME[,NAME]   variables a copy worker gets too (it gets only its own list)
      --tag T[,T]         tags: a host with "tags" takes only jobs carrying one of them
      --no-slot           takes no slot: needs only its resources (light work)
      --share-folder      may run beside another job in the same folder
      --limit D           stop it after D (e.g. 4h; 0: never)
      --leave-running     keep what it leaves running when it ends (default: stopped,
                          as they keep its slot; or ARGUS_LEAVE_RUNNING=1)
      --heartbeat D       a line on stderr every D while it runs: how long, last new line,
                          last progress, processors, disk and network (or ARGUS_HEARTBEAT)
      --report D          write a stall report after D
      --dir DIR           its folder (default: here)
      --project P         default: the git repository's name
      --label TEXT        shown beside it
  argus hold RES [--for 30m] [--label TEXT]   take a resource by hand; prints a lease id
  argus hold RES [OPTIONS] -- CMD...          run CMD holding RES (no slot)
  argus release ID
  argus wait ID|--id-file F|--dir D [--over 2] [--new] [--timeout D]
                               wait on a job another process runs; print one line and exit:
                               0 it ended (the line has its status), 3 it looks stuck, 4 it has
                               run --over times its usual time, 5 a long wait with a host idle,
                               124 --timeout, 2 no such job. --new: not for what stands now.
                               (\`argus run\` writes its job id to $ARGUS_ID_FILE when set)
  argus status [--json]        hosts, resources, running and waiting jobs
  argus recent [N]             jobs that ended lately
  argus cancel ID              a waiting or running job
  argus move ID HOST [--force] send a waiting job to HOST (--force: one queued with --host
                               another host, pinned to HOST instead)
  argus unpin ID               a waiting job's --host or move let go: it runs wherever there is room
  argus drain HOST | pause HOST | resume HOST
  argus login-link             a one-time link that logs a browser in to the page
  argus reload                 the coordinator reads its settings again (config.json, server.env)
  argus agent                  report this host to the coordinator (as a service)

Settings: ~/.config/argus/client.json { "url": ..., "token": ... }, or ARGUS_URL, ARGUS_TOKEN.`;

function die(msg, code = 2) { process.stderr.write(`argus: ${msg}\n`); process.exit(code); }

// the git repository a folder belongs to (a worktree's main one)
function projectOf(dir) {
  for (let d = dir; d !== path.dirname(d); d = path.dirname(d)) {
    const g = path.join(d, '.git');
    let st; try { st = fs.statSync(g); } catch { continue; }
    if (st.isDirectory()) return path.basename(d);
    const m = /gitdir:\s*(.+)/.exec(fs.readFileSync(g, 'utf8'));
    if (m) { const i = m[1].indexOf('/.git/'); return path.basename(i > 0 ? m[1].slice(0, i) : d); }
    return path.basename(d);
  }
  return null;
}

function runOptions(args, o = {}) {
  o = { needs: [], ...o };
  let i = 0;
  const val = () => { if (i + 1 >= args.length) die(`${args[i]} needs a value`); return args[++i]; };
  for (; i < args.length; i++) {
    const a = args[i];
    if (a === '--') { i++; break; }
    if (!a.startsWith('--')) break;
    switch (a) {
      case '--needs': o.needs.push(...val().split(',').filter(Boolean)); break;
      case '--host': o.onlyHost = val(); break;
      case '--remote-ok': o.remoteOk = true; break;
      case '--here-why': o.here = val(); break;        // why not --remote-ok: said while it waits
      case '--fit-make': o.fitMake = true; break;
      case '--no-hang-warn': o.hangWarn = false; break;   // quiet by design: never "suspect"
      case '--heavy': o.heavy = val().split(',').map(s => s.trim()).filter(Boolean); break;
      case '--env': o.envPass = [...(o.envPass || []), ...val().split(',').map(s => s.trim()).filter(Boolean)]; break;
      case '--tag': o.tags = [...(o.tags || []), ...val().split(',').map(s => s.trim()).filter(Boolean)]; break;
      case '--cores': o.cores = Number(val()); break;
      case '--mem': try { o.mem = parseSize(val()); } catch (e) { die(e.message); } break;
      case '--mem-hint': o.memHint = val(); break;     // how to ask for more, in its messages (c4-lock's own way)
      case '--no-slot': o.slot = false; break;
      case '--share-folder': o.folderLock = false; break;
      case '--limit': o.limit = parseDuration(val()); break;
      case '--leave-running': o.leaveRunning = true; break;
      case '--report': o.report = parseDuration(val()); break;
      case '--heartbeat': o.heartbeat = parseDuration(val()); break;
      case '--dir': o.dir = val(); break;
      case '--project': o.project = val(); break;
      case '--label': o.label = val(); break;
      case '--for': o.seconds = parseDuration(val()); break;
      case '--name': o.name = val(); break;            // the prefix of its messages (c4-lock uses its own)
      case '--stalls': o.stalls = val(); break;        // where stall reports go
      case '--fallback': o.fallback = val(); break;    // run this instead when the coordinator is away
      default: die(`no such option: ${a}`);
    }
  }
  o.argv = args.slice(i);
  o.dir = fs.realpathSync(o.dir || '.');
  o.project ??= projectOf(o.dir);
  return o;
}

function fmtMem(m) { return m ? `${((m.total - m.available) / 2 ** 30).toFixed(1)}/${(m.total / 2 ** 30).toFixed(1)} GB` : '?'; }

// an estimate made from the job's runs on other hosts says so: " (from laptop)"
const fromText = j => (j.typicalFrom?.length ? ` (from ${j.typicalFrom.join(', ')})` : '');

function jobLine(j, now) {
  const cmd = j.kind === 'hold' ? `hold ${j.needs.join(', ')}` : (j.argv || []).join(' ');
  const proj = j.project ? `[${j.project}] ` : '';
  return `${proj}${cmd.length > 100 ? cmd.slice(0, 97) + '...' : cmd}${j.label ? ` (${j.label})` : ''}`;
}

export function formatStatus(s) {
  const now = s.now;
  const out = [];
  if (!s.db.ok) out.push(`! database: ${s.db.error} (${s.db.queued} write(s) waiting)`);
  out.push('hosts:');
  for (const h of s.hosts) {
    const mine = s.jobs.filter(j => j.host === h.name && j.state !== 'waiting' && j.slot);
    const used = mine.length;
    // an Argus job holds its slot's old lock file too: only the others are held outside Argus
    const outsideSlots = h.heldOutside.filter(i => !mine.some(j => j.slotIndex === i));
    const state = h.state !== 'active' ? (h.state === 'pause' ? 'PAUSED' : 'DRAINED') : h.quiet ? 'quiet' : 'active';
    const busy = h.busy != null ? `cpu ${h.busy.toFixed(1)}/${h.cpus} busy (Argus ${h.argusCores})` : 'cpu ?';
    const rep = h.fresh || h.main ? '' : h.reportAge == null ? '  NOT REPORTING' : `  NOT REPORTING (${h.reportAge} s)`;
    const held = outsideSlots.length ? `, ${outsideSlots.length} held outside Argus` : '';
    const slow = (h.slow || []).length ? `  slow ${h.slow.join(', ')}${h.mirror ? ' (jobs in a repository work on a copy)' : ''}` : '';
    out.push(`  ${h.name.padEnd(10)} ${state.padEnd(7)} slots ${used}/${h.slots}${held}  ${busy}  load ${h.load ? h.load[0] : '?'}  mem ${h.fresh || !h.memKnown ? fmtMem(h.mem) : `${sizeText(h.memKnown.total)} as it reported ${age((s.now - h.memKnown.at) / 1000)} ago`}${h.memCap ? ` (cap ${sizeText(h.memCap)})` : ''}${slow}${h.mountsOk === false ? '  SHARES NOT MOUNTED' : ''}${rep}`);
    const outside = (h.top || []).filter(p => !p.job && p.cpu >= 0.5);
    for (const p of outside.slice(0, 3)) out.push(`      outside Argus: ${p.cpu.toFixed(1)} cpu  pid ${p.pid}  ${p.cmd.slice(0, 70)}  (${p.cwd})`);
  }
  if (s.resources.length) {
    out.push('resources:');
    for (const r of s.resources) {
      const parts = [];
      for (const id of r.holders) {
        const j = s.jobs.find(x => x.id === id);
        parts.push(`held by ${id}${j?.startedAt ? ` for ${age((now - j.startedAt) / 1000)}` : ''}${j?.expiresAt ? ` until ${utcTime(j.expiresAt)} UTC` : ''}`);
      }
      for (const u of r.outside) parts.push(`IN USE OUTSIDE ARGUS by pid ${u.pid} ${u.cmd.slice(0, 50)} (${u.cwd})`);
      const ans = r.answer ? (r.answer.up ? `  ${r.answer.browser}` : `  NOT ANSWERING: ${r.answer.why}`) : '';
      out.push(`  ${r.name.padEnd(14)} ${parts.length ? parts.join('; ') : 'free'}${r.runsOn ? `  (on ${r.runsOn})` : ''}${ans}`);
    }
  }
  const running = s.jobs.filter(j => j.state !== 'waiting');
  const waiting = s.jobs.filter(j => j.state === 'waiting');
  out.push(`running: ${running.length ? '' : 'none'}`);
  for (const j of running) {
    const where = `${j.host}${j.slotIndex != null ? ` slot ${j.slotIndex}` : ''}`;
    const t = j.startedAt || j.grantedAt;
    out.push(`  ${j.id.padEnd(6)} ${where.padEnd(16)} ${age((now - t) / 1000)}${j.typical ? ` of ~${age(j.typical)}${fromText(j)}` : ''}${j.stop ? ' STOPPED' : ''}${j.cancel ? ' CANCELLING' : ''}${j.cap ? `  mem ${j.used != null ? sizeText(j.used) : '?'} of ${sizeText(j.cap)}` : ''}  ${jobLine(j)}  ${j.dir || ''}`);
    if (j.suspect) out.push(`        suspect: ${j.suspect.text} (a warning only)`);
  }
  out.push(`waiting: ${waiting.length ? '' : 'none'}`);
  for (const j of waiting) {
    out.push(`  ${String(j.position).padStart(2)}. ${j.id.padEnd(6)} ${age((now - j.createdAt) / 1000)}${j.typical ? ` (usually ${age(j.typical)}${fromText(j)})` : ''}  ${jobLine(j)}  ${j.dir || ''}${j.movedTo ? `  (moved to ${j.movedTo})` : ''}`);
    if (j.reason) out.push(`        ${j.reason}`);
    if (j.waitWarn) out.push(`        long wait: ${j.waitWarn.text} (a warning only)`);
  }
  return out.join('\n');
}

export async function main(argv) {
  const [cmd, ...rest] = argv;
  const cfg = clientConfig();
  const api = new Api(cfg);
  const who = process.env.ARGUS_WHO || `${process.env.USER || 'someone'} (cli)`;
  const call = async f => { try { return await f(); } catch (e) { die(e.message, e.status ? 1 : 75); } };

  switch (cmd) {
    case 'run': {
      const o = runOptions(rest);
      if (!o.argv.length) die('run what? (argus run [OPTIONS] -- CMD ...)');
      process.exitCode = await run(o, cfg);
      process.exit(process.exitCode);
      break;
    }
    case 'hold': {
      if (!rest.length || rest[0].startsWith('-')) die('hold what? (argus hold RES [--for 30m])');
      const o = runOptions(rest.slice(1), { needs: [rest[0]] });
      if (o.argv.length) { o.slot = false; process.exit(await run(o, cfg)); }
      o.kind = 'hold';
      o.seconds ??= 1800;
      o.dir = undefined;
      process.exit(await run({ ...o, argv: null }, cfg));
      break;
    }
    case 'wait': {
      const o = { over: 2, idWait: Number(process.env.ARGUS_ID_WAIT_MS) || 60000 };
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i], val = () => { if (i + 1 >= rest.length) die(`${a} needs a value`); return rest[++i]; };
        if (a === '--id-file') o.idFile = val();
        else if (a === '--dir') o.dir = fs.realpathSync(val());
        else if (a === '--over') { o.over = Number(val()); if (!(o.over > 0)) die('--over takes a number above 0 (times its usual time)'); }
        else if (a === '--new') o.fresh = true;
        else if (a === '--timeout') o.timeout = parseDuration(val());
        else if (!a.startsWith('-') && !o.id) o.id = a;
        else die(`argus wait: no such option: ${a}`);
      }
      process.exit(await waitJob(api, o));
      break;
    }
    case 'release': {
      if (!rest[0]) die('release which? (argus release ID)');
      await call(() => api.post(`/api/jobs/${rest[0]}/release`, { by: who }));
      console.log(`argus: ${rest[0]} released`);
      break;
    }
    case 'status': case 'st': {
      const s = await call(() => api.get('/api/state'));
      console.log(rest.includes('--json') ? JSON.stringify(s, null, 1) : formatStatus(s));
      break;
    }
    case 'recent': {
      const s = await call(() => api.get('/api/state'));
      for (const j of s.recent.slice(0, Number(rest[0] || 20))) {
        const took = j.startedAt && j.endedAt ? age((j.endedAt - j.startedAt) / 1000) : '-';
        console.log(`${j.id.padEnd(6)} ${(j.oom === 'cap' ? 'MEM CAP' : j.oom ? 'HOST OOM' : j.state).padEnd(9)} ${String(j.rc ?? '').padStart(3)} ${took}  ${j.host || '-'}  ended ${j.endedAt ? utcTime(j.endedAt) + ' UTC' : '?'}${j.peakMem ? `  mem ${sizeText(j.peakMem)}` : ''}${cpusText(j)}  ${jobLine(j)}${j.note ? `\n         ${j.note}` : ''}`);
      }
      break;
    }
    case 'cancel': {
      if (!rest[0]) die('cancel which? (argus cancel ID)');
      const v = await call(() => api.post(`/api/jobs/${rest[0]}/cancel`, { by: who }));
      console.log(`argus: ${v.id} ${v.state === 'cancelled' ? 'cancelled' : 'is being stopped'}`);
      break;
    }
    case 'move': {
      const force = rest.includes('--force'), args = rest.filter(a => a !== '--force');
      if (args.length !== 2) die('argus move ID HOST [--force]');
      await call(() => api.post(`/api/jobs/${args[0]}/move`, { host: args[1], force, by: who }));
      console.log(`argus: ${args[0]} will run on ${args[1]}${force ? ` (pinned to it)` : ''}`);
      break;
    }
    case 'unpin': {
      if (rest.length !== 1) die('argus unpin ID');
      await call(() => api.post(`/api/jobs/${rest[0]}/unpin`, { by: who }));
      console.log(`argus: ${rest[0]} may run on any host that can take it`);
      break;
    }
    case 'drain': case 'pause': case 'resume': {
      if (!rest[0]) die(`argus ${cmd} HOST`);
      const state = { drain: 'drain', pause: 'pause', resume: 'active' }[cmd];
      await call(() => api.post(`/api/hosts/${rest[0]}/state`, { state, by: who }));
      console.log(`argus: ${rest[0]} ${{ drain: 'drained', pause: 'paused', resume: 'active' }[cmd]}`);
      break;
    }
    case 'login-link': {
      const r = await call(() => api.post('/api/login-links', {}));
      console.log(r.url);
      break;
    }
    case 'reload': {
      const d = await call(() => api.post('/api/reload', {}));
      const line = (what, x) => ['added', 'removed', 'changed'].filter(k => x[k].length).map(k => `${what} ${k}: ${x[k].join(', ')}`);
      const parts = [...line('hosts', d.hosts), ...line('resources', d.resources)];
      console.log(`settings reloaded${parts.length ? `\n  ${parts.join('\n  ')}` : ' (no change to hosts or resources)'}`);
      if (d.restartNeeded?.length) console.log(`a restart of argusd is needed for ${d.restartNeeded.join(' and ')}`);
      break;
    }
    case 'ping': {
      await call(() => api.get('/api/health', 5000));
      break;
    }
    case 'agent': await agent(cfg); break;
    case undefined: case 'help': case '-h': case '--help': console.log(HELP); break;
    default: die(`no such command: ${cmd} (argus help)`);
  }
}

main(process.argv.slice(2)).catch(e => die(e.stack || e.message, 1));

// how many processors a job kept busy on average, from its processor time
function cpusText(j) {
  const secs = j.startedAt && j.endedAt ? (j.endedAt - j.startedAt) / 1000 : 0;
  return j.cpuSec != null && secs >= 1 ? `  cpu ${(j.cpuSec / secs).toFixed(1)}` : '';
}
