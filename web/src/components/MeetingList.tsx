/**
 * The meeting list — the app's primary navigation.
 *
 * The calendar grid was originally the main surface, which was backwards: the
 * common task is reading the note of a meeting that just finished, not browsing
 * a week. So this is a dense, scannable list of recent meetings, newest first,
 * grouped by day.
 */
import { useMemo, useState } from 'react';
import type { MeetingSummary } from '../api';
import { scopeLabel, scopesOf } from '../scopes';
import { formatDuration, kstDayKey, kstTime, kstToday } from '../time';
import { StatusBadge } from './StatusBadge';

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

  return (
    <div className="mlist">
      <div className="mlist-search">
        <input
          type="search"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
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

      <div className="mlist-body">
        {total === 0 && (
          <p className="muted mlist-empty">
            {query.trim()
              ? '검색 결과가 없습니다.'
              : scopeFilter
                ? `${scopeLabel(scopeFilter)} 회의가 없습니다.`
                : '아직 회의가 없습니다.'}
          </p>
        )}

        {groups.map(([dayKey, list]) => (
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
                <span className="mi-bar" aria-hidden>
                  {scopes.map((s) => (
                    <i key={s} style={{ background: colors[s] }} />
                  ))}
                </span>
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
