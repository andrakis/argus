// The page's password: hashes, checks and the limit on wrong guesses.
import test from 'node:test';
import assert from 'node:assert/strict';
import { hashPassword, parsePasswordHash, checkPassword, LoginLimit } from '../server/app.mjs';

test('a hash checks its own password and no other', async () => {
  const h = await hashPassword('s3cret pass');
  assert.match(h, /^scrypt:32768:8:1:[\w-]{22}:[\w-]{43}$/);
  assert.ok(parsePasswordHash(h));
  assert.equal(await checkPassword('s3cret pass', { hash: h }), true);
  assert.equal(await checkPassword('s3cret pas', { hash: h }), false);
  assert.notEqual(h, await hashPassword('s3cret pass'), 'a new salt each time');
});

test('a plain password checks as itself; nothing set lets nobody in', async () => {
  assert.equal(await checkPassword('pw$with:odd chars', { plain: 'pw$with:odd chars' }), true);
  assert.equal(await checkPassword('pw', { plain: 'pw2' }), false);
  assert.equal(await checkPassword('', {}), false);
  assert.equal(await checkPassword('x', { hash: 'not a hash' }), false);
});

test('a hash that is not one is refused', () => {
  for (const h of ['', 'scrypt:3:8:1:aa:bb', 'scrypt:32768:8:1:a+b:c', 'bcrypt:12:x', 'scrypt:32768:0:1:aa:bb']) assert.equal(parsePasswordHash(h), null, h);
});

test('the limit: five per address, thirty from all, for the window', () => {
  let t = 0;
  const l = new LoginLimit({ now: () => t });
  for (let i = 0; i < 5; i++) { assert.equal(l.blocked('a'), false); l.failed('a'); }
  assert.equal(l.blocked('a'), true);
  assert.equal(l.blocked('b'), false);
  t += 15 * 60000 + 1;
  assert.equal(l.blocked('a'), false, 'the window passed');
  for (let i = 0; i < 30; i++) l.failed(`x${i}`);
  assert.equal(l.blocked('fresh'), true, 'everyone waits after thirty');
  l.succeeded('x1');
  assert.equal(l.blocked('fresh'), true, 'a success clears only its own address');
});
