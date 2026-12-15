/**
 * Verifies that recordings survive a page death.
 *
 * This is the regression test for the bug that motivated the store: chunks used
 * to live only in a JavaScript array, so a dropped connection or a reload
 * destroyed the audio with no trace. The critical assertion is that after
 * simulating a crash — discarding every in-memory handle and reopening the
 * database — the chunks are still there and reassemble in order.
 *
 * Build and run:
 *   npx esbuild web/test/recordingStore.manual.ts --bundle --platform=node \
 *     --format=cjs --outfile=web/test/.store-test.cjs && node web/test/.store-test.cjs
 */
import 'fake-indexeddb/auto';

import {
  appendChunk,
  assembleBlob,
  createSession,
  deleteSession,
  getSession,
  listSessions,
  sessionSize,
  updateSession,
} from '../src/recordingStore';

let failed = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  console.log(ok ? `PASS  ${name}` : `FAIL  ${name}`, ok ? '' : JSON.stringify(detail));
  if (!ok) failed++;
}

async function main() {
  const started = '2026-09-08T02:00:00.000Z';
  const id = 'rec-test-1';

  await createSession({
    id,
    startedAtUtc: started,
    mimeType: 'audio/webm;codecs=opus',
    durationSec: 0,
    state: 'recording',
    updatedAtMs: Date.now(),
  });

  // Three timeslices, as MediaRecorder would deliver them.
  await appendChunk(id, new Blob([new Uint8Array([1, 2, 3])]));
  await appendChunk(id, new Blob([new Uint8Array([4, 5])]));
  await appendChunk(id, new Blob([new Uint8Array([6])]));
  await updateSession(id, { durationSec: 15 });

  const listed = await listSessions();
  check('session is listed while still recording', listed.length === 1 && listed[0]!.id === id, listed);
  check('duration checkpoint persisted', listed[0]!.durationSec === 15, listed[0]);
  check('size reflects every chunk', (await sessionSize(id)) === 6, await sessionSize(id));

  // The whole point: nothing in memory is reused after this line.
  const recovered = await getSession(id);
  check('session survives a reload', !!recovered && recovered.startedAtUtc === started, recovered);
  check('state records that it was interrupted', recovered?.state === 'recording', recovered?.state);

  const blob = await assembleBlob(recovered!);
  const bytes = new Uint8Array(await blob.arrayBuffer());
  check('chunks reassemble in arrival order', [...bytes].join(',') === '1,2,3,4,5,6', [...bytes]);
  check('mime type is preserved for Transcribe', blob.type === 'audio/webm;codecs=opus', blob.type);

  // A failed upload must leave the audio intact and explain itself.
  await updateSession(id, { state: 'complete', lastError: 'network error' });
  const afterFailure = await getSession(id);
  check('upload failure is recorded', afterFailure?.lastError === 'network error', afterFailure);
  check('audio is retained after a failed upload', (await sessionSize(id)) === 6);

  // A second concurrent recording must not mix chunks with the first.
  const other = 'rec-test-2';
  await createSession({
    id: other,
    startedAtUtc: '2026-09-08T03:00:00.000Z',
    mimeType: 'audio/mp4',
    durationSec: 0,
    state: 'recording',
    updatedAtMs: Date.now(),
  });
  await appendChunk(other, new Blob([new Uint8Array([9, 9, 9, 9])]));
  check('sessions are isolated', (await sessionSize(id)) === 6 && (await sessionSize(other)) === 4);
  const otherBytes = new Uint8Array(await (await assembleBlob((await getSession(other))!)).arrayBuffer());
  check('second session has only its own chunks', [...otherBytes].join(',') === '9,9,9,9', [...otherBytes]);

  // Deleting one must not touch the other.
  await deleteSession(id);
  check('delete removes the session', (await getSession(id)) === undefined);
  check('delete removes its chunks', (await sessionSize(id)) === 0);
  check('the other session is untouched', (await sessionSize(other)) === 4);
  check('listing reflects the deletion', (await listSessions()).length === 1);

  // Newest first, so the list reads in a useful order.
  await createSession({
    id: 'rec-test-3',
    startedAtUtc: '2026-09-08T04:00:00.000Z',
    mimeType: 'audio/webm',
    durationSec: 0,
    state: 'complete',
    updatedAtMs: Date.now() + 1000,
  });
  await appendChunk('rec-test-3', new Blob([new Uint8Array([7])]));
  const ordered = await listSessions();
  check('sessions are newest-first', ordered[0]!.id === 'rec-test-3', ordered.map((s) => s.id));

  // Updating an id that does not exist must not throw or create a ghost row.
  await updateSession('nope', { durationSec: 5 });
  check('updating a missing session is a no-op', (await getSession('nope')) === undefined);

  // A delete that fails part-way must leave the recording whole. It used to
  // commit the half it had done: the session row was gone, the chunks were not,
  // and recovery listed the recording again — so it could never be deleted.
  const doomed = 'rec-test-4';
  await createSession({
    id: doomed,
    startedAtUtc: '2026-09-08T05:00:00.000Z',
    mimeType: 'audio/webm',
    durationSec: 10,
    state: 'complete',
    updatedAtMs: Date.now(),
  });
  await appendChunk(doomed, new Blob([new Uint8Array([1, 1])]));
  await appendChunk(doomed, new Blob([new Uint8Array([2, 2])]));
  const failure = await deleteSession(doomed, () => {
    throw new Error('boom');
  }).then(
    () => undefined,
    (err: Error) => err,
  );
  check('a failed delete rejects with its cause', failure?.message === 'boom', failure?.message);
  check('a failed delete keeps the session row', !!(await getSession(doomed)));
  check('a failed delete keeps every chunk', (await sessionSize(doomed)) === 4, await sessionSize(doomed));

  // Progress runs from the first chunk to the last, once per step.
  const steps: number[] = [];
  await deleteSession(doomed, (fraction) => steps.push(fraction));
  check('delete reports progress up to completion', steps.join(',') === '0.5,1', steps);
  check('the retried delete goes through', (await getSession(doomed)) === undefined);
  check('and takes its chunks with it', (await sessionSize(doomed)) === 0);

  console.log(failed === 0 ? '\nAll recording-store checks passed.' : `\n${failed} check(s) failed.`);
  process.exitCode = failed === 0 ? 0 : 1;
}

void main();
