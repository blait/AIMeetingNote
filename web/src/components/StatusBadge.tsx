import type { MeetingSummary } from '../api';

const LABELS: Record<MeetingSummary['status'], { text: string; cls: string }> = {
  PENDING_UPLOAD: { text: '업로드 대기', cls: 'pending' },
  UPLOADED: { text: '업로드됨', cls: 'pending' },
  TRANSCRIBING: { text: '전사 중', cls: 'working' },
  REFINING: { text: '정밀 전사 중', cls: 'working' },
  SUMMARIZING: { text: '노트 생성 중', cls: 'working' },
  DONE: { text: '완료', cls: 'done' },
  FAILED: { text: '실패', cls: 'failed' },
};

export function StatusBadge({
  status,
  compact,
}: {
  status: MeetingSummary['status'];
  compact?: boolean;
}) {
  const { text, cls } = LABELS[status];
  if (compact) {
    return (
      <span className={`badge ${cls} compact`} title={text}>
        {status === 'DONE' ? '✓' : status === 'FAILED' ? '!' : '···'}
      </span>
    );
  }
  return <span className={`badge ${cls}`}>{text}</span>;
}

/** True while the pipeline is still moving, so polling knows when to stop. */
export function isTerminal(status: MeetingSummary['status']): boolean {
  return status === 'DONE' || status === 'FAILED';
}
