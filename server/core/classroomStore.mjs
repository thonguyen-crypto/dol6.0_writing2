// SQLite store for one lesson app (better-sqlite3, WAL): students, submissions, per-class live control state,
// and LMS tickets ({ id, env }, or { env, exercises: { step: id } } when each step is its own LMS exercise). Tickets never go to a browser.
// Same functions and same results as the old JSON-file store.
//
// - The database sits next to the old file: DATA_DIR/classroom.sqlite (filePath stays DATA_DIR/classroom.json).
// - Rows keep the item as JSON in `data`, plus the columns we look things up by (class code, student id).
//   Lists come back in the order items were first saved (rowid), like the JSON arrays did.
// - First start: classroom.json is copied in, in one transaction. A flag stops it from running again, and
//   INSERT OR IGNORE keeps a half-copied run from adding anything twice. classroom.json is left as it was (backup).
//   If the copy fails the store throws, so the server stops instead of running with an empty class list.
// - better-sqlite3 is synchronous: every change runs start to finish before the next request, so the old write
//   queue is not needed. Needs a single running instance (one process writing the database).
import Database from 'better-sqlite3';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { isRedoId } from './live.mjs';

const normalize = (code) => String(code || '').trim().toUpperCase();
const mapOf = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});
const parse = (row) => (row ? JSON.parse(row.data) : null);
const MIGRATED = 'migrated_from_json';

export const defaultControl = (firstStep = '') => ({
  teacherStep: firstStep,
  build: 0,
  paused: false,
  gate: null,
  gateAuto: false,
  revealed: {},
  invitation: null,
  updatedAt: new Date(0).toISOString(),
});

export const databasePath = (filePath) => path.join(path.dirname(filePath), 'classroom.sqlite');

