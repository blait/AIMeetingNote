import { open } from 'node:fs/promises';
import { readMp4Meta, type RangeReader } from '../src/lib/mp4meta';

async function main() {
  const path = process.argv[2] ?? 'New Recording 4.m4a';
  const fh = await open(path, 'r');
  const { size } = await fh.stat();

  let reads = 0;
  let bytesRead = 0;
  const read: RangeReader = async (start, end) => {
    reads++;
    const len = Math.min(end - start + 1, size - start);
    const buf = Buffer.alloc(Math.max(0, len));
    if (len > 0) await fh.read(buf, 0, len, start);
    bytesRead += buf.length;
    return buf;
  };

  const meta = await readMp4Meta(read, size);
  await fh.close();

  console.log('fileSize    :', size);
  console.log('ranged reads:', reads, `(${bytesRead} bytes vs ${size} for a full download)`);
  console.log('creationUtc :', meta.creationUtc);
  console.log('durationSec :', meta.durationSec);

  const EXPECT_UTC = '2026-09-04T05:02:24.000Z';
  const EXPECT_DUR = 3523.008;
  const okTime = meta.creationUtc === EXPECT_UTC;
  const okDur = Math.abs((meta.durationSec ?? 0) - EXPECT_DUR) < 0.01;
  const startMs = new Date(meta.creationUtc!).getTime();
  const fmt = (ms: number) =>
    new Date(ms).toLocaleString('sv-SE', { timeZone: 'Asia/Seoul' });
  console.log('KST interval:', fmt(startMs), '->', fmt(startMs + meta.durationSec! * 1000));
  console.log(okTime ? 'PASS time' : `FAIL time (expected ${EXPECT_UTC})`);
  console.log(okDur ? 'PASS duration' : `FAIL duration (expected ${EXPECT_DUR})`);
  process.exit(okTime && okDur ? 0 : 1);
}
main();
