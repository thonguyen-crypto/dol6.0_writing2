import test from 'node:test';
import assert from 'node:assert/strict';
import { createSecurity } from '../server/core/security.mjs';
import { maxConcurrentGrading } from '../server/core/openaiGrading.mjs';

const fakeRes = () => {
  const res = { statusCode: 200, headers: {}, listeners: {}, locals: {},
    status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; },
    setHeader(k, v) { this.headers[k] = v; }, once(ev, fn) { this.listeners[ev] = fn; } };
  return res;
};
const run = (mw, req, res = fakeRes()) => { let passed = false; mw(req, res, () => { passed = true; }); return { passed, res }; };

test('login limit counts each device address separately', () => {
  const sec = createSecurity({ env: {} });
  const req = (ip) => ({ originalUrl: '/api/students/login', ip, socket: { remoteAddress: '10.0.0.1' } });
  for (let i = 0; i < 500; i++) assert.equal(run(sec.loginLimit, req('1.1.1.1')).passed, true);
  assert.equal(run(sec.loginLimit, req('1.1.1.1')).res.statusCode, 429);
  // another device behind the same proxy is not blocked
  assert.equal(run(sec.loginLimit, req('2.2.2.2')).passed, true);
});

test('teacher login keeps a tighter limit', () => {
  const sec = createSecurity({ env: {} });
  const req = { originalUrl: '/api/auth/teacher', ip: '3.3.3.3', socket: {} };
  for (let i = 0; i < 30; i++) assert.equal(run(sec.loginLimit, req).passed, true);
  assert.equal(run(sec.loginLimit, req).res.statusCode, 429);
});

test('grading runs up to 12 at once by default, AI_MAX_CONCURRENT changes it', () => {
  assert.equal(maxConcurrentGrading({}), 12);
  assert.equal(maxConcurrentGrading({ AI_MAX_CONCURRENT: '20' }), 20);
  assert.equal(maxConcurrentGrading({ AI_MAX_CONCURRENT: 'abc' }), 12);
  const sec = createSecurity({ env: {} });
  const results = Array.from({ length: 13 }, (_, i) => run(sec.aiLimit, {}, Object.assign(fakeRes(), { locals: { session: { role: 'student', studentId: `s${i}` } } })));
  assert.equal(results.filter((r) => r.passed).length, 12);
  assert.equal(results[12].res.statusCode, 429);
  // a finished grading frees its place
  results[0].res.listeners.finish();
  assert.equal(run(sec.aiLimit, {}, Object.assign(fakeRes(), { locals: { session: { role: 'student', studentId: 'late' } } })).passed, true);
});

test('hourly cap for the whole app defaults to 2000', () => {
  const sec = createSecurity({ env: { AI_MAX_CONCURRENT: '100' } });
  let ok = 0;
  for (let i = 0; i < 2001; i++) {
    const r = run(sec.aiLimit, {}, Object.assign(fakeRes(), { locals: { session: { role: 'student', studentId: `h${i}` } } }));
    if (r.passed) { ok++; r.res.listeners.finish(); }
  }
  assert.equal(ok, 2000);
});
