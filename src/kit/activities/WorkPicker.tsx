/* Teacher view, bottom row of an activity: pick a student whose work is shown on this slide itself,
   so the teacher can analyse it there and the share window (Zoom) shows the same thing.
   The share window gets a plain label; students never see this. */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useClassroom } from '../ClassroomProvider';
import { SHARE_VIEW } from '../shell/shareSync';
import { LMS_PREVIEW } from '../dolGame';
import type { Submission } from '../types';

const HIDE_KEY = 'dol-share-hide-names';

interface Row { id: string; name: string; subs: Submission[]; score: string; cls: 'ok' | 'try' | 'info' }

function rowsFor(stepKey: string, subs: Submission[], names: Map<string, string>): Row[] {
  const by = new Map<string, Submission[]>();
  for (const s of subs) {
    if (s.stepKey !== stepKey || s.studentId === 'demo' || !s.attempts.length) continue;
    by.set(s.studentId, [...(by.get(s.studentId) || []), s]);
  }
  return [...by.entries()].map(([id, list]) => {
    const lasts = list.map((s) => s.attempts[s.attempts.length - 1]);
    const cls: Row['cls'] = lasts.some((a) => a.ai?.fallback) ? 'info' : lasts.every((a) => a.isCorrect) ? 'ok' : 'try';
    return { id, name: names.get(id) || list[0].studentName || 'Học sinh', subs: list, score: lasts.map((a) => a.scoreDisplay).filter(Boolean).join(' · '), cls };
  }).sort((a, b) => a.name.localeCompare(b.name, 'vi'));
}

export const WorkPicker: React.FC<{ stepKey: string }> = ({ stepKey }) => {
  const room = useClassroom();
  const [open, setOpen] = useState(false);
  // Hide names is a standing setting (on by default, remembered in this browser), so a name never reaches the share window first.
  const [hide, setHideState] = useState(() => { try { return localStorage.getItem(HIDE_KEY) !== '0'; } catch { return true; } });
  const setHide = (v: boolean) => {
    setHideState(v);
    try { localStorage.setItem(HIDE_KEY, v ? '1' : '0'); } catch { /* storage may be blocked */ }
    if (shown) room.setShown({ ...shown, hide: v });
  };
  const box = useRef<HTMLDivElement>(null);
  const shown = room.shown?.stepKey === stepKey ? room.shown : null;
  const names = useMemo(() => new Map(room.students.map((s) => [s.id, s.name])), [room.students]);
  const rows = useMemo(() => rowsFor(stepKey, room.submissions, names), [stepKey, room.submissions, names]);

  useEffect(() => {
    if (!open) return;
    const off = (e: Event) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); } };
    document.addEventListener('pointerdown', off, true);
    window.addEventListener('keydown', esc, true);
    return () => { document.removeEventListener('pointerdown', off, true); window.removeEventListener('keydown', esc, true); };
  }, [open]);

  // Students, "Xem như học sinh" and the LMS preview frame (no class there): the usual preview tag. Share window: who the work belongs to, nothing to click.
  if (room.role !== 'teacher' || room.viewAsStudent || LMS_PREVIEW) return <span className="tag w6-demotag demotag">Xem thử · không lưu</span>;
  if (SHARE_VIEW) return shown ? <span className="wp-label">Bài của: {shown.hide ? 'một bạn trong lớp' : shown.name}</span> : null;

  const pick = (r: Row | null) => {
    room.setShown(r ? { stepKey, studentId: r.id, name: r.name, hide, subs: r.subs } : null);
    setOpen(false);
  };
  return (
    <div className="wp" ref={box} data-no-mirror>
      <button className={`wp-btn${shown ? ' on' : ''}`} onClick={() => setOpen(!open)} aria-expanded={open} aria-haspopup="listbox" title="Hiện bài của một học sinh ngay trên slide này">
        Bài của: <b>{shown ? shown.name : 'GV (làm thử)'}</b>{shown?.hide ? ' · ẩn tên' : ''}<span aria-hidden="true"> ▾</span>
      </button>
      {open && (
        <div className="wp-pop" role="listbox" aria-label="Chọn bài hiện lên slide">
          <div className="wp-head">Hiện bài lên slide <small>{rows.length} bài đã nộp</small></div>
          <div className="wp-list">
            <button role="option" aria-selected={!shown} className={`wp-row${!shown ? ' sel' : ''}`} onClick={() => pick(null)}>
              <span className="wp-name">GV (làm thử)</span><span className="wp-sc">không lưu</span>
            </button>
            {rows.map((r) => (
              <button key={r.id} role="option" aria-selected={shown?.studentId === r.id} className={`wp-row${shown?.studentId === r.id ? ' sel' : ''}`} onClick={() => pick(r)}>
                <span className="wp-name">{r.name}</span><span className={`wp-sc ${r.cls}`}>{r.cls === 'info' ? 'chờ GV chấm' : r.score || 'đã nộp'}</span>
              </button>
            ))}
            {!rows.length && <p className="wp-empty">Chưa em nào nộp bài trang này.</p>}
          </div>
          <label className="wp-hide">
            <input type="checkbox" checked={hide} onChange={(e) => setHide(e.target.checked)} />
            Ẩn tên trên màn chia sẻ <small>(nhớ cho các lần sau)</small>
          </label>
        </div>
      )}
    </div>
  );
};
