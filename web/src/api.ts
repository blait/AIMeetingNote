/**
 * API client.
 *
 * Two requirements here come from routing the API through CloudFront with
 * Origin Access Control, and both are silent failures if omitted:
 *
 *   1. The ID token travels in `X-Id-Token`, not `Authorization`. OAC signs
 *      every origin request and overwrites the viewer's `Authorization` header,
 *      so a bearer token would never arrive.
 *   2. Requests with a body must carry `x-amz-content-sha256`, the SHA-256 of
 *      the exact bytes sent. Lambda function URLs reject unsigned payloads.
 */

/** Must stay in step with `MeetingStatus` in api/src/lib/ddb.ts. */
export type MeetingStatus =
  | 'PENDING_UPLOAD'
  | 'UPLOADED'
  | 'TRANSCRIBING'
  /** A second engine is re-transcribing on a GPU for better word accuracy. */
  | 'REFINING'
  | 'SUMMARIZING'
  | 'DONE'
  | 'FAILED';

/** Who the caller is, and what they may do. */
export interface Session {
  sub: string;
  email?: string;
  /** Shared teams; the implicit personal team is not listed. */
  teams: string[];
  primaryTeam: string;
  /** True when the caller has no shared team, so uploads stay private. */
  isPersonal: boolean;
  isAdmin: boolean;
  /** The caller's own private team id, for labelling and selection. */
  personalTeam: string;
}

export interface ManagedUser {
  username: string;
  email?: string;
  status?: string;
  enabled?: boolean;
  teams: string[];
  isAdmin: boolean;
}

/** A to-do: found in a meeting by AI, or added by hand. */
export interface Task {
  taskId: string;
  /** Where it lives: `m.<meetingId>` or `s.<team>`; part of its address in the API. */
  home: string;
  meetingId?: string;
  scope?: string;
  title: string;
  detail?: string;
  assignee?: string;
  /** YYYY-MM-DD. */
  dueDate?: string;
  /** The deadline as said in the meeting. */
  dueText?: string;
  /** Customer company. */
  account?: string;
  /** The customer's game, service or project. */
  project?: string;
  status: 'open' | 'done';
  source: 'ai' | 'user';
  quote?: string;
  atSec?: number;
  createdAt: string;
  updatedAt: string;
  editedAt?: string;
  completedAt?: string;
  createdBy?: string;
  teams: string[];
  meetingTitle?: string;
  meetingStartUtc?: string;
}

/** Fields a person may set; null or '' clears one. */
export type TaskEdit = Partial<Record<'title' | 'detail' | 'assignee' | 'dueDate' | 'account' | 'project', string | null>> & {
  status?: 'open' | 'done';
};

/** One place in a meeting that matched a search. */
export interface SearchPassage {
  kind: 'title' | 'note' | 'transcript';
  /** Matched words are wrapped in «» when found by word search. */
  text: string;
  startSec?: number;
  speakers?: string[];
  /** word: the words are there; meaning: only similar in meaning; both. */
  match: 'word' | 'meaning' | 'both';
}

export interface SearchHit {
  meetingId: string;
  title: string;
  startUtc: string;
  teams: string[];
  score: number;
  passages: SearchPassage[];
}

export interface SearchResponse {
  query: string;
  results: SearchHit[];
  searched: number;
}

/** One thing in the knowledge graph: a customer, workload, milestone, issue, resource, response or person. */
export interface GraphNode {
  id: string;
  type: 'Account' | 'Workload' | 'Milestone' | 'Issue' | 'Resource' | 'Response' | 'Person';
  name: string;
  aliases: string[];
  details: string[];
  kind?: string;
  status?: string;
  when?: string;
  /** Meetings that mention it — always ones the caller may read. */
  meetings: string[];
}

export interface GraphEvidence {
  meetingId: string;
  quote?: string;
  atSec?: number;
  basis: 'stated' | 'inferred';
  /** The quote was found word for word in the transcript. */
  verified: boolean;
}

export interface GraphEdge {
  source: string;
  target: string;
  relation: string;
  /** Stated in a meeting and backed by a quote found in its transcript. */
  confirmed: boolean;
  evidence: GraphEvidence[];
}

export interface GraphResponse {
  nodes: GraphNode[];
  edges: GraphEdge[];
  meetings: Array<{ meetingId: string; title: string; startUtc: string; teams: string[] }>;
  /** Readable meetings whose facts are not in the graph yet. */
  pending: number;
}

