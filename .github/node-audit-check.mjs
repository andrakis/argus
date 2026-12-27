#!/usr/bin/env node
// node-audit-check: known vulnerabilities in a Node repository's production
// dependencies, for a pre-push hook and for CI. Run it in the repository's top folder.
//
//   node-audit-check                  check the lockfile against package.json by a frozen
//                                     install into a temporary copy (the repository's own
//                                     node_modules is not touched; install scripts do not
//                                     run), then audit that copy
//   node-audit-check --in-place       audit the folder as it is (CI, after its own frozen install)
//   node-audit-check --level L        the least severity that fails: low, moderate, high
//                                     (the default) or critical
//   node-audit-check --install-hook [--force]
//                                     a pre-push hook in this repository that runs this check
//
// pnpm or npm, by the lockfile (pnpm-lock.yaml, package-lock.json). The audit is
// `pnpm audit --prod` / `npm audit --omit=dev`.
//
// Advisories judged harmless go in .audit-allow.json in the repository's top folder:
//   [ { "id": "GHSA-xxxx-xxxx-xxxx", "reason": "why it does not matter here", "expires": "2027-03-31" } ]
// An entry counts until the end of its expiry day (UTC); after that the advisory fails again.
//
// Exit: 0 nothing found (or only allowed advisories), 1 found (or an allowlist entry
// that is wrong), 2 the check could not be made (no lockfile, a lockfile that does
// not match package.json, the registry not answering). `git push --no-verify` skips the hook.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const NAME = 'node-audit-check';
const LEVELS = ['info', 'low', 'moderate', 'high', 'critical'];
const ALLOW = '.audit-allow.json';
const HOOK_MARK = `# installed by ${NAME} --install-hook`;

const say = s => process.stderr.write(`${NAME}: ${s}\n`);
const fail = (code, s) => { say(s); process.exit(code); };

const args = process.argv.slice(2);
const opt = { inPlace: false, level: 'high', installHook: false, force: false };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--in-place') opt.inPlace = true;
  else if (a === '--level') opt.level = args[++i];
  else if (a === '--install-hook') opt.installHook = true;
  else if (a === '--force') opt.force = true;
  else if (a === '-h' || a === '--help') { process.stdout.write(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\nimport ')[0].replace(/^#!.*\n/, '').replace(/^\/\/ ?/gm, '')); process.exit(0); }
  else fail(2, `unknown option ${a} (--help)`);
}
if (!LEVELS.includes(opt.level)) fail(2, `--level: one of ${LEVELS.slice(1).join(', ')}`);

const run = (cmd, argv, cwd, quiet = true) => spawnSync(cmd, argv, { cwd, encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', quiet ? 'pipe' : 'inherit'] });
const git = (...a) => { const r = run('git', a, process.cwd()); return r.status === 0 ? r.stdout.trim() : null; };
const top = git('rev-parse', '--show-toplevel') || process.cwd();

if (opt.installHook) installHook();

// ---- which tool ----
const tool = fs.existsSync(path.join(top, 'pnpm-lock.yaml')) ? 'pnpm' : fs.existsSync(path.join(top, 'package-lock.json')) ? 'npm' : null;
if (!tool) fail(2, `no pnpm-lock.yaml or package-lock.json in ${top}: nothing to check against`);
if (run(tool, ['--version'], top).status !== 0) fail(2, `${tool} is not installed here`);

const allow = readAllow();

// ---- a frozen install into a temporary copy ----
let tmp = null;
if (!opt.inPlace) {
  const base = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), NAME);
  fs.mkdirSync(base, { recursive: true });
  tmp = fs.mkdtempSync(path.join(base, 'tree-'));
  process.on('exit', () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });
  // what an install reads: every package.json the repository tracks, its lockfile and settings
  const tracked = (git('-C', top, 'ls-files') ?? '').split('\n').filter(Boolean);
  const files = new Set(['package.json', tool === 'pnpm' ? 'pnpm-lock.yaml' : 'package-lock.json', '.npmrc', 'pnpm-workspace.yaml',
    ...tracked.filter(f => path.basename(f) === 'package.json')]);
  for (const f of files) {
    const from = path.join(top, f);
    if (!fs.existsSync(from)) continue;
    fs.mkdirSync(path.dirname(path.join(tmp, f)), { recursive: true });
    fs.copyFileSync(from, path.join(tmp, f));
  }
  const r = tool === 'pnpm'
    ? run('pnpm', ['install', '--frozen-lockfile', '--ignore-scripts', '--reporter=append-only'], tmp)
    : run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], tmp);
  if (r.status !== 0) {
    fail(2, `the frozen install failed (${tool === 'pnpm' ? 'pnpm install --frozen-lockfile' : 'npm ci'}): is the lockfile up to date with package.json?\n${(r.stderr + r.stdout).trim().split('\n').slice(-12).join('\n')}`);
  }
}

