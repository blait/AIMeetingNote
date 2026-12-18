/**
 * The meeting list — the app's primary navigation.
 *
 * The calendar grid was originally the main surface, which was backwards: the
 * common task is reading the note of a meeting that just finished, not browsing
 * a week. So this is a dense, scannable list of recent meetings, newest first,
 * grouped by day.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode, Ref } from 'react';
import { api } from '../api';
import type { MeetingSummary, SearchPassage, SearchResponse } from '../api';
import { scopeLabel, scopesOf } from '../scopes';
import { formatDuration, kstDayKey, kstTime, kstToday } from '../time';
import { ScopeBar } from './ScopeBar';
import { StatusBadge } from './StatusBadge';
import { ListSkeleton } from './Skeleton';

interface Props {
  meetings: MeetingSummary[];
  selectedId?: string;
  query: string;
  onQueryChange: (value: string) => void;
  onSelect: (meeting: MeetingSummary) => void;
  /** Scopes to offer in the filter and the colour editor, in display order. */
  scopes: string[];
  /** A colour for every scope in `scopes`. */
  colors: Record<string, string>;
  /** The scope the list is narrowed to; empty for every scope. */
  scopeFilter: string;
  onScopeFilterChange: (scope: string) => void;
  /** Saves the whole colour map; rejects with a message the editor shows. */
  onSaveColors: (colors: Record<string, string>) => Promise<void>;
  /** How far back the list reaches; the full-text search looks just as far. */
  windowDays: number;
  /** The first load is still under way: show placeholders, not "no meetings". */
  loading?: boolean;
  /** The scrolling body, for pull to refresh. */
  bodyRef?: Ref<HTMLDivElement>;
  /** The pull-to-refresh indicator, shown above the rows. */
  pull?: ReactNode;
}

/** Waits this long after the last keystroke before asking the server. */
const SEARCH_DEBOUNCE_MS = 350;
/** After this long without an answer, say the server is waking up. */
const SLOW_MS = 3_000;
/** The search server sleeps after 10 idle minutes; waking it more often than this is pointless. */
const WARM_EVERY_MS = 5 * 60_000;
let lastWarm = 0;

/**
 * Wakes the search server when the search box gets focus, so a search typed after
 * a quiet spell does not wait the ~20 s it takes to start.
 */
function warmSearch() {
  if (Date.now() - lastWarm < WARM_EVERY_MS) return;
  lastWarm = Date.now();
  api.warmSearch().catch(() => undefined);
}

const fmtAt = (sec: number) => {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};

function where(p: SearchPassage): string {
  if (p.kind === 'title') return '제목';
  if (p.kind === 'note') return '노트';
  const who = p.speakers?.length ? ` · ${p.speakers.join(', ')}` : '';
  return `전사문 ${fmtAt(p.startSec ?? 0)}${who}`;
}

/** «matched» words as <mark>, everything else as text — never as HTML. */
function Excerpt({ text }: { text: string }) {
  const parts = text.split(/(«[^»]*»)/g).filter(Boolean);
  return (
    <>
      {parts.map((part, i) =>
        part.startsWith('«') && part.endsWith('»') ? <mark key={i}>{part.slice(1, -1)}</mark> : <span key={i}>{part}</span>,
      )}
    </>
  );
}

/** "오늘"/"어제" read faster than a date for the meetings people actually want. */
function dayLabel(dayKey: string): string {
  const today = kstToday();
  if (dayKey === today) return '오늘';

  const dayMs = 24 * 60 * 60 * 1000;
  const yesterday = kstDayKey(Date.parse(`${today}T00:00:00+09:00`) - dayMs);
  if (dayKey === yesterday) return '어제';

  const [, m, d] = dayKey.split('-');
  const weekday = new Intl.DateTimeFormat('ko-KR', {
    timeZone: 'Asia/Seoul',
    weekday: 'short',
  }).format(new Date(Date.parse(`${dayKey}T12:00:00+09:00`)));
  return `${Number(m)}월 ${Number(d)}일 (${weekday})`;
}

