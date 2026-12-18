/**
 * The to-do list: what meetings left someone to do, grouped by customer.
 *
 * Tasks come from the server already narrowed to what this user may see (a
 * meeting's tasks follow the meeting's sharing). Ticking one off hides it — it is
 * kept as done, so "완료한 일 보기" and 되돌리기 can bring it back; 삭제 removes it.
 */
import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import type { Task, TaskEdit } from '../api';
import { scopeLabel, scopesOf } from '../scopes';
import { NO_ACCOUNT, accountColors, dueLabel, fmtAt, groupByAccount } from '../tasks';
import { TodoSkeleton } from './Skeleton';

interface Props {
  tasks?: Task[];
  loadError?: string;
  /** Scopes to filter by, as in the meeting list. */
  scopes: string[];
  /** Scopes a new task may be added to: the user's teams and 'personal'. */
  ownScopes: string[];
  onTasksChange: (update: (tasks: Task[]) => Task[]) => void;
  onOpenMeeting: (meetingId: string) => void;
  onClose: () => void;
  /** Open this task's editor on arrival (from the calendar). */
  focus?: { home: string; taskId: string };
}

/** How far back, by the meeting's date (or when a hand-added task was created). */
const PERIODS = [
  { days: 0, label: '전체 기간' },
  { days: 14, label: '최근 2주 회의' },
  { days: 31, label: '최근 1달 회의' },
  { days: 92, label: '최근 3달 회의' },
];

const fmtDate = (iso?: string) =>
  iso ? new Date(iso).toLocaleDateString('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric' }) : '';
const keyOf = (t: Pick<Task, 'home' | 'taskId'>) => `${t.home}/${t.taskId}`;