// ---- the audit ----
const here = tmp || top;
const a = tool === 'pnpm'
  ? run('pnpm', ['audit', '--prod', `--audit-level=${opt.level}`, '--json'], here)
  : run('npm', ['audit', '--omit=dev', `--audit-level=${opt.level}`, '--json'], here);
let report;
try { report = JSON.parse(a.stdout); } catch {
  fail(2, `${tool} audit gave no report (the registry may not be answering):\n${(a.stderr + a.stdout).trim().split('\n').slice(-8).join('\n')}`);
}
if (report.error) fail(2, `${tool} audit: ${report.error.summary || report.error.message || JSON.stringify(report.error)}`);

const found = advisories(report).filter(x => LEVELS.indexOf(x.severity) >= LEVELS.indexOf(opt.level));
const today = new Date().toISOString().slice(0, 10);
const bad = [], allowed = [];
for (const x of found) {
  const e = allow.find(e => e.id.toUpperCase() === x.id.toUpperCase());
  if (e && e.expires >= today) allowed.push([x, e]);
  else bad.push([x, e]);
}
for (const e of allow) {
  if (!found.some(x => x.id.toUpperCase() === e.id.toUpperCase())) say(`${ALLOW}: ${e.id} is not reported any more; its entry can go`);
}
for (const [x, e] of allowed) say(`allowed until ${e.expires}: ${x.pkg} ${x.id} (${x.severity}): ${e.reason}`);

const where = opt.inPlace ? 'as installed here' : 'by a frozen install of the lockfile';
if (!bad.length) {
  console.log(`${NAME}: ${tool}, production dependencies ${where}: no known vulnerability of ${opt.level} or worse${allowed.length ? ` but the ${allowed.length} allowed` : ''}`);
  process.exit(0);
}
console.log(`${NAME}: ${tool}, production dependencies ${where}: ${bad.length} known ${bad.length === 1 ? 'vulnerability' : 'vulnerabilities'} of ${opt.level} or worse`);
for (const [x, e] of bad) {
  console.log(`  ${x.pkg}${x.versions.length ? ` ${x.versions.join(', ')}` : ''}  ${x.severity}  ${x.id}  ${x.title}`);
  console.log(`    fixed in: ${x.fixed || 'no fixed version yet'}${x.url ? `  ${x.url}` : ''}`);
  if (x.path) console.log(`    by way of: ${x.path}`);
  if (e) console.log(`    (allowed by ${ALLOW} until ${e.expires}: that has passed)`);
}
const until = new Date(Date.now() + 90 * 86400e3).toISOString().slice(0, 10);
console.log(`To allow one you judge harmless, add to ${ALLOW}: { "id": "${bad[0][0].id}", "reason": "...", "expires": "${until}" }`);
process.exit(1);

// ---- the parts ----

