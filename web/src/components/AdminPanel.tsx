/**
 * User administration, visible only to members of the `admins` group.
 *
 * Self-signup is deliberately off, so this is how people get accounts: an admin
 * invites an email into a team and Cognito sends the temporary password.
 */
import { useEffect, useState } from 'react';
import { api } from '../api';
import type { ManagedUser } from '../api';

interface Props {
  /** The signed-in admin, so the UI can avoid offering self-destructive actions. */
  currentEmail?: string;
  onClose: () => void;
  /** Team membership changes affect what the calendar shows. */
  onChanged: () => void;
}

export function AdminPanel({ currentEmail, onClose, onChanged }: Props) {
  const [users, setUsers] = useState<ManagedUser[]>([]);
  const [teams, setTeams] = useState<string[]>([]);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [busy, setBusy] = useState(false);

  const [email, setEmail] = useState('');
  const [teamId, setTeamId] = useState('');
  const [asAdmin, setAsAdmin] = useState(false);

  async function load() {
    try {
      const res = await api.adminUsers();
      setUsers(res.users);
      setTeams(res.teams);
      setError(undefined);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function run(fn: () => Promise<void>, message?: string) {
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    try {
      await fn();
      await load();
      onChanged();
      if (message) setNotice(message);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="panel admin">
      <div className="ph-row">
        <h2>사용자 관리</h2>
        <button className="ghost icon" onClick={onClose} aria-label="닫기">
          ✕
        </button>
      </div>

      {error && <div className="alert error">{error}</div>}
      {notice && <div className="alert warn">{notice}</div>}

      <form
        className="invite"
        onSubmit={(e) => {
          e.preventDefault();
          const team = teamId.trim().toLowerCase();
          if (!email.trim() || !team) {
            setError('이메일과 팀을 모두 입력해 주세요.');
            return;
          }
          void run(async () => {
            await api.inviteUser({ email: email.trim(), teamId: team, asAdmin });
            setEmail('');
            setAsAdmin(false);
          }, `${email.trim()} 에게 초대 메일을 보냈습니다. 임시 비밀번호가 담겨 있습니다.`);
        }}
      >
        <h3>사용자 초대</h3>
        <label>
          <span>이메일</span>
          <input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="colleague@example.com"
            required
          />
        </label>
        <label>
          <span>팀</span>
          <input
            list="team-list"
            value={teamId}
            onChange={(e) => setTeamId(e.target.value)}
            placeholder="platform-team"
            required
          />
          {/* Existing teams as suggestions; typing a new name creates it. */}
          <datalist id="team-list">
            {teams.map((t) => (
              <option key={t} value={t} />
            ))}
          </datalist>
        </label>
        <label className="checkbox">
          <input type="checkbox" checked={asAdmin} onChange={(e) => setAsAdmin(e.target.checked)} />
          <span>관리자 권한 부여</span>
        </label>
        <p className="muted small">
          같은 팀에 속한 사람은 서로의 회의·전사문·노트를 모두 볼 수 있습니다. 팀 이름을 새로
          입력하면 팀이 생성됩니다.
        </p>
        <button className="primary" type="submit" disabled={busy}>
          초대 메일 보내기
        </button>
      </form>

      <h3>사용자 {users.length}명</h3>
      <div className="user-list">
        {users.map((u) => {
          const isSelf = u.email === currentEmail;
          return (
            <div key={u.username} className="user-row">
              <div className="ur-main">
                <strong>{u.email ?? u.username}</strong>
                {u.isAdmin && <span className="badge done">관리자</span>}
                {isSelf && <span className="badge pending">나</span>}
                {u.status === 'FORCE_CHANGE_PASSWORD' && (
                  <span className="badge working" title="초대 메일의 임시 비밀번호로 첫 로그인 대기 중">
                    초대됨
                  </span>
                )}
              </div>

              <div className="ur-teams">
                {u.teams.length === 0 ? (
                  <span className="muted small">팀 없음 (개인 회의만 보임)</span>
                ) : (
                  u.teams.map((t) => (
                    <span key={t} className="team-tag">
                      {t}
                      <button
                        className="tag-x"
                        disabled={busy}
                        title="이 팀에서 제외"
                        onClick={() =>
                          void run(() => api.setUserTeam(u.username, t, true))
                        }
                      >
                        ✕
                      </button>
                    </span>
                  ))
                )}
                <select
                  disabled={busy}
                  value=""
                  onChange={(e) => {
                    if (e.target.value) void run(() => api.setUserTeam(u.username, e.target.value));
                  }}
                >
                  <option value="">＋ 팀 추가</option>
                  {teams
                    .filter((t) => !u.teams.includes(t))
                    .map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                </select>
              </div>

              <div className="ur-actions">
                {!isSelf && (
                  <>
                    <button
                      className="ghost small"
                      disabled={busy}
                      onClick={() => void run(() => api.setUserAdmin(u.username, u.isAdmin))}
                    >
                      {u.isAdmin ? '관리자 해제' : '관리자 지정'}
                    </button>
                    <button
                      className="ghost small danger"
                      disabled={busy}
                      onClick={() => {
                        if (!window.confirm(`${u.email ?? u.username} 계정을 삭제할까요?`)) return;
                        void run(() => api.deleteUser(u.username));
                      }}
                    >
                      삭제
                    </button>
                  </>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
