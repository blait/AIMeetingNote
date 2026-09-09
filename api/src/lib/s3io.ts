/** Small text object helpers, so handlers don't each reimplement stream reading. */
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

export const s3 = new S3Client({});
export const DATA_BUCKET = process.env.DATA_BUCKET!;

export async function getText(key: string): Promise<string> {
  const res = await s3.send(new GetObjectCommand({ Bucket: DATA_BUCKET, Key: key }));
  return res.Body!.transformToString('utf-8');
}

export async function getJson<T>(key: string): Promise<T> {
  return JSON.parse(await getText(key)) as T;
}

export async function putText(
  key: string,
  body: string,
  contentType = 'text/plain; charset=utf-8',
): Promise<void> {
  await s3.send(
    new PutObjectCommand({
      Bucket: DATA_BUCKET,
      Key: key,
      Body: body,
      ContentType: contentType,
    }),
  );
}

export async function putJson(key: string, value: unknown): Promise<void> {
  await putText(key, JSON.stringify(value), 'application/json; charset=utf-8');
}
