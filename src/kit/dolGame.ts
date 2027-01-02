/* Thin, safe wrapper around the DOL platform SDK (https://media.dolenglish.vn/public/exercise-teacher.js,
   loaded in index.html with data-auth-ui="headless"). The SDK sets window.DolGame when the app is
   opened from an LMS ticket link, or after the staff Google login. Every call here is a no-op when
   the SDK is absent (local dev, offline copy), so the lesson still runs.
   Results are not sent from here: the server reports them (server/core/lmsReport.mjs). */

export interface DolStudent {
  name?: string;
  email?: string;
  course?: string;
  role?: string;
  hsContactId?: string | number | null;
  contactId?: string | number | null;
  resourceId?: string | null;
  [key: string]: unknown;
}

export interface DolAuthState {
  staffEnabled: boolean;
  staffLoginNeeded: boolean;
  blockReason: { title: string; message: string } | null;
}

interface DolGameApi {
  ready: Promise<DolStudent | null>;
  student: DolStudent | null;
  ticketId?: string | null;
  role?: string;
  resourceId?: string | null;
  expired?: boolean;
  env?: string | null;
  auth?: DolAuthState;
  staffLogin?: () => void;
  staffLogout?: () => void;
}

declare global {
  interface Window {
    DolGame?: DolGameApi;
  }
}

/** The LMS's "Slide bài giảng" frame: its link carries `preview=1` and a teacher ticket that opens nothing for the class. */
export const LMS_PREVIEW = typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('preview') === '1';

/** The student's tickets for the session's other exercises (`ve`), put on the link by the LMS. Read before the address is tidied. */
export const SIBLING_TICKETS = typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('ve') || '' : '';

/** Resolve the launch identity (null without SDK / ticket). Never throws. */
export async function dolReady(): Promise<DolStudent | null> {
  try {
    return window.DolGame ? await window.DolGame.ready : null;
  } catch {
    return null;
  }
}

/** The launch ticket: ALWAYS from the SDK, which parses and owns it (never re-read from the URL). */
export const getTicketId = (): string | null => window.DolGame?.ticketId || null;

/** 'int' | 'prod' as the SDK resolved it, else the URL's ?e=. */
export function getEnv(): 'int' | 'prod' {
  const fromSdk = window.DolGame?.env;
  if (fromSdk) return fromSdk === 'int' ? 'int' : 'prod';
  try { return new URLSearchParams(window.location.search).get('e') === 'int' ? 'int' : 'prod'; } catch { return 'prod'; }
}

export function getAuthState(): DolAuthState {
  const a = window.DolGame?.auth;
  return { staffEnabled: !!a?.staffEnabled, staffLoginNeeded: !!a?.staffLoginNeeded, blockReason: a?.blockReason ?? null };
}

/** True when the loaded SDK offers the headless staff (Google) login and the platform has it on. */
export const canStaffLogin = (): boolean => typeof window.DolGame?.staffLogin === 'function' && getAuthState().staffEnabled;

export function staffLogin(): void { try { window.DolGame?.staffLogin?.(); } catch { /* ignore */ } }
export function staffLogout(): void { try { window.DolGame?.staffLogout?.(); } catch { /* ignore */ } }
