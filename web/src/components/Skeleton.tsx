/**
 * Loading placeholders shaped like what is coming, so the page does not jump
 * when it arrives and a slow load reads as "loading", not "empty".
 *
 * Widths are percentages, so the same shapes fit a phone and a desktop. Each
 * placeholder is announced once to screen readers and hidden from them otherwise.
 */
import type { CSSProperties, ReactNode } from 'react';

function Bar({ w = '100%', h = 12, r, style }: { w?: string; h?: number; r?: number; style?: CSSProperties }) {
  return <span className="skel" style={{ width: w, height: h, borderRadius: r, ...style }} />;
}

function Busy({ label, className, children }: { label: string; className?: string; children: ReactNode }) {
  return (
    <div className={`skel-wrap ${className ?? ''}`} role="status" aria-busy="true" aria-live="polite">
      <span className="sr-only">{label}</span>
      <div aria-hidden>{children}</div>
    </div>
  );
}

/** Deterministic "random" widths, so the shape does not change on every render. */
const widths = (seed: number, n: number, min = 55, max = 96) =>
  Array.from({ length: n }, (_, i) => `${min + (((seed + 1) * 37 + i * 53) % (max - min))}%`);

/** The meeting list: day labels and meeting rows. */
export function ListSkeleton({ rows = 7 }: { rows?: number }) {
  return (
    <Busy label="회의 목록을 불러오는 중" className="skel-list">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i}>
          {i % 3 === 0 && <Bar w="64px" h={10} style={{ margin: '14px 8px 8px' }} />}
          <div className="skel-row">
            <div className="skel-line">
              <Bar w="34%" h={11} />
              <Bar w="22%" h={11} />
            </div>
            <Bar w={widths(i, 1, 60, 92)[0]} h={14} />
          </div>
        </div>
      ))}
    </Busy>
  );
}

/** A note: section headings, paragraphs, bullets and an action-item table. */
export function NoteSkeleton() {
  const para = widths(1, 4, 72, 99);
  const bullets = widths(5, 4, 45, 85);
  return (
    <Busy label="미팅노트를 불러오는 중" className="skel-note">
      <Bar w="18%" h={16} style={{ marginBottom: 14 }} />
      {para.map((w, i) => (
        <Bar key={i} w={i === para.length - 1 ? '52%' : w} h={12} />
      ))}
      <Bar w="22%" h={16} style={{ margin: '26px 0 14px' }} />
      {bullets.map((w, i) => (
        <div key={i} className="skel-bullet">
          <Bar w="7px" h={7} r={4} />
          <Bar w={w} h={12} />
        </div>
      ))}
      <Bar w="24%" h={16} style={{ margin: '26px 0 14px' }} />
      <div className="skel-table">
        {Array.from({ length: 3 }, (_, i) => (
          <div key={i} className="skel-line">
            <Bar w="16%" h={12} />
            <Bar w="58%" h={12} />
            <Bar w="14%" h={12} />
          </div>
        ))}
      </div>
    </Busy>
  );
}

/** A transcript: speech bubbles, alternating sides. */
export function TranscriptSkeleton() {
  const sizes = widths(3, 6, 38, 78);
  return (
    <Busy label="전사문을 불러오는 중" className="skel-chat">
      {sizes.map((w, i) => (
        <div key={i} className={`skel-bubble ${i % 3 === 1 ? 'right' : ''}`}>
          <Bar w="30px" h={30} r={15} />
          <div className="skel-bubble-body" style={{ width: w }}>
            <Bar w="40%" h={10} />
            <Bar w="100%" h={38} r={12} />
          </div>
        </div>
      ))}
    </Busy>
  );
}

/** The reader before the first meeting arrives: header, tabs, then a note. */
export function MeetingSkeleton() {
  return (
    <div className="panel skel-meeting">
      <Bar w="58%" h={24} style={{ marginBottom: 12 }} />
      <div className="skel-line" style={{ marginBottom: 12 }}>
        <Bar w="48px" h={20} r={10} />
        <Bar w="150px" h={12} />
      </div>
      <Bar w="120px" h={26} r={13} style={{ marginBottom: 20 }} />
      <div className="skel-line" style={{ marginBottom: 22 }}>
        <Bar w="84px" h={32} r={8} />
        <Bar w="74px" h={32} r={8} />
      </div>
      <NoteSkeleton />
    </div>
  );
}

/** The to-do list: a customer heading and task rows. */
export function TodoSkeleton() {
  return (
    <Busy label="할 일을 불러오는 중" className="skel-todo">
      {[0, 1].map((g) => (
        <div key={g} className="skel-todo-group">
          <Bar w="120px" h={14} style={{ marginBottom: 10 }} />
          {widths(g + 2, g === 0 ? 4 : 3, 40, 80).map((w, i) => (
            <div key={i} className="skel-task">
              <Bar w="20px" h={20} r={10} />
              <div className="skel-task-body">
                <Bar w={w} h={13} />
                <Bar w="38%" h={10} />
              </div>
            </div>
          ))}
        </div>
      ))}
    </Busy>
  );
}

/** The ONTOLOGY canvas: a few boxes and the lines between them. */
export function GraphSkeleton() {
  const nodes = [
    { x: 44, y: 20 }, { x: 18, y: 42 }, { x: 70, y: 38 }, { x: 34, y: 66 }, { x: 62, y: 72 }, { x: 84, y: 60 },
  ];
  return (
    <Busy label="그래프를 불러오는 중" className="skel-graph">
      <svg className="skel-graph-lines" viewBox="0 0 100 100" preserveAspectRatio="none">
        {([[0, 1], [0, 2], [1, 3], [2, 4], [3, 4], [2, 5]] as const).map(([a, b]) => (
          <line key={`${a}-${b}`} x1={nodes[a]!.x + 6} y1={nodes[a]!.y + 3} x2={nodes[b]!.x + 6} y2={nodes[b]!.y + 3} />
        ))}
      </svg>
      {nodes.map((n, i) => (
        <span key={i} className="skel skel-node" style={{ left: `${n.x}%`, top: `${n.y}%` }} />
      ))}
    </Busy>
  );
}

/** Generic rows (key list, small dialogs). */
export function LinesSkeleton({ lines = 3, label = '불러오는 중' }: { lines?: number; label?: string }) {
  return (
    <Busy label={label} className="skel-lines">
      {widths(7, lines, 40, 90).map((w, i) => (
        <Bar key={i} w={w} h={14} />
      ))}
    </Busy>
  );
}
