/* Server → LMS calls for one live class, made with the tickets of the people in it:
   - the teacher's ticket opens / closes this lesson's exercise on superLMS (the "Làm bài" button);
   - each student's ticket carries their result. The server sends it, not the student's browser, so a
     locked phone or a closed tab still gets its score when the teacher ends the class. */

import { exerciseOfLink } from './dolTicket.mjs';

const LMS_BASE = { int: 'https://int.api.dolenglish.vn/public/offline-course-management/api', prod: 'https://api.dolenglish.vn/public/offline-course-management/api' };
const TICKET_BASE = { int: 'https://int.api.dolenglish.vn/public/nodejs-dokploy', prod: 'https://api.dolenglish.vn/public/nodejs-dokploy' };
const envOf = (env) => (env === 'int' ? 'int' : 'prod');
const TIMEOUT_MS = 8000;

export class LmsError extends Error {
  constructor(message, { status = 0, code = '' } = {}) { super(message); this.status = status; this.code = code; }
}

const REASONS = {
  NOT_YET: 'Chưa tới giờ học: mở bài được từ 30 phút trước giờ vào lớp.',
  ENDED: 'Ngày học của buổi này đã qua, học viên tự làm lại bài trên superLMS.',
  NOT_SESSION_TEACHER: 'Chỉ giáo viên của buổi này mới mở / đóng được bài.',
  NO_SESSION: 'Slide này chưa gắn vào buổi học nào trên LMS.',
};
export const reasonText = (reason) => REASONS[reason] || 'LMS chưa cho mở bài lúc này.';

const hostOf = (link) => { try { return new URL(link).host; } catch { return ''; } };

/** Exercises of the session that live in this app: same host as the slide. Slides themselves are never in the list. */
export function exercisesOfApp(data, host) {
  const seen = new Set();
  const all = [...(data?.slides || []).flatMap((s) => s.exercises || []), ...(data?.inClass || [])];
  return all.filter((e) => {
    const id = e?.courseMiniGameLinkId;
    if (!id || e.kind === 'SLIDE' || seen.has(id) || hostOf(e.link) !== host) return false;
    seen.add(id);
    return true;
  });
}

/** @param {{ fetchImpl?: typeof fetch, lmsBase?: string, ticketBase?: string }} [options] */
export function createDolLms({ fetchImpl = fetch, lmsBase, ticketBase } = {}) {
  async function call(url, body) {
    let res;
    try {
      res = await fetchImpl(url, {
        method: body ? 'POST' : 'GET',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new LmsError('Không kết nối được tới LMS.');
    }
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new LmsError('LMS từ chối yêu cầu.', { status: res.status, code: data?.code || data?.error || '' });
    return data;
  }

  const exercisesUrl = (env) => `${lmsBase || LMS_BASE[envOf(env)]}/mini-games/game-ticket/class-exercises`;
  const classExercises = (ticket) => call(`${exercisesUrl(ticket.env)}?ticketId=${encodeURIComponent(ticket.id)}`);
  const act = (ticket, courseMiniGameLinkId, action) => call(exercisesUrl(ticket.env), { ticketId: ticket.id, courseMiniGameLinkId, action });

  async function report(ticket, kind, payload) {
    const url = `${ticketBase || TICKET_BASE[envOf(ticket.env)]}/game-ticket/${encodeURIComponent(ticket.id)}/${kind}?e=${envOf(ticket.env)}`;
    // A lost submit is a lost score: retry network errors and 5xx, never a refusal.
    for (let attempt = 1; ; attempt++) {
      try { return await call(url, { payload }); } catch (e) {
        if (kind !== 'submit' || attempt >= 3 || (e.status > 0 && e.status < 500)) throw e;
        await new Promise((resolve) => { setTimeout(resolve, attempt * 500); });
      }
    }
  }

  return {
    classExercises,
    /** Open the exercise of this step, or the one exercise of the whole lesson when the session is not split.
        Already open → nothing to do. Throws LmsError with `code` when the LMS says no. */
    async openExercise(ticket, host, stepKey = '', exerciseKeys = []) {
      const data = await classExercises(ticket);
      if (!data?.canControl) throw new LmsError(reasonText(data?.reason), { status: 409, code: data?.reason || 'NOT_ALLOWED' });
      const list = exercisesOfApp(data, host);
      if (!list.length) throw new LmsError('Buổi này chưa gắn bài Học live của slide.', { status: 404, code: 'NO_EXERCISE' });
      const own = list.filter((e) => stepKey && exerciseOfLink(e.link, exerciseKeys) === stepKey);
      const usable = own.length ? own : list.filter((e) => exerciseOfLink(e.link, exerciseKeys) === null);
      if (!usable.length) throw new LmsError('Học viên trong lớp vẫn làm được, nhưng điểm bài này không về superLMS vì buổi chưa gắn bài này.', { status: 404, code: 'NO_EXERCISE' });
      if (usable.some((e) => e.status === 'OPENING')) return;
      await act(ticket, usable[0].courseMiniGameLinkId, 'OPEN');
    },
    async closeExercise(ticket, host) {
      const data = await classExercises(ticket);
      // Past the session day the LMS has opened everything for the after-class attempt: nothing to close.
      if (!data?.canControl) return;
      for (const e of exercisesOfApp(data, host)) if (e.status === 'OPENING') await act(ticket, e.courseMiniGameLinkId, 'CLOSE');
    },
    save: (ticket, payload) => report(ticket, 'save', payload),
    submit: (ticket, payload) => report(ticket, 'submit', payload),
  };
}
