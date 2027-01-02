/* DOL React Lesson Kit · server
   One lesson per deployment. Lesson-specific input: src/lessons/active-meta.ts (steps)
   and src/lessons/active-server.ts (AI rubrics). Everything else is shared core. */
import express from 'express';
import fs from 'fs';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { createClassCodeStore } from './server/core/classCodeStore.mjs';
import { createClassroomStore } from './server/core/classroomStore.mjs';
import { createClassroomEvents } from './server/core/classroomEvents.mjs';
import { createSecurity } from './server/core/security.mjs';
import { viteServerOptions } from './server/core/viteServerOptions.mjs';
import { applyAttempt, applyReview } from './server/core/submissions.mjs';
import { applyGatePatch } from './server/core/gate.mjs';
import { grade, validateGradeRequest } from './server/core/grading.mjs';
import { classCodeForCourse, exerciseOfLink, resolveTicket, siblingTicketIds, studentIdForTicket } from './server/core/dolTicket.mjs';
import { createDolLms, LmsError } from './server/core/dolLms.mjs';
import { classOver, endClass, isLmsClass, isRedoId, redoHandedIn, redoIdFor, startExercise, stepClosedForStudent, vnDay } from './server/core/live.mjs';
import { buildReport } from './server/core/lmsReport.mjs';
import lesson from './src/lessons/active-meta';
import rubrics from './src/lessons/active-server';
import type { ControlPatch, Student } from './src/kit/types';

const app = express();
// Behind Dokploy's proxy: take the visitor's address from the proxy's X-Forwarded-For (TRUST_PROXY hops, default 1).
// Set TRUST_PROXY=0 when the app is reached directly, without a proxy in front.
{
  const hops = Number(process.env.TRUST_PROXY ?? 1);
  app.set('trust proxy', Number.isInteger(hops) && hops > 0 ? hops : false);
}
const production = process.env.NODE_ENV === 'production' || path.basename(process.argv[1] || '') === 'server.cjs';
const dataDir = process.env.DATA_DIR || path.join(process.cwd(), '.data');
const PORT = Number(process.env.PORT) || 3000;
const security = createSecurity({ production, secretFilePath: path.join(dataDir, '.session-secret'), cookieName: `dol_${lesson.id.replace(/[^a-z0-9]/gi, '_')}` });
const classCodes = createClassCodeStore({
  filePath: path.join(dataDir, 'class-codes.json'),
  defaultCodes: (process.env.DEFAULT_CLASS_CODES || 'DOL-2026,DOL-2027,DOL-2028').split(','),
});
const firstStep = lesson.steps[0]?.key || '';
const store = createClassroomStore({ filePath: path.join(dataDir, 'classroom.json'), firstStep });
const events = createClassroomEvents();
const lms = createDolLms({ lmsBase: process.env.LMS_API_BASE, ticketBase: process.env.GAME_TICKET_API_BASE });
type Ticket = { id: string; env: 'int' | 'prod' };
const norm = (v: unknown) => String(v || '').trim().toUpperCase();
const stepExists = (key: unknown) => lesson.steps.some((s) => s.key === key);
const stepKeys = lesson.steps.map((s) => s.key);
const exerciseKeys = lesson.steps.filter((s) => s.tracking).map((s) => s.key);

app.disable('x-powered-by');
// Express 4 does not catch rejected async handlers: route them to the error handler instead of crashing.
for (const method of ['get', 'post', 'put', 'delete'] as const) {
  const original = (app as any)[method].bind(app);
  (app as any)[method] = (path: any, ...handlers: any[]) => {
    if (!handlers.length) return original(path);
    return original(path, ...handlers.map((h) => (typeof h === 'function' && h.length < 4
      ? (req: any, res: any, next: any) => { try { const r = h(req, res, next); if (r && typeof r.catch === 'function') r.catch(next); } catch (e) { next(e); } }
      : h)));
  };
}
app.use(express.json({ limit: '256kb' }));
app.use('/api', security.guard);
app.use(['/api/students/login', '/api/auth/teacher', '/api/auth/ticket', '/api/class-codes/validate'], security.loginLimit);
app.use(['/api/grade', '/api/evaluate'], security.aiLimit);

