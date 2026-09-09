import { useCallback, useEffect, useMemo, useState } from 'react';
import { useAuth } from 'react-oidc-context';
import { api, setTokenProvider } from './api';
import type { CalendarEvent, CalendarResponse, MeetingSummary } from './api';
import type { AppConfig } from './config';
import { kstCurrentMonth, monthRangeUtc } from './time';
import { MonthGrid } from './components/MonthGrid';
import { MeetingPanel } from './components/MeetingPanel';
import { UploadBox } from './components/UploadBox';
import { isTerminal } from './components/StatusBadge';

const MONTH_NAMES = [
  '1월', '2월', '3월', '4월', '5월', '6월',
  '7월', '8월', '9월', '10월', '11월', '12월',
];

export function App({ config }: { config: AppConfig }) {
  const auth = useAuth();
  const [{ year, month }, setMonth] = useState(kstCurrentMonth);
  const [data, setData] = useState<CalendarResponse>();
  const [selected, setSelected] = useState<{ eventId?: string; meetingId?: string }>({});
  const [error, setError] = useState<string>();
  const [google, setGoogle] = useState<{ status: string; email?: string }>();

  // The API client reads the token through this, so it always gets a fresh one.
  useEffect(() => {
    setTokenProvider(() => auth.user?.id_token);
  }, [auth.user]);

  const range = useMemo(() => monthRangeUtc(year, month), [year, month]);

  const refresh = useCallback(async () => {
    if (!auth.isAuthenticated) return;
    try {
      setData(await api.calendar(range.fromUtc, range.toUtc));
      setError(undefined);
    } catch (err) {
      setError((err as Error).message);
    }
  }, [auth.isAuthenticated, range.fromUtc, range.toUtc]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!auth.isAuthenticated) return;
    void api.googleStatus().then(setGoogle).catch(() => undefined);
  }, [auth.isAuthenticated]);

  // Poll only while something is still processing, then stop.
  const hasActiveWork = useMemo(() => {
    if (!data) return false;
    const all = [...data.unmatched, ...data.events.flatMap((e) => e.meetings)];
    return all.some((m) => !isTerminal(m.status));
  }, [data]);

  useEffect(() => {
    if (!hasActiveWork) return;
    const timer = setInterval(() => void refresh(), 10_000);
    return () => clearInterval(timer);
  }, [hasActiveWork, refresh]);

  // Surface the outcome of the Google OAuth redirect.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const state = params.get('google');
    if (!state) return;
    if (state === 'error') setError(`Google 연결 실패: ${params.get('reason') ?? 'unknown'}`);
    if (state === 'connected') void api.googleStatus().then(setGoogle).catch(() => undefined);
    window.history.replaceState({}, document.title, window.location.pathname);
  }, []);

  const allMeetings = useMemo(
    () => (data ? [...data.unmatched, ...data.events.flatMap((e) => e.meetings)] : []),
    [data],
  );

  const selectedMeeting: MeetingSummary | undefined = useMemo(() => {
    if (selected.meetingId) {
      return allMeetings.find((m) => m.meetingId === selected.meetingId);
    }
    if (selected.eventId) {
      const event = data?.events.find((e) => e.eventId === selected.eventId);
      return event?.meetings[0];
    }
    return undefined;
  }, [selected, allMeetings, data]);

  const selectedEvent: CalendarEvent | undefined = useMemo(
    () => data?.events.find((e) => e.eventId === selected.eventId),
    [data, selected.eventId],
  );

  function shiftMonth(delta: number) {
    setMonth(({ year: y, month: m }) => {
      const next = m + delta;
      if (next < 1) return { year: y - 1, month: 12 };
      if (next > 12) return { year: y + 1, month: 1 };
      return { year: y, month: next };
    });
    setSelected({});
  }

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
        <p className="muted">녹음을 전사해 미팅노트로 정리하고 캘린더에 연결합니다.</p>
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
          <button onClick={() => shiftMonth(-1)} aria-label="이전 달">
            ‹
          </button>
          <h1>
            {year}년 {MONTH_NAMES[month - 1]}
          </h1>
          <button onClick={() => shiftMonth(1)} aria-label="다음 달">
            ›
          </button>
          <button className="ghost" onClick={() => setMonth(kstCurrentMonth())}>
            오늘
          </button>
        </div>

        <div className="actions">
          {google?.status === 'CONNECTED' ? (
            <>
              <span className="muted" title={google.email}>
                📅 {google.email ?? '연결됨'}
              </span>
              <button
                className="ghost"
                onClick={() => void api.syncCalendar().then(() => setTimeout(refresh, 3000))}
              >
                동기화
              </button>
            </>
          ) : (
            <button
              onClick={() =>
                void api.googleAuthUrl().then(({ url }) => {
                  window.location.href = url;
                })
              }
            >
              {google?.status === 'NEEDS_RECONNECT'
                ? 'Google 재연결 필요'
                : 'Google 캘린더 연결'}
            </button>
          )}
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
      {google && google.status !== 'CONNECTED' && (
        <div className="alert warn">
          Google 캘린더가 연결되지 않아 일정이 비어 있습니다. 녹음 업로드와 전사는 그대로 동작하며,
          연결하면 기존 녹음도 자동으로 일정에 매칭됩니다.
        </div>
      )}

      <UploadBox onUploaded={refresh} />

      <main className="main">
        <MonthGrid
          year={year}
          month={month}
          events={data?.events ?? []}
          unmatched={data?.unmatched ?? []}
          selectedEventId={selected.eventId}
          onSelectEvent={(e) => setSelected({ eventId: e.eventId })}
          onSelectMeeting={(m) => setSelected({ meetingId: m.meetingId })}
        />

        <aside className="side">
          {selectedMeeting ? (
            <MeetingPanel
              meeting={selectedMeeting}
              events={data?.events ?? []}
              onChanged={refresh}
            />
          ) : selectedEvent ? (
            <div className="panel">
              <h2>{selectedEvent.summary ?? '(제목 없음)'}</h2>
              <p className="muted">이 일정에 연결된 녹음이 없습니다.</p>
              {selectedEvent.attendees?.length ? (
                <p className="muted">참석자: {selectedEvent.attendees.join(', ')}</p>
              ) : null}
              {data?.unmatched.length ? (
                <>
                  <p>연결되지 않은 녹음을 여기에 붙일 수 있습니다:</p>
                  {data.unmatched.map((m) => (
                    <button
                      key={m.meetingId}
                      className="ghost"
                      onClick={() =>
                        void api.attach(m.meetingId, selectedEvent.eventId).then(refresh)
                      }
                    >
                      {m.originalFilename ?? m.meetingId}
                    </button>
                  ))}
                </>
              ) : null}
            </div>
          ) : (
            <div className="panel">
              <p className="muted">일정이나 녹음을 선택하세요.</p>
              {data?.unmatched.length ? (
                <>
                  <h3>연결되지 않은 녹음 {data.unmatched.length}건</h3>
                  {data.unmatched.map((m) => (
                    <button
                      key={m.meetingId}
                      className="ghost block"
                      onClick={() => setSelected({ meetingId: m.meetingId })}
                    >
                      {m.originalFilename ?? m.meetingId}
                    </button>
                  ))}
                </>
              ) : null}
            </div>
          )}
        </aside>
      </main>
    </div>
  );
}
