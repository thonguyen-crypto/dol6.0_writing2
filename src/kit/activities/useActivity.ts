/* The one hook every activity uses to read and save attempts.
   - Student: saved on the server (attempt limit, pause and lock are enforced there too).
   - Teacher demo / "Xem như học sinh": kept in memory only. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { redoHandedIn } from '../../../server/core/live.mjs';
import { useClassroom } from '../ClassroomProvider';
import type { Attempt, AttemptLine, GradeItem, GradeResult, Submission } from '../types';

export interface AttemptInput {
  answer: Record<string, unknown>;
  lines: AttemptLine[];
  isCorrect: boolean;
  score: number | null;
  maxScore: number;
  scoreDisplay?: string;
  ai?: Attempt['ai'];
  models?: AttemptLine[];
}

export function useActivity(stepKey: string, partId = 'all') {
  const room = useClassroom();
  const step = room.lesson.steps.find((s) => s.key === stepKey);
  const viewing = room.demo && room.shown?.stepKey === stepKey ? room.shown : null;
  const sub = room.mySubmission(stepKey, partId);
  const attempts = sub?.attempts || [];
  const latest = attempts[attempts.length - 1];
  const max = step?.tracking?.maxAttempts || 2;
  const handedIn = room.redo && Boolean(room.student && redoHandedIn(room.student, stepKey));
  const locked = Boolean(viewing) || Boolean(sub?.locked) || attempts.length >= max || handedIn;
  const paused = room.control.paused && !room.demo;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = useCallback(async (input: AttemptInput) => {
    setBusy(true);
    setError('');
    // Keep what the student typed/picked on this step exactly as the inputs hold it, so the teacher can show it again on the slide.
    const drafts = Object.fromEntries([...liveDrafts].filter(([k]) => ofStep(k, stepKey)));
    const res = await room.submitAttempt(stepKey, partId, {
      ...input,
      answer: Object.keys(drafts).length ? { ...input.answer, drafts } : input.answer,
      scoreDisplay: input.scoreDisplay || (input.score == null ? 'Chờ GV chấm' : `${input.score}/${input.maxScore}${step?.tracking?.grading === 'ai' ? '' : ' đúng'}`),
    });
    setBusy(false);
    if (!res.ok) { setError(res.error); return null; }
    // Handed in from here: this browser's drafts already hold that work.
    if (!room.demo) {
      const before = handedInCount(room.submissions.filter((s) => s.studentId === room.student?.id && s.stepKey === stepKey));
      for (const k of Object.keys(drafts)) { try { localStorage.setItem(baseKey(draftStore.get(k) || ''), String(before + 1)); } catch { /* storage may be blocked */ } }
    }
    return res.submission.attempts[res.submission.attempts.length - 1];
  }, [room, stepKey, partId, step]);

  const grade = useCallback(async (rubricId: string, items: GradeItem[]): Promise<GradeResult | null> => {
    setBusy(true);
    setError('');
    try {
      return await room.grade(rubricId, items);
    } catch (e) {
      setError((e as Error).message);
      return null;
    } finally {
      setBusy(false);
    }
  }, [room]);

  return {
    step,
    submission: sub,
    attempts,
    latest,
    max,
    attemptsLeft: Math.max(0, max - attempts.length),
    locked,
    paused,
    demo: room.demo,
    /** Set while the teacher shows a student's work on this slide: read only. */
    viewing,
    busy,
    error,
    setError,
    submit,
    grade,
  };
}

/** A draft belongs to a step when its key starts with the step key, or is that step's screen state ('dc:<step>'). */
const ofStep = (k: string, stepKey: string) => k.startsWith(`${stepKey}:`) || k === `dc:${stepKey}`;

/** Current value of every draft on screen, by draft key: attached to a submission (see submit). */
const liveDrafts = new Map<string, unknown>();
/** Where this browser keeps each of them. */
const draftStore = new Map<string, string>();

/* How many attempts the student had handed in on the step when this browser last wrote a draft of it. Fewer than now:
   handed in since from another device, so the handed-in work is shown. More than now: the class was cleared, start empty. */
