/**
 * Sends a meeting to the GPU server for its words: Cohere Transcribe 2.0, with a time
 * on every word.
 *
 * Cohere was the most accurate of four engines on our own recordings and on both
 * public Korean sets (README 「측정 결과」), but it does no speaker diarization, so the
 * summarizer gives each word the speaker Transcribe — which has already run — heard
 * at that moment, then has the model review the speakers in context. Transcribe is
 * also the cross-check for the words and the fallback when this step produces
 * nothing. `GPU_ENGINE=nemotron` brings back the previous engine (Nemotron 3.5 ASR
 * with Nemotron 3 Diarization, speakers from the GPU), which is still installed.
 *
 * Why a long-lived instance rather than one per meeting: the first version launched a
 * fresh instance each time and installed vLLM, pulled the 4.5 GB model, and compiled
 * CUDA kernels on every run — 15 to 20 minutes of setup for 3 minutes of
 * transcription, and the setup cost more than the work. The server keeps all of that
 * warm, so a meeting now costs only its transcription time.
 *
 * Why SSM rather than an HTTP service on the box: no inbound port, no security group
 * to open, no service to keep alive — the command runs under the instance role and
 * the result lands in S3, which is the only channel the pipeline needs.
 *
 * Nothing here is on the critical path. If the server is stopped, missing, or the
 * command fails, the meeting proceeds to a note written from Transcribe alone.
 */
import { EC2Client, DescribeInstancesCommand } from '@aws-sdk/client-ec2';
import { SSMClient, SendCommandCommand } from '@aws-sdk/client-ssm';
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';
import { getMeeting, updateMeeting } from '../lib/ddb';

const ec2 = new EC2Client({});
const ssm = new SSMClient({});
const lambda = new LambdaClient({});

const DATA_BUCKET = process.env.DATA_BUCKET!;
const SUMMARIZE_FN = process.env.SUMMARIZE_FUNCTION_NAME!;
/** Tag that identifies the GPU server. Empty disables the second engine entirely. */
const SERVER_TAG = process.env.QWEN_SERVER_TAG ?? 'meeting-stt-qwen-server';
/** Which engine the server runs: `cohere` (words only) or `nemotron` (words and speakers). */
const ENGINE = process.env.GPU_ENGINE === 'nemotron' ? 'nemotron' : 'cohere';

/**
 * Per engine: the command that turns $D/audio.wav into $D/out.json, and a pattern
 * the result must contain to count — an empty one would read as "the meeting was
 * silent" rather than "the run failed", and the note would be written from it.
 */
const ENGINES = {
  // gpu/cohere_run.py, installed as /opt/cohere/run.py in its own venv. Offline: the
  // weights are cached at install time, so a Hugging Face outage cannot fail a meeting.
  cohere: {
    run: 'HF_HOME=/root/.cache/huggingface HF_HUB_OFFLINE=1 /opt/cohere/bin/python /opt/cohere/run.py $D/audio.wav $D/out.json',
    proof: '"startSec"',
  },
  // gpu/nemotron_run.py, installed as /opt/nemotron/run.py in its own NeMo venv.
  nemotron: {
    run: '/opt/nemo-speech/.venv/bin/python /opt/nemotron/run.py $D/audio.wav $D/out.json',
    proof: '"speaker"',
  },
} as const;

interface RefineEvent {
  meetingId: string;
}

/**
 * The transcription command, run on the server.
 *
 * Two details are load-bearing, both found by watching it fail:
 *
 *  - `AWS_SHARED_CREDENTIALS_FILE` is exported by the SSM agent and points at
 *    credentials that cannot read our bucket. Unsetting it falls back to the instance
 *    role, which can. Without this every S3 call returns 403.
 *  - Work happens under `/opt/work`, not `/tmp`. systemd cleans `/tmp` out from under
 *    a long-running job, which deleted the audio mid-transcription.
 */
