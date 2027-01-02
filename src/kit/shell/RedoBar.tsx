/* After-class attempt: progress and the one hand-in button. */
import React, { useState } from 'react';
import { redoHandedIn } from '../../../server/core/live.mjs';
import { useClassroom } from '../ClassroomProvider';
import { pageStatus } from '../tracking/tracking';

export const RedoBar: React.FC<{ className?: string }> = ({ className = '' }) => {
  const room = useClassroom();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  // One exercise on superLMS per step: this page hands in the one it was opened for.
  const only = Boolean(room.student?.exercises);
  const exercises = room.lesson.steps.filter((s) => s.tracking && (!only || s.key === room.exercise));
  const done = exercises.filter((s) => pageStatus(room.index, s, room.student?.id || '') !== 'none').length;
  if (room.student && redoHandedIn(room.student, room.exercise)) return <div className={`redo-bar sent ${className}`} role="status"><span>{only ? 'Đã nộp bài làm lại · xem đáp án trong bài' : 'Đã nộp bài làm lại · xem đáp án trong từng bài'}</span></div>;
  const send = async () => {
    if (done < exercises.length && !asking) { setAsking(true); return; }
    setBusy(true);
    const error = await room.submitRedo();
    setBusy(false);
    setAsking(false);
    room.showToast(error || 'Đã nộp bài làm lại');
  };
  return (
    <div className={`redo-bar ${className}`} role="status">
      <span>{asking ? `Còn ${exercises.length - done} bài chưa làm. Chỉ nộp được 1 lần.` : only ? 'Làm lại sau buổi' : `Làm lại sau buổi · ${done}/${exercises.length} bài`}</span>
      {asking && <button className="btn btn-sm btn-soft" onClick={() => setAsking(false)}>Làm tiếp</button>}
      <button className="btn btn-sm btn-red" disabled={!done || busy} onClick={() => void send()}>{busy ? 'Đang nộp…' : asking ? 'Vẫn nộp' : 'Nộp bài'}</button>
    </div>
  );
};
