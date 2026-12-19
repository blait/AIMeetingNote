/**
 * The transcript as a chat thread rather than a document.
 *
 * A meeting transcript is dialogue, and dialogue reads better as messages than as
 * "**spk_0** `0:02:50`" followed by a wall of prose — the previous rendering made it
 * hard to see at a glance who was speaking and when the turn changed.
 *
 * Customers sit on the left and AWS on the right, by the side the summarizer
 * decided for each speaker (or a person set in 「화자 이름 지정」); a speaker of
 * unknown side sits with the customers. Meetings from before sides keep the earlier
 * messenger layout: whoever spoke the most on the right, everyone else on the left.
 */
import { useMemo } from 'react';
import type { Side, Turn } from '../api';
// Reused rather than duplicated: the recording timer already renders an offset in
// seconds as `M:SS` / `H:MM:SS`, which is exactly the timestamp a turn needs.
import { formatElapsed } from '../time';

interface Props {
  turns: Turn[];
  /** Speaker label → the name a user gave it, so bubbles show real names. */
  speakerMap: Record<string, string>;
  /** Speaker label → AWS or customer side; empty or absent for older meetings. */
  speakerSides?: Record<string, Side>;
  /** Whether the text was reconciled from two engines or is one engine's raw output. */
  refined: boolean;
  /** Raw because the GPU engine failed — said out loud so a broken server gets noticed. */
  refineFailed?: boolean;
}

/** Distinct colours per speaker, in assignment order. */
const HUES = [212, 152, 32, 282, 4, 192, 108, 328];

/**
 * One or two characters to stand in for a speaker.
 *
 * Slicing the raw label gives "s" for every one of `spk_0`, `spk_1`, `spk_2` — all
 * identical, which defeats the point of an avatar. So the trailing number is used
 * for unnamed speakers, and the first character once someone has a real name.
 */
function initial(label: string, name: string): string {
  if (name !== label) return name.slice(0, 1);
  const n = /(\d+)\s*$/.exec(label);
  return n ? n[1]! : label.slice(0, 1).toUpperCase();
}

/**
 * Groups consecutive turns by the same speaker.
 *
 * Diarization emits a new turn whenever it detects a pause, so one person speaking
 * for two minutes can arrive as five turns. Rendering each as its own bubble with
 * its own name header would be visually noisy and misrepresent the conversation as
 * more back-and-forth than it was.
 */
function groupTurns(turns: Turn[]): Array<{ speaker: string; startSec: number; texts: string[] }> {
  const groups: Array<{ speaker: string; startSec: number; texts: string[] }> = [];
  for (const turn of turns) {
    const last = groups[groups.length - 1];
    if (last && last.speaker === turn.speaker) {
      last.texts.push(turn.text);
    } else {
      groups.push({ speaker: turn.speaker, startSec: turn.startSec, texts: [turn.text] });
    }
  }
  return groups;
}

export function ChatTranscript({ turns, speakerMap, speakerSides, refined, refineFailed }: Props) {
  const bySide = Object.keys(speakerSides ?? {}).length > 0;
  const { groups, colours, primary } = useMemo(() => {
    const grouped = groupTurns(turns);

    // Colour by first appearance so the same speaker keeps one colour throughout.
    const order = [...new Set(turns.map((t) => t.speaker))];
    const colours = new Map(order.map((s, i) => [s, HUES[i % HUES.length]!]));

    // The most talkative speaker anchors the right-hand side.
    const spoken = new Map<string, number>();
    for (const t of turns) {
      spoken.set(t.speaker, (spoken.get(t.speaker) ?? 0) + t.text.length);
    }
    const primary = [...spoken.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];

    return { groups: grouped, colours, primary };
  }, [turns]);

  if (!turns.length) {
    return <p className="muted">전사문이 비어 있습니다.</p>;
  }

  return (
    <div className="chat">
      <div className="chat-note muted small">
        {refined
          ? '두 개의 음성인식 결과를 대조해 보정한 전사문입니다.'
          : refineFailed
            ? '정밀 전사(GPU 서버)가 실패해 음성인식 원문을 표시합니다. 오타가 있을 수 있습니다.'
            : '음성인식 원문입니다. 보정 전이라 오타가 있을 수 있습니다.'}
        {bySide && <span className="chat-sides"> 왼쪽 고객 · 오른쪽 AWS</span>}
      </div>

      {groups.map((g, i) => {
        const mine = bySide ? speakerSides?.[g.speaker] === 'aws' : g.speaker === primary;
        const name = speakerMap[g.speaker] ?? g.speaker;
        return (
          <div key={`${g.speaker}-${g.startSec}-${i}`} className={`chat-row ${mine ? 'mine' : ''}`}>
            {!mine && (
              <span
                className="chat-avatar"
                style={{ background: `hsl(${colours.get(g.speaker)} 42% 26%)` }}
                aria-hidden="true"
              >
                {initial(g.speaker, name)}
              </span>
            )}
            <div className="chat-body">
              <div className="chat-head">
                <span className="chat-name" style={{ color: `hsl(${colours.get(g.speaker)} 60% 68%)` }}>
                  {name}
                </span>
                <span className="chat-time">{formatElapsed(g.startSec)}</span>
              </div>
              {g.texts.map((text, n) => (
                <div
                  key={n}
                  className="chat-bubble"
                  style={
                    // With sides, AWS can be several people on the right: each keeps a colour.
                    mine && !bySide
                      ? undefined
                      : { borderColor: `hsl(${colours.get(g.speaker)} 34% 30%)` }
                  }
                >
                  {text}
                </div>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}
