/** Detail panel: transcript, generated note, speaker naming, and schedule edits. */
import { useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import type { MeetingSummary, Session } from '../api';
import { formatDuration, fromLocalInputValue, kstDateTime, toLocalInputValue } from '../time';
import { StatusBadge } from './StatusBadge';
import { Markdown } from './Markdown';

interface Props {
  meeting: MeetingSummary;
  /** True on a shared calendar, where "who uploaded this" is worth showing. */
  showOwner?: boolean;
  /** The signed-in user, for deciding who may reassign the team. */
  session?: Session;
  onChanged: () => void;
  onClose: () => void;
}

type Tab = 'note' | 'transcript';

const TIME_SOURCE_HINT: Record<string, string> = {
  mvhd: '녹음 파일 내부 메타데이터에서 읽은 실제 녹음 시각',
  user: '직접 입력한 시각',
  recorder: '브라우저 녹음 시작 시각',
  upload: '업로드 시각에서 역산한 추정치',
};

const TIME_SOURCE_LABEL: Record<string, string> = {
  mvhd: '파일 메타데이터 기준',
  user: '직접 입력',
  recorder: '녹음 시각',
  upload: '업로드 시각 추정',
};

export function MeetingPanel({ meeting, showOwner, session, onChanged, onClose }: Props) {
  const [tab, setTab] = useState<Tab>('note');
  const [note, setNote] = useState<string>();
  const [transcript, setTranscript] = useState<string>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);

  // Editing the note keeps its own draft, so an accidental tab switch or a
  // background refresh cannot discard typing in progress.
  const [editingNote, setEditingNote] = useState(false);
  const [noteDraft, setNoteDraft] = useState('');
  const [savingNote, setSavingNote] = useState(false);

  const [speakerDraft, setSpeakerDraft] = useState<Record<string, string>>({});
  const [titleDraft, setTitleDraft] = useState('');
  const [startDraft, setStartDraft] = useState('');
  const [attendeesDraft, setAttendeesDraft] = useState('');
  const [teamDraft, setTeamDraft] = useState<string[]>([]);
  const [pickingScope, setPickingScope] = useState(false);

  // Every team the meeting reaches, tolerating records written before `teams`.
  const allTeams = meeting.teams?.length
    ? meeting.teams
    : meeting.teamId
      ? [meeting.teamId]
      : [];
  const isPrivate = allTeams.some((t) => t.startsWith('personal-'));
  const sharedTeams = allTeams.filter((t) => !t.startsWith('personal-'));

  // Changing visibility is the uploader's call, or an admin's.
  const canReassign =
    !!session && (meeting.ownerEmail === session.email || session.isAdmin);

  // Reset every draft when a different meeting is selected.
  useEffect(() => {
    setNote(undefined);
    setTranscript(undefined);
    setError(undefined);
    setEditing(false);
    setEditingNote(false);
    setPickingScope(false);
    setSpeakerDraft(meeting.speakerMap ?? {});
    setTitleDraft(meeting.title ?? '');
    setStartDraft(toLocalInputValue(meeting.startUtc));
    setAttendeesDraft((meeting.attendees ?? []).join(', '));
    // An empty draft means private, which is why it is not seeded with 'personal'.
    setTeamDraft(sharedTeams);
  }, [
    meeting.meetingId,
    meeting.speakerMap,
    meeting.title,
    meeting.startUtc,
    meeting.attendees,
    meeting.teamId,
    meeting.teams,
  ]);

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
        // A 404 here just means the artifact is not written yet.
        if (!cancelled && !(err instanceof ApiError && err.status === 404)) {
          setError((err as Error).message);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [tab, meeting.meetingId, meeting.status, note, transcript]);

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

  function saveSchedule() {
    const startUtc = fromLocalInputValue(startDraft);
    if (!startUtc) {
      setError('시작 일시 형식이 올바르지 않습니다.');
      return;
    }
    void run(async () => {
      await api.update(meeting.meetingId, {
        title: titleDraft.trim(),
        startUtc,
        attendees: attendeesDraft
          .split(',')
          .map((a) => a.trim())
          .filter(Boolean),
      });
      setEditing(false);
    });
  }

  return (
    <div className="panel">
      <header className="panel-head">
        <div className="ph-row">
          <h2>{meeting.title ?? meeting.originalFilename ?? '녹음'}</h2>
          <button className="ghost icon" onClick={onClose} aria-label="닫기">
            ✕
          </button>
        </div>
        <div className="meta">
          <StatusBadge status={meeting.status} />
          <span>{kstDateTime(meeting.startUtc)}</span>
          {meeting.durationSec ? <span>{formatDuration(meeting.durationSec)}</span> : null}
          {/* Provenance matters: an inferred time should not read like a known one. */}
          {meeting.timeSource && (
            <span className="hint" title={TIME_SOURCE_HINT[meeting.timeSource]}>
              {TIME_SOURCE_LABEL[meeting.timeSource]}
            </span>
          )}
          {meeting.noteEditedAt && (
            <span className="hint" title={`${kstDateTime(meeting.noteEditedAt)}에 직접 수정`}>
              직접 수정됨
            </span>
          )}
        </div>
        {meeting.attendees?.length ? (
          <div className="meta">참석자: {meeting.attendees.join(', ')}</div>
        ) : null}
        {showOwner && meeting.ownerEmail ? (
          <div className="meta">올린 사람: {meeting.ownerEmail}</div>
        ) : null}
        {/* Who can see this note is the kind of thing that must never be guessed,
            and changing it belongs right here rather than inside a form labelled
            "일정" where nobody would look for it. */}
        {allTeams.length > 0 && (
          <div className="meta scope-row">
            {isPrivate ? (
              <span className="scope private" title="나만 볼 수 있습니다">
                🔒 나만 보기
              </span>
            ) : (
              sharedTeams.map((t) => (
                <span key={t} className="scope shared" title={`${t} 팀원 모두가 볼 수 있습니다`}>
                  👥 {t}
                </span>
              ))
            )}

            {canReassign && !pickingScope && (
              <button className="ghost small" onClick={() => setPickingScope(true)}>
                공유 범위 변경
              </button>
            )}

            {canReassign && pickingScope && (
              <div className="scope-pick">
                <p className="muted small">
                  공유할 팀을 고르세요. 여러 팀을 선택하면 모두의 캘린더에 나타납니다.
                </p>
                {(session?.teams ?? []).map((t) => (
                  <label key={t}>
                    <input
                      type="checkbox"
                      checked={teamDraft.includes(t)}
                      disabled={busy}
                      onChange={(e) =>
                        setTeamDraft((prev) =>
                          e.target.checked ? [...prev, t] : prev.filter((x) => x !== t),
                        )
                      }
                    />
                    <span>👥 {t} 팀 전체</span>
                  </label>
                ))}
                <label className="scope-private-option">
                  <input
                    type="radio"
                    name="scope-private"
                    checked={teamDraft.length === 0}
                    disabled={busy}
                    // Clearing every team means private; the two cannot combine.
                    onChange={() => setTeamDraft([])}
                  />
                  <span>🔒 나만 보기 (공유 안 함)</span>
                </label>
                <div className="cf-actions">
                  <button
                    className="primary small"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await api.update(meeting.meetingId, {
                          teams: teamDraft.length > 0 ? teamDraft : ['personal'],
                        });
                        setPickingScope(false);
                      })
                    }
                  >
                    적용
                  </button>
                  <button className="ghost small" disabled={busy} onClick={() => setPickingScope(false)}>
                    취소
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </header>

      {meeting.status === 'FAILED' && meeting.failureReason && (
        <div className="alert error">{meeting.failureReason}</div>
      )}
      {error && <div className="alert error">{error}</div>}

      {editing ? (
        <div className="edit-form">
          <label>
            <span>회의명</span>
            <input value={titleDraft} onChange={(e) => setTitleDraft(e.target.value)} />
          </label>
          <label>
            <span>시작 일시</span>
            <input
              type="datetime-local"
              value={startDraft}
              onChange={(e) => setStartDraft(e.target.value)}
            />
          </label>
          <label>
            <span>참석자</span>
            <input
              value={attendeesDraft}
              onChange={(e) => setAttendeesDraft(e.target.value)}
              placeholder="쉼표로 구분"
            />
          </label>
          <div className="cf-actions">
            <button className="primary" disabled={busy} onClick={saveSchedule}>
              저장
            </button>
            <button className="ghost" onClick={() => setEditing(false)}>
              취소
            </button>
          </div>
        </div>
      ) : null}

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
            {/* Attendees double as suggestions, which is the point of collecting them. */}
            <datalist id="attendee-list">
              {(meeting.attendees ?? []).map((a) => (
                <option key={a} value={a} />
              ))}
            </datalist>
            <button
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await api.renameSpeakers(meeting.meetingId, speakerDraft);
                  setTranscript(undefined); // refetch with the new labels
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
        <button
          className="ghost small"
          disabled={tab === 'note' ? note === undefined : transcript === undefined}
          onClick={() => {
            const text = tab === 'note' ? note : transcript;
            if (text) void navigator.clipboard.writeText(text);
          }}
          title="마크다운 원문을 클립보드로 복사"
        >
          복사
        </button>
        <span className="spacer" />
        {tab === 'note' && note !== undefined && !editingNote && (
          <button
            className="ghost small"
            onClick={() => {
              setNoteDraft(note);
              setEditingNote(true);
            }}
          >
            노트 수정
          </button>
        )}
        <button className="ghost small" onClick={() => setEditing((v) => !v)}>
          일정
        </button>
        {meeting.status === 'DONE' && (
          <button
            className="ghost small"
            disabled={busy || editingNote}
            onClick={() => {
              // Regeneration overwrites the note, so hand-written work needs a
              // confirmation before it is thrown away.
              if (
                meeting.noteEditedAt &&
                !window.confirm('직접 수정한 노트가 AI 생성 내용으로 덮어써집니다. 계속할까요?')
              ) {
                return;
              }
              void run(async () => {
                await api.regenerateNote(meeting.meetingId);
                setNote(undefined);
              });
            }}
          >
            노트 재생성
          </button>
        )}
        <button
          className="ghost small danger"
          disabled={busy}
          onClick={() => {
            if (!window.confirm('이 회의를 캘린더에서 삭제할까요?')) return;
            void run(async () => {
              await api.remove(meeting.meetingId);
              onClose();
            });
          }}
        >
          삭제
        </button>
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
          ) : editingNote ? (
            <div className="note-editor">
              <div className="ne-bar">
                <span className="muted small">마크다운으로 작성합니다</span>
                <span className="spacer" />
                <button
                  className="primary small"
                  disabled={savingNote || !noteDraft.trim()}
                  onClick={() => {
                    setSavingNote(true);
                    setError(undefined);
                    void api
                      .saveNote(meeting.meetingId, noteDraft)
                      .then(() => {
                        setNote(noteDraft);
                        setEditingNote(false);
                        onChanged();
                      })
                      .catch((err) => setError((err as Error).message))
                      .finally(() => setSavingNote(false));
                  }}
                >
                  {savingNote ? '저장 중…' : '저장'}
                </button>
                <button
                  className="ghost small"
                  disabled={savingNote}
                  onClick={() => {
                    if (noteDraft !== note && !window.confirm('수정한 내용을 버릴까요?')) return;
                    setEditingNote(false);
                  }}
                >
                  취소
                </button>
              </div>
              <textarea
                className="ne-input"
                value={noteDraft}
                onChange={(e) => setNoteDraft(e.target.value)}
                spellCheck={false}
                autoFocus
              />
            </div>
          ) : (
            <Markdown source={note} />
          )
        ) : transcript === undefined ? (
          <p className="muted">불러오는 중…</p>
        ) : (
          <Markdown source={transcript} />
        )}
      </div>
    </div>
  );
}
