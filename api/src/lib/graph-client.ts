/**
 * Reaching the graph function, and the one way to choose what a caller may see.
 *
 * Every read goes through `readableGraph`: it lists the caller's meetings with the
 * same team rule as the calendar and the MCP tools (`canRead`), and asks the graph
 * function for exactly those meetings' graphs.
 */
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { canRead } from './access';
import { listMeetingsForTeams, teamsOfMeeting } from './ddb';
import type { MeetingItem } from './ddb';
import type { GraphEdge, GraphEvent, GraphNode } from '../handlers/graph';

const lambda = new LambdaClient({});
const GRAPH_FN = process.env.GRAPH_FUNCTION_NAME;

export async function invokeGraph<T>(event: GraphEvent): Promise<T> {
  if (!GRAPH_FN) throw new Error('GRAPH_FUNCTION_NAME is not set');
  const res = await lambda.send(
    new InvokeCommand({ FunctionName: GRAPH_FN, Payload: Buffer.from(JSON.stringify(event)) }),
  );
  const text = res.Payload ? Buffer.from(res.Payload).toString('utf8') : 'null';
  if (res.FunctionError) throw new Error(`Graph function failed: ${text.slice(0, 300)}`);
  return JSON.parse(text) as T;
}

export interface ReadableGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  meetings: Array<{ meetingId: string; title: string; startUtc: string; teams: string[] }>;
  /** Readable meetings whose facts are not in the graph yet. */
  pending: number;
}

/** The graph of every meeting `teams` may read in the window — and of nothing else. */
export async function readableGraph(
  callerTeams: string[],
  queryTeams: string[],
  fromUtc: string,
  toUtc: string,
): Promise<ReadableGraph> {
  const all = (await listMeetingsForTeams(queryTeams, fromUtc, toUtc)).filter(
    (m) => m.status === 'DONE' && canRead(m, callerTeams),
  );
  const inGraph = all.filter((m) => m.graphStatus === 'DONE');
  const graph = inGraph.length
    ? await invokeGraph<{ nodes: GraphNode[]; edges: GraphEdge[] }>({
        op: 'subgraph',
        meetingIds: inGraph.map((m) => m.meetingId),
      })
    : { nodes: [], edges: [] };
  return {
    ...graph,
    meetings: inGraph.map((m: MeetingItem) => ({
      meetingId: m.meetingId,
      title: m.title ?? m.originalFilename ?? '(제목 없음)',
      startUtc: m.startUtc,
      teams: teamsOfMeeting(m),
    })),
    pending: all.length - inGraph.length,
  };
}