function command(
  meetingId: string,
  audioKey: string,
  outKey: string,
  logKey: string,
  failKey: string,
): string {
  // The script is built as a plain string and shipped base64-encoded, because it has
  // to survive two layers of interpretation that both wanted to rewrite it:
  //
  //  - This is a JS template literal, so a bare `$(wc -c ...)` reads as `${...}`
  //    interpolation. That silently ate part of a path and produced
  //    "bash: wen/bin/python: No such file or directory".
  //  - SSM's AWS-RunShellScript runs commands with `sh`, which rejects
  //    `set -o pipefail` outright.
  //
  // Encoding sidesteps both: nothing quotes or expands until bash sees it.
  const script = [
    'set -u',
    // A plain redirect, not `exec > >(tee ...)`. The process-substitution form ran the
    // rest of the script through a path that dropped the first characters of a later
    // line, producing "bash: wen/bin/python: No such file or directory" while the
    // stored script on disk read `/opt/qwen/bin/python` correctly.
    // Per-meeting directory and log. Every run used to share /opt/work/audio.wav and
    // /opt/work/out.txt, so when four meetings were uploaded within seconds they
    // overwrote each other's files — one meeting's log ended up containing another's
    // download, and two runs produced no transcript at all.
    `D=/opt/work/${meetingId}`,
    'mkdir -p $D',
    'exec >$D/run.log 2>&1',
    // The SSM agent exports credentials that cannot read our bucket; unsetting this
    // falls back to the instance role, which can. Otherwise every S3 call is a 403.
    'unset AWS_SHARED_CREDENTIALS_FILE',
    'export AWS_DEFAULT_REGION=${AWS_DEFAULT_REGION:-us-east-1}',
    `upload_log() { aws s3 cp --no-progress $D/run.log "s3://${DATA_BUCKET}/${logKey}" || true; }`,
    // A failed run says so at once. Without this marker nothing reported the failure
    // and every meeting waited out the reaper's 70-minute deadline — for thirteen days
    // while the GPU driver was missing, every meeting took 72 to 78 minutes.
    `fail_marker() { { echo "exit $1"; tail -5 $D/run.log; } > $D/failed; aws s3 cp --no-progress $D/failed "s3://${DATA_BUCKET}/${failKey}" || true; }`,
    // Cleaning the directory frees the audio, which is the bulk of the disk use, but
    // only after the log is safely in S3.
    'cleanup() { rc=$?; upload_log; [ $rc -eq 0 ] || fail_marker $rc; rm -rf $D/audio $D/audio.wav $D/chunk*.wav $D/failed; }',
    'trap cleanup EXIT',
    // Before the lock, so a broken driver fails in a second rather than after waiting
    // behind other meetings. A kernel update once booted the server without its NVIDIA
    // module, and vLLM only reported "Device string must not be empty" two minutes in.
    'nvidia-smi -L >/dev/null 2>&1 || { echo "GPU driver not loaded (nvidia-smi failed)"; exit 16; }',
    // One GPU, one job. Without this the second concurrent run failed in engine
    // startup ("Engine core initialization failed") because the first already held the
    // memory it was profiling against. flock queues instead of failing. Evaluation runs
    // on the server take the same lock.
    'exec 9>/opt/work/gpu.lock',
    'flock 9 || exit 10',
    `aws s3 cp --no-progress "s3://${DATA_BUCKET}/${audioKey}" $D/audio || exit 11`,
    // -nostdin is not optional. ffmpeg reads stdin for interactive keys, and stdin
    // here is the script itself; without this it swallowed the next line's first
    // characters and bash reported "opt/qwen/bin/python: No such file or directory"
    // while the script on disk was correct. Writing the script to a file first also
    // avoids it, but belt and braces: any future command that reads stdin would hit
    // the same trap.
    'ffmpeg -nostdin -v error -y -i $D/audio -ar 16000 -ac 1 -c:a pcm_s16le $D/audio.wav || exit 12',
    `${ENGINES[ENGINE].run} || exit 13`,
    // Only upload a result with something in it (see ENGINES).
    `if grep -q '${ENGINES[ENGINE].proof}' $D/out.json 2>/dev/null; then`,
    `  aws s3 cp --no-progress $D/out.json "s3://${DATA_BUCKET}/${outKey}" || exit 14`,
    '  echo "uploaded $(wc -c < $D/out.json) bytes"',
    'else',
    '  echo "transcript empty"',
    '  exit 15',
    'fi',
  ].join('\n');

  // Decoded to a file and run from there rather than piped into bash. A piped script
  // is bash's stdin, so any command that reads stdin consumes the rest of it.
  //
  // The filename carries the meeting id. With a fixed path, a second dispatch
  // overwrote the script while the first was still queued on the GPU lock, so the
  // first shell went on to execute the second's file — one meeting's transcript was
  // uploaded under the other's key, and the overwritten meeting waited forever for a
  // transcript that had already been sent somewhere else.
  const b64 = Buffer.from(script).toString('base64');
  const jobFile = `/opt/work/job-${meetingId}.sh`;
  return `mkdir -p /opt/work && echo ${b64} | base64 -d > ${jobFile} && bash ${jobFile}`;
}

