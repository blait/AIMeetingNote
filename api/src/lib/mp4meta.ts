/**
 * Extracts the true recording time and duration from an MP4/M4A container.
 *
 * Why this exists: a file's mtime is when it was *copied*, not when it was
 * recorded. On the sample recording, mtime said 2026-09-08 while the container
 * said 2026-09-04 — a 4-day error that would misfile every meeting. The only
 * trustworthy source is the `mvhd` atom inside `moov`.
 *
 * Two container facts drive the implementation:
 *   - `moov` is frequently at the END of the file (in the sample: byte
 *     28,691,617 of a 29 MB file), so a fixed read of the first N bytes finds
 *     nothing. We walk top-level atoms with ranged GETs instead.
 *   - A `mdat` whose 32-bit size field is 1 carries its real size in a 64-bit
 *     field right after the type. The sample hits this case, and mis-skipping
 *     it lands mid-payload and desyncs the whole walk.
 */
import { GetObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';

/** Seconds between the MP4 epoch (1904-01-01 UTC) and the Unix epoch. */
const MP4_EPOCH_OFFSET_SEC = 2_082_844_800;

/** Stop walking rather than issue unbounded ranged reads at a malformed file. */
const MAX_ATOMS = 64;

export interface Mp4Meta {
  /** Recording start per `mvhd` creation_time, or undefined if unusable. */
  creationUtc?: string;
  /** Media duration in seconds, or undefined if unusable. */
  durationSec?: number;
}

/** A byte-range reader, so the walker can be unit-tested against a local file. */
export type RangeReader = (start: number, end: number) => Promise<Buffer>;

export function s3RangeReader(s3: S3Client, bucket: string, key: string): RangeReader {
  return async (start, end) => {
    const res = await s3.send(
      new GetObjectCommand({ Bucket: bucket, Key: key, Range: `bytes=${start}-${end}` }),
    );
    return Buffer.from(await res.Body!.transformToByteArray());
  };
}

export async function s3ObjectSize(s3: S3Client, bucket: string, key: string): Promise<number> {
  const head = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
  if (head.ContentLength == null) throw new Error(`No ContentLength for s3://${bucket}/${key}`);
  return head.ContentLength;
}

/**
 * A timestamp is only usable if it could plausibly be a recording. Some
 * encoders leave creation_time at 0, which decodes to 1904 and would otherwise
 * be accepted as a real date and match nothing forever.
 */
export function isPlausibleRecordingTime(ms: number, nowMs = Date.now()): boolean {
  const YEAR_2000 = Date.UTC(2000, 0, 1);
  const SKEW_TOLERANCE_MS = 24 * 60 * 60 * 1000;
  return Number.isFinite(ms) && ms >= YEAR_2000 && ms <= nowMs + SKEW_TOLERANCE_MS;
}

/** Walks top-level atoms to find `moov`, then reads `mvhd` from inside it. */
export async function readMp4Meta(read: RangeReader, fileSize: number): Promise<Mp4Meta> {
  let offset = 0;

  for (let i = 0; i < MAX_ATOMS && offset + 8 <= fileSize; i++) {
    const header = await read(offset, offset + 15); // 8 for size+type, 8 more for a 64-bit size
    if (header.length < 8) break;

    const size32 = header.readUInt32BE(0);
    const type = header.subarray(4, 8).toString('latin1');

    let atomSize: number;
    let bodyOffset: number;
    if (size32 === 1) {
      // 64-bit extended size. JS numbers hold this exactly below 2^53, and
      // real media files never approach that.
      if (header.length < 16) break;
      atomSize = Number(header.readBigUInt64BE(8));
      bodyOffset = offset + 16;
    } else if (size32 === 0) {
      // "extends to end of file" — only legal for the last atom.
      atomSize = fileSize - offset;
      bodyOffset = offset + 8;
    } else {
      atomSize = size32;
      bodyOffset = offset + 8;
    }

    if (atomSize < 8) break; // malformed; a zero/negative step would loop forever

    if (type === 'moov') {
      const moovEnd = Math.min(offset + atomSize, fileSize);
      return readMvhdWithin(read, bodyOffset, moovEnd);
    }

    offset += atomSize;
  }

  return {};
}

/** Scans `moov`'s direct children for `mvhd` and decodes it. */
async function readMvhdWithin(
  read: RangeReader,
  start: number,
  end: number,
): Promise<Mp4Meta> {
  let offset = start;

  for (let i = 0; i < MAX_ATOMS && offset + 8 <= end; i++) {
    const header = await read(offset, offset + 15);
    if (header.length < 8) break;

    const size32 = header.readUInt32BE(0);
    const type = header.subarray(4, 8).toString('latin1');

    let atomSize: number;
    let bodyOffset: number;
    if (size32 === 1) {
      if (header.length < 16) break;
      atomSize = Number(header.readBigUInt64BE(8));
      bodyOffset = offset + 16;
    } else if (size32 === 0) {
      atomSize = end - offset;
      bodyOffset = offset + 8;
    } else {
      atomSize = size32;
      bodyOffset = offset + 8;
    }
    if (atomSize < 8) break;

    if (type === 'mvhd') {
      // mvhd body: version(1) flags(3) then version-dependent fields.
      const body = await read(bodyOffset, bodyOffset + 31);
      if (body.length < 20) return {};
      const version = body.readUInt8(0);

      let creationSec: number;
      let timescale: number;
      let durationUnits: number;
      if (version === 1) {
        if (body.length < 32) return {};
        creationSec = Number(body.readBigUInt64BE(4));
        timescale = body.readUInt32BE(20);
        durationUnits = Number(body.readBigUInt64BE(24));
      } else {
        creationSec = body.readUInt32BE(4);
        timescale = body.readUInt32BE(12);
        durationUnits = body.readUInt32BE(16);
      }

      const meta: Mp4Meta = {};
      const creationMs = (creationSec - MP4_EPOCH_OFFSET_SEC) * 1000;
      if (isPlausibleRecordingTime(creationMs)) {
        meta.creationUtc = new Date(creationMs).toISOString();
      }
      if (timescale > 0 && durationUnits > 0) {
        meta.durationSec = durationUnits / timescale;
      }
      return meta;
    }

    offset += atomSize;
  }

  return {};
}
