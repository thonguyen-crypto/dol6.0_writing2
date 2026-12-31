// SQLite classroom store: copies the old classroom.json once, keeps the old results, and holds up under a class handing in.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createClassroomStore, defaultControl } from '../server/core/classroomStore.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = () => mkdtempSync(path.join(tmpdir(), 'store-'));
const norm = (c) => String(c || '').trim().toUpperCase();

function oldData() {
  const students = [], submissions = [];
  for (const cls of ['abc-1', 'XYZ-2']) {
    for (let i = 0; i < 4; i++) {
      const id = `${cls}-s${i}`;
      students.push({ id, name: `Học sinh ${i}`, classCode: cls, stepKey: 'attempt', lastSeen: '2026-12-01T00:00:00.000Z' });
      for (const step of ['attempt', 'blank']) {
        submissions.push({ id: `${id}:${step}:main`, studentId: id, studentName: `Học sinh ${i}`, classCode: cls, stepKey: step, partId: 'main', attempts: [{ n: 1, answer: { a1: 'x' }, isCorrect: i % 2 === 0, scoreDisplay: '1/2' }], updatedAt: '2026-12-01T00:00:00.000Z' });
      }
    }
  }
  return {
    version: 1, students, submissions,
    controls: { 'ABC-1': { ...defaultControl('cover'), teacherStep: 'blank', gate: 3 } },
    tickets: { 'abc-1-s0': { id: 't0' } },
    teacherTickets: { 'ABC-1': { id: 'tt', env: 'prod' } },
  };
}

test('first start copies classroom.json in full, keeps the old results, and does not copy twice', async () => {
  const dir = tmp(); const file = path.join(dir, 'classroom.json');
  const data = oldData(); writeFileSync(file, JSON.stringify(data));
  const before = readFileSync(file, 'utf8');

  const store = createClassroomStore({ filePath: file, firstStep: 'cover' });
  assert.equal(store.migrated, data.students.length + data.submissions.length + 1 + 1 + 1);
  // same answers as the JSON store gave
  for (const code of ['abc-1', 'xyz-2']) {
    const got = await store.getClassroom(code);
    assert.deepEqual(got.students, data.students.filter((s) => norm(s.classCode) === norm(code)));
    assert.deepEqual(got.submissions, data.submissions.filter((s) => norm(s.classCode) === norm(code)));
    assert.deepEqual(got.control, data.controls[norm(code)] || defaultControl('cover'));
  }
  assert.deepEqual((await store.getStudentProgress('abc-1-s1')).submissions, data.submissions.filter((s) => s.studentId === 'abc-1-s1'));
  assert.deepEqual(await store.getStudent('XYZ-2-s3'), data.students.find((s) => s.id === 'XYZ-2-s3'));
  assert.deepEqual(await store.getTicket('abc-1-s0'), { id: 't0' });
  assert.deepEqual(await store.getTeacherTicket('abc-1'), { id: 'tt', env: 'prod' });
  assert.deepEqual((await store.read()).submissions, data.submissions);

  // work after the copy, then a restart: nothing copied again, nothing overwritten, nothing doubled
  await store.upsertStudent({ id: 'abc-1-s0', stepKey: 'blank' });
  await store.updateSubmission('abc-1-s0:blank:main', (s) => ({ ...s, attempts: [...s.attempts, { n: 2 }] }));
  store.close();
  const again = createClassroomStore({ filePath: file, firstStep: 'cover' });
  assert.equal(again.migrated, 0);
  const all = await again.read();
  assert.equal(all.students.length, data.students.length);
  assert.equal(all.submissions.length, data.submissions.length);
  assert.equal((await again.getStudent('abc-1-s0')).stepKey, 'blank');
  assert.equal((await again.getSubmission('abc-1-s0:blank:main')).attempts.length, 2);
  again.close();

  // the old file is kept as it was (backup)
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.ok(existsSync(path.join(dir, 'classroom.sqlite')));
});

test('a broken classroom.json stops the start instead of opening an empty class list', () => {
  const dir = tmp(); const file = path.join(dir, 'classroom.json');
  writeFileSync(file, '{"students": [');
  assert.throws(() => createClassroomStore({ filePath: file }));
  // nothing was marked as copied: fixing the file and starting again copies it
  writeFileSync(file, JSON.stringify(oldData()));
  const store = createClassroomStore({ filePath: file });
  assert.ok(store.migrated > 0);
  store.close();
});

test('no classroom.json: starts empty; same behaviour as before for writes and rejected changes', async () => {
  const dir = tmp(); const file = path.join(dir, 'classroom.json');
  const store = createClassroomStore({ filePath: file, firstStep: 'cover' });
  assert.equal(store.migrated, 0);
  assert.deepEqual(await store.getControl('new'), defaultControl('cover'));
  const c = await store.updateControl(' new ', (x) => { x.paused = true; });
  assert.equal(c.paused, true);
  assert.equal((await store.getControl('NEW')).paused, true);
  await store.upsertStudent({ id: 's1', classCode: 'new', name: 'A' });
  assert.equal(await store.updateSubmission('x', () => null), null);
  assert.equal(await store.getSubmission('x'), null);
  await assert.rejects(store.updateSubmission('x', () => { throw new Error('bad'); }));
  const saved = await store.updateSubmission('x', () => ({ id: 'x', studentId: 's1', classCode: 'new', attempts: [] }));
  assert.equal((await store.getClassroom('NEW')).submissions[0].id, saved.id);
  await store.removeClass('new');
  assert.equal((await store.getControl('new')).paused, false);
  store.close();
});

test('150 requests at once on 8 MB of class data, with node --max-old-space-size=256', () => {
  const r = spawnSync(process.execPath, ['--max-old-space-size=256', path.join(here, 'fixtures', 'storeLoad.mjs'), tmp()], { encoding: 'utf8', timeout: 120000 });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  const out = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.ok(out.fileMB >= 8, `data file ${out.fileMB} MB`);
  assert.equal(out.ok, 150);
  assert.ok(out.heapMB < 200, `heap ${out.heapMB} MB`);
});
