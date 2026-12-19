import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAuth } from 'react-oidc-context';
import { api, setTokenProvider } from './api';
import type { MeetingSummary, Session, Task } from './api';
import type { AppConfig } from './config';
import { kstDayKey, kstToday, monthDays, rangeFor, rangeLabel, shift, weekDays } from './time';
import type { ViewMode } from './time';
import { MonthGrid } from './components/MonthGrid';
import { TimeGrid } from './components/TimeGrid';
import { MeetingList } from './components/MeetingList';
import { MeetingPanel } from './components/MeetingPanel';
import { CaptureBar } from './components/CaptureBar';
import { PendingRecordings } from './components/PendingRecordings';
import { AdminPanel } from './components/AdminPanel';
import { AgentKeysPanel } from './components/AgentKeysPanel';
import { InvitePanel } from './components/InvitePanel';
import { GraphPanel } from './components/GraphPanel';
import { TaskCalendar } from './components/TaskCalendar';
import { TodoPanel } from './components/TodoPanel';
import { MacAppDialog } from './components/MacAppDialog';
import { MeetingSkeleton } from './components/Skeleton';
import { PullIndicator, usePullToRefresh } from './components/PullToRefresh';
import type { ReloadHandle } from './components/PullToRefresh';
import { SwipeBackIndicator, useSwipeBack } from './components/SwipeBack';
import { ROOT, useMedia, useScreenHistory } from './screenHistory';
import { knownScopes, resolveColors } from './scopes';
import { PasswordDialog } from './components/PasswordDialog';
import { isTerminal } from './components/StatusBadge';

const VIEW_LABELS: Record<ViewMode, string> = { day: '일', week: '주', month: '월' };

/** The list's scope filter is a view choice for this device, not an account setting. */
const SCOPE_FILTER_KEY = 'meeting-stt:scope-filter';

/** How far back the list reaches. Wide enough that "recent" is always populated. */
const LIST_WINDOW_DAYS = 180;

/** One phone screen, as kept in a history entry so going back can show it again. */
interface ScreenSnap {
  pane: 'list' | 'reader';
  meetingId?: string;
  panel?: 'todo' | 'graph' | 'agents' | 'invite' | 'admin';
  /** The ONTOLOGY node whose details were open. */
  node?: string;
}

const PANEL_LABELS: Record<string, string> = {
  list: '목록',
  todo: 'TODO',
  graph: 'ONTOLOGY',
  agents: 'AI 에이전트 연결',
  invite: '팀 만들기 · 사용자 초대',
  admin: '사용자 관리',
};

/** What the 「‹」 bar says: the screen it goes back to. */
function backLabel(key: string | undefined, meetings: MeetingSummary[]): string {
  if (!key) return '뒤로';
  if (key.startsWith('m:')) return meetings.find((m) => m.meetingId === key.slice(2))?.title || '회의';
  return PANEL_LABELS[key.split(':')[0]!] ?? '뒤로';
}

/**
 * Merges a freshly fetched list into the previous one, keeping object identity for
 * rows whose contents are unchanged.
 *
 * The list is polled every few seconds while a recording is processing. A new array of
 * new objects makes React re-render every consumer, including the note panel someone
 * is reading — it flickered on each poll. Comparing by value and handing back the old
 * object where nothing moved means only the row that actually changed re-renders.
 *
 * Returns the previous array itself when no row changed, so even the list stops
 * re-rendering between polls.
 */
function reconcileList(
  prev: MeetingSummary[],
  next: MeetingSummary[],
): MeetingSummary[] {
  const before = new Map(prev.map((m) => [m.meetingId, m]));
  let changed = prev.length !== next.length;

  const merged = next.map((incoming) => {
    const existing = before.get(incoming.meetingId);
    // JSON comparison rather than a field list: the summary shape grows over time and
    // a forgotten field would silently stop the UI from updating, which is a worse
    // failure than an occasional redundant re-render.
    if (existing && JSON.stringify(existing) === JSON.stringify(incoming)) {
      return existing;
    }
    changed = true;
    return incoming;
  });

  return changed ? merged : prev;
}

