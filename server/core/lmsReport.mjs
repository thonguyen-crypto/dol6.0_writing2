/* What the LMS keeps of one student ("Tổng quan lớp" and the class progress table):
   dat / tong      right answers / marked answers over the exercises the student did
   baiDaLam / soBai exercises done / exercises the teacher opened
   bai             every exercise with the student's answers, line by line; a wrong AI-marked line carries what is wrong
                   (nhanXet) and the corrected sentence (goiY); loiGV is the teacher's comment on the exercise */
import { CRITERIA, LABEL } from './grading.mjs';

const LINE_MAX = 300;
const ANSWER_MAX = 2000; // a whole paragraph is one answer
const COMMENT_MAX = 2000; // same limit as applyReview
const plain = (text, max = LINE_MAX) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/** The criteria the AI did not pass, with the faulty words and their correction. */
function lineNotes(criteria) {
  return CRITERIA.filter((k) => criteria?.[k]?.ok === false).map((k) => ({
    ten: LABEL[k],
    ghiChu: plain(criteria[k].note),
    ...(criteria[k].wrong && criteria[k].fix ? { sai: plain(criteria[k].wrong), sua: plain(criteria[k].fix) } : {}),
  }));
}

/** Paragraphs graded as a whole: the AI's comments on ideas, grammar and vocabulary. */
const wholeNotes = (line, ai) => (!ai || ai.fallback ? [] : [[LABEL.meaning, line.feedback || ai.ideas], [LABEL.grammar, ai.grammar], [LABEL.vocabulary, ai.vocabulary]])
  .map(([ten, text]) => ({ ten, ghiChu: plain(text, 600) })).filter((note) => note.ghiChu);

function reportLine(line, { models = [], answer, ai }) {
  const key = models.find((m) => m.id === line.id)?.value;
  const crit = answer?.crit?.[line.id];
  const notes = line.correct !== false ? [] : crit ? lineNotes(crit) : wholeNotes(line, ai);
  const blank = !plain(line.value) || plain(line.value) === '—';
  return {
    nhan: plain(line.label),
    traLoi: blank ? '' : plain(line.value, ANSWER_MAX),
    ...(key ? { dapAn: plain(key, ANSWER_MAX) } : {}),
    // No verdict (First attempt, or the AI could not grade): the line is shown without a mark.
    ...(typeof line.correct === 'boolean' ? { kq: line.correct ? 'correct' : blank ? 'blank' : 'wrong' } : {}),
    ...(notes.length ? { nhanXet: notes } : {}),
    ...(line.correct === false && plain(line.suggestion) ? { goiY: plain(line.suggestion, ANSWER_MAX) } : {}),
  };
}

/**
 * @param {{ lesson: import('../../src/kit/types').LessonMeta, submissions: import('../../src/kit/types').Submission[], opened: string[], inClass: boolean, only?: string }} input
 * `only`: the one exercise (step) this report is about, when superLMS has one exercise per step.
 * `inClass`: later reports of the same class replace the earlier one instead of counting as another attempt.
 */
export function buildReport({ lesson, submissions, opened, inClass, only }) {
  const bai = lesson.steps.filter((s) => s.tracking && (!only || s.key === only)).map((step) => {
    const isOpen = opened.includes(step.key);
    const work = !isOpen ? [] : step.tracking.parts.flatMap((part) => submissions.find((s) => s.stepKey === step.key && s.partId === part.id) || []);
    const cau = work.flatMap(({ attempts = [] }) => {
      const last = attempts[attempts.length - 1];
      return last ? last.lines.map((line) => reportLine(line, last)) : [];
    });
    // Never the private note: that one is the teacher's own.
    const loiGV = work.map((s) => s.review?.comment).filter(Boolean).join('\n').slice(0, COMMENT_MAX);
    const marked = cau.filter((c) => c.kq);
    return { ten: isOpen ? step.name : '', mo: isOpen, dat: marked.filter((c) => c.kq === 'correct').length, tong: marked.length, cau, ...(loiGV ? { loiGV } : {}) };
  });
  const sum = (field) => bai.reduce((total, b) => total + b[field], 0);
  const dat = sum('dat'), tong = sum('tong');
  return {
    score: dat, maxScore: tong, dat, tong,
    baiDaLam: bai.filter((b) => b.cau.length).length,
    soBai: bai.filter((b) => b.mo).length,
    bai,
    ...(inClass ? { cungLuot: true } : {}),
  };
}
