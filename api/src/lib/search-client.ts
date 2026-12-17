/**
 * Asks SearchIndexFn to bring a meeting's search passages up to date. Fire and
 * forget: the meeting is saved whether or not the index follows, and a missed
 * update is repaired by re-running scripts/backfill-search.py.
 */
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import type { SearchIndexEvent } from '../handlers/search-index';

const lambda = new LambdaClient({});
const FN = process.env.SEARCH_INDEX_FUNCTION_NAME;

export async function startIndexing(event: SearchIndexEvent): Promise<void> {
  if (!FN) return;
  try {
    await lambda.send(new InvokeCommand({ FunctionName: FN, InvocationType: 'Event', Payload: Buffer.from(JSON.stringify(event)) }));
  } catch (err) {
    console.warn(`Could not start search indexing for ${event.meetingId}: ${(err as Error).message}`);
  }
}
