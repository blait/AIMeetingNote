/**
 * Task storage in the single table.
 *
 *   found in a meeting:  pk MEETING#<meetingId>  sk TASK#<taskId>
 *   added by hand:       pk SCOPE#<team>         sk TASK#<taskId>
 *
 * Keeping a meeting's tasks in the meeting's partition means one query finds them
 * and deleting the meeting can take them along. Neither key carries a GSI key: who
 * may see a task is never stored with it, it is decided from the meeting or team.
 */
import { BatchWriteCommand, DeleteCommand, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { doc, TABLE } from '../lib/ddb';
import type { TaskHome, TaskItem } from './model';

export const homePk = (home: TaskHome) => (home.startsWith('m.') ? `MEETING#${home.slice(2)}` : `SCOPE#${home.slice(2)}`);
export const taskSk = (taskId: string) => `TASK#${taskId}`;

export async function listTasksAt(home: TaskHome): Promise<TaskItem[]> {
  const out: TaskItem[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const res = await doc.send(
      new QueryCommand({
        TableName: TABLE,
        KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
        ExpressionAttributeValues: { ':p': homePk(home), ':s': 'TASK#' },
        ExclusiveStartKey: start,
      }),
    );
    out.push(...((res.Items ?? []) as TaskItem[]));
    start = res.LastEvaluatedKey;
  } while (start);
  return out;
}

/** Tasks of many homes, a few queries at a time. */
export async function listTasksOf(homes: TaskHome[], concurrency = 16): Promise<TaskItem[]> {
  const out: TaskItem[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, homes.length) }, async () => {
      while (next < homes.length) out.push(...(await listTasksAt(homes[next++]!)));
    }),
  );
  return out;
}

export async function getTask(home: TaskHome, taskId: string): Promise<TaskItem | undefined> {
  const res = await doc.send(new GetCommand({ TableName: TABLE, Key: { pk: homePk(home), sk: taskSk(taskId) } }));
  return res.Item as TaskItem | undefined;
}

export async function putTask(task: TaskItem): Promise<void> {
  await doc.send(new PutCommand({ TableName: TABLE, Item: task }));
}

/** Applies a partial update to a task that exists; `undefined` removes a field. */
export async function updateTask(home: TaskHome, taskId: string, patch: Partial<TaskItem>): Promise<TaskItem | undefined> {
  const names: Record<string, string> = {};
  const values: Record<string, unknown> = {};
  const sets: string[] = [];
  const removes: string[] = [];
  Object.entries(patch).forEach(([k, v], i) => {
    names[`#f${i}`] = k;
    if (v === undefined) removes.push(`#f${i}`);
    else {
      values[`:v${i}`] = v;
      sets.push(`#f${i} = :v${i}`);
    }
  });
  if (!sets.length && !removes.length) return getTask(home, taskId);
  try {
    const res = await doc.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { pk: homePk(home), sk: taskSk(taskId) },
        UpdateExpression: [sets.length ? `SET ${sets.join(', ')}` : '', removes.length ? `REMOVE ${removes.join(', ')}` : '']
          .filter(Boolean)
          .join(' '),
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeNames: names,
        ...(Object.keys(values).length ? { ExpressionAttributeValues: values } : {}),
        ReturnValues: 'ALL_NEW',
      }),
    );
    return res.Attributes as TaskItem;
  } catch (err) {
    if ((err as Error).name === 'ConditionalCheckFailedException') return undefined;
    throw err;
  }
}

export async function deleteTask(home: TaskHome, taskId: string): Promise<void> {
  await doc.send(new DeleteCommand({ TableName: TABLE, Key: { pk: homePk(home), sk: taskSk(taskId) } }));
}

/** Deletes many tasks, 25 per request, retrying whatever DynamoDB hands back. */
export async function deleteTasks(tasks: Array<Pick<TaskItem, 'pk' | 'sk'>>): Promise<void> {
  for (let i = 0; i < tasks.length; i += 25) {
    let requests = tasks.slice(i, i + 25).map((t) => ({ DeleteRequest: { Key: { pk: t.pk, sk: t.sk } } }));
    for (let attempt = 0; requests.length && attempt < 5; attempt++) {
      const res = await doc.send(new BatchWriteCommand({ RequestItems: { [TABLE]: requests } }));
      requests = (res.UnprocessedItems?.[TABLE] ?? []) as typeof requests;
      if (requests.length) await new Promise((r) => setTimeout(r, 200 * 2 ** attempt));
    }
    if (requests.length) throw new Error(`${requests.length} task deletes were not processed`);
  }
}