/** The signed-in student, or null. Teachers pass. */
async function canReadClass(res: express.Response, classCode: string) {
  const session = res.locals.session;
  if (session.role === 'teacher') return true;
  return session.role === 'student' && norm(session.classCode) === norm(classCode);
}

/* ---- auth ---------------------------------------------------------------- */
app.get('/api/health', (_req, res) => res.json({ status: 'ok', lesson: lesson.id, time: new Date().toISOString() }));
app.get('/api/lesson', (_req, res) => res.json({ id: lesson.id, title: lesson.title }));

/* Teachers sign in through the DOL platform (LMS ticket, or the SDK's staff Google login).
   The password login is only a local/dev fallback: it is off unless TEACHER_PASSWORD is set. */
const passwordLoginEnabled = () => Boolean(process.env.TEACHER_PASSWORD && process.env.TEACHER_PASSWORD.length >= 12);
app.get('/api/auth/config', (_req, res) => res.json({ passwordLogin: passwordLoginEnabled() }));

app.post('/api/auth/teacher', (req, res) => {
  if (!security.configured() || !passwordLoginEnabled()) {
    return res.status(503).json({ error: 'Giáo viên đăng nhập bằng tài khoản DOL (mở bài từ teacher.dolenglish.vn hoặc Đăng nhập với Google).' });
  }
  if (!security.teacherPasswordMatches(req.body?.password)) return res.status(401).json({ error: 'Mật khẩu giáo viên không đúng.' });
  security.issue(res, { role: 'teacher' });
  res.json({ ok: true });
});

/** After class a student gets one more attempt: all exercises, or `exercise` when superLMS has one exercise per step. It starts when they open the exercise again from the
    LMS (`fresh`: not a reload of the class tab), which the LMS allows only once the session time is over. */
async function redoAllowed(classCode: string, inClassId: string, { fresh, expired, exercise }: { fresh: boolean; expired: boolean; exercise: string | null }) {
  const { live } = await store.getControl(classCode);
  let over = classOver(live);
  if (!live) {
    // The teacher never started an exercise here. Over = the LMS says so (asked with the teacher's ticket), or the
    // student already waited here on an earlier day. When unsure, wait for the teacher.
    const ticket = await store.getTeacherTicket(classCode);
    const waitedSince = (await store.getStudent(inClassId))?.firstSeen;
    over = Boolean(waitedSince) && vnDay(waitedSince) !== vnDay(new Date());
    if (!over && ticket) over = await lms.classExercises(ticket).then((d: any) => d?.reason === 'ENDED', () => false);
  }
  if (!over) return false;
  const begun = await store.getStudent(redoIdFor(inClassId));
  return Boolean(begun && (exercise ? begun.exercises?.includes(exercise) : !begun.exercises)) || (fresh && !expired);
}

/** The student stays in this tab for every exercise of the class, so the link brings their tickets for the others too.
    Each is checked: same person, same class, an exercise of this lesson. */
async function siblingTickets(ve: unknown, own: Ticket, inClassId: string) {
  const found = await Promise.all(siblingTicketIds(ve, own.id).map(async (id) => {
    const who = await resolveTicket({ ticketId: id, env: own.env, base: process.env.GAME_TICKET_API_BASE, timeoutMs: 4000 });
    const mine = who?.role === 'student' && who.courseId && studentIdForTicket(who, classCodeForCourse(who.courseId)) === inClassId;
    const exercise = mine ? exerciseOfLink(who.link, exerciseKeys) : null;
    return exercise ? [[exercise, id]] : [];
  }));
  return Object.fromEntries(found.flat());
}

