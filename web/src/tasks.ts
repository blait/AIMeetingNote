/**
 * Small shared rules for to-dos: how a deadline reads, how tasks are ordered and
 * grouped by customer, and each customer's colour.
 */
import type { Task } from './api';
import { kstToday } from './time';

export const NO_ACCOUNT = '고객사 미지정';

/**
 * Customer colours, derived from the name itself: a customer keeps its colour when
 * others are added, and has the same colour in the list and the calendar. (Handing
 * colours out by position repainted everyone whenever a new customer appeared.)
 */
const PALETTE = ['#4c8dff', '#e8730c', '#16a085', '#c2185b', '#8e5bd6', '#b8860b', '#0097a7', '#d84315'];

function hash(s: string): number {
  let h = 2166136261;
  for (const ch of s) h = Math.imul(h ^ ch.codePointAt(0)!, 16777619);
  return h >>> 0;
}

export function accountColor(account: string): string {
  return account === NO_ACCOUNT ? '#7d8998' : PALETTE[hash(account) % PALETTE.length]!;
}

export function accountColors(accounts: string[]): Record<string, string> {
  const out: Record<string, string> = { [NO_ACCOUNT]: accountColor(NO_ACCOUNT) };
  for (const a of accounts) out[a] = accountColor(a);
  return out;
}

const DAY_MS = 86_400_000;
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);

/** "지남 3일", "오늘", "내일", "D-5", or the date; with a tone for colour. */
export function dueLabel(task: Pick<Task, 'dueDate' | 'status'>): { text: string; tone: 'over' | 'soon' | 'later' | 'none' } {
  if (!task.dueDate) return { text: '기한 없음', tone: 'none' };
  const d = daysBetween(kstToday(), task.dueDate);
  if (task.status === 'done') return { text: task.dueDate.slice(5).replace('-', '/'), tone: 'later' };
  if (d < 0) return { text: `지남 ${-d}일`, tone: 'over' };
  if (d === 0) return { text: '오늘', tone: 'soon' };
  if (d === 1) return { text: '내일', tone: 'soon' };
  if (d <= 7) return { text: `D-${d}`, tone: 'soon' };
  return { text: task.dueDate.slice(5).replace('-', '/'), tone: 'later' };
}

/** Overdue and soonest first, undated last; newest first among equals. */
export function compareTasks(a: Task, b: Task): number {
  if (a.dueDate && b.dueDate && a.dueDate !== b.dueDate) return a.dueDate.localeCompare(b.dueDate);
  if (a.dueDate && !b.dueDate) return -1;
  if (!a.dueDate && b.dueDate) return 1;
  return b.createdAt.localeCompare(a.createdAt);
}

/** Tasks grouped by customer: most open tasks first, unassigned last. */
export function groupByAccount(tasks: Task[]): Array<[string, Task[]]> {
  const groups = new Map<string, Task[]>();
  for (const t of tasks) {
    const key = t.account ?? NO_ACCOUNT;
    groups.set(key, [...(groups.get(key) ?? []), t]);
  }
  for (const list of groups.values()) list.sort(compareTasks);
  return [...groups.entries()].sort(([a, la], [b, lb]) =>
    a === NO_ACCOUNT ? 1 : b === NO_ACCOUNT ? -1 : lb.length - la.length || a.localeCompare(b, 'ko'),
  );
}

export const fmtAt = (sec?: number) => {
  if (sec === undefined) return '';
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};
