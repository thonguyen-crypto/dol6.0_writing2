/* The live class of an LMS room: which exercises the teacher has started, and whether the class is over.
   control.live = { phase: 'live' | 'ended', startedAt, endedAt?, opened: stepKey[] } — absent until the teacher starts one.
   Turning slides never opens anything; only "Bắt đầu bài" does. Rooms joined by class code keep the "Khóa bước" rules. */
import { stepLockedForStudent } from './gate.mjs';

/** Work being graded when the teacher ends the class is still taken (the LMS accepts scores for 2 minutes after closing). */
export const END_GRACE_MS = 90_000;
/** Rooms made from an LMS class (classCodeForCourse in dolTicket.mjs). */
export const isLmsClass = (classCode) => String(classCode || '').startsWith('LMS-');

const REDO_SUFFIX = '-lam-lai';

export const vnDay = (at) => new Date(new Date(at).getTime() + 7 * 3600_000).toISOString().slice(0, 10);

/** The class is over: ended by the teacher, or left running on an earlier day. */
export const classOver = (live, now = new Date()) => Boolean(live) && (live.phase === 'ended' || vnDay(live.startedAt) !== vnDay(now));

export function startExercise(control, stepKey, now = new Date()) {
  const live = control.live;
  const at = now.toISOString();
  // The same day continues the same class, also after "Kết thúc lớp"; a new day starts afresh.
  const same = live && vnDay(live.startedAt) === vnDay(now);
  const opened = same ? live.opened : [];
  control.live = { phase: 'live', startedAt: same ? live.startedAt : at, opened: opened.includes(stepKey) ? opened : [...opened, stepKey] };
  control.paused = false;
}

export function endClass(control, now = new Date()) {
  if (control.live?.phase === 'live') control.live = { ...control.live, phase: 'ended', endedAt: now.toISOString() };
}

/** May this student save work on this step now? */
export function stepClosedForStudent({ control, classCode, redo, stepKeys, stepKey, now = new Date() }) {
  if (redo) return false;
  if (!isLmsClass(classCode)) return stepLockedForStudent(control, stepKeys, stepKey);
  const live = control.live;
  if (!live?.opened.includes(stepKey)) return true;
  if (live.phase === 'ended') return now.getTime() - new Date(live.endedAt).getTime() > END_GRACE_MS;
  return classOver(live, now);
}

/* ---- after class: one more attempt, kept apart from the work done in class ---- */
export const redoIdFor = (studentId) => studentId + REDO_SUFFIX;
/** Handed in: the whole attempt, or this exercise when superLMS has one exercise per step (`exercises` = the ones opened again). */
export const redoHandedIn = (student, stepKey) => (student.exercises ? Boolean(student.handedIn?.includes(stepKey)) : Boolean(student.submittedAt));
export const isRedoId = (studentId) => String(studentId).endsWith(REDO_SUFFIX);
