/* Session, class data and live control for one lesson app.
   Students: own submissions + live control (pause, reveal, invite, teacher step).
   Teachers: whole-class snapshot (students, submissions, control) kept fresh by SSE + polling.
   Teacher demo / "Xem như học sinh": activities run locally and nothing is saved. */
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { applyGatePatch } from '../../server/core/gate.mjs';
import { isLmsClass, redoHandedIn } from '../../server/core/live.mjs';
import { api, ApiError, subscribeClass, type SessionInfo, type TeacherInfo } from './api';
import { dolReady, getEnv, getTicketId, LMS_PREVIEW, SIBLING_TICKETS, staffLogout } from './dolGame';
import { OFFLINE, OFFLINE_AI_MSG, OFFLINE_CLASS } from './offline';
import { indexSubmissions, pageCodes, type SubIndex } from './tracking/tracking';
import { submissionIdFor, type Attempt, type ControlPatch, type ControlState, type GradeItem, type GradeResult, type LessonMeta, type Role, type Student, type Submission, type TeacherReview } from './types';

/** A student's work the teacher is showing on the slide itself (teacher view + share window only). */
export interface ShownWork { stepKey: string; studentId: string; name: string; hide: boolean; subs: Submission[] }

export type SubmitResult = { ok: true; submission: Submission } | { ok: false; error: string };

interface ClassroomValue {
  lesson: LessonMeta;
  codes: Record<string, string>;
  phase: 'loading' | 'login' | 'ready';
  role: Role;
  /** Teacher is looking at the student screen (nothing is saved). */
  viewAsStudent: boolean;
  setViewAsStudent: (on: boolean) => void;
  /** The screen in use: teacher chrome or student chrome. */
  view: Role;
  /** Activities do not save (teacher demo or preview). */
  demo: boolean;
  student: Student | null;
  /** Signed-in teacher from the DOL platform (null for the dev password login). */
  teacher: TeacherInfo | null;
  /** Why the LMS launch failed (shown on the login screen). */
  launchError: string;
  classCode: string;
  /** LMS class name when the room comes from the LMS, else the class code. */
  className: string;
  /** Room opened from the LMS: exercises open with "Bắt đầu bài", the class ends with "Kết thúc lớp". */
  lmsClass: boolean;
  /** Student doing the after-class attempt: everything open, nothing follows the teacher. */
  redo: boolean;
  /** superLMS has one exercise per step: the one this page was opened for ('' otherwise). */
  exercise: string;
  /** `exercise` was just opened from the LMS (not a reload): start there. */
  exerciseFresh: boolean;
  startExercise: (stepKey: string) => Promise<void>;
  endClass: () => Promise<void>;
  /** 'start' | 'end' while the request runs (ending waits for every student's result). */
  liveBusy: '' | 'start' | 'end';
  /** Something about the LMS the teacher must act on; stays until dismissed or solved. */
  liveNotice: { text: string; retry: () => void } | null;
  dismissLiveNotice: () => void;
  submitRedo: () => Promise<string | null>;
  classCodes: string[];
  selectClass: (code: string) => void;
  createClass: (code: string) => Promise<string | null>;
  deleteClass: (code: string) => Promise<void>;
  students: Student[];
  submissions: Submission[];
  index: SubIndex;
  control: ControlState;
  loginStudent: (name: string, classCode: string) => Promise<string | null>;
  loginTeacher: (password: string) => Promise<string | null>;
  logout: () => void;
  setControl: (patch: ControlPatch) => Promise<void>;
  reportPosition: (stepKey: string) => void;
  mySubmission: (stepKey: string, partId: string) => Submission | undefined;
  /** Teacher demo attempts (memory only); the share window copies them from the teacher window. */
  demoSubs: Submission[];
  /** Student work shown on the current activity slide instead of the teacher's own try. */
  shown: ShownWork | null;
  setShown: (w: ShownWork | null) => void;
  replaceDemoSubs: (subs: Submission[]) => void;
  submitAttempt: (stepKey: string, partId: string, attempt: Omit<Attempt, 'no' | 'at'>) => Promise<SubmitResult>;
  saveReview: (submissionId: string, review: Omit<TeacherReview, 'at'>) => Promise<string | null>;
  grade: (rubricId: string, items: GradeItem[]) => Promise<GradeResult>;
  toast: string;
  showToast: (text: string) => void;
}

