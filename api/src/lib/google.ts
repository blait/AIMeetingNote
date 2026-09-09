/**
 * Google Calendar access over plain `fetch`.
 *
 * The `googleapis` package ships every Google API and is enormous; Node 22 has
 * native fetch, and we need two endpoints. So this is hand-rolled.
 *
 * Token lifetime note: the OAuth app must be published to "In production"
 * (verification not required). Left in "Testing", Google expires test-user
 * authorizations — including refresh tokens — after seven days, so the tool
 * would silently break every week with `invalid_grant`.
 */
import {
  GetSecretValueCommand,
  PutSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';

const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const CALENDAR_BASE = 'https://www.googleapis.com/calendar/v3';
export const CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar.events.readonly';

const sm = new SecretsManagerClient({});
const SECRET_ID = process.env.GOOGLE_SECRET_ID!;

export interface GoogleSecret {
  clientId: string;
  clientSecret: string;
  refreshToken?: string;
}

/** Raised when Google has permanently rejected the refresh token. */
export class NeedsReconnect extends Error {}

/** Raised on HTTP 410, meaning the sync token is dead and a full resync is due. */
export class SyncTokenExpired extends Error {}

export async function readSecret(): Promise<GoogleSecret> {
  const res = await sm.send(new GetSecretValueCommand({ SecretId: SECRET_ID }));
  if (!res.SecretString) {
    throw new Error('Google OAuth secret is empty — populate clientId and clientSecret');
  }
  const parsed = JSON.parse(res.SecretString) as Partial<GoogleSecret>;
  if (!parsed.clientId || !parsed.clientSecret) {
    throw new Error('Google OAuth secret is missing clientId or clientSecret');
  }
  return parsed as GoogleSecret;
}

export async function writeRefreshToken(refreshToken: string): Promise<void> {
  const current = await readSecret();
  await sm.send(
    new PutSecretValueCommand({
      SecretId: SECRET_ID,
      SecretString: JSON.stringify({ ...current, refreshToken }),
    }),
  );
}

/**
 * Builds the consent URL.
 *
 * `access_type=offline` is what yields a refresh token, and `prompt=consent`
 * forces Google to reissue one: without it, a refresh token comes back only on
 * the very first authorization ever, so any re-run silently gets none.
 */
export function buildAuthUrl(args: {
  clientId: string;
  redirectUri: string;
  state: string;
}): string {
  const params = new URLSearchParams({
    client_id: args.clientId,
    redirect_uri: args.redirectUri,
    response_type: 'code',
    scope: CALENDAR_SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    state: args.state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

export async function exchangeCode(args: {
  code: string;
  redirectUri: string;
  secret: GoogleSecret;
}): Promise<{ refreshToken: string; accessToken: string }> {
  const res = await fetch(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code: args.code,
      client_id: args.secret.clientId,
      client_secret: args.secret.clientSecret,
      redirect_uri: args.redirectUri,
      grant_type: 'authorization_code',
    }),
  });

  const body = (await res.json()) as {
    refresh_token?: string;
    access_token?: string;
    error?: string;
    error_description?: string;
  };
  if (!res.ok) {
    throw new Error(`Token exchange failed: ${body.error} ${body.error_description ?? ''}`);
  }
  if (!body.refresh_token) {
    throw new Error('Google returned no refresh_token — ensure prompt=consent and access_type=offline');
  }
  return { refreshToken: body.refresh_token, accessToken: body.access_token! };
}

export async function accessTokenFromRefresh(secret: GoogleSecret): Promise<string> {
  if (!secret.refreshToken) throw new NeedsReconnect('No refresh token stored');

  const res = await fetch(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: secret.clientId,
      client_secret: secret.clientSecret,
      refresh_token: secret.refreshToken,
      grant_type: 'refresh_token',
    }),
  });

  const body = (await res.json()) as { access_token?: string; error?: string };
  if (!res.ok || !body.access_token) {
    // `invalid_grant` is terminal — the user must re-consent. Google also revokes
    // after six months of disuse or a password change, so this is reachable even
    // with the app in production.
    if (body.error === 'invalid_grant') {
      throw new NeedsReconnect(`Refresh token rejected: ${body.error}`);
    }
    throw new Error(`Token refresh failed: ${body.error ?? res.status}`);
  }
  return body.access_token;
}