export function TodoPanel({ tasks, loadError, scopes, ownScopes, onTasksChange, onOpenMeeting, onClose, focus }: Props) {
  const [scope, setScope] = useState('');
  const [account, setAccount] = useState('');
  const [showDone, setShowDone] = useState(false);
  const [period, setPeriod] = useState(0);
  const [open, setOpen] = useState<string | undefined>(focus ? keyOf(focus) : undefined);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string>();
  const [toast, setToast] = useState<{ text: string; undo?: () => void }>();

  useEffect(() => {
    if (focus) setOpen(keyOf(focus));
  }, [focus]);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(undefined), 6000);
    return () => clearTimeout(t);
  }, [toast]);

  const all = tasks ?? [];
  const accounts = useMemo(() => [...new Set(all.map((t) => t.account).filter((a): a is string => !!a))], [all]);
  const projects = useMemo(() => [...new Set(all.map((t) => t.project).filter((p): p is string => !!p))], [all]);
  const colors = useMemo(() => accountColors(accounts), [accounts]);

  const since = period ? new Date(Date.now() - period * 86_400_000).toISOString() : '';
  const visible = all.filter(
    (t) =>
      (showDone || t.status === 'open') &&
      (!since || (t.meetingStartUtc ?? t.createdAt) >= since) &&
      (!scope || scopesOf({ teams: t.teams }).includes(scope)) &&
      (!account || (t.account ?? NO_ACCOUNT) === account),
  );
  const groups = groupByAccount(visible);
  const openCount = all.filter((t) => t.status === 'open').length;

  const replace = (task: Task) => onTasksChange((list) => list.map((t) => (keyOf(t) === keyOf(task) ? task : t)));

  async function setStatus(task: Task, status: 'open' | 'done') {
    setError(undefined);
    try {
      const { task: updated } = await api.updateTask(task, { status });
      replace(updated);
      if (status === 'done') setToast({ text: `완료: ${task.title}`, undo: () => void setStatus(updated, 'open') });
      else setToast(undefined);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <div className="panel todo-panel">
      <div className="ph-row">
        <div>
          <button className="ghost small back" onClick={onClose}>
            ‹ 회의로 돌아가기
          </button>
          <h2 className="wordmark">TODO</h2>
        </div>
        <button className="primary" onClick={() => setAdding((v) => !v)}>
          {adding ? '추가 닫기' : '+ 할 일 추가'}
        </button>
      </div>
      <p className="muted small graph-lead">
        회의에서 누가 하기로 한 일을 AI가 찾아 넣었고, 직접 추가할 수도 있습니다. 볼 수 있는 회의의 할 일만 보입니다.
        완료하면 목록에서 사라지고, 「완료한 일 보기」로 다시 볼 수 있습니다.
      </p>

      <div className="graph-toolbar">
        <select value={scope} onChange={(e) => setScope(e.target.value)} aria-label="공유 범위">
          <option value="">모든 공유 범위</option>
          {scopes.map((s) => (
            <option key={s} value={s}>
              {scopeLabel(s)}
            </option>
          ))}
        </select>
        <select value={account} onChange={(e) => setAccount(e.target.value)} aria-label="고객사">
          <option value="">모든 고객사</option>
          {[...accounts.sort((a, b) => a.localeCompare(b, 'ko')), NO_ACCOUNT].map((a) => (
            <option key={a} value={a}>
              {a}
            </option>
          ))}
        </select>
        <select value={period} onChange={(e) => setPeriod(Number(e.target.value))} aria-label="기간">
          {PERIODS.map((p) => (
            <option key={p.days} value={p.days}>
              {p.label}
            </option>
          ))}
        </select>
        <label className="graph-toggle">
          <input type="checkbox" checked={showDone} onChange={(e) => setShowDone(e.target.checked)} />
          완료한 일 보기
        </label>
        {tasks && <span className="muted small">남은 일 {openCount}건</span>}
      </div>

      {error && <div className="alert error">{error}</div>}
      {loadError && <div className="alert error">할 일을 불러오지 못했습니다: {loadError}</div>}

      {adding && (
        <TaskForm
          ownScopes={ownScopes}
          defaultScope={scope && ownScopes.includes(scope) ? scope : ownScopes[0] ?? 'personal'}
          onCancel={() => setAdding(false)}
          onSave={async (edit, scopeForNew) => {
            const { task } = await api.createTask({ ...edit, title: edit.title ?? '', scope: scopeForNew });
            onTasksChange((list) => [task, ...list]);
            setAdding(false);
          }}
        />
      )}

      <datalist id="todo-accounts">
        {accounts.map((a) => (
          <option key={a} value={a} />
        ))}
      </datalist>
      <datalist id="todo-projects">
        {projects.map((p) => (
          <option key={p} value={p} />
        ))}
      </datalist>

      {!tasks && !loadError && <TodoSkeleton />}
      {tasks && groups.length === 0 && (
        <div className="empty">
          <p>{showDone || scope || account || period ? '조건에 맞는 할 일이 없습니다.' : '남은 할 일이 없습니다.'}</p>
        </div>
      )}

      <div className="todo-groups">
        {groups.map(([name, list]) => (
          <section key={name} className="todo-group">
            <h3>
              <span className="scope-dot" style={{ background: colors[name] }} />
              {name} <span className="muted small">{list.length}</span>
            </h3>
            {list.map((t) => {
              const due = dueLabel(t);
              const isOpen = open === keyOf(t);
              return (
                <div key={keyOf(t)} className={`todo-item ${t.status === 'done' ? 'done' : ''} ${isOpen ? 'open' : ''}`}>
                  <div className="todo-row">
                    <button
                      className={`todo-check ${t.status === 'done' ? 'on' : ''}`}
                      onClick={() => void setStatus(t, t.status === 'done' ? 'open' : 'done')}
                      title={t.status === 'done' ? '다시 열기' : '완료'}
                      aria-label={t.status === 'done' ? '다시 열기' : '완료'}
                    >
                      {t.status === 'done' ? '✓' : ''}
                    </button>
                    <button className="todo-main" onClick={() => setOpen(isOpen ? undefined : keyOf(t))}>
                      <span className="todo-title">{t.title}</span>
                      <span className="todo-meta">
                        {t.project && <span className="todo-tag">{t.project}</span>}
                        <span className={`todo-due ${due.tone}`} title={t.dueText ? `회의에서: ${t.dueText}` : undefined}>
                          {due.text}
                        </span>
                        {t.assignee && <span>· {t.assignee}</span>}
                        <span>· {scopesOf({ teams: t.teams }).map(scopeLabel).join(', ')}</span>
                        {t.source === 'ai' && <span className="todo-ai">{t.editedAt ? 'AI · 수정됨' : 'AI'}</span>}
                      </span>
                    </button>
                  </div>
                  {isOpen && (
                    <div className="todo-detail">
                      {t.meetingId && (
                        <div className="todo-source small">
                          <span className="muted">회의: </span>
                          <button className="linklike" onClick={() => onOpenMeeting(t.meetingId!)}>
                            {fmtDate(t.meetingStartUtc)} {t.meetingTitle ?? '회의'}
                          </button>
                          {t.quote && (
                            <q className="todo-quote">
                              {t.quote}
                              {t.atSec !== undefined && <span className="muted"> · {fmtAt(t.atSec)}</span>}
                            </q>
                          )}
                        </div>
                      )}
                      <TaskForm
                        task={t}
                        onCancel={() => setOpen(undefined)}
                        onSave={async (edit) => {
                          const { task } = await api.updateTask(t, edit);
                          replace(task);
                          setOpen(undefined);
                        }}
                        onDelete={async () => {
                          if (!window.confirm(`"${t.title}" 할 일을 지울까요? 되돌릴 수 없습니다.`)) return;
                          await api.deleteTask(t);
                          onTasksChange((all2) => all2.filter((x) => keyOf(x) !== keyOf(t)));
                          setOpen(undefined);
                        }}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </section>
        ))}
      </div>

      {toast && (
        <div className="todo-toast">
          <span>{toast.text}</span>
          {toast.undo && (
            <button className="ghost small" onClick={() => toast.undo?.()}>
              되돌리기
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Editing an existing task, or adding one (then it also asks for the scope). */
function TaskForm({
  task,
  ownScopes,
  defaultScope,
  onSave,
  onCancel,
  onDelete,
}: {
  task?: Task;
  ownScopes?: string[];
  defaultScope?: string;
  onSave: (edit: TaskEdit, scope: string) => Promise<void>;
  onCancel: () => void;
  onDelete?: () => Promise<void>;
}) {
  const [title, setTitle] = useState(task?.title ?? '');
  const [detail, setDetail] = useState(task?.detail ?? '');
  const [assignee, setAssignee] = useState(task?.assignee ?? '');
  const [dueDate, setDueDate] = useState(task?.dueDate ?? '');
  const [account, setAccount] = useState(task?.account ?? '');
  const [project, setProject] = useState(task?.project ?? '');
  const [scope, setScope] = useState(defaultScope ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(undefined);
    try {
      await action();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const edit: TaskEdit = {
    title,
    detail: detail || null,
    assignee: assignee || null,
    account: account || null,
    project: project || null,
    // Only sent when changed, so a date said in the meeting keeps its wording.
    ...(dueDate !== (task?.dueDate ?? '') ? { dueDate: dueDate || null } : {}),
  };

  return (
    <form
      className="todo-form"
      onSubmit={(e) => {
        e.preventDefault();
        void run(() => onSave(edit, scope));
      }}
    >
      <label className="wide">
        할 일
        <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} required autoFocus={!task} />
      </label>
      <label>
        고객사
        <input value={account} onChange={(e) => setAccount(e.target.value)} list="todo-accounts" maxLength={100} placeholder="예: 카카오게임즈" />
      </label>
      <label>
        프로젝트
        <input value={project} onChange={(e) => setProject(e.target.value)} list="todo-projects" maxLength={100} placeholder="예: 오딘" />
      </label>
      <label>
        담당
        <input value={assignee} onChange={(e) => setAssignee(e.target.value)} maxLength={100} />
      </label>
      <label>
        기한
        <input type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
        {task?.dueText && dueDate === (task.dueDate ?? '') && <span className="muted small">회의에서: {task.dueText}</span>}
      </label>
      {!task && ownScopes && (
        <label>
          공유 범위
          <select value={scope} onChange={(e) => setScope(e.target.value)}>
            {ownScopes.map((s) => (
              <option key={s} value={s}>
                {scopeLabel(s)}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className="wide">
        내용
        <textarea value={detail} onChange={(e) => setDetail(e.target.value)} rows={3} maxLength={4000} />
      </label>
      {error && <div className="alert error wide">{error}</div>}
      <div className="cf-actions wide">
        <button className="primary small" type="submit" disabled={busy || !title.trim()}>
          {task ? '저장' : '추가'}
        </button>
        <button className="ghost small" type="button" onClick={onCancel} disabled={busy}>
          취소
        </button>
        {onDelete && (
          <button className="ghost small danger" type="button" onClick={() => void run(onDelete)} disabled={busy}>
            삭제
          </button>
        )}
      </div>
    </form>
  );
}