const Ctx = createContext<ClassroomValue | null>(null);
export const useClassroom = () => {
  const value = useContext(Ctx);
  if (!value) throw new Error('useClassroom must be used inside <ClassroomProvider>');
  return value;
};

const emptyControl = (first: string): ControlState => ({ teacherStep: first, build: 0, paused: false, gate: null, gateAuto: false, revealed: {}, invitation: null, updatedAt: '' });
const LS_CLASS = 'dol-kit-teacher-class';
/** Opened from a link (LMS), not reloaded or reached with Back. */
const openedFromLink = () => (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined)?.type === 'navigate';

export const ClassroomProvider: React.FC<{ lesson: LessonMeta; children: React.ReactNode }> = ({ lesson, children }) => {
  const first = lesson.steps[0]?.key || '';
  const codes = useMemo(() => pageCodes(lesson), [lesson]);
  // Offline single-file build: straight into the teacher screen, everything stays local.
  const [phase, setPhase] = useState<'loading' | 'login' | 'ready'>(OFFLINE ? 'ready' : 'loading');
  const [role, setRole] = useState<Role>(OFFLINE ? 'teacher' : 'student');
  const [viewAsStudent, setViewAsStudent] = useState(false);
  const [student, setStudent] = useState<Student | null>(null);
  const [exercise, setExercise] = useState({ key: '', fresh: false });
  const [classCodes, setClassCodes] = useState<string[]>([]);
  const [classCode, setClassCode] = useState(OFFLINE ? OFFLINE_CLASS : '');
  const [students, setStudents] = useState<Student[]>([]);
  const [submissions, setSubmissions] = useState<Submission[]>([]);
  const [demoSubs, setDemoSubs] = useState<Submission[]>([]);
  const [shown, setShown] = useState<ShownWork | null>(null);
  const [control, setControlState] = useState<ControlState>(() => (OFFLINE ? { ...emptyControl(first), updatedAt: new Date().toISOString() } : emptyControl(first)));
  const [toast, setToast] = useState('');
  const toastTimer = useRef<number | undefined>(undefined);

  const showToast = useCallback((text: string) => {
    setToast(text);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(''), 2800);
  }, []);

  const [teacher, setTeacher] = useState<TeacherInfo | null>(null);
  const [launchError, setLaunchError] = useState('');
  const [lmsName, setLmsName] = useState<{ code: string; name: string } | null>(null);
  const [liveBusy, setLiveBusy] = useState<'' | 'start' | 'end'>('');
  const [liveNotice, setLiveNotice] = useState<{ text: string; retry: () => void } | null>(null);
  const launched = useRef(false);
  const relaunching = useRef(false);

  const applySession = useCallback((info: SessionInfo) => {
    if (info.role === null) {
      setPhase('login');
    } else if (info.role === 'teacher') {
      setRole('teacher');
      setTeacher(info.teacher || null);
      if (info.classCode) {
        setClassCode(info.classCode);
        if (info.className) setLmsName({ code: info.classCode, name: info.className });
      }
      setViewAsStudent(false);
      setPhase('ready');
    } else {
      setRole('student');
      setStudent(info.student);
      setClassCode(info.student.classCode);
      setSubmissions(info.submissions);
      setPhase('ready');
    }
  }, []);

  /** Sign in with the ticket the SDK holds (LMS link or staff Google login). False when there is none. */
  const launchWithTicket = useCallback(async () => {
    const ticketId = getTicketId();
    if (!ticketId) return false;
    try {
      const fresh = !launched.current && openedFromLink();
      launched.current = true;
      const info = await api.loginTicket(ticketId, getEnv(), fresh, SIBLING_TICKETS);
      setExercise({ key: info.exercise || '', fresh });
      applySession(info);
      setLaunchError('');
    } catch (e) {
      setLaunchError((e as Error).message);
      setPhase('login');
    }
    return true;
  }, [applySession]);

  const toLogin = useCallback(() => {
    setStudent(null);
    setSubmissions([]);
    // Launched from the LMS: the session ran out, sign in again with the same ticket.
    if (getTicketId() && !relaunching.current) {
      relaunching.current = true;
      setPhase('loading');
      void launchWithTicket().finally(() => { relaunching.current = false; });
      return;
    }
    setPhase('login');
  }, [launchWithTicket]);

  /* ---- start: DOL platform ticket first, else restore the cookie session ---- */
  useEffect(() => {
    if (OFFLINE) return;
    (async () => {
      await dolReady();
      if (await launchWithTicket()) return;
      api.session().then(applySession).catch(() => setPhase('login'));
    })();
  }, [applySession, launchWithTicket]);

  /* ---- teacher: class list ---- */
  useEffect(() => {
    if (OFFLINE || LMS_PREVIEW || phase !== 'ready' || role !== 'teacher') return;
    api.classCodes().then((list) => {
      setClassCodes(list);
      let saved = '';
      try { saved = localStorage.getItem(LS_CLASS) || ''; } catch { /* storage may be blocked */ }
      setClassCode((current) => (list.includes(current) ? current : list.includes(saved) ? saved : list[0] || ''));
    }).catch((e) => (e instanceof ApiError && e.status === 401 ? toLogin() : undefined));
  }, [phase, role, toLogin]);

  /* ---- live data ---- (not in the LMS's preview frame: it shows no class, and the session cookie is not sent inside another site's frame) */
  useEffect(() => {
    if (OFFLINE || LMS_PREVIEW || phase !== 'ready' || !classCode) return;
    let alive = true;
    const refreshControl = () => api.control(classCode).then((c) => alive && setControlState(c)).catch((e) => {
      if (e instanceof ApiError && e.status === 401) toLogin();
    });
    const refreshClass = () => api.classroom(classCode).then((d) => {
      if (!alive) return;
      setStudents(d.students);
      setSubmissions(d.submissions);
      setControlState(d.control);
    }).catch((e) => { if (e instanceof ApiError && e.status === 401) toLogin(); });
    const teacher = role === 'teacher';
    void (teacher ? refreshClass() : refreshControl());
    const unsubscribe = subscribeClass(classCode, (type) => {
      if (type === 'control') void refreshControl();
      else if (teacher) void refreshClass();
    });
    const timer = window.setInterval(() => void (teacher ? refreshClass() : refreshControl()), teacher ? 5000 : 4000);
    // Students: pick up teacher comments on their own work every 20 s.
    const own = teacher ? 0 : window.setInterval(() => api.session().then((info) => {
      if (alive && info.role === 'student') setSubmissions(info.submissions);
    }).catch(() => undefined), 20000);
    return () => { alive = false; unsubscribe(); window.clearInterval(timer); window.clearInterval(own); };
  }, [phase, role, classCode, toLogin]);

  const index = useMemo(() => indexSubmissions(submissions), [submissions]);
  useEffect(() => {
    if (!shown) return;
    const fresh = submissions.filter((x) => x.studentId === shown.studentId && x.stepKey === shown.stepKey);
    if (fresh.length && fresh.some((x) => x.updatedAt !== shown.subs.find((o) => o.id === x.id)?.updatedAt)) setShown({ ...shown, subs: fresh });
  }, [submissions, shown]);
  const demoIndex = useMemo(() => indexSubmissions(demoSubs), [demoSubs]);
  const demo = role === 'teacher';
  const view: Role = role === 'teacher' && !viewAsStudent ? 'teacher' : 'student';
  const redo = role === 'student' && Boolean(student?.redo);
  // The after-class attempt does not follow the class: nothing locked or paused, answers shown once handed in.
  const redoControl = useMemo<ControlState>(() => ({ ...emptyControl(''), revealed: student ? Object.fromEntries(lesson.steps.map((s) => [s.key, redoHandedIn(student, s.key)])) : {} }), [lesson, student]);
  const exerciseKey = exercise.key || (redo && student?.exercises?.[student.exercises.length - 1]) || '';

  const startExercise = async (stepKey: string) => {
    if (role !== 'teacher' || liveBusy) return;
    setLiveBusy('start');
    setLiveNotice(null);
    const retry = () => void startExercise(stepKey);
    try {
      const res = await api.startExercise(classCode, stepKey);
      setControlState(res.control);
      if (res.notice) setLiveNotice({ text: res.notice, retry });
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) toLogin();
      setLiveNotice({ text: (e as Error).message, retry });
    } finally { setLiveBusy(''); }
  };
  const endClass = async () => {
    if (role !== 'teacher' || liveBusy) return;
    setLiveBusy('end');
    setLiveNotice(null);
    const retry = () => void endClass();
    try {
      const { control: next, failed, closed } = await api.endClass(classCode);
      setControlState(next);
      const problems = [
        failed.length ? `Chưa gửi được điểm của ${failed.slice(0, 3).join(', ')}${failed.length > 3 ? ` và ${failed.length - 3} bạn khác` : ''}.` : '',
        closed ? '' : 'Chưa đóng được bài trên superLMS.',
      ].filter(Boolean);
      if (problems.length) setLiveNotice({ text: `Lớp đã kết thúc. ${problems.join(' ')}`, retry });
      else showToast('Đã kết thúc lớp, điểm đã gửi về LMS');
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) toLogin();
      setLiveNotice({ text: (e as Error).message, retry });
    } finally { setLiveBusy(''); }
  };

  const value: ClassroomValue = {
    lesson,
    codes,
    phase,
    role,
    viewAsStudent,
    setViewAsStudent: (on) => { setViewAsStudent(on); setDemoSubs([]); },
    view,
    demo,
    student,
    teacher,
    launchError,
    classCode,
    className: (role === 'student' ? student?.className : lmsName?.code === classCode ? lmsName.name : '') || classCode,
    lmsClass: isLmsClass(classCode),
    redo,
    exercise: exerciseKey,
    exerciseFresh: exercise.fresh,
    startExercise,
    endClass,
    liveBusy,
    liveNotice,
    dismissLiveNotice: () => setLiveNotice(null),
    submitRedo: async () => {
      try {
        setStudent((await api.submitRedo(exerciseKey)).student);
        return null;
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) toLogin();
        return (e as Error).message;
      }
    },
    classCodes,
    selectClass: (code) => {
      setClassCode(code);
      setLiveNotice(null);
      setStudents([]);
      setSubmissions([]);
      try { localStorage.setItem(LS_CLASS, code); } catch { /* ignore */ }
    },
    createClass: async (code) => {
      try {
        const list = await api.addClassCode(code.trim().toUpperCase());
        setClassCodes(list);
        setClassCode(code.trim().toUpperCase());
        return null;
      } catch (e) { return (e as Error).message; }
    },
    deleteClass: async (code) => {
      const list = await api.removeClassCode(code);
      setClassCodes(list);
      if (code === classCode) setClassCode(list[0] || '');
    },
    students,
    submissions,
    index,
    control: redo ? redoControl : control,
    loginStudent: async (name, code) => {
      try {
        const res = await api.loginStudent(name, code);
        setRole('student');
        setStudent(res.student);
        setClassCode(res.student.classCode);
        setSubmissions(res.submissions);
        setPhase('ready');
        return null;
      } catch (e) { return (e as Error).message; }
    },
    loginTeacher: async (password) => {
      try {
        await api.loginTeacher(password);
        setRole('teacher');
        setTeacher(null);
        setViewAsStudent(false);
        setPhase('ready');
        return null;
      } catch (e) { return (e as Error).message; }
    },
    logout: () => {
      if (OFFLINE) return;
      void api.logout(role).catch(() => undefined);
      if (role === 'teacher') staffLogout();
      setViewAsStudent(false);
      setDemoSubs([]);
      setClassCode('');
      setTeacher(null);
      setStudent(null);
      setSubmissions([]);
      setPhase('login');
    },
    setControl: async (patch) => {
      if (role !== 'teacher' || !classCode) return;
      // Optimistic: the teacher's own screen reacts at once.
      setControlState((c) => ({
        ...c,
        ...(patch.teacherStep !== undefined ? { teacherStep: patch.teacherStep } : {}),
        ...(patch.build !== undefined ? { build: patch.build } : {}),
        ...(patch.paused !== undefined ? { paused: patch.paused } : {}),
        ...(patch.gate !== undefined ? { gate: patch.gate } : {}),
        ...(patch.gateAuto !== undefined ? { gateAuto: patch.gateAuto } : {}),
        ...(patch.reveal ? { revealed: { ...c.revealed, [patch.reveal.stepKey]: patch.reveal.on } } : {}),
      }));
      if (OFFLINE) {
        // No server: apply what the server would (Khóa bước rules, invitation) on this screen only.
        setControlState((c) => {
          const next: ControlState = { ...c, updatedAt: new Date().toISOString() };
          if (patch.teacherStep !== undefined && patch.teacherStep !== c.teacherStep) next.stepAt = next.updatedAt;
          if (patch.invite) next.invitation = { id: `inv-${Date.now()}`, stepKey: patch.invite, at: next.updatedAt };
          applyGatePatch(next, patch, lesson.steps.map((s) => s.key));
          return next;
        });
        return;
      }
      try { setControlState(await api.setControl(classCode, patch)); } catch (e) { showToast((e as Error).message); }
    },
    reportPosition: (stepKey) => {
      if (role !== 'student' || !student) return;
      void api.position(student.id, stepKey).catch(() => undefined);
    },
    demoSubs,
    replaceDemoSubs: setDemoSubs,
    shown,
    setShown,
    mySubmission: (stepKey, partId) => {
      if (demo && shown?.stepKey === stepKey) return shown.subs.find((s) => s.partId === partId);
      if (demo) return demoIndex.get(`demo|${stepKey}|${partId}`);
      return student ? index.get(`${student.id}|${stepKey}|${partId}`) : undefined;
    },
    submitAttempt: async (stepKey, partId, attempt) => {
      const step = lesson.steps.find((s) => s.key === stepKey);
      const max = step?.tracking?.maxAttempts || 2;
      if (demo) {
        const id = `demo-${stepKey}-${partId}`;
        const existing = demoSubs.find((s) => s.id === id);
        if (existing && (existing.locked || existing.attempts.length >= max)) return { ok: false, error: 'Đã hết lượt (bản xem thử).' };
        const isCorrect = step?.tracking?.grading === 'ai' && attempt.ai && !attempt.ai.fallback ? attempt.ai.score >= (step.tracking.passScore || 4) : attempt.isCorrect;
        const next: Attempt = { ...attempt, isCorrect, no: (existing?.attempts.length || 0) + 1, at: new Date().toISOString() };
        const attempts = [...(existing?.attempts || []), next];
        const sub: Submission = { id, lessonId: lesson.id, classCode, studentId: 'demo', studentName: 'Xem thử', stepKey, partId, attempts, locked: isCorrect || attempts.length >= max, updatedAt: next.at };
        setDemoSubs((list) => [...list.filter((s) => s.id !== id), sub]);
        return { ok: true, submission: sub };
      }
      if (!student) return { ok: false, error: 'Bạn cần đăng nhập lại.' };
      if (control.paused && !redo) return { ok: false, error: 'Giáo viên đang tạm khóa nộp bài. Bài làm của bạn vẫn được giữ.' };
      try {
        const saved = await api.submit(submissionIdFor(student.id, stepKey, partId), stepKey, partId, attempt);
        setSubmissions((list) => [...list.filter((s) => s.id !== saved.id), saved]);
        return { ok: true, submission: saved };
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) toLogin();
        return { ok: false, error: (e as Error).message };
      }
    },
    saveReview: async (id, review) => {
      try {
        const saved = await api.review(id, review);
        setSubmissions((list) => list.map((s) => (s.id === saved.id ? saved : s)));
        return null;
      } catch (e) { return (e as Error).message; }
    },
    grade: (rubricId, items) => (OFFLINE ? Promise.reject(new Error(OFFLINE_AI_MSG)) : api.grade(rubricId, items)),
    toast,
    showToast,
  };

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
};