const baseKey = (draftKey: string) => `dol-draft-base:${draftKey.slice('dol-draft:'.length)}`;
const handedInCount = (subs: Submission[]) => subs.reduce((n, s) => n + s.attempts.length, 0);

/** Draft kept in this browser (survives reload). */
export function useDraft<T>(key: string, initial: T, fromAnswer?: (answer: Record<string, unknown>) => T): [T, (next: T | ((prev: T) => T)) => void, () => void] {
  const room = useClassroom();
  // Drafts belong to one class: the class code is part of the key, so a new class (or the teacher's preview in it) starts empty.
  const storageKey = `dol-draft:${room.lesson.id}:${room.classCode || '-'}:${room.demo ? 'demo' : room.student?.id || 'anon'}:${key}`;
  const mine = room.demo || !room.student ? [] : room.submissions.filter((s) => s.studentId === room.student?.id && ofStep(key, s.stepKey));
  const count = useRef(0);
  count.current = handedInCount(mine);
  const read = (): T => {
    let raw: string | null = null;
    let base: string | null = null;
    try { raw = localStorage.getItem(storageKey); base = localStorage.getItem(baseKey(storageKey)); } catch { /* storage may be blocked */ }
    if (!room.demo) {
      const handedIn = count.current && (base === null || Number(base) < count.current) ? lastInputs(mine, key, fromAnswer) : undefined;
      if (handedIn !== undefined) return handedIn as T;
      if (base !== null && Number(base) > count.current) return initial;
    }
    try { return raw ? (JSON.parse(raw) as T) : initial; } catch { return initial; }
  };
  const [value, setValue] = useState<T>(read);
  liveDrafts.set(key, value);
  draftStore.set(key, storageKey);
  const keyRef = useRef(storageKey);
  useEffect(() => {
    if (keyRef.current !== storageKey) { keyRef.current = storageKey; setValue(read()); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storageKey]);
  const set = useCallback((next: T | ((prev: T) => T)) => {
    setValue((prev) => {
      const v = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
      try { localStorage.setItem(storageKey, JSON.stringify(v)); localStorage.setItem(baseKey(storageKey), String(count.current)); } catch { /* storage may be blocked */ }
      return v;
    });
  }, [storageKey]);
  const clear = useCallback(() => {
    try { localStorage.removeItem(storageKey); } catch { /* ignore */ }
    setValue(initial);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storageKey]);
  // Teacher showing a student's work on this step: the inputs hold that student's last answer and cannot be changed.
  const shown = room.demo && room.shown && ofStep(key, room.shown.stepKey) ? room.shown : null;
  const shownValue = useMemo(() => {
    if (!shown) return null;
    const merged: Record<string, unknown> = {};
    for (const s of shown.subs) {
      const a = s.attempts[s.attempts.length - 1]?.answer || {};
      const d = a.drafts as Record<string, unknown> | undefined;
      if (d && key in d) return d[key] as T; // saved inputs (submissions from this version on)
      Object.assign(merged, a);
    }
    delete merged.crit;
    delete merged.drafts;
    if (fromAnswer) return fromAnswer(merged);
    // Older submissions: the answer usually uses the same ids as the inputs; anything else starts empty.
    return (initial !== null && typeof initial === 'object' && !Array.isArray(initial) ? merged : initial) as T;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown]);
  if (shown) return [shownValue as T, noop, noop];
  return [value, set, clear];
}

/** The inputs as they were when this step was last handed in; undefined when the submission does not hold them. */
function lastInputs(subs: Submission[], key: string, fromAnswer?: (answer: Record<string, unknown>) => unknown): unknown {
  const newest = [...subs].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  const answer = newest?.attempts[newest.attempts.length - 1]?.answer;
  const drafts = answer?.drafts as Record<string, unknown> | undefined;
  if (drafts && key in drafts) return drafts[key];
  return answer && fromAnswer ? fromAnswer(answer) : undefined;
}

const noop = () => undefined;
