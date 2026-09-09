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

export interface MeetingSummary {
  meetingId: string;
  status: 'PENDING_UPLOAD' | 'UPLOADED' | 'TRANSCRIBING' | 'SUMMARIZING' | 'DONE' | 'FAILED';
  matchStatus?: 'MATCHED' | 'AMBIGUOUS' | 'UNMATCHED';
  matchCandidates?: Array<{ eventId: string; summary?: string; score: number }>;
  calendarEventId?: string;
  title?: string;
  originalFilename?: string;
  recStartUtc?: string;
  recEndUtc?: string;
  durationSec?: number;
  timeSource?: string;
  speakers?: string[];
  speakerMap?: Record<string, string>;
  notePreview?: string;
  failureReason?: string;
}

export interface CalendarEvent {
  eventId: string;
  summary?: string;
  startUtc?: string;
  endUtc?: string;
  isAllDay?: boolean;
  attendees?: string[];
  location?: string;
  htmlLink?: string;
  meetings: MeetingSummary[];
}

export interface CalendarResponse {
  events: CalendarEvent[];
  unmatched: MeetingSummary[];
}

export type TokenProvider = () => string | undefined;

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
  ) {
    super(message);
  }
}

async function request(
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<Response> {
  const method = init.method ?? 'GET';
  const token = tokenProvider();
  const headers: Record<string, string> = {};
  if (token) headers['X-Id-Token'] = token;

  let body: string | undefined;
  if (init.body !== undefined) {
    // Serialize exactly once, then hash those same bytes. Re-stringifying would
    // risk a different byte sequence and an InvalidSignatureException.
    body = JSON.stringify(init.body);
    headers['Content-Type'] = 'application/json';
    headers['x-amz-content-sha256'] = await sha256Hex(body);
  }

  const res = await fetch(`/api${path}`, { method, headers, body });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    let message = detail;
    try {
      message = (JSON.parse(detail) as { message?: string }).message ?? detail;
    } catch {
      /* not JSON; use the raw text */
    }
    throw new ApiError(res.status, message || `Request failed (${res.status})`);
  }
  return res;
}

const asJson = async <T>(res: Response): Promise<T> => (await res.json()) as T;

export const api = {
  async calendar(fromUtc: string, toUtc: string): Promise<CalendarResponse> {
    const q = new URLSearchParams({ from: fromUtc, to: toUtc });
    return asJson(await request(`/calendar?${q}`));
  },

  async meetings(fromUtc: string, toUtc: string): Promise<{ meetings: MeetingSummary[] }> {
    const q = new URLSearchParams({ from: fromUtc, to: toUtc });
    return asJson(await request(`/meetings?${q}`));
  },

  async transcript(meetingId: string): Promise<string> {
    return (await request(`/meetings/${encodeURIComponent(meetingId)}/transcript`)).text();
  },

  async note(meetingId: string): Promise<string> {
    return (await request(`/meetings/${encodeURIComponent(meetingId)}/note`)).text();
  },

  async createUpload(args: {
    filename: string;
    contentType: string;
    recordedAtHint?: string;
  }): Promise<{ meetingId: string; url: string; contentType: string }> {
    return asJson(await request('/uploads', { method: 'POST', body: args }));
  },

  async attach(meetingId: string, calendarEventId: string): Promise<void> {
    await request(`/meetings/${encodeURIComponent(meetingId)}/attach`, {
      method: 'POST',
      body: { calendarEventId },
    });
  },

  async renameSpeakers(meetingId: string, map: Record<string, string>): Promise<void> {
    await request(`/meetings/${encodeURIComponent(meetingId)}/speakers`, {
      method: 'POST',
      body: map,
    });
  },

  async regenerateNote(meetingId: string): Promise<void> {
    await request(`/meetings/${encodeURIComponent(meetingId)}/regenerate-note`, { method: 'POST' });
  },

  async syncCalendar(): Promise<void> {
    await request('/calendar/sync', { method: 'POST' });
  },

  async googleStatus(): Promise<{ status: string; email?: string }> {
    return asJson(await request('/google/status'));
  },

  async googleAuthUrl(): Promise<{ url: string }> {
    return asJson(await request('/google/oauth2/start'));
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