// what the report says, as one list: { id, pkg, severity, title, url, fixed, versions, path }
function advisories(r) {
  const out = new Map();
  const ghsa = (...s) => s.map(v => String(v || '').match(/GHSA(-[23456789cfghjmpqrvwx]{4}){3}/i)?.[0]).find(Boolean);
  // pnpm, and npm 6: { advisories: { id: { module_name, severity, github_advisory_id, ... } } }
  for (const v of Object.values(r.advisories || {})) {
    const id = ghsa(v.github_advisory_id, v.url) || `advisory ${v.id}`;
    const findings = v.findings || [];
    out.set(`${id} ${v.module_name}`, {
      id, pkg: v.module_name, severity: v.severity, title: v.title || '', url: v.url || '',
      fixed: v.patched_versions && v.patched_versions !== '<0.0.0' ? v.patched_versions : '',
      versions: [...new Set(findings.map(f => f.version).filter(Boolean))],
      path: findings[0]?.paths?.[0]?.replace(/>/g, ' > ') || '',
    });
  }
  // npm 7 and later: { vulnerabilities: { name: { severity, via: [advisory | name], fixAvailable } } }
  for (const [name, v] of Object.entries(r.vulnerabilities || {})) {
    for (const via of v.via || []) {
      if (typeof via !== 'object') continue;
      const id = ghsa(via.url) || `advisory ${via.source}`;
      const fix = v.fixAvailable;
      out.set(`${id} ${via.name || name}`, {
        id, pkg: via.name || name, severity: via.severity || v.severity, title: via.title || '', url: via.url || '',
        fixed: fix === true ? '`npm audit fix` has one' : fix && fix.name ? `${fix.name}@${fix.version}${fix.isSemVerMajor ? ' (a major update)' : ''}` : '',
        versions: via.range ? [`(vulnerable: ${via.range})`] : [], path: (v.nodes || [])[0] || '',
      });
    }
  }
  return [...out.values()].sort((a, b) => LEVELS.indexOf(b.severity) - LEVELS.indexOf(a.severity) || a.pkg.localeCompare(b.pkg));
}

function readAllow() {
  const f = path.join(top, ALLOW);
  if (!fs.existsSync(f)) return [];
  let list;
  try { list = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { fail(1, `${ALLOW}: not JSON: ${e.message}`); }
  if (!Array.isArray(list)) fail(1, `${ALLOW}: a list of { "id", "reason", "expires" }`);
  for (const [i, e] of list.entries()) {
    const at = `${ALLOW} entry ${i + 1}`;
    if (!e || typeof e.id !== 'string' || !e.id.trim()) fail(1, `${at}: no "id" (a GHSA id)`);
    if (typeof e.reason !== 'string' || !e.reason.trim()) fail(1, `${at} (${e.id}): no "reason"`);
    if (typeof e.expires !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(e.expires) || isNaN(Date.parse(e.expires))) fail(1, `${at} (${e.id}): "expires" is a date, YYYY-MM-DD`);
  }
  return list;
}

function installHook() {
  const hooks = git('-C', top, 'rev-parse', '--git-path', 'hooks');
  if (!hooks) fail(2, 'not in a git repository');
  const dirAbs = path.resolve(top, hooks);
  const file = path.join(dirAbs, 'pre-push');
  if (fs.existsSync(file) && !fs.readFileSync(file, 'utf8').includes(HOOK_MARK) && !opt.force) {
    fail(2, `${file} is there already and is not ours: add a line that runs ${NAME} to it, or --force to replace it`);
  }
  const self = process.env.NODE_AUDIT_CHECK || fs.realpathSync(process.argv[1]);
  fs.mkdirSync(dirAbs, { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh
${HOOK_MARK}
# Known vulnerabilities in production dependencies; \`git push --no-verify\` skips it.
cd "$(git rev-parse --show-toplevel)" || exit 2
exec "${self}"
`, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
  console.log(`${NAME}: ${file} runs ${self} before each push`);
  process.exit(0);
}
