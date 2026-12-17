/**
 * Builds one meeting's knowledge graph after its note is written.
 *
 * Invoked asynchronously by summarize, so a slow or failed extraction never holds
 * up or fails the note: the meeting is DONE either way, and `graphStatus` says
 * whether its facts made it into the graph.
 */
import { converseDetailed } from '../lib/bedrock';
import { getMeeting, listRecentMeetingsForTeams, teamsOfMeeting, updateMeeting } from '../lib/ddb';
import type { DialogueTurn } from '../lib/diarize';
import { invokeGraph } from '../lib/graph-client';
import { getJson, getText } from '../lib/s3io';
import { buildExtractionPrompt, buildMeetingGraph, parseExtraction, transcriptLines } from '../graph/extract';
import type { KnownEntity } from '../graph/extract';

/** The reply restates every entity and relation with a quote; long meetings run to ~15k tokens. */
const EXTRACT_MAX_TOKENS = 32_000;
/** Names offered for reuse; enough to anchor naming, not so many they crowd the prompt. */
const MAX_KNOWN = 300;
const TWO_YEARS_MS = 730 * 86_400_000;

export const handler = async (event: { meetingId: string }): Promise<void> => {
  const meeting = await getMeeting(event.meetingId);
  if (!meeting || meeting.status !== 'DONE') {
    console.log(`Skipping ${event.meetingId}: ${meeting ? meeting.status : 'missing'}`);
    return;
  }
  // A partial record (no id, no team) is readable by no one; its graph could never be shown.
  if (!meeting.meetingId || !meeting.teamId) {
    console.log(`Skipping ${event.meetingId}: no team`);
    return;
  }
  const turnsKey = meeting.reconciledKey ?? meeting.dialogueKey;
  if (!turnsKey) {
    console.log(`Skipping ${event.meetingId}: no transcript`);
    return;
  }

  try {
    const turns = (await getJson<{ turns: DialogueTurn[] }>(turnsKey)).turns;
    const note = meeting.noteKey ? await getText(meeting.noteKey).catch(() => '') : '';

    // Names already used in other meetings of the same teams, so one thing keeps one
    // name. Never other teams': see the grounding gate in buildMeetingGraph.
    const { meetings } = await listRecentMeetingsForTeams(teamsOfMeeting(meeting), {
      fromUtc: new Date(Date.now() - TWO_YEARS_MS).toISOString(),
      toUtc: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      limit: 200,
    });
    const others = meetings.filter((m) => m.meetingId !== meeting.meetingId && m.graphStatus === 'DONE');
    const known = others.length
      ? (await invokeGraph<{ entities: KnownEntity[] }>({ op: 'entities', meetingIds: others.map((m) => m.meetingId) }))
          .entities.slice(0, MAX_KNOWN)
      : [];

    const ctx = {
      meetingId: meeting.meetingId,
      title: meeting.titleOverride ?? meeting.title,
      startUtc: meeting.startUtc,
      speakerMap: meeting.speakerMap,
    };
    const prompt = buildExtractionPrompt(ctx, note, transcriptLines(turns, meeting.speakerMap), known);

    // One retry for a reply that is not the expected JSON; a second failure is real.
    let parsed;
    for (let attempt = 1; attempt <= 2 && !parsed; attempt++) {
      const res = await converseDetailed(prompt, EXTRACT_MAX_TOKENS, { effort: 'high' });
      if (res.truncated) throw new Error('Extraction hit the output limit');
      parsed = parseExtraction(res.text);
      if (!parsed) console.warn(`Extraction reply was not JSON (attempt ${attempt})`);
    }
    if (!parsed) throw new Error('Extraction reply was not the expected JSON');

    const graph = buildMeetingGraph(ctx, parsed, turns);
    await invokeGraph({ op: 'put', meetingId: meeting.meetingId, triples: graph.triples });
    const stillThere = await updateMeeting(meeting.meetingId, {
      graphStatus: 'DONE',
      graphError: undefined,
      graphExtractedAt: new Date().toISOString(),
      graphCounts: graph.counts,
    });
    if (!stillThere) {
      // Deleted while the model was working. The delete could not drop a graph
      // that was not written yet, so this run does.
      await invokeGraph({ op: 'drop', meetingId: meeting.meetingId });
      console.log(`Meeting ${meeting.meetingId} was deleted during extraction; its graph is dropped`);
      return;
    }
    console.log(`Graph for ${meeting.meetingId}: ${JSON.stringify(graph.counts)}`);
    for (const r of graph.rejected.slice(0, 20)) console.log(`Rejected: ${r.reason}`);
  } catch (err) {
    const reason = (err as Error).message.slice(0, 300);
    console.error(`Graph extraction failed for ${meeting.meetingId}: ${reason}`);
    await updateMeeting(meeting.meetingId, { graphStatus: 'FAILED', graphError: reason });
    throw err;
  }
};
