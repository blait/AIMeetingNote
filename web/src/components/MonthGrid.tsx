/**
 * The month view.
 *
 * Hand-rolled rather than pulling in a calendar library: every day cell needs
 * bespoke chips (STT status badges, unmatched-recording drop targets), and
 * per-cell customisation is exactly where calendar libraries fight back.
 */
import { buildMonthGrid, kstDayKey, kstTime } from '../time';
import type { CalendarEvent, MeetingSummary } from '../api';
import { StatusBadge } from './StatusBadge';

const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];

interface Props {
  year: number;
  month: number;
  events: CalendarEvent[];
  /** Recordings not yet tied to an event, shown on their recording date. */
  unmatched: MeetingSummary[];
  selectedEventId?: string;
  onSelectEvent: (event: CalendarEvent) => void;
  onSelectMeeting: (meeting: MeetingSummary) => void;
}

export function MonthGrid({
  year,
  month,
  events,
  unmatched,
  selectedEventId,
  onSelectEvent,
  onSelectMeeting,
}: Props) {
  const days = buildMonthGrid(year, month);

  // Bucket by Seoul day so each cell is a direct lookup.
  const eventsByDay = new Map<string, CalendarEvent[]>();
  for (const e of events) {
    if (!e.startUtc) continue;
    const key = kstDayKey(e.startUtc);
    const list = eventsByDay.get(key) ?? [];
    list.push(e);
    eventsByDay.set(key, list);
  }
  for (const list of eventsByDay.values()) {
    list.sort((a, b) => (a.startUtc ?? '').localeCompare(b.startUtc ?? ''));
  }

  const unmatchedByDay = new Map<string, MeetingSummary[]>();
  for (const m of unmatched) {
    if (!m.recStartUtc) continue;
    const key = kstDayKey(m.recStartUtc);
    const list = unmatchedByDay.get(key) ?? [];
    list.push(m);
    unmatchedByDay.set(key, list);
  }

  return (
    <div className="month">
      <div className="month-head">
        {WEEKDAYS.map((d, i) => (
          <div key={d} className={`dow ${i === 0 ? 'sun' : i === 6 ? 'sat' : ''}`}>
            {d}
          </div>
        ))}
      </div>
      <div className="month-body">
        {days.map((day) => {
          const dayEvents = eventsByDay.get(day.key) ?? [];
          const dayUnmatched = unmatchedByDay.get(day.key) ?? [];
          return (
            <div
              key={day.key}
              className={[
                'cell',
                day.inMonth ? '' : 'out',
                day.isToday ? 'today' : '',
                day.isWeekend ? 'weekend' : '',
              ]
                .filter(Boolean)
                .join(' ')}
            >
              <div className="cell-date">{day.dayOfMonth}</div>

              {dayEvents.map((e) => {
                const done = e.meetings.filter((m) => m.status === 'DONE').length;
                return (
                  <button
                    key={e.eventId}
                    className={`chip ${selectedEventId === e.eventId ? 'sel' : ''} ${
                      e.meetings.length ? 'has-rec' : ''
                    }`}
                    onClick={() => onSelectEvent(e)}
                    title={e.summary ?? '(제목 없음)'}
                  >
                    <span className="chip-time">
                      {e.isAllDay ? '종일' : e.startUtc ? kstTime(e.startUtc) : ''}
                    </span>
                    <span className="chip-title">{e.summary ?? '(제목 없음)'}</span>
                    {e.meetings.length > 0 && (
                      <span className="chip-badge" title={`녹음 ${e.meetings.length}건`}>
                        {done === e.meetings.length ? '📝' : '⏳'}
                      </span>
                    )}
                  </button>
                );
              })}

              {dayUnmatched.map((m) => (
                <button
                  key={m.meetingId}
                  className="chip unmatched"
                  onClick={() => onSelectMeeting(m)}
                  title="일정에 연결되지 않은 녹음"
                >
                  <span className="chip-time">🎙</span>
                  <span className="chip-title">{m.originalFilename ?? m.title ?? '녹음'}</span>
                  <StatusBadge status={m.status} compact />
                </button>
              ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}
