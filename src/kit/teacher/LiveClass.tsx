/* Class opened from the LMS: "Bắt đầu bài" opens the exercise for the students (the first one also opens it on
   superLMS), "Kết thúc lớp" sends every student's result to the LMS and closes it. Turning slides opens nothing. */
import React from 'react';
import { classOver } from '../../../server/core/live.mjs';
import { useClassroom } from '../ClassroomProvider';
import { pageStatus } from '../tracking/tracking';
import type { StepMeta } from '../types';
import { Icon } from '../ui';

export function useLiveClass(step: StepMeta) {
  const { control } = useClassroom();
  const live = control.live;
  const running = Boolean(live) && !classOver(live);
  return { running, ended: Boolean(live) && !running, opened: running && Boolean(live?.opened.includes(step.key)), exercise: Boolean(step.tracking) };
}

/** Start / end buttons; `compact` = the dark bar of Present. */
export const LiveButtons: React.FC<{ step: StepMeta; compact?: boolean; onEnd: () => void }> = ({ step, compact, onEnd }) => {
  const room = useClassroom();
  const { running, ended, opened, exercise } = useLiveClass(step);
  const size = compact ? { height: 34 } : { height: 44, flex: 1 };
  return (
    <>
      {exercise && (opened
        ? <span className="live-on"><span className="dot" />Đang mở cho học viên</span>
        : <button className={`btn btn-green${compact ? ' btn-sm' : ''}`} style={size} disabled={Boolean(room.liveBusy)} onClick={() => void room.startExercise(step.key)}><Icon name="play" size={15} />{room.liveBusy === 'start' ? 'Đang mở…' : ended ? 'Mở lại lớp' : 'Bắt đầu bài'}</button>)}
      {(running || room.liveBusy === 'end') && <button className={`btn btn-soft${compact ? ' btn-sm' : ''}`} style={compact ? size : { height: 44, flex: exercise ? 'none' : 1 }} disabled={Boolean(room.liveBusy)} onClick={onEnd}>{room.liveBusy === 'end' ? 'Đang gửi điểm…' : 'Kết thúc lớp'}</button>}
    </>
  );
};

export const LiveCard: React.FC<{ step: StepMeta; onEnd: () => void }> = ({ step, onEnd }) => {
  const { students } = useClassroom();
  const { running, ended, exercise } = useLiveClass(step);
  const status = running ? `Lớp đang học · ${students.length} học viên đã vào` : ended ? 'Lớp đã kết thúc' : 'Lớp chưa bắt đầu';
  return (
    <div className="tcard">
      <div className="tl" style={{ marginBottom: exercise || running ? 8 : 4 }}>{status}</div>
      {!exercise && !running && <div style={{ fontSize: 13.5, color: '#6b6d82', lineHeight: 1.45 }}>Tới slide bài tập, bấm “Bắt đầu bài” để mở bài cho học viên.</div>}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}><LiveButtons step={step} onEnd={onEnd} /></div>
    </div>
  );
};

/** What the LMS did not do, with "Thử lại". */
export const LiveNotice: React.FC = () => {
  const { liveNotice, dismissLiveNotice } = useClassroom();
  if (!liveNotice) return null;
  return (
    <div className="live-notice" role="alert">
      <span>{liveNotice.text}</span>
      <button className="btn btn-sm btn-red" onClick={liveNotice.retry}>Thử lại</button>
      <button className="btn btn-sm btn-soft" onClick={dismissLiveNotice}>Đóng</button>
    </div>
  );
};

export const EndClassDialog: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const room = useClassroom();
  const { lesson, students, index, control } = room;
  const opened = lesson.steps.filter((s) => control.live?.opened.includes(s.key));
  const missing = students.filter((st) => opened.some((s) => pageStatus(index, s, st.id) === 'none')).length;
  const ok = React.useRef<HTMLButtonElement>(null);
  React.useEffect(() => {
    ok.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); } };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);
  return (
    <div className="live-scrim" onClick={onClose}>
      <div className="card live-dialog" role="dialog" aria-modal="true" aria-label="Kết thúc lớp" onClick={(e) => e.stopPropagation()}>
        <b>Kết thúc lớp?</b>
        <p>Điểm của {students.length} học viên sẽ gửi về LMS và bài đóng lại.{missing > 0 && ` Còn ${missing} bạn chưa nộp đủ ${opened.length} bài đã mở.`}</p>
        <div>
          <button className="btn btn-soft" onClick={onClose}>Dạy tiếp</button>
          <button ref={ok} className="btn btn-red" onClick={() => { onClose(); void room.endClass(); }}>Kết thúc lớp</button>
        </div>
      </div>
    </div>
  );
};