export function App({ config }: { config: AppConfig }) {
  const auth = useAuth();

  const [meetings, setMeetings] = useState<MeetingSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string>();
  const [query, setQuery] = useState('');
  const [session, setSession] = useState<Session>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [recordingsKey, setRecordingsKey] = useState(0);
  const [activeSessionId, setActiveSessionId] = useState<string>();
  const [showAdmin, setShowAdmin] = useState(false);
  const [showAgents, setShowAgents] = useState(false);
  const [showInvite, setShowInvite] = useState(false);
  const [showGraph, setShowGraph] = useState(false);
  const [showTodo, setShowTodo] = useState(false);
  /** The ONTOLOGY node whose details are open. */
  const [graphNode, setGraphNode] = useState<string>();
  const [tasks, setTasks] = useState<Task[]>();
  const [tasksError, setTasksError] = useState<string>();
  const [taskFocus, setTaskFocus] = useState<{ home: string; taskId: string }>();
  /** The calendar shows meetings or tasks. */
  const [calTab, setCalTab] = useState<'meetings' | 'tasks'>('meetings');
  /**
   * On a phone the list and the reader take turns on the screen: tapping a meeting
   * (or opening a panel) shows the reader, 「‹ 목록」 returns. Wider screens show both
   * and ignore this.
   */
  const [pane, setPane] = useState<'list' | 'reader'>('list');
  const [savedColors, setSavedColors] = useState<Record<string, string>>({});
  const [scopeFilter, setScopeFilterState] = useState(() => localStorage.getItem(SCOPE_FILTER_KEY) ?? '');
  const setScopeFilter = useCallback((scope: string) => {
    setScopeFilterState(scope);
    if (scope) localStorage.setItem(SCOPE_FILTER_KEY, scope);
    else localStorage.removeItem(SCOPE_FILTER_KEY);
  }, []);
  const [showMenu, setShowMenu] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [showMacApp, setShowMacApp] = useState(false);
  /** Inside the Mac app itself there is nothing to download. */
  const inMacApp = typeof navigator !== 'undefined' && navigator.userAgent.includes('MONOLITH-Mac');

  // The calendar is a date picker, opened when wanted, not the default surface:
  // the common task is reading the note of a meeting that just finished.
  const [showCalendar, setShowCalendar] = useState(false);
  const [mode, setMode] = useState<ViewMode>('week');
  const [anchorDay, setAnchorDay] = useState(kstToday);

  // The API client reads the token through this, so it always gets a fresh one.
  useEffect(() => {
    setTokenProvider(() => auth.user?.id_token);
  }, [auth.user]);

  // Escape leaves whatever is open, which is the first thing people try.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (showPassword) setShowPassword(false);
      else if (showMacApp) setShowMacApp(false);
      else if (showAdmin) setShowAdmin(false);
      else if (showAgents) setShowAgents(false);
      else if (showInvite) setShowInvite(false);
      else if (showGraph) setShowGraph(false);
      else if (showTodo) setShowTodo(false);
      else if (showMenu) setShowMenu(false);
      else if (showCalendar) setShowCalendar(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [showPassword, showMacApp, showAdmin, showAgents, showInvite, showGraph, showTodo, showMenu, showCalendar]);

  /** Tasks are fetched when the list or the calendar's task tab is opened, and kept while edited. */
  const loadTasks = useCallback(async () => {
    try {
      setTasks((await api.tasks()).tasks);
      setTasksError(undefined);
    } catch (err) {
      setTasksError((err as Error).message);
    }
  }, []);
  useEffect(() => {
    if (auth.isAuthenticated && (showTodo || (showCalendar && calTab === 'tasks'))) void loadTasks();
  }, [auth.isAuthenticated, showTodo, showCalendar, calTab, loadTasks]);

  // What agents connect to. From the configured origin rather than the page's, so
  // a local dev server does not hand out its own address.
  const mcpUrl = useMemo(() => `${new URL(config.redirectUri).origin}/mcp`, [config.redirectUri]);

  const refresh = useCallback(async () => {
    if (!auth.isAuthenticated) return;
    try {
      const now = Date.now();
      const dayMs = 24 * 60 * 60 * 1000;
      const { meetings: list } = await api.meetings(
        new Date(now - LIST_WINDOW_DAYS * dayMs).toISOString(),
        // A little into the future, so a meeting timed later today still shows.
        new Date(now + 7 * dayMs).toISOString(),
      );
      // Reuse the previous objects for meetings that did not change.
      //
      // While a recording is being transcribed the list is polled every few seconds,
      // and replacing the whole array made React re-render the open note each time —
      // the panel visibly flickered while someone was trying to read it. Keeping the
      // identical object for unchanged rows means only the meeting actually being
      // processed re-renders.
      setMeetings((prev) => reconcileList(prev, list));
      setError(undefined);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [auth.isAuthenticated]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Pull to refresh. The list refreshes the list; the reader refreshes the list too
  // (the open meeting's title and status come from it) plus whatever the reader shows:
  // tasks, or the open note or graph through the reload that panel registered.
  const panelReload: ReloadHandle = useRef(undefined);
  const refreshReader = useCallback(
    () =>
      Promise.all([
        refresh(),
        showTodo || (showCalendar && calTab === 'tasks') ? loadTasks() : undefined,
        panelReload.current?.(),
      ]),
    [refresh, loadTasks, showTodo, showCalendar, calTab],
  );
  const listPull = usePullToRefresh(refresh);
  const readerPull = usePullToRefresh(refreshReader);

  useEffect(() => {
    if (!auth.isAuthenticated) return;
    void api.session().then(setSession).catch(() => undefined);
    // Colours are decoration: without them the defaults apply, so a failure is quiet.
    void api
      .preferences()
      .then((p) => setSavedColors(p.scopeColors))
      .catch(() => undefined);
  }, [auth.isAuthenticated]);

  const scopes = useMemo(() => knownScopes(session?.teams ?? [], meetings), [session?.teams, meetings]);
  const scopeColors = useMemo(() => resolveColors(scopes, savedColors), [scopes, savedColors]);
  // A remembered filter for a scope that is gone would hide everything for no visible reason.
  const activeScopeFilter = scopes.includes(scopeFilter) ? scopeFilter : '';
  const saveColors = useCallback(async (colors: Record<string, string>) => {
    const saved = await api.savePreferences({ scopeColors: colors });
    setSavedColors(saved.scopeColors);
  }, []);

  // Poll only while something is still processing, then stop.
  const hasActiveWork = useMemo(() => meetings.some((m) => !isTerminal(m.status)), [meetings]);
  useEffect(() => {
    if (!hasActiveWork) return;
    const timer = setInterval(() => void refresh(), 8_000);
    return () => clearInterval(timer);
  }, [hasActiveWork, refresh]);

  const sorted = useMemo(
    () => [...meetings].sort((a, b) => b.startUtc.localeCompare(a.startUtc)),
    [meetings],
  );

  // Open on the newest note: nothing should have to be clicked to see the
  // meeting that just finished.
  useEffect(() => {
    if (selectedId || sorted.length === 0) return;
    setSelectedId(sorted[0]!.meetingId);
  }, [sorted, selectedId]);

  const clearSelection = useCallback(() => {
    setSelectedId(undefined);
    setPane('list');
  }, []);

  // Going back on a phone (see screenHistory.ts). The screen is named by what the
  // reader shows, in the order the reader picks it; the list is the root.
  const phone = useMedia('(max-width: 700px)');
  const panel: ScreenSnap['panel'] = showTodo
    ? 'todo'
    : showGraph
      ? 'graph'
      : showAgents
        ? 'agents'
        : showInvite
          ? 'invite'
          : showAdmin
            ? 'admin'
            : undefined;
  // The reader with no meeting chosen is a moment, not a screen: a new recording
  // clears the choice and the newest meeting is picked right after. Naming it would
  // record a move to the list and back.
  const screenKey = panel
    ? panel === 'graph' && graphNode
      ? `graph:${graphNode}`
      : panel
    : pane === 'list'
      ? ROOT
      : selectedId
        ? `m:${selectedId}`
        : undefined;
  /** Shows a screen again; undefined is the list, with whatever the reader showed closed. */
  const showScreen = useCallback((s?: ScreenSnap) => {
    setPane(s?.pane ?? 'list');
    if (s?.meetingId) setSelectedId(s.meetingId);
    setShowTodo(s?.panel === 'todo');
    setShowGraph(s?.panel === 'graph');
    setShowAgents(s?.panel === 'agents');
    setShowInvite(s?.panel === 'invite');
    setShowAdmin(s?.panel === 'admin');
    setGraphNode(s?.panel === 'graph' ? s.node : undefined);
  }, []);
  const nav = useScreenHistory<ScreenSnap>(
    screenKey,
    { pane, meetingId: selectedId, panel, node: graphNode },
    showScreen,
    phone,
  );
  const swipe = useSwipeBack(phone && screenKey !== ROOT, nav.back);

  /**
   * Opens a meeting from the list or the calendar.
   *
   * The reader shows the first open panel — agent keys, invite, user management —
   * before any meeting, so choosing a meeting while one was open changed the
   * selection behind it and looked like nothing happened. Choosing a meeting is
   * a request to read it, so the panels close.
   */
  const openMeeting = useCallback((m: MeetingSummary) => {
    setSelectedId(m.meetingId);
    setPane('reader');
    setShowAgents(false);
    setShowInvite(false);
    setShowAdmin(false);
    setShowGraph(false);
    setShowTodo(false);
  }, []);

  const selected = useMemo(
    () => meetings.find((m) => m.meetingId === selectedId),
    [meetings, selectedId],
  );

  const calendarDays = useMemo(() => {
    if (mode === 'week') return weekDays(anchorDay);
    if (mode === 'day') return weekDays(anchorDay).filter((d) => d.key === anchorDay);
    const [y, m] = anchorDay.split('-').map(Number);
    return monthDays(y!, m!);
  }, [mode, anchorDay]);

  /** Meetings inside the calendar's visible range. */
  const calendarMeetings = useMemo(() => {
    const { fromUtc, toUtc } = rangeFor(mode, anchorDay);
    return meetings.filter((m) => m.startUtc >= fromUtc && m.startUtc < toUtc);
  }, [meetings, mode, anchorDay]);

  /**
   * Opens the calendar on the newest meeting rather than today, so it never
   * appears as an empty grid when the recent meetings are from last week.
   */
  function openCalendar() {
    if (sorted.length > 0) setAnchorDay(kstDayKey(sorted[0]!.startUtc));
    // Seven columns do not fit a phone; a day does.
    if (mode === 'week' && window.matchMedia('(max-width: 700px)').matches) setMode('day');
    setShowCalendar(true);
  }

  if (auth.isLoading) return <div className="center">로그인 확인 중…</div>;

  if (auth.error) {
    return (
      <div className="center">
        <p>인증 오류: {auth.error.message}</p>
        <button className="primary" onClick={() => void auth.signinRedirect()}>
          다시 로그인
        </button>
      </div>
    );
  }

  if (!auth.isAuthenticated) {
    return (
      <div className="center landing">
        <img className="logo big" src="/monolith.svg" alt="" />
        <h1 className="wordmark">MONOLITH</h1>
        <p className="muted">회의를 녹음하면 전사하고 미팅노트를 만들어 드립니다.</p>
        <button className="primary big" onClick={() => void auth.signinRedirect()}>
          로그인
        </button>
      </div>
    );
  }

  return (
    <div className="app">
      <SwipeBackIndicator drag={swipe} />
      <header className="topbar">
        <div className="brand">
          <img className="logo" src="/monolith.svg" alt="" />
          <strong className="wordmark">MONOLITH</strong>
        </div>

        {/* Recording is the one action worth emphasising, so it sits in the header. */}
        <CaptureBar
          anchorDay={anchorDay}
          onCreated={() => {
            // Let the newly created meeting become the selection.
            setSelectedId(undefined);
            void refresh();
          }}
          onRecordingStored={() => setRecordingsKey((k) => k + 1)}
          onActiveSessionChange={setActiveSessionId}
          onError={setError}
        />

        <div className="topbar-right">
          <button
            className={`ghost ${showTodo ? 'on' : ''}`}
            onClick={() => {
              setShowTodo(!showTodo);
              setTaskFocus(undefined);
              setShowGraph(false);
              setShowAgents(false);
              setShowInvite(false);
              setShowAdmin(false);
            }}
            title="회의에서 찾은 할 일"
          >
            TODO
          </button>
          <button
            className={`ghost ${showGraph ? 'on' : ''}`}
            onClick={() => {
              setShowGraph(!showGraph);
              setGraphNode(undefined);
              setShowTodo(false);
              setShowAgents(false);
              setShowInvite(false);
              setShowAdmin(false);
            }}
            title="회의에서 뽑은 고객사·일정·이슈·대응의 관계"
          >
            ONTOLOGY
          </button>
          <button
            className={`ghost ${showCalendar ? 'on' : ''}`}
            onClick={() => (showCalendar ? setShowCalendar(false) : openCalendar())}
            title="날짜로 찾아보기"
          >
            캘린더
          </button>

          {/* Secondary actions live behind a menu so they do not compete. */}
          <div className="menu-wrap">
            <button
              className="ghost icon"
              onClick={() => setShowMenu((v) => !v)}
              aria-label="메뉴"
              aria-expanded={showMenu}
            >
              ⋯
            </button>
            {showMenu && (
              <>
                <div className="menu-backdrop" onClick={() => setShowMenu(false)} />
                <div className="menu">
                  <div className="menu-user">
                    <strong>{session?.email ?? ''}</strong>
                    <span className="muted small">
                      {session?.isPersonal
                        ? '개인 · 공유되지 않음'
                        : `${session?.teams.join(', ')} 팀과 공유`}
                    </span>
                  </div>
                  <button
                    onClick={() => {
                      setShowPassword(true);
                      setShowMenu(false);
                    }}
                  >
                    비밀번호 변경
                  </button>
                  {!inMacApp && (
                    <button
                      onClick={() => {
                        setShowMacApp(true);
                        setShowMenu(false);
                      }}
                    >
                      Mac 앱 받기
                    </button>
                  )}
                  <button
                    className={showAgents ? 'on' : ''}
                    onClick={() => {
                      setShowAgents(!showAgents);
                      setShowAdmin(false);
                      setShowInvite(false);
                      setShowGraph(false);
                      setShowMenu(false);
                    }}
                  >
                    AI 에이전트 연결{showAgents ? ' 닫기' : ''}
                  </button>
                  {/* Anyone may start a team, and invite into the teams they are in. */}
                  {session && (
                    <button
                      className={showInvite ? 'on' : ''}
                      onClick={() => {
                        setShowInvite(!showInvite);
                        setShowAgents(false);
                        setShowAdmin(false);
                        setShowGraph(false);
                        setShowMenu(false);
                      }}
                    >
                      팀 만들기 · 사용자 초대{showInvite ? ' 닫기' : ''}
                    </button>
                  )}
                  {session?.isAdmin && (
                    <button
                      className={showAdmin ? 'on' : ''}
                      onClick={() => {
                        setShowAdmin(!showAdmin);
                        setShowAgents(false);
                        setShowInvite(false);
                        setShowGraph(false);
                        setShowMenu(false);
                      }}
                    >
                      사용자 관리{showAdmin ? ' 닫기' : ''}
                    </button>
                  )}
                  <button
                    onClick={() => {
                      // Cognito's discovery document omits end_session_endpoint,
                      // so signoutRedirect() can fail; redirect to /logout.
                      void auth.removeUser();
                      const url = new URL(`${config.cognitoDomain}/logout`);
                      url.searchParams.set('client_id', config.clientId);
                      url.searchParams.set('logout_uri', config.redirectUri);
                      window.location.href = url.toString();
                    }}
                  >
                    로그아웃
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      </header>

      {showPassword && <PasswordDialog onClose={() => setShowPassword(false)} />}
      {showMacApp && <MacAppDialog onClose={() => setShowMacApp(false)} />}

      {error && (
        <div className="alert error">
          <span>{error}</span>
          <button className="ghost small" onClick={() => setError(undefined)}>
            닫기
          </button>
        </div>
      )}

      <PendingRecordings
        reloadKey={recordingsKey}
        activeSessionId={activeSessionId}
        onUploaded={() => {
          setRecordingsKey((k) => k + 1);
          setSelectedId(undefined);
          void refresh();
        }}
      />

      {showCalendar && (
        <section className="calendar-drawer">
          <div className="cd-head">
            <button className="ghost icon" onClick={() => setAnchorDay(shift(mode, anchorDay, -1))} aria-label="이전">
              ‹
            </button>
            <div className="viewswitch cal-tabs" role="tablist" aria-label="캘린더 보기">
              <button className={calTab === 'meetings' ? 'on' : ''} onClick={() => setCalTab('meetings')} role="tab" aria-selected={calTab === 'meetings'}>
                회의 일정
              </button>
              <button className={calTab === 'tasks' ? 'on' : ''} onClick={() => setCalTab('tasks')} role="tab" aria-selected={calTab === 'tasks'}>
                할 일
              </button>
            </div>
            <strong>{rangeLabel(mode, anchorDay)}</strong>
            <button className="ghost icon" onClick={() => setAnchorDay(shift(mode, anchorDay, 1))} aria-label="다음">
              ›
            </button>
            <button className="ghost small" onClick={() => setAnchorDay(kstToday())}>
              오늘
            </button>
            <div className="viewswitch">
              {(['day', 'week', 'month'] as ViewMode[]).map((m) => (
                <button key={m} className={mode === m ? 'on' : ''} onClick={() => setMode(m)}>
                  {VIEW_LABELS[m]}
                </button>
              ))}
            </div>
            <button className="ghost small cd-close" onClick={() => setShowCalendar(false)}>
              닫기
            </button>
          </div>

          {calTab === 'tasks' ? (
            <TaskCalendar
              mode={mode}
              days={calendarDays}
              tasks={tasks ?? []}
              onOpenTask={(t) => {
                setTaskFocus({ home: t.home, taskId: t.taskId });
                setShowTodo(true);
                setShowGraph(false);
                setShowAgents(false);
                setShowInvite(false);
                setShowAdmin(false);
              }}
              onOpenDay={(dayKey) => {
                setAnchorDay(dayKey);
                setMode('day');
              }}
            />
          ) : mode === 'month' ? (
            <MonthGrid
              days={calendarDays}
              meetings={calendarMeetings}
              selectedId={selectedId}
              onSelect={openMeeting}
              colors={scopeColors}
              onOpenDay={(dayKey) => {
                setAnchorDay(dayKey);
                setMode('day');
              }}
            />
          ) : (
            <TimeGrid
              days={calendarDays}
              meetings={calendarMeetings}
              selectedId={selectedId}
              onSelect={openMeeting}
              colors={scopeColors}
            />
          )}
        </section>
      )}

      <main className={`main ${pane === 'reader' || showTodo || showGraph || showAgents || showInvite || showAdmin ? 'pane-reader' : 'pane-list'}`}>
        <MeetingList
          meetings={meetings}
          selectedId={selectedId}
          query={query}
          onQueryChange={setQuery}
          onSelect={openMeeting}
          scopes={scopes}
          colors={scopeColors}
          scopeFilter={activeScopeFilter}
          onScopeFilterChange={setScopeFilter}
          onSaveColors={saveColors}
          windowDays={LIST_WINDOW_DAYS}
          loading={loading && meetings.length === 0}
          bodyRef={listPull.ref}
          pull={<PullIndicator pull={listPull.pull} state={listPull.state} />}
        />

        <section className="reader" ref={readerPull.ref}>
          <PullIndicator pull={readerPull.pull} state={readerPull.state} />
          <div className="mobile-back">
            <button className="ghost small" onClick={nav.back}>
              ‹ {backLabel(nav.backKey, meetings)}
            </button>
          </div>
          {showTodo ? (
            <TodoPanel
              tasks={tasks}
              loadError={tasksError}
              scopes={scopes}
              ownScopes={[...(session?.teams ?? []), 'personal']}
              onTasksChange={(update) => setTasks((list) => update(list ?? []))}
              onOpenMeeting={(meetingId) => {
                setSelectedId(meetingId);
                setShowTodo(false);
                setPane('reader');
              }}
              onClose={() => setShowTodo(false)}
              focus={taskFocus}
            />
          ) : showGraph ? (
            <GraphPanel
              scopes={scopes}
              reload={panelReload}
              selected={graphNode}
              onSelect={setGraphNode}
              onOpenMeeting={(meetingId) => {
                setSelectedId(meetingId);
                setShowGraph(false);
                setPane('reader');
              }}
              onClose={() => setShowGraph(false)}
            />
          ) : showAgents ? (
            <AgentKeysPanel mcpUrl={mcpUrl} onClose={() => setShowAgents(false)} />
          ) : showInvite && session ? (
            <InvitePanel
              teams={session.teams}
              onTeamCreated={async () => setSession(await api.session())}
              onClose={() => setShowInvite(false)}
            />
          ) : showAdmin && session?.isAdmin ? (
            <AdminPanel
              currentEmail={session.email}
              onClose={() => setShowAdmin(false)}
              onChanged={refresh}
            />
          ) : selected ? (
            <MeetingPanel
              meeting={selected}
              showOwner={!session?.isPersonal}
              session={session}
              scopeColors={scopeColors}
              onChanged={refresh}
              reload={panelReload}
              // Stable across renders, so polling cannot re-render the panel through
              // a fresh closure on every pass.
              onClose={clearSelection}
            />
          ) : loading ? (
            <MeetingSkeleton />
          ) : (
            <div className="empty">
              <h2>첫 회의를 기록해 보세요</h2>
              <p className="muted">
                위의 <strong>녹음 시작</strong>을 누르면 회의를 녹음하고, 끝나면 전사문과
                미팅노트를 자동으로 만들어 드립니다.
              </p>
              <p className="muted small">
                이미 녹음한 파일이 있다면 <strong>파일 업로드</strong>를 쓰세요.
              </p>
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