/** Launch from the DOL platform: the server verifies the ticket, then signs the user in. */
app.post('/api/auth/ticket', async (req, res) => {
  if (!security.configured()) return res.status(503).json({ error: 'Session service is not configured.' });
  const who = await resolveTicket({ ticketId: req.body?.ticketId, env: req.body?.env, base: process.env.GAME_TICKET_API_BASE });
  if (!who) return res.status(401).json({ error: 'Link vào bài không hợp lệ hoặc đã hết hạn. Mở lại bài từ hệ thống lớp học DOL.' });
  const classCode = who.courseId ? classCodeForCourse(who.courseId) : '';
  if (classCode) await classCodes.add(classCode);
  const ticket: Ticket = { id: String(req.body.ticketId).trim(), env: req.body?.env === 'int' ? 'int' : 'prod' };
  // Which exercise the ticket is for comes from the ticket, never from the address bar.
  const exercise = exerciseOfLink(who.link, exerciseKeys);
  if (who.role === 'teacher') {
    if (classCode) await store.setTeacherTicket(classCode, ticket);
    security.issue(res, { role: 'teacher', name: who.name, email: who.email, classCode, className: who.course, ticket });
    return res.json({ role: 'teacher', teacher: { name: who.name, email: who.email }, classCode, className: who.course, ...(exercise ? { exercise } : {}) });
  }
  const inClassId = studentIdForTicket(who, classCode);
  const redo = await redoAllowed(classCode, inClassId, { fresh: req.body?.fresh === true, expired: who.expired, exercise });
  const id = redo ? redoIdFor(inClassId) : inClassId;
  const existing = await store.getStudent(id);
  const student: Student = { ...existing, id, name: who.name, classCode, className: who.course, stepKey: existing?.stepKey || firstStep, firstSeen: existing?.firstSeen || new Date().toISOString(), lastSeen: new Date().toISOString(), ...(redo ? { redo: true, exercises: exercise ? [...new Set([...(existing?.exercises || []), exercise])] : undefined } : {}) };
  await store.upsertStudent(student);
  if (exercise === null) await store.setTicket(id, ticket);
  else if (exercise) await store.addExerciseTickets(id, ticket.env, { ...(redo ? {} : await siblingTickets(req.body?.ve, ticket, inClassId)), [exercise]: ticket.id });
  events.publish(classCode, 'classroom');
  security.issue(res, { role: 'student', studentId: id, classCode, viaTicket: true });
  const { submissions } = await store.getStudentProgress(id);
  res.json({ role: 'student', student, submissions, ...(exercise ? { exercise } : {}) });
});

app.get('/api/auth/session', async (req, res) => {
  const session = security.read(req);
  if (!session) return res.json({ role: null });
  if (session.role === 'teacher') return res.json({ role: 'teacher', teacher: session.name ? { name: session.name, email: session.email || '' } : null, classCode: session.classCode || '', className: session.className || '' });
  const { student, submissions } = await store.getStudentProgress(session.studentId);
  if (!student) return res.json({ role: null });
  res.json({ role: 'student', student, submissions });
});

app.post('/api/auth/logout', (req, res) => {
  security.logout(req, res);
  res.json({ ok: true });
});

/* ---- class codes (teacher) ---------------------------------------------- */
app.get('/api/class-codes', async (_req, res) => res.json({ classCodes: await classCodes.list() }));
app.post('/api/class-codes/validate', async (req, res) => res.json({ valid: await classCodes.has(req.body?.code) }));
app.post('/api/class-codes', async (req, res) => {
  const code = norm(req.body?.code);
  if (!/^[A-Z0-9-]{3,32}$/.test(code)) return res.status(400).json({ error: 'Mã lớp gồm 3–32 ký tự A–Z, 0–9 hoặc dấu gạch.' });
  res.status(201).json({ classCodes: await classCodes.add(code) });
});
app.delete('/api/class-codes/:code', async (req, res) => {
  await store.removeClass(req.params.code);
  res.json({ classCodes: await classCodes.remove(req.params.code) });
});

/* ---- students -------------------------------------------------------------- */
const studentIdFor = (name: string, classCode: string) =>
  'stu-' + `${classCode}-${name}`.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/gi, 'd').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