/** The running GPU server, or undefined when none is available. */
async function findServer(): Promise<string | undefined> {
  const res = await ec2.send(
    new DescribeInstancesCommand({
      Filters: [
        { Name: 'tag:Name', Values: [SERVER_TAG] },
        { Name: 'instance-state-name', Values: ['running'] },
      ],
    }),
  );
  return res.Reservations?.[0]?.Instances?.[0]?.InstanceId;
}

export const handler = async (event: RefineEvent): Promise<void> => {
  const { meetingId } = event;
  const meeting = await getMeeting(meetingId);
  if (!meeting?.audioKey) {
    console.error(`No meeting or audio for ${meetingId}`);
    return;
  }

  // The `qwen-transcripts/` prefix outlived the engine it is named for. It stays
  // because the worker's write grant, the summarizer's read grant and the arrival
  // rule are all scoped to it, and earlier meetings' keys point into it.
  const outKey = `qwen-transcripts/${meetingId}.turns.json`;
  // The server uploads its own log here, so a failed run leaves a diagnosis behind
  // rather than silence.
  const logKey = `qwen-transcripts/${meetingId}.log`;
  // Written only on failure; its arrival triggers summarize without waiting.
  const failKey = `qwen-transcripts/${meetingId}.failed`;

  if (!SERVER_TAG) {
    console.warn('Second engine disabled; summarizing from Transcribe alone');
    await invokeSummarize(meetingId);
    return;
  }

  try {
    const instanceId = await findServer();
    if (!instanceId) {
      // Stopped for cost, or not built yet. Either way the meeting still gets a note.
      console.warn(`No running "${SERVER_TAG}"; summarizing from Transcribe alone`);
      await invokeSummarize(meetingId);
      return;
    }

    await updateMeeting(meetingId, { status: 'REFINING', refineFailure: undefined });
    const res = await ssm.send(
      new SendCommandCommand({
        InstanceIds: [instanceId],
        DocumentName: 'AWS-RunShellScript',
        // Generous: covers a queue behind another meeting plus the transcription.
        TimeoutSeconds: 3600,
        Parameters: {
          commands: [command(meetingId, meeting.audioKey, outKey, logKey, failKey)],
        },
        Comment: `${ENGINE} transcribe ${meetingId}`.slice(0, 100),
      }),
    );
    console.log(
      `Dispatched to ${instanceId}: command=${res.Command?.CommandId} → ${outKey}`,
    );

    // Recorded before the run finishes. `summarize` treats an unreadable key as "no
    // GPU transcript", so this is safe and lets the reaper know what to expect.
    await updateMeeting(meetingId, { gpuTurnsKey: outKey });
  } catch (err) {
    // A dispatch failure must not cost the meeting.
    console.error(`Refine dispatch failed: ${(err as Error).message}`);
    await updateMeeting(meetingId, { gpuTurnsKey: undefined });
    await invokeSummarize(meetingId);
  }
};

async function invokeSummarize(meetingId: string): Promise<void> {
  await updateMeeting(meetingId, { status: 'SUMMARIZING' });
  await lambda.send(
    new InvokeCommand({
      FunctionName: SUMMARIZE_FN,
      InvocationType: 'Event',
      Payload: Buffer.from(JSON.stringify({ meetingId })),
    }),
  );
}