export function MeetingList({
  meetings,
  selectedId,
  query,
  onQueryChange,
  onSelect,
  scopes,
  colors,
  scopeFilter,
  onScopeFilterChange,
  onSaveColors,
  windowDays,
  loading,
  bodyRef,
  pull,
}: Props) {
  /** The colour editor's working copy; undefined while it is closed. */
  const [draft, setDraft] = useState<Record<string, string>>();
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string>();

  /** How many loaded meetings each scope reaches, for the dropdown. */
  const counts = useMemo(() => {
    const out = new Map<string, number>();
    for (const m of meetings) for (const s of scopesOf(m)) out.set(s, (out.get(s) ?? 0) + 1);
    return out;
  }, [meetings]);

  const groups = useMemo(() => {
    const inScope = scopeFilter ? meetings.filter((m) => scopesOf(m).includes(scopeFilter)) : meetings;
    const needle = query.trim().toLowerCase();
    const filtered = needle
      ? inScope.filter((m) =>
          [m.title, m.originalFilename, m.notePreview, ...(m.attendees ?? [])]
            .filter(Boolean)
            .some((field) => field!.toLowerCase().includes(needle)),
        )
      : inScope;

    // Newest first: the meeting you want is nearly always the last one.
    const sorted = [...filtered].sort((a, b) => b.startUtc.localeCompare(a.startUtc));

    const byDay = new Map<string, MeetingSummary[]>();
    for (const m of sorted) {
      const key = kstDayKey(m.startUtc);
      const list = byDay.get(key) ?? [];
      list.push(m);
      byDay.set(key, list);
    }
    return [...byDay.entries()];
  }, [meetings, query, scopeFilter]);

  const total = groups.reduce((n, [, list]) => n + list.length, 0);

  /**
   * The server's full-text search: notes and transcripts in full, by words and by
   * meaning. Until it answers (or if it cannot), the list above filters what is
   * already loaded by title and preview, so typing always shows something at once.
   */
  const [found, setFound] = useState<{ key: string; result?: SearchResponse; error?: string }>();
  const [slow, setSlow] = useState(false);
  const latest = useRef('');
  const trimmed = query.trim();
  const searchKey = `${trimmed}\u0000${scopeFilter}`;
  useEffect(() => {
    latest.current = searchKey;
    if (!trimmed) {
      setFound(undefined);
      return;
    }
    setSlow(false);
    const ask = () => api.search({ q: trimmed, team: scopeFilter || undefined, days: windowDays });
    const slowTimer = setTimeout(() => latest.current === searchKey && setSlow(true), SEARCH_DEBOUNCE_MS + SLOW_MS);
    const timer = setTimeout(() => {
      // One retry: a first search after a quiet spell can run out of time while the
      // server starts; by the second attempt it is up.
      ask()
        .catch(() => (latest.current === searchKey ? ask() : Promise.reject(new Error('superseded'))))
        .then((result) => latest.current === searchKey && setFound({ key: searchKey, result }))
        .catch((err: Error) => latest.current === searchKey && setFound({ key: searchKey, error: err.message }));
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      clearTimeout(slowTimer);
    };
  }, [searchKey, trimmed, scopeFilter, windowDays]);

  const current = found?.key === searchKey ? found : undefined;
  const byId = useMemo(() => new Map(meetings.map((m) => [m.meetingId, m])), [meetings]);
  /** Server hits that are in the loaded list (so they can be opened), then local title matches it missed. */
  const ranked = useMemo(() => {
    if (!current?.result) return undefined;
    const hits = current.result.results
      .map((h) => ({ meeting: byId.get(h.meetingId), passages: h.passages }))
      .filter((h): h is { meeting: MeetingSummary; passages: SearchPassage[] } => !!h.meeting);
    const seen = new Set(hits.map((h) => h.meeting.meetingId));
    // Not in the index yet (still being processed, or just renamed): still findable by title.
    const extra = groups.flatMap(([, list]) => list).filter((m) => !seen.has(m.meetingId));
    return [...hits, ...extra.map((meeting) => ({ meeting, passages: [] as SearchPassage[] }))];
  }, [current, byId, groups]);

  return (
    <div className="mlist">
      <div className="mlist-search">
        <input
          type="search"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          onFocus={warmSearch}
          placeholder="회의 검색"
          aria-label="회의 검색"
        />
        <div className="mlist-scope">
          {scopeFilter && <span className="scope-dot" style={{ background: colors[scopeFilter] }} aria-hidden />}
          <select
            value={scopeFilter}
            onChange={(e) => onScopeFilterChange(e.target.value)}
            aria-label="공유 범위로 거르기"
          >
            <option value="">모든 공유 범위 ({meetings.length})</option>
            {scopes.map((s) => (
              <option key={s} value={s}>
                {scopeLabel(s)} ({counts.get(s) ?? 0})
              </option>
            ))}
          </select>
          <button
            className={`ghost small ${draft ? 'on' : ''}`}
            onClick={() => {
              setSaveError(undefined);
              setDraft(draft ? undefined : { ...colors });
            }}
            title="공유 범위별 색상 지정"
          >
            색상
          </button>
        </div>

        {draft && (
          <div className="scope-colors">
            {scopes.map((s) => (
              <label key={s}>
                <input
                  type="color"
                  value={draft[s] ?? colors[s] ?? '#8b93a1'}
                  onChange={(e) => setDraft({ ...draft, [s]: e.target.value })}
                />
                <span>{scopeLabel(s)}</span>
              </label>
            ))}
            {saveError && <div className="alert error">{saveError}</div>}
            <div className="cf-actions">
              <button
                className="primary small"
                disabled={saving}
                onClick={() => {
                  setSaving(true);
                  setSaveError(undefined);
                  // The whole map, defaults included, so a colour seen once stays put
                  // when teams are added later.
                  onSaveColors({ ...colors, ...draft })
                    .then(() => setDraft(undefined))
                    .catch((err: Error) => setSaveError(err.message))
                    .finally(() => setSaving(false));
                }}
              >
                저장
              </button>
              <button className="ghost small" disabled={saving} onClick={() => setDraft(undefined)}>
                취소
              </button>
            </div>
          </div>
        )}
      </div>

      <div className="mlist-body" ref={bodyRef}>
        {pull}
        {trimmed && (
          <div className="mlist-searchstate muted small">
            {current?.result
              ? `제목·노트·전사문에서 ${ranked?.length ?? 0}건`
              : current?.error
                ? '본문 검색을 못 했습니다. 제목과 미리보기에서만 찾았습니다.'
                : slow
                  ? '검색 서버를 깨우는 중… 한동안 안 쓰면 첫 검색은 20초쯤 걸립니다'
                  : '노트와 전사문까지 찾는 중…'}
          </div>
        )}

        {ranked ? (
          ranked.length === 0 ? (
            <p className="muted mlist-empty">검색 결과가 없습니다.</p>
          ) : (
            <div className="mlist-group">
              {ranked.map(({ meeting: m, passages }) => {
                const scopes = scopesOf(m);
                return (
                  <button
                    key={m.meetingId}
                    className={`mlist-item ${selectedId === m.meetingId ? 'sel' : ''} s-${m.status.toLowerCase()}`}
                    onClick={() => onSelect(m)}
                  >
                    <ScopeBar scopes={scopes} colors={colors} className="mi-bar" />
                    <div className="mi-top">
                      <span className="mi-time">{dayLabel(kstDayKey(m.startUtc))} {kstTime(m.startUtc)}</span>
                      <span className="mi-scopes">
                        {scopes.map((s) => (
                          <span key={s} className="mi-scope">
                            <span className="scope-dot" style={{ background: colors[s] }} />
                            {scopeLabel(s)}
                          </span>
                        ))}
                      </span>
                    </div>
                    <div className="mi-title">{m.title ?? m.originalFilename ?? '제목 없음'}</div>
                    {passages.map((p, i) => (
                      <div key={i} className={`mi-hit ${p.match === 'meaning' ? 'meaning' : ''}`}>
                        <span className="mi-hit-where">
                          {where(p)}
                          {p.match === 'meaning' && ' · 뜻이 비슷한 곳'}
                        </span>
                        <span className="mi-hit-text">
                          <Excerpt text={p.text} />
                        </span>
                      </div>
                    ))}
                  </button>
                );
              })}
            </div>
          )
        ) : null}

        {loading && !trimmed && <ListSkeleton />}

        {!loading && !ranked && total === 0 && (
          <p className="muted mlist-empty">
            {query.trim()
              ? '검색 결과가 없습니다.'
              : scopeFilter
                ? `${scopeLabel(scopeFilter)} 회의가 없습니다.`
                : '아직 회의가 없습니다.'}
          </p>
        )}

        {!ranked && groups.map(([dayKey, list]) => (
          <div key={dayKey} className="mlist-group">
            <div className="mlist-day">{dayLabel(dayKey)}</div>
            {list.map((m) => {
              const scopes = scopesOf(m);
              return (
              <button
                key={m.meetingId}
                className={`mlist-item ${selectedId === m.meetingId ? 'sel' : ''} s-${m.status.toLowerCase()}`}
                onClick={() => onSelect(m)}
              >
                {/* Who can read it, at a glance: one band per scope, top to bottom. */}
                <ScopeBar scopes={scopes} colors={colors} className="mi-bar" />
                <div className="mi-top">
                  <span className="mi-time">{kstTime(m.startUtc)}</span>
                  {m.durationSec ? (
                    <span className="mi-dur">{formatDuration(m.durationSec)}</span>
                  ) : null}
                  {m.status !== 'DONE' && <StatusBadge status={m.status} />}
                  <span className="mi-scopes">
                    {scopes.map((s) => (
                      <span
                        key={s}
                        className="mi-scope"
                        title={s === 'personal' ? '나만 볼 수 있습니다' : `${s} 팀원 모두가 볼 수 있습니다`}
                      >
                        <span className="scope-dot" style={{ background: colors[s] }} />
                        {scopeLabel(s)}
                      </span>
                    ))}
                  </span>
                </div>
                <div className="mi-title">{m.title ?? m.originalFilename ?? '제목 없음'}</div>
                {/* A snippet makes the list scannable without opening each note. */}
                {m.status === 'DONE' && m.notePreview && (
                  <div className="mi-preview">
                    {m.notePreview.replace(/[#*|`\-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 90)}
                  </div>
                )}
              </button>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}
