// `argus wait` (lib/wait.mjs): what it makes of a job's view, and when it lets a
// standing warning be.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { judge, standing, WAIT_STATUS } from '../lib/wait.mjs';

const MIN = 60000;
const running = (x = {}) => ({ id: 'j7', state: 'running', host: 'builder', startedAt: 0, now: 10 * MIN, typical: 600, ...x });

test('an ended job: status 0, the job\'s own status in the line', () => {
  const v = judge({ id: 'j7', state: 'done', rc: 2, host: 'builder', startedAt: 0, endedAt: 14 * MIN });
  assert.equal(v.code, WAIT_STATUS.ended);
  assert.equal(v.line, 'j7 ended: done, status 2 after 0h14m on builder');
  assert.match(judge({ id: 'j7', state: 'cancelled', rc: 130, note: 'cancelled by me' }).line, /^j7 ended: cancelled, status 130 before it started \(cancelled by me\)$/);
  assert.equal(judge({ id: 'j7', state: 'lost' }).code, 0);
});

test('running as usual, or waiting: nothing to say', () => {
  assert.equal(judge(running()), null);
  assert.equal(judge({ id: 'j7', state: 'waiting', reason: 'slots full' }), null);
  assert.equal(judge(running({ typical: null, now: 600 * MIN })), null, 'no usual time: never overdue');
});

test('suspect: status 3, with the warning\'s text', () => {
  const v = judge(running({ suspect: { kind: 'looping', text: 'its output only repeats (no new line for 380 min)', since: 5 } }));
  assert.equal(v.code, WAIT_STATUS.suspect);
  assert.equal(v.line, 'j7 may be stuck on builder: its output only repeats (no new line for 380 min)');
});

test('overdue: status 4 past --over times its usual time (2 unless said), by the coordinator\'s clock', () => {
  assert.equal(judge(running({ now: 20 * MIN })), null, 'exactly twice: not yet');
  const v = judge(running({ now: 21 * MIN, typicalFrom: ['laptop'] }));
  assert.equal(v.code, WAIT_STATUS.overdue);
  assert.equal(v.line, 'j7 is overdue on builder: 0h21m so far, usually done in 0h10m (from laptop)');
  assert.equal(judge(running({ now: 16 * MIN }), { over: 1.5 }).code, WAIT_STATUS.overdue);
});

test('a long wait with a host idle: status 5', () => {
  const v = judge({ id: 'j7', state: 'waiting', waitWarn: { since: 3, text: 'waited 0h40m ... while vm is idle' } });
  assert.equal(v.code, WAIT_STATUS.longwait);
});

test('--new lets what stood when it began be, and wakes for the next', () => {
  const s = running({ now: 30 * MIN, suspect: { text: 'quiet', since: 100 } });
  const first = standing(s);
  assert.deepEqual(first, { suspect: 100, overdue: true, waitWarn: null });
  assert.equal(judge(s, { fresh: true }, first), null, 'the same warning, overdue already');
  assert.equal(judge({ ...s, suspect: { text: 'quiet', since: 200 } }, { fresh: true }, first).code, WAIT_STATUS.suspect, 'a new warning');
  assert.equal(judge({ ...s, state: 'done', rc: 0, endedAt: 31 * MIN }, { fresh: true }, first).code, WAIT_STATUS.ended, 'and the end');
  // overdue only once it turns so, when it was not at the start
  const early = running({ now: 5 * MIN });
  assert.equal(judge(running({ now: 25 * MIN }), { fresh: true }, standing(early)).code, WAIT_STATUS.overdue);
});