/** Display settings that follow the user from device to device. */
export interface Preferences {
  /** Scope id (a team id, or `personal` for 나만 보기) → `#rrggbb`. */
  scopeColors: Record<string, string>;
}

/** One speaker's continuous stretch of speech. */
export interface Turn {
  speaker: string;
  /** Offset from the start of the recording, in seconds. */
  startSec: number;
  text: string;
}

/** Which side of the table a speaker sat on: customers left, AWS right. */
export type Side = 'aws' | 'customer' | 'unknown';

export interface TurnsResponse {
  turns: Turn[];
  /** Speaker label → the name a user gave it. */
  speakerMap: Record<string, string>;
  /** Speaker label → AWS or customer side; empty for meetings from before sides. */
  speakerSides?: Record<string, Side>;
  /**
   * True when a model reconciled two engines' transcripts to produce this text,
   * false when it is one engine's raw output. Shown to the reader, because a
   * corrected transcript and a raw one deserve different trust.
   */
  refined: boolean;
  /** Raw because the second engine failed, as opposed to being switched off. */
  refineFailed?: boolean;
}

/** A key an AI agent uses to read the caller's notes. Never carries the key itself. */
export interface AgentKey {
  keyId: string;
  name: string;
  /** The first characters, to tell keys apart in agent configs. */
  prefix: string;
  createdAt: string;
  expiresAt: string;
  lastUsedAt?: string;
}

export interface MeetingSummary {
  meetingId: string;
  status: MeetingStatus;
  /** The meeting's primary team. */
  teamId?: string;
  /** Every team the meeting is visible to, including the primary. */
  teams?: string[];
  /** Who uploaded it — display only; visibility follows the team. */
  ownerEmail?: string;
  /** Generated from the note once transcription finishes. */
  title?: string;
  titleOverride?: string;
  originalFilename?: string;
  startUtc: string;
  endUtc?: string;
  durationSec?: number;
  timeSource?: 'user' | 'recorder' | 'mvhd' | 'upload';
  attendees?: string[];
  notes?: string;
  speakers?: string[];
  speakerMap?: Record<string, string>;
  speakerSides?: Record<string, Side>;
  notePreview?: string;
  /** Set when a human edited the note; regeneration warns before discarding it. */
  noteEditedAt?: string;
  failureReason?: string;
}

export type TokenProvider = () => Promise<string | undefined> | string | undefined;

let tokenProvider: TokenProvider = () => undefined;

export function setTokenProvider(fn: TokenProvider): void {
  tokenProvider = fn;
}

async function sha256Hex(body: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** Machine-readable reason, when the server gives one. */
    readonly code?: string,
  ) {
    super(message);
  }
}

/**
 * The server already has this recording as a meeting, so the local copy is
 * redundant. Uploads treat it as success rather than as a failure to retry.
 */
export function isAlreadyUploaded(err: unknown): boolean {
  return err instanceof ApiError && err.status === 409 && err.code === 'already_uploaded';
}

