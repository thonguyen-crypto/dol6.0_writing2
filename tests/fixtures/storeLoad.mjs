// Run by classroomStore.test.mjs with --max-old-space-size=256: about 8 MB of class data in classroom.json,
// then 150 HTTP requests at once against the store (a class handing in while screens refresh).
// Prints one JSON line: { fileMB, ok, heapMB, ms }.
import { writeFileSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createClassroomStore } from '../../server/core/classroomStore.mjs';

const dir = process.argv[2];
const file = path.join(dir, 'classroom.json');
const essay = 'Economic activities have a negative effect on the environment because factories release smoke. '.repeat(10);

// 150 classes x 40 students x 1 submission of ~1.4 KB, plus the big class in use below
const students = [], submissions = [], controls = {};
for (let c = 0; c < 150; c++) {
  const code = `C${c}`;
  controls[code] = { teacherStep: 'attempt', build: 0, paused: false, gate: null, gateAuto: false, revealed: {}, invitation: null, updatedAt: new Date().toISOString() };
  for (let s = 0; s < 40; s++) {
    const id = `${code}-s${s}`;
    students.push({ id, name: `Học sinh ${s}`, classCode: code, stepKey: 'practice', lastSeen: new Date().toISOString() });
    submissions.push({ id: `${id}:practice:main`, studentId: id, studentName: `Học sinh ${s}`, classCode: code, stepKey: 'practice', partId: 'main', attempts: [{ n: 1, answer: { text: essay }, scoreDisplay: '3/5', ai: { feedback: essay.slice(0, 300) } }], updatedAt: new Date().toISOString() });
  }
}
writeFileSync(file, JSON.stringify({ version: 1, students, submissions, controls }));
const fileMB = statSync(file).size / 1048576;
students.length = 0; submissions.length = 0;

const store = createClassroomStore({ filePath: file, firstStep: 'cover' });
let peak = 0;
const sample = setInterval(() => { peak = Math.max(peak, process.memoryUsage().heapUsed); }, 5);

const body = (req) => new Promise((resolve) => { let t = ''; req.on('data', (d) => { t += d; }); req.on('end', () => resolve(t ? JSON.parse(t) : {})); });
const server = http.createServer(async (req, res) => {
  try {
    const [, kind, key] = req.url.split('/');
    let out;
    if (kind === 'classroom') out = await store.getClassroom(key);
    else if (kind === 'control') out = await store.getControl(key);
    else if (kind === 'heartbeat') out = await store.upsertStudent({ id: key, stepKey: 'practice', lastSeen: new Date().toISOString() });
    else if (kind === 'submit') {
      const incoming = await body(req);
      out = await store.updateSubmission(key, (existing) => ({ ...(existing || incoming), attempts: [...(existing?.attempts || []), { n: (existing?.attempts.length || 0) + 1, answer: incoming.answer }] }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(out));
  } catch (error) {
    res.writeHead(500).end(String(error));
  }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const t0 = Date.now();
const jobs = [];
for (let s = 0; s < 40; s++) {
  const id = `C7-s${s}`;
  jobs.push(fetch(`${base}/submit/${id}:practice:main`, { method: 'PUT', body: JSON.stringify({ id: `${id}:practice:main`, studentId: id, classCode: 'C7', stepKey: 'practice', partId: 'main', answer: { text: essay } }) }));
  jobs.push(fetch(`${base}/heartbeat/${id}`, { method: 'POST' }));
  jobs.push(fetch(`${base}/control/C7`));
}
for (let i = 0; i < 30; i++) jobs.push(fetch(`${base}/classroom/C${i % 3 === 0 ? 7 : i}`));
const done = await Promise.all(jobs.map((p) => p.then(async (r) => { await r.arrayBuffer(); return r.status; }).catch(() => 0)));
const ms = Date.now() - t0;
clearInterval(sample);
server.close();

const after = await store.getClassroom('C7');
const handedIn = after.submissions.filter((s) => s.attempts.length === 2).length;
store.close();
if (handedIn !== 40) throw new Error(`only ${handedIn} of 40 hand-ins were saved`);
console.log(JSON.stringify({ fileMB: Math.round(fileMB * 10) / 10, ok: done.filter((s) => s === 200).length, heapMB: Math.round(peak / 1048576), ms }));
