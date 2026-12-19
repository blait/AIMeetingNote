/** Detail panel: transcript, generated note, speaker naming, and schedule edits. */
import { lazy, memo, Suspense, useEffect, useState } from 'react';
import { NoteSkeleton, TranscriptSkeleton } from './Skeleton';
import { api, ApiError } from '../api';
import type { MeetingSummary, Session, Side, TurnsResponse } from '../api';
import { formatDuration, fromLocalInputValue, kstDateTime, toLocalInputValue } from '../time';
import { StatusBadge } from './StatusBadge';
import { Markdown } from './Markdown';
import { ChatTranscript } from './ChatTranscript';
import { PipelineProgress } from './PipelineProgress';
import type { ReloadHandle } from './PullToRefresh';

/**
 * The WYSIWYG editor is code-split: it is four times the size of the whole rest
 * of the app, and reading a note is far more common than editing one.
 */
const NoteEditor = lazy(() =>
  import('./NoteEditor').then((m) => ({ default: m.NoteEditor })),
);

interface Props {
  meeting: MeetingSummary;
  /** True on a shared calendar, where "who uploaded this" is worth showing. */
  showOwner?: boolean;
  /** Scope id → colour, so the badges match the list. */
  scopeColors?: Record<string, string>;
  /** The signed-in user, for deciding who may reassign the team. */
  session?: Session;
  onChanged: () => void;
  onClose: () => void;
  /** Where to put this panel's reload, for pull to refresh. */
  reload?: ReloadHandle;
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

/**
 * Wrapped in `memo` because the meetings list is polled every few seconds while a
 * recording is processing. Without it, every poll re-rendered this panel — including
 * the note someone was reading, which visibly flickered. `App` keeps object identity
 * for unchanged meetings, so this comparison actually holds.
 */
export const MeetingPanel = memo(function MeetingPanel({
  meeting,
  showOwner,
  session,
  scopeColors,
  onChanged,
  onClose,
  reload,
}: Props) {
  const [tab, setTab] = useState<Tab>('note');
  const [note, setNote] = useState<string>();
  // Turns rather than rendered markdown: the transcript is shown as chat bubbles,
  // which need each turn separately to group runs and colour by speaker.
  const [turns, setTurns] = useState<TurnsResponse>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);

  // Editing the note keeps its own draft, so an accidental tab switch or a
  // background refresh cannot discard typing in progress.
  const [editingNote, setEditingNote] = useState(false);
  const [noteDraft, setNoteDraft] = useState('');
  const [savingNote, setSavingNote] = useState(false);

  const [speakerDraft, setSpeakerDraft] = useState<Record<string, string>>({});
  const [sideDraft, setSideDraft] = useState<Record<string, Side>>({});
  const [titleDraft, setTitleDraft] = useState('');
  const [startDraft, setStartDraft] = useState('');
  const [attendeesDraft, setAttendeesDraft] = useState('');
  const [teamDraft, setTeamDraft] = useState<string[]>([]);
  const [pickingScope, setPickingScope] = useState(false);
  const [renamingTitle, setRenamingTitle] = useState(false);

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

  /**
   * Resets every draft when a *different* meeting is selected.
   *
   * Keyed on a string, not on the fields themselves. `speakerMap`, `attendees` and
   * `teams` are an object and two arrays, so React compared them by reference: every
   * poll of the meetings list handed over fresh ones, this effect re-ran, and clearing
   * `note` forced a refetch that rebuilt the panel. That was the flicker people saw
   * while a recording was being transcribed.
   *
   * The key still covers the fields a user can edit, so an actual change — renaming a
   * speaker, moving the schedule — reseeds the drafts as before.
   */
  const identity = [
    meeting.meetingId,
    meeting.title ?? '',
    meeting.startUtc,
    (meeting.attendees ?? []).join(','),
    JSON.stringify(meeting.speakerMap ?? {}),
    JSON.stringify(meeting.speakerSides ?? {}),
    (meeting.teams ?? [meeting.teamId ?? '']).join(','),
  ].join('|');

  useEffect(() => {
    setNote(undefined);
    setTurns(undefined);
    setError(undefined);
    setEditing(false);
    setEditingNote(false);
    setPickingScope(false);
    setRenamingTitle(false);
    setSpeakerDraft(meeting.speakerMap ?? {});
    setSideDraft(meeting.speakerSides ?? {});
    setTitleDraft(meeting.title ?? '');
    setStartDraft(toLocalInputValue(meeting.startUtc));
    setAttendeesDraft((meeting.attendees ?? []).join(', '));
    // An empty draft means private, which is why it is not seeded with 'personal'.
    setTeamDraft(sharedTeams);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [identity]);

  useEffect(() => {
    if (meeting.status !== 'DONE') return;
    let cancelled = false;

    void (async () => {
      try {
        if (tab === 'note' && note === undefined) {
          const text = await api.note(meeting.meetingId);
          if (!cancelled) setNote(text);
        }
        if (tab === 'transcript' && turns === undefined) {
          const res = await api.turns(meeting.meetingId);
          if (!cancelled) setTurns(res);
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
  }, [tab, meeting.meetingId, meeting.status, note, turns]);

  // Pull to refresh: fetch again, in place, what is shown or was loaded, so the tab and
  // the scroll position stay. A note being edited is left alone; its draft is the user's.
  useEffect(() => {
    if (!reload) return;
    let live = true;
    const fn = async () => {
      if (meeting.status !== 'DONE') return;
      const id = meeting.meetingId;
      const missing = (err: unknown) => {
        if (err instanceof ApiError && err.status === 404) return undefined;
        throw err;
      };
      try {
        const [text, res] = await Promise.all([
          (tab === 'note' || note !== undefined) && !editingNote ? api.note(id).catch(missing) : undefined,
          tab === 'transcript' || turns !== undefined ? api.turns(id).catch(missing) : undefined,
        ]);
        if (!live) return;
        if (text !== undefined) setNote(text);
        if (res !== undefined) setTurns(res);
        setError(undefined);
      } catch (err) {
        if (live) setError((err as Error).message);
      }
    };
    reload.current = fn;
    return () => {
      live = false;
      if (reload.current === fn) reload.current = undefined;
    };
  }, [reload, tab, meeting.meetingId, meeting.status, note, turns, editingNote]);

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

  /**
   * Saves a renamed title.
   *
   * Sends only the title, so renaming cannot disturb the schedule or attendees — the
   * schedule form saves all three together and would write back whatever happened to
   * be in its drafts.
   *
   * An empty title is treated as "cancel": the generated title is better than nothing,
   * and clearing the field is far more likely to be a mistake than an intention.
   */
  async function saveTitle() {
    const next = titleDraft.trim();
    setRenamingTitle(false);
    if (!next || next === (meeting.title ?? '')) {
      setTitleDraft(meeting.title ?? '');
      return;
    }
    await run(() => api.update(meeting.meetingId, { title: next }));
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
        {/* The title is editable where it is read. It was already editable inside the
            "일정" form, but nobody looks for a rename control under a form labelled
            schedule — the same mistake the sharing control made before it moved here. */}
        <div className="ph-row">
          {renamingTitle ? (
            <input
              className="title-input"
              value={titleDraft}
              autoFocus
              aria-label="회의 제목"
              onChange={(e) => setTitleDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void saveTitle();
                if (e.key === 'Escape') {
                  setTitleDraft(meeting.title ?? '');
                  setRenamingTitle(false);
                }
              }}
              // Clicking away saves rather than discarding: losing a typed title to a
              // stray click is the more annoying failure.
              onBlur={() => void saveTitle()}
            />
          ) : (
            <h2
              className="title-editable"
              title="클릭하면 제목을 바꿉니다"
              onClick={() => {
                setTitleDraft(meeting.title ?? meeting.originalFilename ?? '');
                setRenamingTitle(true);
              }}
            >
              {meeting.title ?? meeting.originalFilename ?? '녹음'}
            </h2>
          )}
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
                <span className="scope-dot" style={{ background: scopeColors?.personal }} />
                🔒 나만 보기
              </span>
            ) : (
              sharedTeams.map((t) => (
                <span key={t} className="scope shared" title={`${t} 팀원 모두가 볼 수 있습니다`}>
                  <span className="scope-dot" style={{ background: scopeColors?.[t] }} />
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
                    <span className="scope-dot" style={{ background: scopeColors?.[t] }} />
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
                  <span className="scope-dot" style={{ background: scopeColors?.personal }} />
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
                {/* Customers on the left of the transcript, AWS on the right. */}
                <select
                  aria-label={`${label} 소속`}
                  value={sideDraft[label] ?? 'unknown'}
                  onChange={(e) => setSideDraft((prev) => ({ ...prev, [label]: e.target.value as Side }))}
                >
                  <option value="customer">고객</option>
                  <option value="aws">AWS</option>
                  <option value="unknown">모름</option>
                </select>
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
                  // Sides go only when someone changed one: an untouched draft must not
                  // pin the model's guess as if a person had chosen it.
                  const sidesChanged = JSON.stringify(sideDraft) !== JSON.stringify(meeting.speakerSides ?? {});
                  await api.renameSpeakers(meeting.meetingId, speakerDraft, sidesChanged ? sideDraft : undefined);
                  setTurns(undefined); // refetch with the new labels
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
          disabled={tab === 'note' ? note === undefined : turns === undefined}
          onClick={() => {
            // The transcript is structured now, so flatten it back to something
            // pasteable rather than copying nothing.
            const text =
              tab === 'note'
                ? note
                : turns?.turns
                    .map((t) => `${turns.speakerMap[t.speaker] ?? t.speaker}: ${t.text}`)
                    .join('\n');
            if (text) void navigator.clipboard.writeText(text);
          }}
          title="전문을 클립보드로 복사"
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
          <>
            <PipelineProgress status={meeting.status} />
            {meeting.status === 'FAILED' ? (
              meeting.failureReason ? (
                <p className="muted small">{meeting.failureReason}</p>
              ) : null
            ) : (
              <p className="muted small">완료되면 자동으로 표시됩니다.</p>
            )}
          </>
        ) : tab === 'note' ? (
          note === undefined ? (
            <NoteSkeleton />
          ) : editingNote ? (
            <div className="note-editor">
              <div className="ne-bar">
                <span className="muted small">
                  서식은 자동으로 적용됩니다. <code>/</code> 를 입력하면 제목·목록·표를 넣을 수 있습니다.
                </span>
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
              <Suspense fallback={<NoteSkeleton />}>
                <NoteEditor markdown={noteDraft} onChange={setNoteDraft} />
              </Suspense>
            </div>
          ) : (
            <Markdown source={note} />
          )
        ) : turns === undefined ? (
          <TranscriptSkeleton />
        ) : (
          <ChatTranscript
            turns={turns.turns}
            speakerMap={turns.speakerMap}
            speakerSides={turns.speakerSides}
            refined={turns.refined}
            refineFailed={turns.refineFailed}
          />
        )}
      </div>
    </div>
  );
});
