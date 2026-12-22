/**
 * Shows where a meeting is in the pipeline.
 *
 * Processing a recording takes minutes across four services, and a lone "처리 중"
 * badge gave no way to tell a run that is progressing from one that is wedged. Naming
 * the stages also sets expectations: transcription and note generation are slow, so
 * seeing which one is running explains the wait.
 *
 * Deliberately not a percentage. Nothing here reports real progress — Transcribe
 * gives no completion fraction, and inventing one from elapsed time would be a
 * number that lies. The bar fills by stage instead.
 */
import type { MeetingSummary } from '../api';

/** In pipeline order. `FAILED` is not a stage; it lands on whichever step was live. */
const STAGES = [
  { key: 'upload', label: '업로드', statuses: ['PENDING_UPLOAD', 'UPLOADED'] },
  { key: 'transcribe', label: '음성 인식', statuses: ['TRANSCRIBING'] },
  { key: 'refine', label: '정밀 전사', statuses: ['REFINING'] },
  { key: 'note', label: '보정·노트 작성', statuses: ['SUMMARIZING'] },
] as const;

const HINTS: Record<string, string> = {
  upload: '녹음 파일을 서버로 보내는 중입니다.',
  transcribe: 'Amazon Transcribe가 전사하고 화자를 나누고 있습니다.',
  refine: 'Cohere Transcribe가 단어를 다시 받아 적고 있습니다.',
  note: '두 전사문을 대조해 단어와 화자를 정리하고 미팅노트를 작성하고 있습니다.',
};

export function PipelineProgress({ status }: { status: MeetingSummary['status'] }) {
  if (status === 'DONE') return null;

  const failed = status === 'FAILED';
  const activeIndex = STAGES.findIndex((s) => (s.statuses as readonly string[]).includes(status));
  // A failure carries no stage of its own, so mark everything as halted rather than
  // showing a bar that looks like it is still moving.
  const current = activeIndex >= 0 ? activeIndex : failed ? -1 : 0;

  return (
    <div className={`pipe ${failed ? 'failed' : ''}`}>
      <div className="pipe-steps">
        {STAGES.map((stage, i) => {
          const state = failed
            ? 'halted'
            : i < current
              ? 'done'
              : i === current
                ? 'active'
                : 'todo';
          return (
            <div key={stage.key} className={`pipe-step ${state}`}>
              <span className="pipe-dot" aria-hidden="true">
                {state === 'done' ? '✓' : state === 'active' ? '' : ''}
              </span>
              <span className="pipe-label">{stage.label}</span>
            </div>
          );
        })}
      </div>
      <p className="pipe-hint muted small">
        {failed ? '처리가 중단되었습니다.' : (HINTS[STAGES[current]?.key ?? 'upload'] ?? '')}
      </p>
    </div>
  );
}
