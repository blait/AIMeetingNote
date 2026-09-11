/**
 * User administration, visible only to members of the `admins` group.
 *
 * Self-signup is deliberately off, so this is how people get accounts: an admin
 * creates one and hands over the temporary password directly. Email was tried and
 * abandoned — see lib/users.ts for why none of it reached the recipient.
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

  /**
   * Credentials to hand over. Held in memory only — the temporary password is
   * never stored, so this is the single chance to copy it.
   */
  const [handover, setHandover] = useState<{ email: string; password: string }>();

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
        <div>
          {/* Reads as navigation because that is what it is: this panel replaces
              the note in place rather than floating above it, so "close" was the
              wrong verb. */}
          <button className="ghost small back" onClick={onClose}>
            ‹ 회의로 돌아가기
          </button>
          <h2>사용자 관리</h2>
        </div>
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
            const created = email.trim();
            const res = await api.inviteUser({ email: created, teamId: team, asAdmin });
            setHandover({ email: created, password: res.user.temporaryPassword });
            setEmail('');
            setAsAdmin(false);
          });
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
          계정 만들기
        </button>
      </form>

      {handover && (
        <div className="handover">
          <strong>계정이 만들어졌습니다. 아래 정보를 본인에게 전달하세요.</strong>
          <p className="muted small">
            임시 비밀번호는 저장되지 않으므로 이 창을 닫으면 다시 볼 수 없습니다. 첫 로그인 때
            본인이 새 비밀번호를 정하게 됩니다. 7일 안에 로그인해야 합니다.
          </p>
          <div className="ho-row">
            <span className="ho-label">주소</span>
            <code>{window.location.origin}</code>
          </div>
          <div className="ho-row">
            <span className="ho-label">아이디</span>
            <code>{handover.email}</code>
          </div>
          <div className="ho-row">
            <span className="ho-label">임시 비밀번호</span>
            <code className="ho-secret">{handover.password}</code>
          </div>
          <div className="cf-actions">
            <button
              className="primary small"
              onClick={() =>
                void navigator.clipboard.writeText(
                  [
                    '미팅 노트에 초대되었습니다.',
                    '',
                    `주소: ${window.location.origin}`,
                    `아이디: ${handover.email}`,
                    `임시 비밀번호: ${handover.password}`,
                    '',
                    '첫 로그인 시 새 비밀번호를 정하게 됩니다. 7일 안에 로그인해 주세요.',
                  ].join('\n'),
                )
              }
            >
              안내문 전체 복사
            </button>
            <button className="ghost small" onClick={() => setHandover(undefined)}>
              닫기
            </button>
          </div>
        </div>
      )}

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
                  <span className="badge working" title="임시 비밀번호로 첫 로그인 대기 중">
                    로그인 대기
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
                {/* Picking an existing team must not require typing its name: one
                    typo would silently create a near-duplicate team. Creating a
                    team is a separate, explicit action. */}
                {(() => {
                  const available = teams.filter((t) => !u.teams.includes(t));
                  return (
                    <>
                      {available.length > 0 && (
                        <select
                          disabled={busy}
                          value=""
                          onChange={(e) => {
                            if (e.target.value) {
                              void run(() => api.setUserTeam(u.username, e.target.value));
                            }
                          }}
                        >
                          <option value="">＋ 팀 추가</option>
                          {available.map((t) => (
                            <option key={t} value={t}>
                              {t}
                            </option>
                          ))}
                        </select>
                      )}
                      <button
                        className="ghost small"
                        disabled={busy}
                        title="새 팀을 만들어 이 사용자를 넣습니다"
                        onClick={() => {
                          const name = window.prompt(
                            '만들 팀 이름 (영문 소문자·숫자·하이픈, 2~31자)',
                            '',
                          );
                          if (!name?.trim()) return;
                          void run(() => api.setUserTeam(u.username, name.trim().toLowerCase()));
                        }}
                      >
                        ＋ 새 팀
                      </button>
                    </>
                  );
                })()}
              </div>

              <div className="ur-actions">
                {u.status === 'FORCE_CHANGE_PASSWORD' && (
                  <button
                    className="ghost small"
                    disabled={busy}
                    title="임시 비밀번호를 다시 발급합니다"
                    onClick={() =>
                      void run(async () => {
                        const res = await api.resetTemporaryPassword(u.username);
                        setHandover({ email: u.email ?? u.username, password: res.temporaryPassword });
                      })
                    }
                  >
                    비밀번호 재발급
                  </button>
                )}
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
