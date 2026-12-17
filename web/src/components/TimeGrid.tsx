/**
 * The day and week views: an hour-ruled grid with meeting blocks placed and
 * sized by their actual start time and duration, like Outlook.
 *
 * Blocks are absolutely positioned within each day column; overlapping meetings
 * are laid out side by side so neither is hidden.
 */
import { useEffect, useMemo, useRef } from 'react';
import type { MeetingSummary } from '../api';
import { scopeBoxStyle, scopeLabel, scopesOf } from '../scopes';
import { DAY_MS, dayStartUtc, formatDuration, kstDayKey, kstTime, minutesIntoDay } from '../time';
import type { DayCell } from '../time';
import { ScopeBar } from './ScopeBar';
import { StatusBadge } from './StatusBadge';

/**
 * Pixels per hour. At 48 a 30-minute meeting was 24px — room for its start time
 * and nothing else. At 60 it holds the time and a line of title.
 */
const HOUR_PX = 60;
/**
 * Where the grid scrolls to on open. Showing midnight wastes the whole viewport
 * on hours nobody holds meetings in.
 */
const FIRST_USEFUL_HOUR = 8;
/** Blocks shorter than this are drawn this tall, enough for one line. */
const MIN_BLOCK_MIN = 20;
/** Line height of block text, in px; the title gets as many lines as fit. */
const LINE_PX = 14;
/** Vertical padding plus borders of a block, in px. */
const BLOCK_CHROME_PX = 8;

const WEEKDAY_NAMES = ['일', '월', '화', '수', '목', '금', '토'];

interface Props {
  days: DayCell[];
  meetings: MeetingSummary[];
  selectedId?: string;
  onSelect: (meeting: MeetingSummary) => void;
  /** Scope id → colour, the same map the list uses. */
  colors: Record<string, string>;
}

interface Placed {
  meeting: MeetingSummary;
  topMin: number;
  heightMin: number;
  /** Horizontal slot among mutually overlapping blocks. */
  column: number;
  columns: number;
}

/**
 * Assigns overlapping meetings to side-by-side columns.
 *
 * Meetings are swept in start order; a block reuses the first column whose last
 * occupant has already ended. Blocks that overlap therefore never share a
 * column, and a run of mutually overlapping blocks all report the same width.
 */
function place(meetings: MeetingSummary[], dayKey: string): Placed[] {
  const start = dayStartUtc(dayKey);
  const end = start + DAY_MS;

  const spans = meetings
    .map((meeting) => {
      const from = Date.parse(meeting.startUtc);
      const to = from + (meeting.durationSec ?? 0) * 1000;
      // Clip to this day so a meeting crossing midnight renders in both columns.
      const clippedFrom = Math.max(from, start);
      const clippedTo = Math.min(Math.max(to, from + 60_000), end);
      return {
        meeting,
        topMin: (clippedFrom - start) / 60_000,
        heightMin: Math.max((clippedTo - clippedFrom) / 60_000, MIN_BLOCK_MIN),
      };
    })
    .sort((a, b) => a.topMin - b.topMin);

  const placed: Placed[] = [];
  // Each cluster is a run of blocks that transitively overlap.
  let cluster: Placed[] = [];
  let clusterEnd = -Infinity;
  const columnEnds: number[] = [];

  const flush = () => {
    const width = columnEnds.length;
    for (const item of cluster) item.columns = width;
    placed.push(...cluster);
    cluster = [];
    columnEnds.length = 0;
    clusterEnd = -Infinity;
  };

  for (const span of spans) {
    if (span.topMin >= clusterEnd && cluster.length) flush();

    let column = columnEnds.findIndex((endMin) => endMin <= span.topMin);
    if (column === -1) {
      column = columnEnds.length;
      columnEnds.push(0);
    }
    const spanEnd = span.topMin + span.heightMin;
    columnEnds[column] = spanEnd;
    clusterEnd = Math.max(clusterEnd, spanEnd);
    cluster.push({ ...span, column, columns: 1 });
  }
  if (cluster.length) flush();

  return placed;
}

