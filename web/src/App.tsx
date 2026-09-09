import { useCallback, useEffect, useMemo, useState } from 'react';
import { useAuth } from 'react-oidc-context';
import { api, setTokenProvider } from './api';
import type { MeetingSummary, Session } from './api';
import type { AppConfig } from './config';
import { kstDateTime, kstToday, monthDays, rangeFor, rangeLabel, shift, weekDays } from './time';
import type { ViewMode } from './time';
import { MonthGrid } from './components/MonthGrid';
import { TimeGrid } from './components/TimeGrid';
import { MeetingPanel } from './components/MeetingPanel';
import { CaptureBar } from './components/CaptureBar';
import { PendingRecordings } from './components/PendingRecordings';
import { AdminPanel } from './components/AdminPanel';
import { isTerminal } from './components/StatusBadge';

const VIEW_LABELS: Record<ViewMode, string> = { day: '일', week: '주', month: '월' };

export function App({ config }: { config: AppConfig }) {
  const auth = useAuth();
  const [mode, setMode] = useState<ViewMode>('week');
  const [anchorDay, setAnchorDay] = useState(kstToday);
  const [meetings, setMeetings] = useState<MeetingSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [session, setSession] = useState<Session>();
  const [showAdmin, setShowAdmin] = useState(false);
  // Bumped whenever the local recording store changes, to re-read it.
  const [recordingsKey, setRecordingsKey] = useState(0);
  // Collapsing the calendar gives the note and transcript the full width.
  const [calendarCollapsed, setCalendarCollapsed] = useState(
    () => localStorage.getItem('calendarCollapsed') === '1',
  );

  useEffect(() => {
    localStorage.setItem('calendarCollapsed', calendarCollapsed ? '1' : '0');
  }, [calendarCollapsed]);

  // The API client reads the token through this, so it always gets a fresh one.
  useEffect(() => {
    setTokenProvider(() => auth.user?.id_token);
  }, [auth.user]);

  const range = useMemo(() => rangeFor(mode, anchorDay), [mode, anchorDay]);

  const refresh = useCallback(async () => {
    if (!auth.isAuthenticated) return;
    setLoading(true);
    try {
      const { meetings: list } = await api.meetings(range.fromUtc, range.toUtc);
      setMeetings(list);
      setError(undefined);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [auth.isAuthenticated, range.fromUtc, range.toUtc]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Identity and permissions drive what the header offers.
  useEffect(() => {
    if (!auth.isAuthenticated) return;
    void api
      .session()
      .then(setSession)
      .catch((err) => setError((err as Error).message));
  }, [auth.isAuthenticated]);

  // Poll only while something is still processing, then stop.
  const hasActiveWork = useMemo(() => meetings.some((m) => !isTerminal(m.status)), [meetings]);

  useEffect(() => {
    if (!hasActiveWork) return;
    const timer = setInterval(() => void refresh(), 10_000);
    return () => clearInterval(timer);
  }, [hasActiveWork, refresh]);

  const selected = useMemo(
    () => meetings.find((m) => m.meetingId === selectedId),
    [meetings, selectedId],
  );

  const days = useMemo(() => {
    if (mode === 'week') return weekDays(anchorDay);
    if (mode === 'day') return weekDays(anchorDay).filter((d) => d.key === anchorDay);
    const [y, m] = anchorDay.split('-').map(Number);
    return monthDays(y!, m!);
  }, [mode, anchorDay]);

  if (auth.isLoading) return <div className="center">로그인 확인 중…</div>;

  if (auth.error) {
    return (
      <div className="center">
        <p>인증 오류: {auth.error.message}</p>
        <button onClick={() => void auth.signinRedirect()}>다시 로그인</button>
      </div>
    );
  }

  if (!auth.isAuthenticated) {
    return (
      <div className="center">
        <h1>미팅 노트</h1>
        <p className="muted">회의를 녹음하거나 녹음 파일을 올리면 전사와 미팅노트를 만들어 캘린더에 담습니다.</p>
        <button className="primary" onClick={() => void auth.signinRedirect()}>
          로그인
        </button>
      </div>
    );
  }

  return (
    <div className="app">
      <header className="topbar">
        <div className="nav">
          <button onClick={() => setAnchorDay(shift(mode, anchorDay, -1))} aria-label="이전">
            ‹
          </button>
          <h1>{rangeLabel(mode, anchorDay)}</h1>
          <button onClick={() => setAnchorDay(shift(mode, anchorDay, 1))} aria-label="다음">
            ›
          </button>
          <button className="ghost" onClick={() => setAnchorDay(kstToday())}>
            오늘
          </button>
          {loading && <span className="muted">불러오는 중…</span>}
        </div>

        <div className="actions">
          {session && (
            <span
              className="muted team-label"
              title={
                session.isPersonal
                  ? '팀에 속해 있지 않아 올린 회의는 나만 볼 수 있습니다'
                  : `${session.teams.join(', ')} 팀과 공유됩니다`
              }
            >
              {session.isPersonal ? '개인' : session.teams.join(', ')}
            </span>
          )}
          {session?.isAdmin && (
            <button className={showAdmin ? 'on' : ''} onClick={() => setShowAdmin((v) => !v)}>
              사용자 관리
            </button>
          )}
          <div className="viewswitch">
            {(['day', 'week', 'month'] as ViewMode[]).map((m) => (
              <button key={m} className={mode === m ? 'on' : ''} onClick={() => setMode(m)}>
                {VIEW_LABELS[m]}
              </button>
            ))}
          </div>
          <button
            className="ghost"
            onClick={() => setCalendarCollapsed((v) => !v)}
            title={calendarCollapsed ? '캘린더 펼치기' : '캘린더 접기 — 노트를 넓게 봅니다'}
          >
            {calendarCollapsed ? '캘린더 펼치기 ›' : '‹ 캘린더 접기'}
          </button>
          <button
            className="ghost"
            onClick={() => {
              // Cognito's discovery document omits end_session_endpoint, so
              // signoutRedirect() can fail. Redirect to /logout directly.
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
      </header>

      {error && <div className="alert error">{error}</div>}

      <CaptureBar
        anchorDay={anchorDay}
        onCreated={refresh}
        onRecordingStored={() => setRecordingsKey((k) => k + 1)}
      />

      {/* Anything recorded but not yet uploaded, so a dropped connection is visible. */}
      <PendingRecordings
        reloadKey={recordingsKey}
        onUploaded={() => {
          setRecordingsKey((k) => k + 1);
          void refresh();
        }}
      />

      <main className={`main ${calendarCollapsed ? 'collapsed' : ''}`}>
        {calendarCollapsed ? null : mode === 'month' ? (
          <MonthGrid
            days={days}
            meetings={meetings}
            selectedId={selectedId}
            onSelect={(m) => setSelectedId(m.meetingId)}
            onOpenDay={(dayKey) => {
              setAnchorDay(dayKey);
              setMode('day');
            }}
          />
        ) : (
          <TimeGrid
            days={days}
            meetings={meetings}
            selectedId={selectedId}
            onSelect={(m) => setSelectedId(m.meetingId)}
          />
        )}

        {calendarCollapsed && (
          <div className="collapsed-list">
            <h3>{rangeLabel(mode, anchorDay)} · {meetings.length}건</h3>
            {meetings.map((m) => (
              <button
                key={m.meetingId}
                className={`chip s-${m.status.toLowerCase()} ${
                  selectedId === m.meetingId ? 'sel' : ''
                }`}
                onClick={() => setSelectedId(m.meetingId)}
              >
                <span className="chip-time">{kstDateTime(m.startUtc)}</span>
                <span className="chip-title">{m.title ?? '(제목 생성 중)'}</span>
              </button>
            ))}
            {meetings.length === 0 && <p className="muted">이 기간에는 회의가 없습니다.</p>}
          </div>
        )}

        <aside className="side">
          {showAdmin && session?.isAdmin ? (
            <AdminPanel
              currentEmail={session.email}
              onClose={() => setShowAdmin(false)}
              onChanged={refresh}
            />
          ) : selected ? (
            <MeetingPanel
              meeting={selected}
              showOwner={!session?.isPersonal}
              onChanged={refresh}
              onClose={() => setSelectedId(undefined)}
            />
          ) : (
            <div className="panel">
              <p className="muted">
                일정을 클릭하면 전사문과 미팅노트를 볼 수 있습니다.
              </p>
              {meetings.length === 0 && (
                <p className="muted">
                  이 기간에는 회의가 없습니다. 위에서 녹음을 시작하거나 파일을 올려 보세요.
                </p>
              )}
            </div>
          )}
        </aside>
      </main>
    </div>
  );
}
