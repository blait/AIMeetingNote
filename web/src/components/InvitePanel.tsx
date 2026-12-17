/**
 * Lets anyone start a team and invite colleagues into their own teams.
 *
 * User management stays with admins. The server holds these two to the bounds the
 * form shows: a new team must have a name never used before, and an invitation goes
 * into a team the inviter is in, grants no admin rights, and creates a new account
 * only.
 */
import { useState } from 'react';
import { api } from '../api';
import { Handover } from './Handover';

interface Props {
  /** The inviter's own teams — the only ones they may invite into. */
  teams: string[];
  /** Re-reads the session after a team is created, so it shows up everywhere. */
  onTeamCreated: () => Promise<void>;
  onClose: () => void;
}

export function InvitePanel({ teams, onTeamCreated, onClose }: Props) {
  const [email, setEmail] = useState('');
  const [teamId, setTeamId] = useState(teams[0] ?? '');
  const [newTeam, setNewTeam] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [handover, setHandover] = useState<{ email: string; password: string }>();
  // The select may hold nothing yet: a user's first team arrives after mount.
  const inviteTeam = teams.includes(teamId) ? teamId : (teams[0] ?? '');

  return (
    <div className="panel admin">
      <div className="ph-row">
        <div>
          <button className="ghost small back" onClick={onClose}>
            ‹ 회의로 돌아가기
          </button>
          <h2>팀 만들기 · 사용자 초대</h2>
        </div>
      </div>

      {error && <div className="alert error">{error}</div>}
      {notice && <div className="alert warn">{notice}</div>}

      <form
        className="invite"
        onSubmit={(e) => {
          e.preventDefault();
          const name = newTeam.trim().toLowerCase();
          if (!name) return;
          setBusy(true);
          setError(undefined);
          setNotice(undefined);
          api
            .createTeam(name)
            .then(async ({ teamId: created }) => {
              await onTeamCreated();
              setTeamId(created);
              setNewTeam('');
              setNotice(`${created} 팀을 만들었습니다. 아래에서 팀원을 초대하세요.`);
            })
            .catch((err: Error) => setError(err.message))
            .finally(() => setBusy(false));
        }}
      >
        <h3>새 팀 만들기</h3>
        <label>
          <span>팀 이름</span>
          <input
            value={newTeam}
            onChange={(e) => setNewTeam(e.target.value)}
            placeholder="platform-team"
            pattern="[a-zA-Z0-9][a-zA-Z0-9\-]{1,30}"
            title="영문 소문자·숫자·하이픈 2~31자"
            required
          />
        </label>
        <p className="muted small">
          영문 소문자·숫자·하이픈 2~31자. 만든 사람이 첫 팀원이 되고, 이 팀에 공유한 회의는 팀원
          모두가 봅니다. 이미 있거나 예전에 쓰던 이름은 쓸 수 없습니다.
        </p>
        <button className="primary" type="submit" disabled={busy}>
          팀 만들기
        </button>
      </form>

      {teams.length === 0 ? (
        <p className="muted">팀을 만들면 그 팀으로 사용자를 초대할 수 있습니다.</p>
      ) : (
      <form
        className="invite"
        onSubmit={(e) => {
          e.preventDefault();
          const created = email.trim();
          if (!created || !inviteTeam) {
            setError('이메일과 팀을 모두 골라 주세요.');
            return;
          }
          setBusy(true);
          setError(undefined);
          setNotice(undefined);
          api
            .invite({ email: created, teamId: inviteTeam })
            .then((res) => {
              setHandover({ email: created, password: res.user.temporaryPassword });
              setEmail('');
            })
            .catch((err: Error) => setError(err.message))
            .finally(() => setBusy(false));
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
          <select value={inviteTeam} onChange={(e) => setTeamId(e.target.value)} required>
            {teams.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </label>
        <p className="muted small">
          초대한 사람은 이 팀의 회의·전사문·노트를 모두 볼 수 있게 됩니다. 내가 속한 팀으로만
          초대할 수 있고, 이미 계정이 있는 사람은 관리자가 팀에 추가해야 합니다.
        </p>
        <button className="primary" type="submit" disabled={busy}>
          계정 만들기
        </button>
      </form>
      )}

      {handover && (
        <Handover email={handover.email} password={handover.password} onClose={() => setHandover(undefined)} />
      )}
    </div>
  );
}