app.post('/api/students/login', async (req, res) => {
  if (!security.configured()) return res.status(503).json({ error: 'Session service is not configured.' });
  const name = String(req.body?.name || '').trim().replace(/\s+/g, ' ');
  const classCode = norm(req.body?.classCode);
  if (!name || name.length > 60) return res.status(400).json({ error: 'Nhập họ tên (tối đa 60 ký tự).' });
  if (!(await classCodes.has(classCode))) return res.status(400).json({ error: 'Mã lớp không đúng. Hỏi lại giáo viên nhé.' });
  const id = studentIdFor(name, classCode);
  const existing = await store.getStudent(id);
  const student: Student = { id, name, classCode, stepKey: existing?.stepKey || firstStep, lastSeen: new Date().toISOString() };
  await store.upsertStudent(student);
  events.publish(classCode, 'classroom');
  security.issue(res, { role: 'student', studentId: id, classCode });
  const { submissions } = await store.getStudentProgress(id);
  res.json({ student, submissions });
});

app.put('/api/students/:id/position', async (req, res) => {
  const session = res.locals.session;
  if (session.role !== 'student' || session.studentId !== req.params.id) return res.status(403).json({ error: 'Access denied.' });
  if (!stepExists(req.body?.stepKey)) return res.status(400).json({ error: 'Bước không tồn tại.' });
  const student = await store.getStudent(session.studentId);
  if (!student) return res.status(404).json({ error: 'Không tìm thấy học sinh.' });
  await store.upsertStudent({ ...student, stepKey: req.body.stepKey, lastSeen: new Date().toISOString() });
  events.publish(student.classCode, 'classroom');
  res.json({ ok: true });
});

/* ---- classroom snapshot, live control, events -------------------------- */
app.get('/api/classroom/:code', async (req, res) => {
  if (!(await classCodes.has(req.params.code))) return res.status(404).json({ error: 'Class not found' });
  res.json(await store.getClassroom(req.params.code));
});

app.get('/api/classroom/:code/control', async (req, res) => {
  if (!(await canReadClass(res, req.params.code))) return res.status(403).json({ error: 'Access denied.' });
  res.json(await store.getControl(req.params.code));
});

app.put('/api/classroom/:code/control', async (req, res) => {
  const code = norm(req.params.code);
  if (!(await classCodes.has(code))) return res.status(404).json({ error: 'Class not found' });
  const patch = (req.body || {}) as ControlPatch;
  if (patch.teacherStep !== undefined && !stepExists(patch.teacherStep)) return res.status(400).json({ error: 'Bước không tồn tại.' });
  if (patch.invite !== undefined && !stepExists(patch.invite)) return res.status(400).json({ error: 'Bước không tồn tại.' });
  if (patch.reveal !== undefined && !stepExists(patch.reveal?.stepKey)) return res.status(400).json({ error: 'Bước không tồn tại.' });
  if (patch.gate !== undefined) { const bad = applyGatePatch({}, { gate: patch.gate }, stepKeys); if (bad) return res.status(400).json({ error: bad }); }
  const control = await store.updateControl(code, (c: any) => {
    if (typeof patch.teacherStep === 'string' && patch.teacherStep !== c.teacherStep) { c.teacherStep = patch.teacherStep; c.stepAt = new Date().toISOString(); }
    if (Number.isInteger(patch.build) && (patch.build as number) >= 0 && (patch.build as number) < 50) c.build = patch.build;
    if (typeof patch.paused === 'boolean') c.paused = patch.paused;
    if (patch.reveal) c.revealed = { ...c.revealed, [patch.reveal.stepKey]: patch.reveal.on === true };
    if (typeof patch.invite === 'string') c.invitation = { id: `inv-${Date.now()}`, stepKey: patch.invite, at: new Date().toISOString() };
    applyGatePatch(c, patch, stepKeys);
  });
  events.publish(code, 'control');
  res.json(control);
});

/* ---- live class on the LMS ---------------------------------------------- */
const hostOf = (req: express.Request) => String(req.get('host') || '');
/** The teacher's ticket for this class (none after a Google login, or when another class is picked). */
const teacherTicketFor = (res: express.Response, code: string): Ticket | null => {
  const session = res.locals.session;
  return session.ticket && norm(session.classCode) === code ? session.ticket : null;
};

const reportQueue = new Map<string, Promise<unknown>>();
/** Send one student's class work to the LMS. One report at a time per student, always built from the latest answers.
    With one LMS exercise per step, each step goes to its own exercise (`stepKey`: only that one). */
