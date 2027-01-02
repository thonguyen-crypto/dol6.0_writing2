/* DOL platform launch tickets.
   Apps opened from the LMS (teacher.dolenglish.vn) or through the SDK's staff Google login
   carry a ticket. The server, never the browser, asks the game-ticket API who the ticket
   belongs to, so identity, role and class (courseId) cannot be forged by the client. */
import { createHash } from 'node:crypto';

const BASE_BY_ENV = {
  int: 'https://int.api.dolenglish.vn/public/nodejs-dokploy',
  prod: 'https://api.dolenglish.vn/public/nodejs-dokploy',
};

/** GAME_TICKET_API_BASE pins one environment; otherwise follow the env the SDK resolved. */
export const ticketApiBase = (env, override) => override || BASE_BY_ENV[env === 'int' ? 'int' : 'prod'];

/** Room of one LMS class: stable, short and valid for the class-code store. The slide (teacher) and the
    exercise (students) are two LMS items with their own resourceId, so only courseId puts them together. */
export const classCodeForCourse = (courseId) =>
  'LMS-' + createHash('sha256').update(String(courseId)).digest('hex').slice(0, 10).toUpperCase();

/**
 * superLMS can hold this lesson as one exercise (the plain link) or as one exercise per step (`?bai=<step key>`).
 * null: the whole lesson; '': names a step this lesson does not have; else the step.
 */
export function exerciseOfLink(link, exerciseKeys) {
  const key = new URLSearchParams(/\?([^#]*)/.exec(String(link || ''))?.[1] || '').get('bai');
  if (key === null) return null;
  return exerciseKeys.includes(key) ? key : '';
}

/** The ticket ids of `?ve=<step>:<ticket>|…`: the student's tickets for the other exercises of the session, added by the LMS. */
export const siblingTicketIds = (ve, own) =>
  [...new Set(String(ve || '').slice(0, 4000).split('|').map((pair) => pair.slice(pair.lastIndexOf(':') + 1).trim()))].filter((id) => id && id !== own).slice(0, 20);

/** Stable student id from the platform identity (contact id, else email, else name). */
export const studentIdForTicket = (who, classCode) => {
  const key = String(who.contactId || who.email || who.name).trim().toLowerCase();
  return 'stu-' + createHash('sha256').update(`${classCode}|${key}`).digest('hex').slice(0, 16);
};

const clean = (value, max = 120) => (value == null ? '' : String(value).trim().replace(/\s+/g, ' ').slice(0, max));

/**
 * Resolve a ticket. Returns null when the ticket is unknown, malformed or the API fails.
 * @param {{ ticketId: unknown, env?: unknown, base?: string, fetchImpl?: typeof fetch, timeoutMs?: number }} options
 */
export async function resolveTicket({ ticketId, env, base, fetchImpl = fetch, timeoutMs = 8000 }) {
  const id = typeof ticketId === 'string' ? ticketId.trim() : '';
  if (!id || id.length > 200 || !/^[A-Za-z0-9._:-]+$/.test(id)) return null;
  const url = `${ticketApiBase(env, base)}/game-ticket/${encodeURIComponent(id)}`;
  let data;
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json' } });
    if (!res.ok) return null;
    data = await res.json();
  } catch {
    return null;
  }
  const sd = data?.studentData || {};
  const role = clean(sd.role, 20).toLowerCase() === 'teacher' ? 'teacher' : 'student';
  const email = clean(sd.email, 200);
  const name = clean(sd.name, 60) || email;
  if (!email && !name) return null;
  const contactId = clean(sd.hsContactId ?? sd.contactId, 64);
  const courseId = clean(sd.courseId ?? sd.subClassKey, 200) || null;
  // A student must belong to a class; a teacher may come without one (staff login → no courseId).
  if (role === 'student' && !courseId) return null;
  return { role, email, name, contactId, courseId, course: clean(sd.course, 120), link: clean(data.gameLink, 2000), expired: data.expired === true };
}