function open(dbPath) {
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL'); // safe with WAL: a power cut can lose the last moment, never corrupt the file
  db.pragma('busy_timeout = 5000');
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS students (
      id TEXT PRIMARY KEY, class_code TEXT NOT NULL, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS students_class ON students (class_code);
    CREATE TABLE IF NOT EXISTS submissions (
      id TEXT PRIMARY KEY, class_code TEXT NOT NULL, student_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS submissions_class ON submissions (class_code);
    CREATE INDEX IF NOT EXISTS submissions_student ON submissions (student_id);
    CREATE TABLE IF NOT EXISTS controls (class_code TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS tickets (student_id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS teacher_tickets (class_code TEXT PRIMARY KEY, data TEXT NOT NULL);
  `);
  return db;
}

/** Copies classroom.json into the database once. Returns how many items were copied (0 when there was nothing to do). */
function migrate(db, filePath) {
  if (db.prepare('SELECT 1 FROM meta WHERE key = ?').get(MIGRATED)) return 0;
  let data = null;
  if (existsSync(filePath)) data = JSON.parse(readFileSync(filePath, 'utf8')); // a broken file throws: better than starting empty
  const run = db.transaction(() => {
    let n = 0;
    if (data) {
      const st = db.prepare('INSERT OR IGNORE INTO students (id, class_code, data) VALUES (?, ?, ?)');
      for (const s of Array.isArray(data.students) ? data.students : []) if (s?.id) n += st.run(s.id, normalize(s.classCode), JSON.stringify(s)).changes;
      const sub = db.prepare('INSERT OR IGNORE INTO submissions (id, class_code, student_id, data) VALUES (?, ?, ?, ?)');
      for (const s of Array.isArray(data.submissions) ? data.submissions : []) if (s?.id) n += sub.run(s.id, normalize(s.classCode), String(s.studentId || ''), JSON.stringify(s)).changes;
      const ctl = db.prepare('INSERT OR IGNORE INTO controls (class_code, data) VALUES (?, ?)');
      for (const [code, c] of Object.entries(mapOf(data.controls))) n += ctl.run(normalize(code), JSON.stringify(c)).changes;
      const tk = db.prepare('INSERT OR IGNORE INTO tickets (student_id, data) VALUES (?, ?)');
      for (const [id, t] of Object.entries(mapOf(data.tickets))) n += tk.run(id, JSON.stringify(t)).changes;
      const ttk = db.prepare('INSERT OR IGNORE INTO teacher_tickets (class_code, data) VALUES (?, ?)');
      for (const [code, t] of Object.entries(mapOf(data.teacherTickets))) n += ttk.run(normalize(code), JSON.stringify(t)).changes;
    }
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(MIGRATED, JSON.stringify({ at: new Date().toISOString(), file: data ? path.basename(filePath) : null, items: n }));
    return n;
  });
  return run();
}

export function createClassroomStore({ filePath, firstStep = '', dbPath = databasePath(filePath) }) {
  const db = open(dbPath);
  const migrated = migrate(db, filePath);

  const q = {
    student: db.prepare('SELECT data FROM students WHERE id = ?'),
    studentsOfClass: db.prepare('SELECT data FROM students WHERE class_code = ? ORDER BY rowid'),
    insertStudent: db.prepare('INSERT INTO students (id, class_code, data) VALUES (?, ?, ?)'),
    updateStudent: db.prepare('UPDATE students SET class_code = ?, data = ? WHERE id = ?'),
    submission: db.prepare('SELECT data FROM submissions WHERE id = ?'),
    submissionsOfClass: db.prepare('SELECT data FROM submissions WHERE class_code = ? ORDER BY rowid'),
    submissionsOfStudent: db.prepare('SELECT data FROM submissions WHERE student_id = ? ORDER BY rowid'),
    insertSubmission: db.prepare('INSERT INTO submissions (id, class_code, student_id, data) VALUES (?, ?, ?, ?)'),
    updateSubmission: db.prepare('UPDATE submissions SET class_code = ?, student_id = ?, data = ? WHERE id = ?'),
    control: db.prepare('SELECT data FROM controls WHERE class_code = ?'),
    saveControl: db.prepare('INSERT INTO controls (class_code, data) VALUES (?, ?) ON CONFLICT (class_code) DO UPDATE SET data = excluded.data'),
    removeControl: db.prepare('DELETE FROM controls WHERE class_code = ?'),
    removeTicketsOfClass: db.prepare('DELETE FROM tickets WHERE student_id IN (SELECT id FROM students WHERE class_code = ?)'),
    removeStudentsOfClass: db.prepare('DELETE FROM students WHERE class_code = ?'),
    removeSubmissionsOfClass: db.prepare('DELETE FROM submissions WHERE class_code = ?'),
    ticket: db.prepare('SELECT data FROM tickets WHERE student_id = ?'),
    saveTicket: db.prepare('INSERT INTO tickets (student_id, data) VALUES (?, ?) ON CONFLICT (student_id) DO UPDATE SET data = excluded.data'),
    teacherTicket: db.prepare('SELECT data FROM teacher_tickets WHERE class_code = ?'),
    saveTeacherTicket: db.prepare('INSERT INTO teacher_tickets (class_code, data) VALUES (?, ?) ON CONFLICT (class_code) DO UPDATE SET data = excluded.data'),
  };
  const all = (stmt, key) => stmt.all(key).map(parse);

  const upsertStudent = db.transaction((student) => {
    const existing = parse(q.student.get(student.id));
    const next = existing ? { ...existing, ...student } : student;
    if (existing) q.updateStudent.run(normalize(next.classCode), JSON.stringify(next), student.id);
    else q.insertStudent.run(student.id, normalize(next.classCode), JSON.stringify(next));
    return next;
  });

  const updateSubmission = db.transaction((id, change) => {
    const existing = parse(q.submission.get(id));
    const next = change(existing);
    if (!next) return null; // rejected change: nothing to store
    if (next === existing) return existing; // the change chose to keep it as it is
    const row = [normalize(next.classCode), String(next.studentId || ''), JSON.stringify(next)];
    if (existing) q.updateSubmission.run(...row, id);
    else q.insertSubmission.run(id, ...row);
    return next;
  });

  const updateControl = db.transaction((classCode, change) => {
    const code = normalize(classCode);
    const next = { ...(parse(q.control.get(code)) || defaultControl(firstStep)) };
    change(next);
    next.updatedAt = new Date().toISOString();
    q.saveControl.run(code, JSON.stringify(next));
    return next;
  });

  const addExerciseTickets = db.transaction((studentId, env, exercises) => {
    const known = parse(q.ticket.get(studentId));
    q.saveTicket.run(studentId, JSON.stringify({ env, exercises: { ...(known?.env === env ? known.exercises : {}), ...exercises } }));
  });

  const resetClass = db.transaction((code) => {
    q.removeTicketsOfClass.run(code);
    q.removeStudentsOfClass.run(code);
    q.removeSubmissionsOfClass.run(code);
    q.removeControl.run(code);
  });

  return {
    /** Everything, in the old file's shape (for checks and exports; the server does not use it). */
    async read() {
      const rows = (table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
      return {
        version: 1,
        students: rows('students').map(parse),
        submissions: rows('submissions').map(parse),
        controls: Object.fromEntries(rows('controls').map((r) => [r.class_code, JSON.parse(r.data)])),
      };
    },
    async getStudent(id) {
      return parse(q.student.get(id));
    },
    async upsertStudent(student) {
      return upsertStudent(student);
    },
    async getSubmission(id) {
      return parse(q.submission.get(id));
    },
    /** change(existing) returns the next submission or throws; runs inside one transaction. */
    async updateSubmission(id, change) {
      return updateSubmission(id, change);
    },
    /** The work done in class. The after-class attempt goes to the LMS, not to the teacher's class screens. */
    async getClassroom(classCode) {
      const code = normalize(classCode);
      return {
        students: all(q.studentsOfClass, code).filter((s) => !isRedoId(s.id)),
        submissions: all(q.submissionsOfClass, code).filter((s) => !isRedoId(s.studentId)),
        control: parse(q.control.get(code)) || defaultControl(firstStep),
      };
    },
    async getStudentProgress(studentId) {
      return {
        student: parse(q.student.get(studentId)),
        submissions: all(q.submissionsOfStudent, studentId),
      };
    },
    /** One row of one class: the class asks for it every few seconds, so it never touches submissions. */
    async getControl(classCode) {
      return parse(q.control.get(normalize(classCode))) || defaultControl(firstStep);
    },
    async updateControl(classCode, change) {
      return updateControl(classCode, change);
    },
    /** Everything the class did here, so a demo class can be taught again from the start. */
    async resetClass(classCode) {
      resetClass(normalize(classCode));
    },
    async removeClass(classCode) {
      q.removeControl.run(normalize(classCode));
      return true;
    },
    async setTicket(studentId, ticket) {
      q.saveTicket.run(studentId, JSON.stringify(ticket));
    },
    /** One ticket per exercise: the ones already known stay, the student may open the exercises one by one. */
    async addExerciseTickets(studentId, env, exercises) {
      addExerciseTickets(studentId, env, exercises);
    },
    async getTicket(studentId) {
      return parse(q.ticket.get(studentId));
    },
    async setTeacherTicket(classCode, ticket) {
      q.saveTeacherTicket.run(normalize(classCode), JSON.stringify(ticket));
    },
    async getTeacherTicket(classCode) {
      return parse(q.teacherTicket.get(normalize(classCode)));
    },
    /** How many items the first start copied from classroom.json (0 afterwards). */
    migrated,
    close() {
      db.close();
    },
  };
}
