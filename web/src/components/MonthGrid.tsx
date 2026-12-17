/**
 * The month view: a compact chip per meeting.
 *
 * Hand-rolled rather than pulling in a calendar library, because every cell
 * needs bespoke chips (status badges, generated-title placeholders) and per-cell
 * customisation is exactly where calendar libraries fight back.
 */
import { useMemo } from 'react';
import type { MeetingSummary } from '../api';
import { scopeBoxStyle, scopeLabel, scopesOf } from '../scopes';
import { kstDayKey, kstTime } from '../time';
import type { DayCell } from '../time';
import { ScopeBar } from './ScopeBar';
import { StatusBadge } from './StatusBadge';

const WEEKDAY_NAMES = ['일', '월', '화', '수', '목', '금', '토'];
/** Beyond this a cell shows a "+N" summary rather than growing unboundedly. */
const MAX_CHIPS = 4;

interface Props {
  days: DayCell[];
  meetings: MeetingSummary[];
  selectedId?: string;
  onSelect: (meeting: MeetingSummary) => void;
  onOpenDay: (dayKey: string) => void;
  /** Scope id → colour, the same map the list uses. */
  colors: Record<string, string>;
}

export function MonthGrid({ days, meetings, selectedId, onSelect, onOpenDay, colors }: Props) {
  const byDay = useMemo(() => {
    const map = new Map<string, MeetingSummary[]>();
    for (const m of meetings) {
      const key = kstDayKey(m.startUtc);
      const list = map.get(key) ?? [];
      list.push(m);
      map.set(key, list);
    }
    for (const list of map.values()) list.sort((a, b) => a.startUtc.localeCompare(b.startUtc));
    return map;
  }, [meetings]);

  return (
    <div className="month">
      <div className="month-head">
        {WEEKDAY_NAMES.map((name, i) => (
          <div key={name} className={`dow w${i}`}>
            {name}
          </div>
        ))}
      </div>
      <div className="month-body">
        {days.map((day) => {
          const dayMeetings = byDay.get(day.key) ?? [];
          const shown = dayMeetings.slice(0, MAX_CHIPS);
          const hidden = dayMeetings.length - shown.length;

          return (
            <div
              key={day.key}
              className={[
                'cell',
                day.inRange ? '' : 'out',
                day.isToday ? 'today' : '',
                day.weekday === 0 || day.weekday === 6 ? 'weekend' : '',
              ]
                .filter(Boolean)
                .join(' ')}
            >
              <button className="cell-date" onClick={() => onOpenDay(day.key)} title="이 날짜 보기">
                {day.dayOfMonth}
              </button>

              {shown.map((m) => {
                const scopes = scopesOf(m);
                return (
                <button
                  key={m.meetingId}
                  className={`chip s-${m.status.toLowerCase()} ${
                    selectedId === m.meetingId ? 'sel' : ''
                  }`}
                  style={scopeBoxStyle(scopes, colors)}
                  onClick={() => onSelect(m)}
                  title={[`${kstTime(m.startUtc)} ${m.title ?? ''}`, scopes.map(scopeLabel).join(', ')].join('\n')}
                >
                  <ScopeBar scopes={scopes} colors={colors} className="chip-bar" />
                  <span className="chip-time">{kstTime(m.startUtc)}</span>
                  <span className="chip-title">{m.title ?? '(제목 생성 중)'}</span>
                  {m.status !== 'DONE' && <StatusBadge status={m.status} compact />}
                </button>
                );
              })}

              {hidden > 0 && (
                <button className="chip more" onClick={() => onOpenDay(day.key)}>
                  +{hidden}건 더
                </button>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
