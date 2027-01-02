/* Notes of the current step. They hold the answers, so they are not in the page's scripts (students download those too):
   the teacher's screen asks the server once. The offline copy has them inside. */
import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { useClassroom } from '../ClassroomProvider';
import { OFFLINE } from '../offline';
import type { NoteSection } from '../types';

let loaded: Record<string, NoteSection[]> | null = null;

export const TeacherNotes: React.FC<{ stepKey: string }> = ({ stepKey }) => {
  const { lesson } = useClassroom();
  const [all, setAll] = useState(() => (OFFLINE ? Object.fromEntries(lesson.steps.map((s) => [s.key, s.notes || []])) : loaded));
  const [failed, setFailed] = useState(false);
  const load = useCallback(() => {
    setFailed(false);
    api.lessonNotes().then((d) => { loaded = d; setAll(d); }, () => setFailed(true));
  }, []);
  useEffect(() => { if (!all) load(); }, [all, load]);

  const grey = { fontSize: 15, color: '#6b6d82' };
  if (failed) return <div style={{ ...grey, display: 'flex', alignItems: 'center', gap: 12 }} role="alert">Chưa tải được ghi chú.<button className="btn btn-sm btn-soft" onClick={load}>Thử lại</button></div>;
  if (!all) return <div style={grey} role="status">Đang tải ghi chú…</div>;
  const notes = all[stepKey] || [];
  if (!notes.length) return <div style={grey}>Bước này chưa có ghi chú. Thêm `notes` cho bước trong meta.ts.</div>;
  return <>{notes.map((n) => <div key={n.title}><div className="tl" style={{ color: '#d63a43', marginBottom: 3 }}>{n.title}</div><div style={{ fontSize: 15, lineHeight: 1.55, color: '#3b3d54' }}>{n.text}</div></div>)}</>;
};
