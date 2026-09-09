/**
 * Syncs Google Calendar into the DynamoDB cache, then retries matching for any
 * recording that had no calendar entry when it was uploaded.
 *
 * That retry is what makes upload order irrelevant: a recording ingested before
 * its meeting appeared on the calendar gets bound retroactively.
 */
import {
  allCalendarEvents,
  deleteCalendarEvent,
  getGoogleLink,
  getSyncState,
  keys,
  listAllMeetings,
  listOwners,
  putCalendarEvent,
  putGoogleLink,
  putSyncState,
  updateMeeting,
} from '../lib/ddb';
import type { CalendarEventItem } from '../lib/ddb';
import {
  accessTokenFromRefresh,
  listEvents,
  NeedsReconnect,
  normalizeEvent,
  readSecret,
  SyncTokenExpired,
} from '../lib/google';
import { decideMatch, recordingInterval } from '../lib/match';
import type { CalendarEventLike } from '../lib/match';

/** How far either side of today a full sync reaches. */
const WINDOW_DAYS = 90;

interface SyncEvent {
  owner?: string;
  /** Force a full resync, discarding the stored sync token. */
  full?: boolean;
}

export const handler = async (event: SyncEvent = {}): Promise<{ synced: number }> => {
  // A direct invocation names its owner; the scheduled one syncs every
  // registered owner.
  if (!event.owner) {
    const owners = await listOwners();
    if (owners.length === 0) {
      console.log('No owners registered yet (connect Google Calendar first)');
      return { synced: 0 };
    }
    let total = 0;
    for (const owner of owners) {
      total += (await syncOwner(owner, event.full)).synced;
    }
    return { synced: total };
  }

  return syncOwner(event.owner, event.full);
};

async function syncOwner(owner: string, full?: boolean): Promise<{ synced: number }> {
  const link = await getGoogleLink(owner);
  if (!link || link.status !== 'CONNECTED') {
    console.log(`Google not connected for ${owner}; nothing to sync`);
    return { synced: 0 };
  }

  const secret = await readSecret();

  let accessToken: string;
  try {
    accessToken = await accessTokenFromRefresh(secret);
  } catch (err) {
    if (err instanceof NeedsReconnect) {
      // Terminal: the user must re-consent. Surface it rather than retrying.
      console.error(`Google needs reconnect for ${owner}: ${err.message}`);
      await putGoogleLink({ ...link, owner, status: 'NEEDS_RECONNECT' });
      return { synced: 0 };
    }
    throw err;
  }

  const state = full ? undefined : await getSyncState(owner);
  let synced = 0;

  try {
    synced = await runSync({ owner, accessToken, syncToken: state?.syncToken });
  } catch (err) {
    if (err instanceof SyncTokenExpired) {
      // Google invalidated the token; wipe the cache and start over.
      console.warn(`Sync token expired for ${owner}; performing full resync`);
      await putSyncState(owner, {});
      synced = await runSync({ owner, accessToken, syncToken: undefined });
    } else {
      throw err;
    }
  }

  await retryUnmatchedMeetings(owner);
  return { synced };
}

async function runSync(args: {
  owner: string;
  accessToken: string;
  syncToken?: string;
}): Promise<number> {
  const now = Date.now();
  const dayMs = 24 * 60 * 60 * 1000;

  let pageToken: string | undefined;
  let nextSyncToken: string | undefined;
  let count = 0;

  do {
    const page = await listEvents({
      accessToken: args.accessToken,
      // Incremental sync passes only the token: combining it with timeMin/timeMax
      // is rejected with HTTP 400.
      ...(args.syncToken
        ? { syncToken: args.syncToken }
        : {
            timeMinUtc: new Date(now - WINDOW_DAYS * dayMs).toISOString(),
            timeMaxUtc: new Date(now + WINDOW_DAYS * dayMs).toISOString(),
          }),
      pageToken,
    });

    for (const raw of page.items ?? []) {
      const e = normalizeEvent(raw);

      // Incremental results include deletions so the local copy can be pruned.
      if (e.googleStatus === 'cancelled') {
        if (e.startUtc) await deleteCalendarEvent(args.owner, e.startUtc, e.eventId);
        continue;
      }
      if (!e.startUtc) continue; // nothing sortable to key on

      const item: CalendarEventItem = {
        ...keys.calendarEvent(args.owner, e.startUtc, e.eventId),
        eventId: e.eventId,
        summary: e.summary,
        startUtc: e.startUtc,
        endUtc: e.endUtc,
        isAllDay: e.isAllDay,
        attendees: e.attendees,
        organizer: e.organizer,
        htmlLink: e.htmlLink,
        location: e.location,
        googleStatus: e.googleStatus,
        updatedAt: new Date().toISOString(),
      };
      await putCalendarEvent(item);
      count++;
    }

    pageToken = page.nextPageToken;
    // Only the final page carries the next sync token.
    if (page.nextSyncToken) nextSyncToken = page.nextSyncToken;
  } while (pageToken);

  if (nextSyncToken) {
    await putSyncState(args.owner, {
      syncToken: nextSyncToken,
      ...(args.syncToken ? {} : { lastFullSyncUtc: new Date().toISOString() }),
    });
  }

  console.log(`Synced ${count} events for ${args.owner} (${args.syncToken ? 'incremental' : 'full'})`);
  return count;
}

/** Re-runs matching for recordings that arrived before their calendar entry. */
async function retryUnmatchedMeetings(owner: string): Promise<void> {
  const meetings = await listAllMeetings(owner);
  const pending = meetings.filter(
    (m) => m.matchStatus === 'UNMATCHED' && m.recStartUtc && m.durationSec,
  );
  if (pending.length === 0) return;

  const events = (await allCalendarEvents(owner)) as CalendarEventLike[];

  for (const m of pending) {
    const rec = recordingInterval({
      mvhdUtc: m.recStartUtc,
      durationSec: m.durationSec!,
      uploadedAtMs: m.uploadedAtMs ?? Date.now(),
    });
    // Preserve the original provenance so a later match doesn't relabel how the
    // time was determined.
    const result = decideMatch({ ...rec, source: (m.timeSource as 'mvhd') ?? 'mvhd' }, events);
    if (result.status === 'UNMATCHED') continue;

    const matched = events.find((e) => e.eventId === result.calendarEventId);
    await updateMeeting(m.meetingId, {
      matchStatus: result.status,
      matchScore: result.score,
      matchCandidates: result.candidates,
      matchNote: result.note,
      calendarEventId: result.calendarEventId,
      title: matched?.summary ?? m.title,
      ...(result.calendarEventId
        ? keys.gsi2(owner, result.calendarEventId, m.meetingId)
        : {}),
    });
    console.log(`Retro-matched ${m.meetingId} -> ${result.calendarEventId} (${result.status})`);
  }
}