export interface GoogleEvent {
  id: string;
  status?: string;
  summary?: string;
  location?: string;
  htmlLink?: string;
  start?: { dateTime?: string; date?: string; timeZone?: string };
  end?: { dateTime?: string; date?: string; timeZone?: string };
  organizer?: { email?: string; displayName?: string };
  attendees?: Array<{ email?: string; displayName?: string; responseStatus?: string }>;
}

export interface EventPage {
  items: GoogleEvent[];
  nextPageToken?: string;
  nextSyncToken?: string;
}

/**
 * Fetches one page of events.
 *
 * `syncToken` is mutually exclusive with `timeMin`/`timeMax`/`q`/`orderBy` —
 * combining them is an HTTP 400 — so incremental and full sync are genuinely
 * different calls, not one call with an extra parameter.
 *
 * `singleEvents=true` is mandatory in both modes. Without it, recurring
 * meetings come back as unexpanded masters carrying an RRULE, which have no
 * concrete start time and would therefore never match a recording.
 */
export async function listEvents(args: {
  accessToken: string;
  calendarId?: string;
  syncToken?: string;
  timeMinUtc?: string;
  timeMaxUtc?: string;
  pageToken?: string;
}): Promise<EventPage> {
  const params = new URLSearchParams({
    singleEvents: 'true',
    maxResults: '250',
    showDeleted: 'true',
  });

  if (args.syncToken) {
    params.set('syncToken', args.syncToken);
  } else {
    if (args.timeMinUtc) params.set('timeMin', args.timeMinUtc);
    if (args.timeMaxUtc) params.set('timeMax', args.timeMaxUtc);
    params.set('orderBy', 'startTime');
  }
  if (args.pageToken) params.set('pageToken', args.pageToken);

  const calendarId = encodeURIComponent(args.calendarId ?? 'primary');
  const res = await fetch(`${CALENDAR_BASE}/calendars/${calendarId}/events?${params}`, {
    headers: { Authorization: `Bearer ${args.accessToken}` },
  });

  if (res.status === 410) {
    throw new SyncTokenExpired('Sync token invalidated by Google; full resync required');
  }
  if (!res.ok) {
    throw new Error(`Calendar list failed: ${res.status} ${await res.text()}`);
  }
  return (await res.json()) as EventPage;
}

/** The email of the authenticated Google account, for display. */
export async function primaryCalendarEmail(accessToken: string): Promise<string | undefined> {
  const res = await fetch(`${CALENDAR_BASE}/calendars/primary`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) return undefined;
  const body = (await res.json()) as { id?: string };
  return body.id;
}

/**
 * Normalizes a Google event for storage.
 *
 * All-day events carry `start.date` (a bare date) instead of `start.dateTime`.
 * They are flagged rather than dropped here so the UI can still show them; the
 * matcher excludes them, since a whole-day span overlaps every recording that
 * day and would always win.
 */
export function normalizeEvent(e: GoogleEvent): {
  eventId: string;
  summary?: string;
  startUtc?: string;
  endUtc?: string;
  isAllDay: boolean;
  attendees: string[];
  organizer?: string;
  htmlLink?: string;
  location?: string;
  googleStatus?: string;
} {
  const isAllDay = !e.start?.dateTime && !!e.start?.date;

  // Google returns dateTime with an explicit offset, so Date.parse is exact.
  // For all-day events we anchor the bare date at UTC midnight purely so the
  // item has a sortable key.
  const toUtc = (part?: { dateTime?: string; date?: string }): string | undefined => {
    if (part?.dateTime) {
      const ms = Date.parse(part.dateTime);
      return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
    }
    if (part?.date) {
      const ms = Date.parse(`${part.date}T00:00:00Z`);
      return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
    }
    return undefined;
  };

  const attendees = (e.attendees ?? [])
    .map((a) => a.displayName ?? a.email)
    .filter((x): x is string => !!x);

  return {
    eventId: e.id,
    summary: e.summary,
    startUtc: toUtc(e.start),
    endUtc: toUtc(e.end),
    isAllDay,
    attendees,
    organizer: e.organizer?.displayName ?? e.organizer?.email,
    htmlLink: e.htmlLink,
    location: e.location,
    googleStatus: e.status,
  };
}
