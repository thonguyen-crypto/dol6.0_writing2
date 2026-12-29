/* "Màn chia sẻ" (Zoom share window).
   The teacher keeps working in teacher mode; a second window (?share=1) shows only the slide, full 16:9,
   and follows everything the teacher does: step and build, text size, present tools and ink,
   typing / clicks / scrolling inside the slide, and the demo grading results.
   Both windows are the same app in the same browser, so they talk over a BroadcastChannel (no server, works offline too). */
import type { Submission } from '../types';
import type { ShownWork } from '../ClassroomProvider';

/** This window is the share window. */
export const SHARE_VIEW = typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('share');

export type InkMark = { id: number; step: string; kind: 'pen' | 'hl'; d: string; c?: string } | { id: number; step: string; kind: 'text'; x: number; y: number; text: string; size: number };

export interface ShareState {
  stepKey: string;
  build: number;
  big: boolean;
  tool: string;
  spot: { x: number; y: number };
  ink: InkMark[];
  editing: { id: number; x: number; y: number; text: string; size: number } | null;
  drawing: { kind: 'pen' | 'hl'; d: string; c?: string } | null;
  present: boolean;
}

export type ShareMsg =
  | { t: 'hello' }
  | { t: 'bye' }
  | { t: 'state'; s: ShareState }
  | { t: 'demo'; subs: Submission[]; shown?: ShownWork | null }
  | { t: 'input'; step: string; path: number[]; value: string; checked?: boolean }
  | { t: 'click'; step: string; path: number[] }
  | { t: 'scroll'; step: string; path: number[]; top: number; left: number };

export const shareChannel = (lessonId: string): BroadcastChannel | null => {
  try { return typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(`dol-share:${lessonId}`); } catch { return null; }
};

/** Opens (or brings back) the share window: same page, ?share=1, its own window so Zoom can share it. */
export function openShareWindow(): Window | null {
  const url = new URL(window.location.href);
  url.searchParams.set('share', '1');
  url.hash = '';
  const w = Math.min(1600, window.screen.availWidth || 1280), h = Math.round(w * 9 / 16) + 40;
  const win = window.open(url.toString(), 'dol-share-window', `popup=yes,width=${w},height=${h}`);
  win?.focus();
  return win;
}

/** Child-index path from root to el (null when el is outside root). */
export function pathOf(root: Element, el: Element | null): number[] | null {
  const p: number[] = [];
  let n: Element | null = el;
  while (n && n !== root) {
    const parent: Element | null = n.parentElement;
    if (!parent) return null;
    p.unshift(Array.prototype.indexOf.call(parent.children, n));
    n = parent;
  }
  return n === root ? p : null;
}

export function nodeAt(root: Element, path: number[]): Element | null {
  let n: Element | null = root;
  for (const i of path) { n = n?.children[i] || null; if (!n) return null; }
  return n;
}

/** Elements whose clicks are not replayed: navigation and submit (the shared state and demo results already follow). */
export const noReplay = (el: Element | null) => {
  const b = el?.closest('button, [role="button"], a, input, label, select, textarea') || el;
  if (!b) return true;
  if (b.closest('[data-no-mirror]')) return true;
  return /\bNộp\b|Sang bước|Xem tiếp|Quay lại/i.test(b.textContent || '');
};

/** Puts a value into a (React-controlled) field and fires the event React listens to. */
export function applyInput(el: Element, value: string, checked?: boolean) {
  if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
    if (checked !== undefined && el.checked !== checked) el.click();
    return;
  }
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : el instanceof HTMLInputElement ? HTMLInputElement.prototype : null;
  if (!proto) return;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (!setter || (el as HTMLInputElement).value === value) return;
  setter.call(el, value);
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
}
