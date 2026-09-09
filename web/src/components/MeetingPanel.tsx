/** Detail panel: transcript, generated note, speaker renaming, manual attach. */
import { useEffect, useMemo, useState } from 'react';
import { api, ApiError } from '../api';
import type { CalendarEvent, MeetingSummary } from '../api';
import { formatDuration, kstDateTime } from '../time';
import { StatusBadge } from './StatusBadge';

interface Props {
  meeting: MeetingSummary;
  /** Candidate events for manual attachment when auto-matching came up short. */
  events: CalendarEvent[];
  onChanged: () => void;
}

type Tab = 'note' | 'transcript';

export function MeetingPanel({ meeting, events, onChanged }: Props) {
  const [tab, setTab] = useState<Tab>('note');
  const [note, setNote] = useState<string>();
  const [transcript, setTranscript] = useState<string>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [speakerDraft, setSpeakerDraft] = useState<Record<string, string>>({});

  useEffect(() => {
    setNote(undefined);
    setTranscript(undefined);
    setError(undefined);
    setSpeakerDraft(meeting.speakerMap ?? {});
  }, [meeting.meetingId, meeting.speakerMap]);

  useEffect(() => {
    if (meeting.status !== 'DONE') return;
    let cancelled = false;

    void (async () => {
      try {
        if (tab === 'note' && note === undefined) {
          const text = await api.note(meeting.meetingId);
          if (!cancelled) setNote(text);
        }
        if (tab === 'transcript' && transcript === undefined) {
          const text = await api.transcript(meeting.meetingId);
          if (!cancelled) setTranscript(text);
        }
      } catch (err) {
        // A 404 here just means the artifact isn't written yet.
        if (!cancelled && !(err instanceof ApiError && err.status === 404)) {
          setError((err as Error).message);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [tab, meeting.meetingId, meeting.status, note, transcript]);

  /** Attendees of the matched event, offered as speaker-name suggestions. */
  const attendeeSuggestions = useMemo(() => {
    const event = events.find((e) => e.eventId === meeting.calendarEventId);
    return event?.attendees ?? [];
  }, [events, meeting.calendarEventId]);

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError(undefined);
    try {
      await fn();
      onChanged();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="panel">
      <header className="panel-head">
        <div>
          <h2>{meeting.title ?? meeting.originalFilename ?? '녹음'}</h2>
          <div className="meta">
            <StatusBadge status={meeting.status} />
            {meeting.recStartUtc && <span>{kstDateTime(meeting.recStartUtc)}</span>}
            {meeting.durationSec ? <span>{formatDuration(meeting.durationSec)}</span> : null}
            {/* Provenance matters: an inferred time should not read like a known one. */}
            {meeting.timeSource && (
              <span
                className="hint"
                title={
                  meeting.timeSource === 'mvhd'
                    ? '녹음 파일 내부 메타데이터에서 읽은 실제 녹음 시각'
                    : meeting.timeSource === 'user'
                      ? '사용자가 직접 입력한 시각'
                      : '업로드 시각에서 역산한 추정치'
                }
              >
                {meeting.timeSource === 'mvhd'
                  ? '파일 메타데이터 기준'
                  : meeting.timeSource === 'user'
                    ? '직접 입력'
                    : '업로드 시각 추정'}
              </span>
            )}
          </div>
        </div>
      </header>

      {meeting.status === 'FAILED' && meeting.failureReason && (
        <div className="alert error">{meeting.failureReason}</div>
      )}
      {error && <div className="alert error">{error}</div>}

      {meeting.matchStatus === 'AMBIGUOUS' && meeting.matchCandidates?.length ? (
        <div className="alert warn">
          <strong>매칭 후보가 여러 개입니다.</strong> 어느 일정인지 선택하세요.
          <div className="candidates">
            {meeting.matchCandidates.map((c) => (
              <button
                key={c.eventId}
                disabled={busy}
                onClick={() => run(() => api.attach(meeting.meetingId, c.eventId))}
              >
                {c.summary ?? c.eventId} <em>({Math.round(c.score)}점)</em>
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {!meeting.calendarEventId && (
        <div className="alert warn">
          <strong>연결된 일정이 없습니다.</strong>
          <select
            disabled={busy}
            defaultValue=""
            onChange={(e) => {
              if (e.target.value) run(() => api.attach(meeting.meetingId, e.target.value));
            }}
          >
            <option value="">일정 선택…</option>
            {events
              .filter((e) => !e.isAllDay)
              .map((e) => (
                <option key={e.eventId} value={e.eventId}>
                  {e.startUtc ? kstDateTime(e.startUtc) : ''} — {e.summary ?? '(제목 없음)'}
                </option>
              ))}
          </select>
        </div>
      )}

      {meeting.speakers?.length ? (
        <details className="speakers">
          <summary>화자 이름 지정 ({meeting.speakers.length}명)</summary>
          <div className="speaker-rows">
            {meeting.speakers.map((label) => (
              <label key={label}>
                <span>{label}</span>
                <input
                  list="attendee-list"
                  value={speakerDraft[label] ?? ''}
                  placeholder="실제 이름"
                  onChange={(e) =>
                    setSpeakerDraft((prev) => ({ ...prev, [label]: e.target.value }))
                  }
                />
              </label>
            ))}
            <datalist id="attendee-list">
              {attendeeSuggestions.map((a) => (
                <option key={a} value={a} />
              ))}
            </datalist>
            <button
              disabled={busy}
              onClick={() =>
                run(async () => {
                  await api.renameSpeakers(meeting.meetingId, speakerDraft);
                  setTranscript(undefined); // force a refetch with the new labels
                })
              }
            >
              저장
            </button>
          </div>
        </details>
      ) : null}

      <div className="tabs">
        <button className={tab === 'note' ? 'on' : ''} onClick={() => setTab('note')}>
          미팅노트
        </button>
        <button className={tab === 'transcript' ? 'on' : ''} onClick={() => setTab('transcript')}>
          전사문
        </button>
        {meeting.status === 'DONE' && (
          <button
            className="ghost"
            disabled={busy}
            onClick={() =>
              run(async () => {
                await api.regenerateNote(meeting.meetingId);
                setNote(undefined);
              })
            }
          >
            노트 재생성
          </button>
        )}
      </div>

      <div className="content">
        {meeting.status !== 'DONE' ? (
          <p className="muted">
            {meeting.status === 'FAILED'
              ? '처리에 실패했습니다.'
              : '처리 중입니다. 완료되면 자동으로 표시됩니다.'}
          </p>
        ) : tab === 'note' ? (
          note === undefined ? (
            <p className="muted">불러오는 중…</p>
          ) : (
            <pre className="md">{note}</pre>
          )
        ) : transcript === undefined ? (
          <p className="muted">불러오는 중…</p>
        ) : (
          <pre className="md">{transcript}</pre>
        )}
      </div>
    </div>
  );
}
