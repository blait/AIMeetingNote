/**
 * Lets anyone invite a colleague into one of their own teams.
 *
 * User management stays with admins; this is only the invitation, and the server
 * holds it to the same bounds the form shows: a team the inviter is in, no admin
 * rights, and no existing account.
 */
import { useState } from 'react';
import { api } from '../api';
import { Handover } from './Handover';

interface Props {
  /** The inviter's own teams — the only ones they may invite into. */
  teams: string[];
  onClose: () => void;
}

export function InvitePanel({ teams, onClose }: Props) {
  const [email, setEmail] = useState('');
  const [teamId, setTeamId] = useState(teams[0] ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [handover, setHandover] = useState<{ email: string; password: string }>();

  return (
    <div className="panel admin">
      <div className="ph-row">
        <div>
          <button className="ghost small back" onClick={onClose}>
            ‹ 회의로 돌아가기
          </button>
          <h2>사용자 초대</h2>
        </div>
      </div>

      {error && <div className="alert error">{error}</div>}

      <form
        className="invite"
        onSubmit={(e) => {
          e.preventDefault();
          const created = email.trim();
          if (!created || !teamId) {
            setError('이메일과 팀을 모두 골라 주세요.');
            return;
          }
          setBusy(true);
          setError(undefined);
          api
            .invite({ email: created, teamId })
            .then((res) => {
              setHandover({ email: created, password: res.user.temporaryPassword });
              setEmail('');
            })
            .catch((err: Error) => setError(err.message))
            .finally(() => setBusy(false));
        }}
      >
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
          <select value={teamId} onChange={(e) => setTeamId(e.target.value)} required>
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

      {handover && (
        <Handover email={handover.email} password={handover.password} onClose={() => setHandover(undefined)} />
      )}
    </div>
  );
}