export function TimeGrid({ days, meetings, selectedId, onSelect, colors }: Props) {
  const byDay = useMemo(() => {
    const map = new Map<string, MeetingSummary[]>();
    for (const m of meetings) {
      const key = kstDayKey(m.startUtc);
      const list = map.get(key) ?? [];
      list.push(m);
      map.set(key, list);
    }
    return map;
  }, [meetings]);

  const nowMin = minutesIntoDay(new Date().toISOString());
  const todayKey = kstDayKey(Date.now());

  const bodyRef = useRef<HTMLDivElement>(null);

  // Scroll to the earliest meeting on screen, or to working hours when the day
  // is empty — never to 00:00.
  const earliestMin = useMemo(() => {
    const mins = meetings.map((m) => minutesIntoDay(m.startUtc));
    return mins.length ? Math.min(...mins) : FIRST_USEFUL_HOUR * 60;
  }, [meetings]);

  useEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    // A little padding above, so the first meeting is not flush to the edge.
    body.scrollTop = Math.max(0, ((earliestMin - 30) / 60) * HOUR_PX);
  }, [earliestMin, days.length]);

  return (
    <div className={`timegrid ${days.length === 1 ? 'single' : ''}`}>
      <div className="tg-head">
        <div className="tg-gutter" />
        {days.map((d) => (
          <div key={d.key} className={`tg-day-head ${d.isToday ? 'today' : ''}`}>
            <span className={`dow w${d.weekday}`}>{WEEKDAY_NAMES[d.weekday]}</span>
            <span className="dnum">{d.dayOfMonth}</span>
          </div>
        ))}
      </div>

      <div className="tg-body" ref={bodyRef}>
        <div className="tg-inner" style={{ height: `${24 * HOUR_PX}px` }}>
        <div className="tg-gutter">
          {Array.from({ length: 24 }, (_, h) => (
            <div key={h} className="tg-hour-label" style={{ height: `${HOUR_PX}px` }}>
              {/* Midnight needs no label; the date header already says which day. */}
              {h > 0 && <span>{String(h).padStart(2, '0')}:00</span>}
            </div>
          ))}
        </div>

        {days.map((d) => {
          const placed = place(byDay.get(d.key) ?? [], d.key);
          return (
            <div key={d.key} className={`tg-col ${d.isToday ? 'today' : ''}`}>
              {Array.from({ length: 24 }, (_, h) => (
                <div key={h} className="tg-slot" style={{ height: `${HOUR_PX}px` }} />
              ))}

              {d.key === todayKey && (
                <div className="tg-now" style={{ top: `${(nowMin / 60) * HOUR_PX}px` }} />
              )}

              {placed.map(({ meeting, topMin, heightMin, column, columns }) => {
                const heightPx = (heightMin / 60) * HOUR_PX;
                const lines = Math.floor((heightPx - BLOCK_CHROME_PX) / LINE_PX);
                // One line: "10:38 카카오게임즈 GPU…", rather than a start time with the
                // title cut off below it. Two: time and title run on as one text, since
                // a line to itself would leave the title a single line in a narrow
                // column. Three or more: the time gets its own line and the title every
                // line that is left, so a two-hour meeting shows all of it.
                const layout = lines <= 1 ? 'inline' : lines === 2 ? 'flow' : 'stacked';
                const title = meeting.title ?? '(제목 생성 중)';
                const scopes = scopesOf(meeting);
                const time = <span className="tg-block-time">{kstTime(meeting.startUtc)}</span>;
                const badge = meeting.status !== 'DONE' && <StatusBadge status={meeting.status} compact />;
                return (
                  <button
                    key={meeting.meetingId}
                    className={`tg-block s-${meeting.status.toLowerCase()} ${layout} ${
                      selectedId === meeting.meetingId ? 'sel' : ''
                    }`}
                    style={{
                      ...scopeBoxStyle(scopes, colors),
                      top: `${(topMin / 60) * HOUR_PX}px`,
                      height: `${heightPx}px`,
                      left: `calc(${(column / columns) * 100}% + 2px)`,
                      width: `calc(${100 / columns}% - 4px)`,
                    }}
                    onClick={() => onSelect(meeting)}
                    // The whole of it on hover, for blocks too small or narrow to show it.
                    title={[
                      `${kstTime(meeting.startUtc)}${meeting.durationSec ? ` · ${formatDuration(meeting.durationSec)}` : ''}`,
                      title,
                      scopes.map(scopeLabel).join(', '),
                    ].filter(Boolean).join('\n')}
                  >
                    <ScopeBar scopes={scopes} colors={colors} className="tg-bar" />
                    {layout === 'flow' ? (
                      <span className="tg-block-title" style={{ WebkitLineClamp: 2 }}>
                        {time} {badge} {title}
                      </span>
                    ) : (
                      <>
                        <span className="tg-block-head">
                          {time}
                          {badge}
                        </span>
                        <span
                          className="tg-block-title"
                          style={layout === 'stacked' ? { WebkitLineClamp: lines - 1 } : undefined}
                        >
                          {title}
                        </span>
                      </>
                    )}
                  </button>
                );
              })}
            </div>
          );
        })}
        </div>
      </div>
    </div>
  );
}
