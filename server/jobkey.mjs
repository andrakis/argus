// What a job is, for its history: its command, less what only says how it is run.
// A test run by hand (`make test-x`) and the same test run by a script that adds
// make's -s, -j or a list of -o files is one job, and its past runs count for both.
//
//   make, gmake:  drops -s/--silent/--quiet, -k/--keep-going, -w and the
//                 --(no-)print-directory pair, -O/--output-sync, -j/--jobs [N],
//                 -l/--load-average [N], -o/--old-file/--assume-old FILE
//   sh -c "...":  a leading `source .../nvm.sh [>/dev/null] [2>&1] &&` is dropped,
//                 and the rest, when it is plain words, is that command
//
// keyOf(argv) is the key as stores keep it: a JSON array, as text.

const SHELLS = new Set(['sh', 'bash', 'dash', 'zsh']);
const MAKES = new Set(['make', 'gmake']);
const base = s => String(s).split('/').pop();
const NUM = /^\d+(\.\d+)?$/;

// flags that take no value
const MAKE_DROP = new Set(['-s', '--silent', '--quiet', '-k', '--keep-going', '-w', '--print-directory', '--no-print-directory', '-O', '--output-sync']);
// flags whose value is the next word when it is not part of the flag
const MAKE_DROP_FILE = new Set(['-o', '--old-file', '--assume-old']);
// flags with an optional number
const MAKE_DROP_NUM = new Set(['-j', '--jobs', '-l', '--load-average', '--max-load']);

function makeKey(argv) {
  const out = [argv[0]];
  for (let i = 1; i < argv.length; i++) {
    const a = String(argv[i]);
    if (MAKE_DROP.has(a) || /^-[skw]+$/.test(a) || /^(-O|--output-sync=).+/.test(a)) continue;
    if (MAKE_DROP_FILE.has(a)) { i++; continue; }
    if (/^-o.+/.test(a) || /^--(old-file|assume-old)=/.test(a)) continue;
    if (MAKE_DROP_NUM.has(a)) { if (NUM.test(argv[i + 1] ?? '')) i++; continue; }
    if (/^-[jl]\d+(\.\d+)?$/.test(a) || /^--(jobs|load-average|max-load)=/.test(a)) continue;
    out.push(a);
  }
  return out;
}

const NVM = /^\s*(?:source|\.)\s+\S*nvm\.sh(?:\s+>\s*\/dev\/null)?(?:\s+2>&1)?\s*&&\s*/;
const PLAIN = /^[\w@%+=:,./-]+(?:\s+[\w@%+=:,./-]+)*$/;

export function jobKey(argv) {
  if (!Array.isArray(argv) || !argv.length) return argv;
  const cmd = base(argv[0]);
  if (SHELLS.has(cmd) && argv.length === 3 && /^-[a-z]*c$/.test(argv[1])) {
    let s = String(argv[2]);
    while (NVM.test(s)) s = s.replace(NVM, '');
    s = s.trim();
    if (PLAIN.test(s)) return jobKey(s.split(/\s+/));
    return s === argv[2] ? argv : [argv[0], argv[1], s];
  }
  if (MAKES.has(cmd)) return makeKey(argv);
  return argv;
}

export const keyOf = argv => (Array.isArray(argv) && argv.length ? JSON.stringify(jobKey(argv)) : null);

// a record's key: the one it was saved with, or worked out from its command
export const keyFor = r => r.key || (r.key = keyOf(r.argv));
