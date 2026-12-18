/**
 * The calendar's 할 일 tab: open tasks on their due date. A month is a grid of
 * days; a week or a day is a row of day columns — tasks have a date, not a time.
 * Coloured by customer, the same colours as the to-do list.
 */
import { useMemo } from 'react';
import type { Task } from '../api';
import type { DayCell } from '../time';
import { NO_ACCOUNT, accountColors } from '../tasks';

const WEEKDAY_NAMES = ['일', '월', '화', '수', '목', '금', '토'];
const MAX_CHIPS = 5;

interface Props {
  mode: 'day' | 'week' | 'month';
  days: DayCell[];
  tasks: Task[];
  onOpenTask: (task: Task) => void;
  onOpenDay: (dayKey: string) => void;
}

export function TaskCalendar({ mode, days, tasks, onOpenTask, onOpenDay }: Props) {
  const open = useMemo(() => tasks.filter((t) => t.status === 'open' && t.dueDate), [tasks]);
  const colors = useMemo(() => accountColors(tasks.map((t) => t.account).filter((a): a is string => !!a)), [tasks]);
  const byDay = useMemo(() => {
    const map = new Map<string, Task[]>();
    for (const t of open) map.set(t.dueDate!, [...(map.get(t.dueDate!) ?? []), t]);
    return map;
  }, [open]);
  const undated = tasks.filter((t) => t.status === 'open' && !t.dueDate).length;
  const inView = days.reduce((n, d) => n + (d.inRange ? byDay.get(d.key)?.length ?? 0 : 0), 0);

  const chip = (t: Task) => (
    <button
      key={`${t.home}/${t.taskId}`}
      className="chip task-chip"
      style={{ '--scope': colors[t.account ?? NO_ACCOUNT] } as Record<string, string>}
      onClick={() => onOpenTask(t)}
      title={[t.title, [t.account, t.project].filter(Boolean).join(' · '), t.assignee ? `담당 ${t.assignee}` : ''].filter(Boolean).join('\n')}
    >
      <span className="chip-bar" style={{ background: colors[t.account ?? NO_ACCOUNT] }} />
      <span className="chip-title">{t.title}</span>
    </button>
  );

  const cells = (
    <div className={mode === 'month' ? 'month-body' : 'taskweek-body'} style={mode === 'month' ? undefined : { gridTemplateColumns: `repeat(${days.length}, 1fr)` }}>
      {days.map((day) => {
        const list = byDay.get(day.key) ?? [];
        const shown = mode === 'month' ? list.slice(0, MAX_CHIPS) : list;
        return (
          <div
            key={day.key}
            className={['cell', day.inRange ? '' : 'out', day.isToday ? 'today' : '', day.weekday === 0 || day.weekday === 6 ? 'weekend' : '']
              .filter(Boolean)
              .join(' ')}
          >
            <button className="cell-date" onClick={() => onOpenDay(day.key)} title="이 날짜 보기">
              {mode === 'month' ? day.dayOfMonth : `${day.month}/${day.dayOfMonth} (${WEEKDAY_NAMES[day.weekday]})`}
            </button>
            {shown.map(chip)}
            {list.length > shown.length && (
              <button className="chip more" onClick={() => onOpenDay(day.key)}>
                +{list.length - shown.length}건 더
              </button>
            )}
          </div>
        );
      })}
    </div>
  );

  return (
    <div className={mode === 'month' ? 'month task-month' : 'taskweek'}>
      {mode === 'month' && (
        <div className="month-head">
          {WEEKDAY_NAMES.map((name, i) => (
            <div key={name} className={`dow w${i}`}>
              {name}
            </div>
          ))}
        </div>
      )}
      {cells}
      <div className="task-cal-foot muted small">
        이 기간 마감 {inView}건{undated > 0 && ` · 기한 없는 할 일 ${undated}건은 TODO 목록에서 보세요`}
      </div>
    </div>
  );
}
