/**
 * Verifies that audio survives losing its session row.
 *
 * Reproduces the data-loss bug: the pruning code deleted the session of a
 * recording that was still running, at a moment when no chunk had arrived yet.
 * Chunks kept being written against that id afterwards, so the audio remained on
 * disk — invisible, because the metadata was gone.
 */
import 'fake-indexeddb/auto';

import {
  appendChunk,
  createSession,
  deleteSession,
  listSessions,
  assembleBlob,
  getSession,
} from '../src/recordingStore';
import { findOrphanedChunks, recoverOrphanedChunks } from '../src/recovery';

let failed = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  console.log(ok ? `PASS  ${name}` : `FAIL  ${name}`, ok ? '' : JSON.stringify(detail));
  if (!ok) failed++;
};

async function main() {
  // A recording that began at a known instant, encoded in its id as the app does.
  const startedMs = Date.UTC(2026, 8, 10, 7, 33, 0);
  const id = `rec-${startedMs}-abc123`;

  await createSession({
    id,
    startedAtUtc: new Date(startedMs).toISOString(),
    mimeType: 'audio/webm;codecs=opus',
    durationSec: 0,
    state: 'recording',
    updatedAtMs: Date.now(),
  });

  // The bug: the session row is deleted 1.5s in, before any chunk exists.
  await deleteSession(id);
  check('session row is gone (bug reproduced)', (await getSession(id)) === undefined);
  check('nothing is listed', (await listSessions()).length === 0);

  // Recording continued: chunks keep arriving against the orphaned id.
  for (let i = 0; i < 4; i++) {
    await appendChunk(id, new Blob([new Uint8Array(4096).fill(i + 1)]));
  }

  const orphans = await findOrphanedChunks();
  check('orphaned chunks are found', orphans.length === 1, orphans);
  check('all chunks accounted for', orphans[0]?.bytes === 4 * 4096, orphans[0]);
  check('chunk count is right', orphans[0]?.chunkCount === 4, orphans[0]);
  check(
    'start time recovered from the id',
    orphans[0]?.startedAtUtc === new Date(startedMs).toISOString(),
    orphans[0],
  );

  const recovered = await recoverOrphanedChunks();
  check('one session rebuilt', recovered === 1, recovered);

  const back = await getSession(id);
  check('session is visible again', !!back, back);
  check('original start time preserved', back?.startedAtUtc === new Date(startedMs).toISOString());
  check('marked complete so it can be uploaded', back?.state === 'complete');
  check('duration estimated from chunk count', back?.durationSec === 20, back?.durationSec);
  check('explains itself to the user', !!back?.lastError?.includes('유실'), back?.lastError);

  // The audio itself must be intact and in order.
  const blob = await assembleBlob(back!);
  const bytes = new Uint8Array(await blob.arrayBuffer());
  check('audio reassembles at full size', bytes.length === 4 * 4096, bytes.length);
  check(
    'chunks are in arrival order',
    bytes[0] === 1 && bytes[4096] === 2 && bytes[8192] === 3 && bytes[12288] === 4,
    [bytes[0], bytes[4096], bytes[8192], bytes[12288]],
  );

  // Recovery must be idempotent: a second pass finds nothing new.
  check('no orphans remain', (await findOrphanedChunks()).length === 0);
  check('second run recovers nothing', (await recoverOrphanedChunks()) === 0);

  // A trivially small orphan is not worth surfacing.
  const tiny = `rec-${Date.UTC(2026, 8, 10, 8, 0, 0)}-tiny00`;
  await appendChunk(tiny, new Blob([new Uint8Array(100)]));
  check('tiny orphan is not recovered', (await recoverOrphanedChunks()) === 0);

  // An id that carries no timestamp must not produce a bogus date.
  const weird = 'not-a-rec-id';
  await appendChunk(weird, new Blob([new Uint8Array(4096)]));
  const weirdOrphan = (await findOrphanedChunks()).find((o) => o.sessionId === weird);
  check('unparseable id yields no start time', weirdOrphan?.startedAtUtc === undefined, weirdOrphan);
  check('but its audio is still recovered', (await recoverOrphanedChunks()) === 1);

  console.log(failed === 0 ? '\nAll recovery checks passed.' : `\n${failed} check(s) failed.`);
  process.exitCode = failed === 0 ? 0 : 1;
}

void main();