function reportStudent(studentId: string, kind: 'save' | 'submit', stepKey?: string) {
  const run = (reportQueue.get(studentId) || Promise.resolve()).catch(() => undefined).then(async () => {
    const ticket = await store.getTicket(studentId);
    if (!ticket) return;
    const { student, submissions } = await store.getStudentProgress(studentId);
    const opened = (await store.getControl(student.classCode)).live?.opened || [];
    if (ticket.exercises) {
      const keys = opened.filter((key: string) => ticket.exercises[key] && (!stepKey || key === stepKey));
      const sent = await Promise.allSettled(keys.map(async (key: string) => {
        const report = buildReport({ lesson, submissions, opened, inClass: true, only: key });
        // Opened but not done: leave it as not done on the LMS.
        if (report.baiDaLam) await lms[kind]({ id: ticket.exercises[key], env: ticket.env }, report);
      }));
      const lost = sent.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (lost) throw lost.reason;
      return;
    }
    const report = buildReport({ lesson, submissions, opened, inClass: true });
    if (report.soBai) await lms[kind](ticket, report);
  });
  reportQueue.set(studentId, run);
  void run.catch(() => undefined).then(() => { if (reportQueue.get(studentId) === run) reportQueue.delete(studentId); });
  return run;
}

/** "Bắt đầu bài": open the exercise on superLMS first, then in the room. */
app.post('/api/classroom/:code/live/start', async (req, res) => {
  const code = norm(req.params.code);
  const stepKey = req.body?.stepKey;
  if (!isLmsClass(code) || !(await classCodes.has(code))) return res.status(404).json({ error: 'Class not found' });
  if (!lesson.steps.some((s) => s.key === stepKey && s.tracking)) return res.status(400).json({ error: 'Bước này không có bài tập.' });
  const ticket = teacherTicketFor(res, code);
  let notice = '';
  if (!ticket) notice = 'Học viên chưa thấy nút Làm bài trên superLMS: hãy mở slide này từ LMS.';
  else {
    try { await lms.openExercise(ticket, hostOf(req), stepKey, exerciseKeys); } catch (e) {
      const { code: reason, message } = e as LmsError;
      // The LMS says this teacher / this moment may not open it: do not start the class either.
      if (['NOT_YET', 'ENDED', 'NOT_SESSION_TEACHER'].includes(reason)) return res.status(409).json({ error: message });
      notice = `Bài đã mở trong lớp nhưng superLMS chưa mở theo. ${message}`;
    }
  }
  const control = await store.updateControl(code, (c: any) => startExercise(c, stepKey));
  events.publish(code, 'control');
  res.json({ control, notice });
});

/** Clears a "[Demo]" class of the LMS test environment so it can be taught again from the start. No real class can be cleared. */
app.post('/api/classroom/:code/live/reset', async (req, res) => {
  const code = norm(req.params.code);
  const isDemo = teacherTicketFor(res, code)?.env === 'int' && String(res.locals.session.className || '').startsWith('[Demo]');
  if (!isDemo) return res.status(403).json({ error: 'Chỉ xoá được lớp [Demo] trên môi trường thử.' });
  await store.resetClass(code);
  events.publish(code, 'control');
  events.publish(code, 'classroom');
  res.json({ ok: true });
});

/** "Kết thúc lớp": close the room, send every student's result, then close the exercise on superLMS. Safe to call again. */
app.post('/api/classroom/:code/live/end', async (req, res) => {
  const code = norm(req.params.code);
  if (!isLmsClass(code) || !(await classCodes.has(code))) return res.status(404).json({ error: 'Class not found' });
  const control = await store.updateControl(code, (c: any) => endClass(c));
  if (!control.live) return res.status(409).json({ error: 'Lớp chưa bắt đầu bài nào.' });
  events.publish(code, 'control');
  const { students } = await store.getClassroom(code);
  const sent = await Promise.allSettled(students.map((s: Student) => reportStudent(s.id, 'submit')));
  const failed = students.filter((_: Student, i: number) => sent[i].status === 'rejected').map((s: Student) => s.name);
  const ticket = teacherTicketFor(res, code);
  let closed = false;
  // Started again while the results were going out: the exercise is in use, leave it open.
  if (ticket && (await store.getControl(code)).live?.phase === 'ended') {
    closed = await lms.closeExercise(ticket, hostOf(req)).then(() => true, () => false);
  }
  res.json({ control, failed, closed });
});

