/**
 * The meeting list — the app's primary navigation.
 *
 * The calendar grid was originally the main surface, which was backwards: the
 * common task is reading the note of a meeting that just finished, not browsing
 * a week. So this is a dense, scannable list of recent meetings, newest first,
 * grouped by day.
 */
import { useMemo } from 'react';
import type { MeetingSummary } from '../api';
import { formatDuration, kstDayKey, kstTime, kstToday } from '../time';
import { StatusBadge } from './StatusBadge';

interface Props {
  meetings: MeetingSummary[];
  selectedId?: string;
  query: string;
  onQueryChange: (value: string) => void;
  onSelect: (meeting: MeetingSummary) => void;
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
}: Props) {
  const groups = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const filtered = needle
      ? meetings.filter((m) =>
          [m.title, m.originalFilename, m.notePreview, ...(m.attendees ?? [])]
            .filter(Boolean)
            .some((field) => field!.toLowerCase().includes(needle)),
        )
      : meetings;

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
  }, [meetings, query]);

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
      </div>

      <div className="mlist-body">
        {total === 0 && (
          <p className="muted mlist-empty">
            {query.trim() ? '검색 결과가 없습니다.' : '아직 회의가 없습니다.'}
          </p>
        )}

        {groups.map(([dayKey, list]) => (
          <div key={dayKey} className="mlist-group">
            <div className="mlist-day">{dayLabel(dayKey)}</div>
            {list.map((m) => (
              <button
                key={m.meetingId}
                className={`mlist-item ${selectedId === m.meetingId ? 'sel' : ''} s-${m.status.toLowerCase()}`}
                onClick={() => onSelect(m)}
              >
                <div className="mi-top">
                  <span className="mi-time">{kstTime(m.startUtc)}</span>
                  {m.durationSec ? (
                    <span className="mi-dur">{formatDuration(m.durationSec)}</span>
                  ) : null}
                  {m.status !== 'DONE' && <StatusBadge status={m.status} />}
                </div>
                <div className="mi-title">
                  {/* A private meeting is worth flagging inline: everything else
                      in a shared calendar is visible to the whole team. */}
                  {m.teamId?.startsWith('personal-') && (
                    <span className="mi-lock" title="나만 볼 수 있습니다">
                      🔒{' '}
                    </span>
                  )}
                  {m.title ?? m.originalFilename ?? '제목 없음'}
                </div>
                {/* A snippet makes the list scannable without opening each note. */}
                {m.status === 'DONE' && m.notePreview && (
                  <div className="mi-preview">
                    {m.notePreview.replace(/[#*|`\-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 90)}
                  </div>
                )}
              </button>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
