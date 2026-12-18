/**
 * Connection keys for AI agents (MCP): issue one, copy the agent's config, revoke.
 *
 * Shown in place of the note, like user management, so it has a way back rather
 * than a close button. A new key is shown once — the server keeps only its hash —
 * and leaves memory when the panel closes.
 */
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import type { AgentKey } from '../api';
import { LinesSkeleton } from './Skeleton';

const LIFETIMES = [30, 90, 365] as const;

/** `2026-10-18` in Korea; the full time would be noise in a key list. */
function day(iso?: string): string {
  if (!iso) return '';
  return new Date(Date.parse(iso) + 9 * 3_600_000).toISOString().slice(0, 10);
}

function lastUsed(iso?: string): string {
  if (!iso) return '아직 사용 안 함';
  const kst = new Date(Date.parse(iso) + 9 * 3_600_000).toISOString();
  return `마지막 사용 ${kst.slice(0, 10)} ${kst.slice(11, 16)}`;
}

/** The three ways agents are configured, each with the key filled in. */
function snippets(url: string, key: string) {
  return [
    {
      id: 'claude-code',
      label: 'Claude Code — 터미널에서 실행',
      text: `claude mcp add --scope user --transport http meeting-notes ${url} --header "Authorization: Bearer ${key}"`,
    },
    {
      id: 'json',
      label: 'Cursor · VS Code 등 — mcp.json',
      text: JSON.stringify(
        { mcpServers: { 'meeting-notes': { type: 'http', url, headers: { Authorization: `Bearer ${key}` } } } },
        null,
        2,
      ),
    },
    {
      id: 'desktop',
      label: 'Claude Desktop — claude_desktop_config.json (Node.js 필요)',
      // No space inside an argument: Claude Desktop on Windows does not quote args.
      text: JSON.stringify(
        {
          mcpServers: {
            'meeting-notes': {
              command: 'npx',
              args: ['-y', 'mcp-remote', url, '--header', 'Authorization:${AUTH_HEADER}'],
              env: { AUTH_HEADER: `Bearer ${key}` },
            },
          },
        },
        null,
        2,
      ),
    },
  ];
}

export function AgentKeysPanel({ mcpUrl, onClose }: { mcpUrl: string; onClose: () => void }) {
  const [keys, setKeys] = useState<AgentKey[]>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState('');
  const [days, setDays] = useState<number>(90);
  const [password, setPassword] = useState('');
  const [issued, setIssued] = useState<{ key: string; name: string; expiresAt: string }>();
  const [copied, setCopied] = useState<string>();

  const load = useCallback(async () => {
    try {
      setKeys(await api.agentKeys());
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const made = await api.createAgentKey({ name: name.trim(), expiresInDays: days, password });
      setIssued({ key: made.key, name: made.name, expiresAt: made.expiresAt });
      // Shown at once, not after the index catches up.
      setKeys((prev) => [made, ...(prev ?? [])]);
      setName('');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setPassword('');
      setBusy(false);
    }
  }

  async function revoke(k: AgentKey) {
    if (!window.confirm(`'${k.name}' 키를 폐기할까요? 이 키를 쓰는 에이전트는 바로 연결이 끊깁니다.`)) return;
    setBusy(true);
    setError(undefined);
    try {
      await api.revokeAgentKey(k.keyId);
      setKeys((prev) => prev?.filter((x) => x.keyId !== k.keyId));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function copy(id: string, text: string) {
    void navigator.clipboard.writeText(text).then(() => {
      setCopied(id);
      setTimeout(() => setCopied((c) => (c === id ? undefined : c)), 2000);
    });
  }

  return (
    <div className="panel agents">
      <button className="ghost small back" onClick={onClose}>
        ‹ 회의로 돌아가기
      </button>
      <div className="ph-row">
        <h2>AI 에이전트 연결</h2>
      </div>
      <p className="muted small">
        Claude Code, Cursor 같은 AI 에이전트가 <strong>내가 볼 수 있는</strong> 미팅노트와 전사문을
        조회하게 합니다. 읽기 전용입니다. 팀에서 빠지거나 키를 폐기하면 에이전트는 다음 요청부터 바로
        볼 수 없습니다.
      </p>

      {error && <div className="alert error">{error}</div>}

      {issued && (
        <div className="handover">
          <strong>'{issued.name}' 연결 키가 발급되었습니다 ({day(issued.expiresAt)}까지).</strong>
          <p className="muted small">
            이 키는 서버에도 남지 않아 이 화면을 닫으면 다시 볼 수 없습니다. 아래 설정 중 쓰는 에이전트에
            맞는 것을 지금 복사해 두세요. 키는 비밀번호처럼 다루고, 저장소에 커밋하지 마세요.
          </p>
          <div className="ho-row">
            <span className="ho-label">연결 키</span>
            <code className="ho-secret">{issued.key}</code>
          </div>
          {snippets(mcpUrl, issued.key).map((s) => (
            <div key={s.id} className="snippet-block">
              <div className="snippet-head">
                <span className="small">{s.label}</span>
                <button className="ghost small" onClick={() => copy(s.id, s.text)}>
                  {copied === s.id ? '복사됨' : '복사'}
                </button>
              </div>
              <pre className="snippet">{s.text}</pre>
            </div>
          ))}
          <div className="cf-actions">
            <button className="ghost small" onClick={() => setIssued(undefined)}>
              닫기
            </button>
          </div>
        </div>
      )}

      <form className="invite" onSubmit={create}>
        <label>
          <span>키 이름</span>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="예: 회사 노트북 Claude Code"
            maxLength={40}
            required
          />
        </label>
        <label>
          <span>유효기간</span>
          <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
            {LIFETIMES.map((d) => (
              <option key={d} value={d}>
                {d}일
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>현재 비밀번호</span>
          <input
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
        </label>
        <div className="cf-actions">
          <button className="primary" type="submit" disabled={busy}>
            키 발급
          </button>
        </div>
      </form>

      <h3>발급한 키 {keys ? `${keys.length}개` : ''}</h3>
      {keys === undefined ? (
        <LinesSkeleton lines={3} label="연결 키를 불러오는 중" />
      ) : keys.length === 0 ? (
        <p className="muted small">아직 발급한 키가 없습니다.</p>
      ) : (
        <div className="user-list">
          {keys.map((k) => {
            const expired = Date.parse(k.expiresAt) <= Date.now();
            return (
              <div key={k.keyId} className="user-row">
                <div className="ur-main">
                  <strong>{k.name}</strong>
                  <span className="muted small">
                    <code>{k.prefix}</code> · {day(k.createdAt)} 발급 ·{' '}
                    {expired ? <span className="expired">만료됨</span> : `${day(k.expiresAt)}까지`} ·{' '}
                    {lastUsed(k.lastUsedAt)}
                  </span>
                </div>
                <div className="ur-actions">
                  <button className="ghost small danger" disabled={busy} onClick={() => void revoke(k)}>
                    폐기
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