/** After-class attempt: the student hands it in once. */
app.post('/api/redo/submit', async (req, res) => {
  const session = res.locals.session;
  if (session.role !== 'student' || !isRedoId(session.studentId)) return res.status(403).json({ error: 'Access denied.' });
  const { student, submissions } = await store.getStudentProgress(session.studentId);
  const only = student?.exercises ? String(req.body?.stepKey || '') : undefined;
  if (only !== undefined && !student.exercises.includes(only)) return res.status(400).json({ error: 'Mở bài này từ superLMS để làm lại nhé.' });
  const saved = await store.getTicket(session.studentId);
  const ticketId = only === undefined ? saved?.id : saved?.exercises?.[only];
  if (!student || !ticketId) return res.status(401).json({ error: 'Phiên đăng nhập đã hết hạn.' });
  const ticket: Ticket = { id: ticketId, env: saved.env };
  if (redoHandedIn(student, only)) return res.json({ student });
  if (!submissions.some((s: any) => only === undefined || s.stepKey === only)) return res.status(400).json({ error: 'Em chưa làm bài nào.' });
  try {
    await lms.submit(ticket, buildReport({ lesson, submissions, opened: stepKeys, inClass: false, only }));
  } catch (e) {
    const refused = (e as LmsError).code === 'deadline_passed';
    return res.status(refused ? 409 : 502).json({ error: refused ? 'LMS báo em đã hết lượt nộp bài này.' : 'Chưa gửi được bài về LMS. Bài vẫn được giữ, em thử lại nhé.' });
  }
  // Read again: another exercise may have been handed in meanwhile.
  const latest = (await store.getStudent(student.id)) || student;
  res.json({ student: await store.upsertStudent({ ...latest, ...(only === undefined ? { submittedAt: new Date().toISOString() } : { handedIn: [...(latest.handedIn || []), only] }) }) });
});

app.get('/api/classroom/:code/events', async (req, res) => {
  if (!(await classCodes.has(req.params.code))) return res.status(404).json({ error: 'Class not found' });
  if (!(await canReadClass(res, req.params.code))) return res.status(403).json({ error: 'Access denied.' });
  const teacher = res.locals.session.role === 'teacher';
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, no-transform');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  res.write(': connected\n\n');
  const unsubscribe = events.subscribe(req.params.code, (type: string) => {
    // Students only hear about control changes; class data stays teacher-only.
    if (teacher || type === 'control') res.write(`event: ${type}\ndata: {}\n\n`);
  });
  const heartbeat = setInterval(() => res.write(': keep-alive\n\n'), 25000);
  const timeout = setTimeout(() => res.end(), Math.max(0, res.locals.session.expiresAt - Date.now()));
  res.on('close', () => { clearInterval(heartbeat); clearTimeout(timeout); unsubscribe(); });
});

/* ---- submissions ---------------------------------------------------------- */
app.put('/api/submissions/:id', async (req, res) => {
  const session = res.locals.session;
  if (session.role !== 'student') return res.status(403).json({ error: 'Chỉ học sinh mới nộp bài.' });
  const student = await store.getStudent(session.studentId);
  if (!student) return res.status(401).json({ error: 'Phiên đăng nhập đã hết hạn.' });
  const control = await store.getControl(student.classCode);
  const redo = isRedoId(student.id);
  if (redo && redoHandedIn(student, req.body?.stepKey)) return res.status(409).json({ error: 'Em đã nộp bài làm lại.' });
  if (redo && student.exercises && !student.exercises.includes(req.body?.stepKey)) return res.status(403).json({ error: 'Mở bài này từ superLMS để làm lại nhé.' });
  // No saving or submitting on exercises the teacher has not opened yet.
  if (stepClosedForStudent({ control, classCode: student.classCode, redo, stepKeys, stepKey: req.body?.stepKey })) return res.status(403).json({ error: 'Bước này chưa mở. Thầy cô sẽ mở khi cả lớp sẵn sàng.' });
  let failure: { status: number; error: string } | null = null;
  const saved = await store.updateSubmission(req.params.id, (existing: any) => {
    const result: any = applyAttempt({ existing, incoming: { ...req.body, id: req.params.id }, lesson, student, paused: control.paused && !redo });
    if (result.error) { failure = result; return existing; }
    return result.submission;
  }).catch(() => null);
  if (failure) return res.status((failure as any).status).json({ error: (failure as any).error });
  if (!saved) return res.status(400).json({ error: 'Không lưu được bài nộp.' });
  if (!redo) {
    events.publish(student.classCode, 'classroom');
    // Graded just after the teacher ended the class: replace the result already handed in.
    if (control.live) void reportStudent(student.id, control.live.phase === 'ended' ? 'submit' : 'save', req.body?.stepKey).catch((e) => console.warn('LMS report failed:', e?.message));
  }
  res.json(saved);
});