async function request(
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<Response> {
  const method = init.method ?? 'GET';
  const token = await tokenProvider();
  const headers: Record<string, string> = {};
  if (token) headers['X-Id-Token'] = token;

  let body: string | undefined;
  // Bodyless mutations still need the hash of the empty string.
  if (init.body !== undefined || method === 'POST' || method === 'PUT' || method === 'PATCH') {
    body = init.body === undefined ? '' : JSON.stringify(init.body);
    if (body) headers['Content-Type'] = 'application/json';
    // Serialize exactly once, then hash those same bytes. Re-stringifying would
    // risk a different byte sequence and an InvalidSignatureException.
    headers['x-amz-content-sha256'] = await sha256Hex(body);
  }

  const res = await fetch(`/api${path}`, {
    method,
    headers,
    body: body === '' ? undefined : body,
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    let message = detail;
    let code: string | undefined;
    try {
      const parsed = JSON.parse(detail) as { message?: string; code?: string };
      message = parsed.message ?? detail;
      code = parsed.code;
    } catch {
      /* not JSON; use the raw text */
    }
    throw new ApiError(res.status, message || `Request failed (${res.status})`, code);
  }
  return res;
}

const asJson = async <T>(res: Response): Promise<T> => (await res.json()) as T;

export const api = {
  async session(): Promise<Session> {
    return asJson(await request('/session'));
  },

  /** Changes the signed-in user's own password. */
  async changePassword(currentPassword: string, newPassword: string): Promise<void> {
    await request('/password', { method: 'POST', body: { currentPassword, newPassword } });
  },

  async meetings(fromUtc: string, toUtc: string): Promise<{ meetings: MeetingSummary[] }> {
    const q = new URLSearchParams({ from: fromUtc, to: toUtc });
    return asJson(await request(`/meetings?${q}`));
  },

  async transcript(meetingId: string): Promise<string> {
    return (await request(`/meetings/${encodeURIComponent(meetingId)}/transcript`)).text();
  },

  /**
   * Speaker turns as data, for the chat-bubble view.
   *
   * Separate from `transcript()`, which returns rendered markdown: bubbles need each
   * turn on its own to group consecutive ones and colour by speaker, and parsing our
   * own markdown back apart on the client would be a second, weaker parser.
   */
  async turns(meetingId: string): Promise<TurnsResponse> {
    return asJson(await request(`/meetings/${encodeURIComponent(meetingId)}/turns`));
  },

  async note(meetingId: string): Promise<string> {
    return (await request(`/meetings/${encodeURIComponent(meetingId)}/note`)).text();
  },

  /** Overwrites the note with hand-edited markdown. */
  async saveNote(meetingId: string, note: string): Promise<void> {
    await request(`/meetings/${encodeURIComponent(meetingId)}/note`, {
      method: 'PUT',
      body: { note },
    });
  },

  async createUpload(args: {
    filename: string;
    contentType: string;
    startUtc?: string;
    durationSec?: number;
    title?: string;
    attendees?: string[];
    timeSource?: 'user' | 'recorder';
  }): Promise<{ meetingId: string; url: string; contentType: string; mediaFormat: string }> {
    return asJson(await request('/uploads', { method: 'POST', body: args }));
  },

  /** Edits the calendar entry: title, time, duration, attendees, notes. */
  async update(
    meetingId: string,
    patch: {
      title?: string;
      startUtc?: string;
      durationSec?: number;
      attendees?: string[];
      notes?: string;
      /** A team the caller belongs to, or 'personal' for their private team. */
      teamId?: string;
      /** Full replacement set; the first entry becomes the primary team. */
      teams?: string[];
    },
  ): Promise<void> {
    await request(`/meetings/${encodeURIComponent(meetingId)}`, { method: 'PATCH', body: patch });
  },

  async remove(meetingId: string): Promise<void> {
    await request(`/meetings/${encodeURIComponent(meetingId)}`, { method: 'DELETE' });
  },

  async renameSpeakers(meetingId: string, names: Record<string, string>, sides?: Record<string, Side>): Promise<void> {
    await request(`/meetings/${encodeURIComponent(meetingId)}/speakers`, {
      method: 'POST',
      body: { names, ...(sides ? { sides } : {}) },
    });
  },

  async regenerateNote(meetingId: string): Promise<void> {
    await request(`/meetings/${encodeURIComponent(meetingId)}/regenerate-note`, { method: 'POST' });
  },

  // ---- agent connection keys (MCP): the caller's own, never anyone else's ----

  async agentKeys(): Promise<AgentKey[]> {
    return (await asJson<{ keys: AgentKey[] }>(await request('/mcp-keys'))).keys;
  },

  /** The plaintext `key` is in this response and nowhere else, ever. */
  async createAgentKey(args: {
    name: string;
    expiresInDays: number;
    password: string;
  }): Promise<AgentKey & { key: string }> {
    return asJson(await request('/mcp-keys', { method: 'POST', body: args }));
  },

  async revokeAgentKey(keyId: string): Promise<void> {
    await request(`/mcp-keys/${encodeURIComponent(keyId)}`, { method: 'DELETE' });
  },

  // ---- administration (admins group only; others get 403) ----

  async adminUsers(): Promise<{ users: ManagedUser[]; teams: string[] }> {
    return asJson(await request('/admin/users'));
  },

  /** Returns the temporary password to hand over; it is never stored. */
  async inviteUser(args: {
    email: string;
    teamId: string;
    asAdmin?: boolean;
  }): Promise<{ user: ManagedUser & { temporaryPassword: string } }> {
    return asJson(await request('/admin/users', { method: 'POST', body: args }));
  },

  /**
   * Invites someone into one of the caller's own teams. Open to everyone, unlike
   * `inviteUser`, and bounded accordingly: no admin rights, no new teams.
   */
  async invite(args: { email: string; teamId: string }): Promise<{ user: ManagedUser & { temporaryPassword: string } }> {
    return asJson(await request('/invitations', { method: 'POST', body: args }));
  },

  /** Starts a team with the caller as its first member. Only names never used before. */
  async createTeam(teamId: string): Promise<{ teamId: string }> {
    return asJson(await request('/teams', { method: 'POST', body: { teamId } }));
  },

  /** The knowledge graph of the meetings the caller may read. */
  /** Title, note and transcript of the readable meetings, by words and by meaning. */
  async search(opts: { q: string; team?: string; days?: number }): Promise<SearchResponse> {
    const q = new URLSearchParams({ q: opts.q });
    if (opts.team) q.set('team', opts.team);
    if (opts.days) q.set('days', String(opts.days));
    return asJson(await request(`/search?${q}`));
  },

  async tasks(opts: { team?: string } = {}): Promise<{ tasks: Task[] }> {
    const q = new URLSearchParams();
    if (opts.team) q.set('team', opts.team);
    return asJson(await request(`/tasks${q.size ? `?${q}` : ''}`));
  },

  async createTask(task: TaskEdit & { title: string; scope: string }): Promise<{ task: Task }> {
    return asJson(await request('/tasks', { method: 'POST', body: task }));
  },

  async updateTask(task: Pick<Task, 'home' | 'taskId'>, edit: TaskEdit): Promise<{ task: Task }> {
    return asJson(
      await request(`/tasks/${encodeURIComponent(task.home)}/${encodeURIComponent(task.taskId)}`, { method: 'PATCH', body: edit }),
    );
  },

  async deleteTask(task: Pick<Task, 'home' | 'taskId'>): Promise<void> {
    await request(`/tasks/${encodeURIComponent(task.home)}/${encodeURIComponent(task.taskId)}`, { method: 'DELETE' });
  },

  /** Wakes the search server ahead of a search; the answer carries nothing. */
  async warmSearch(): Promise<void> {
    await request('/search/warm', { method: 'POST', body: {} });
  },

  async graph(opts: { team?: string; days?: number } = {}): Promise<GraphResponse> {
    const q = new URLSearchParams();
    if (opts.team) q.set('team', opts.team);
    if (opts.days) q.set('days', String(opts.days));
    return asJson(await request(`/graph${q.size ? `?${q}` : ''}`));
  },

  /** The signed-in user's own display settings. */
  async preferences(): Promise<Preferences> {
    return asJson(await request('/preferences'));
  },

  /** Replaces the user's scope colours with the map given. */
  async savePreferences(prefs: Preferences): Promise<Preferences> {
    return asJson(await request('/preferences', { method: 'PUT', body: prefs }));
  },

  /** Issues a fresh temporary password for a user who has not signed in yet. */
  async resetTemporaryPassword(username: string): Promise<{ temporaryPassword: string }> {
    return asJson(
      await request(`/admin/users/${encodeURIComponent(username)}/reset-password`, {
        method: 'POST',
      }),
    );
  },

  async setUserTeam(username: string, teamId: string, remove = false): Promise<void> {
    await request(`/admin/users/${encodeURIComponent(username)}/teams`, {
      method: 'POST',
      body: { teamId, remove },
    });
  },

  async setUserAdmin(username: string, remove = false): Promise<void> {
    await request(`/admin/users/${encodeURIComponent(username)}/admin`, {
      method: 'POST',
      body: { remove },
    });
  },

  async deleteUser(username: string): Promise<void> {
    await request(`/admin/users/${encodeURIComponent(username)}`, { method: 'DELETE' });
  },
};

/**
 * Uploads the file with the presigned PUT.
 *
 * The Content-Type must match what was signed exactly — browsers report `.m4a`
 * inconsistently, so the server echoes back the value it signed and we use that
 * rather than the File's own type.
 */
export async function uploadToPresignedUrl(
  url: string,
  file: File,
  contentType: string,
  onProgress?: (fraction: number) => void,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.setRequestHeader('Content-Type', contentType);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total);
    };
    xhr.onload = () =>
      xhr.status >= 200 && xhr.status < 300
        ? resolve()
        : reject(new Error(`Upload failed (${xhr.status}): ${xhr.responseText.slice(0, 200)}`));
    xhr.onerror = () => reject(new Error('Upload failed (network error)'));
    xhr.send(file);
  });
}