app.put('/api/submissions/:id/review', async (req, res) => {
  const existing = await store.getSubmission(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Không tìm thấy bài nộp.' });
  const saved = await store.updateSubmission(req.params.id, (current: any) => applyReview(current, req.body));
  events.publish(existing.classCode, 'classroom');
  const { live } = await store.getControl(existing.classCode);
  if (live && !isRedoId(existing.studentId)) void reportStudent(existing.studentId, live.phase === 'ended' ? 'submit' : 'save', existing.stepKey).catch((e) => console.warn('LMS report failed:', e?.message));
  res.json(saved);
});

/* ---- AI grading ------------------------------------------------------------ */
app.post('/api/grade', async (req, res) => {
  const request = validateGradeRequest(req.body, rubrics);
  if (!request) return res.status(400).json({ error: 'Yêu cầu chấm không hợp lệ.' });
  try {
    res.json(await grade(request.rubric, request.items));
  } catch {
    res.status(503).json({ error: 'AI chưa chấm được lúc này. Bài làm vẫn được giữ: thử lại, hoặc gửi để giáo viên chấm.' });
  }
});

/* ---- teacher notes --------------------------------------------------------- */
app.get('/api/lesson-notes', (_req, res) => {
  res.json(Object.fromEntries(lesson.steps.map((s) => [s.key, s.notes || []])));
});

/* ---- offline copy (teacher) -------------------------------------------- */
// ⚙ Cài đặt → "Tải bản offline (HTML)": the single-file build from `vite build --mode offline`.
app.get('/api/offline-html', (_req, res) => {
  const file = path.join(process.cwd(), 'dist', 'offline', 'index.html');
  if (!fs.existsSync(file)) return res.status(404).json({ error: 'Chưa có bản offline trên máy chủ. Chạy pnpm build để tạo.' });
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="DOL-${lesson.id}-offline.html"`);
  res.sendFile(file);
});

app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));
app.use((error: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (!error?.type && !(error instanceof SyntaxError)) console.warn('Request failed:', error?.message || error);
  const status = error?.type === 'entity.too.large' ? 413 : error?.type || error instanceof SyntaxError ? 400 : 500;
  if (res.headersSent) return;
  res.status(status).json({ error: status === 413 ? 'Request is too large.' : status === 500 ? 'Máy chủ gặp lỗi. Thử lại sau.' : 'Invalid request.' });
});

async function start() {
  if (!production) {
    const vite = await createViteServer(viteServerOptions as any);
    app.use(vite.middlewares);
  } else {
    const dist = path.join(process.cwd(), 'dist');
    app.use((req, res, next) => (/\.(?:cjs|mjs|map|ts|tsx|env)$|\/\.|\/server(?:\/|\.)|\/@fs\//i.test(req.path) ? res.sendStatus(404) : next()));
    app.use('/assets', express.static(path.join(dist, 'assets'), { dotfiles: 'deny' }));
    app.get(/\.(png|jpg|jpeg|svg|webp|gif|ico|woff|woff2|mp3)$/i, express.static(dist, { dotfiles: 'deny' }));
    app.get('*', (_req, res) => res.sendFile(path.join(dist, 'index.html')));
  }
  app.listen(PORT, '0.0.0.0', () => console.log(`${lesson.title} · http://localhost:${PORT}`));
}

start();
