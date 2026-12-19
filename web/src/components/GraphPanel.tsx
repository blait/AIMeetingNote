/**
 * The knowledge graph, drawn.
 *
 * What it shows is decided by the server: the facts of the meetings this user may
 * read, and nothing else. The view only narrows that further — one team, a period,
 * some kinds of thing — and lets a node's evidence be read and its meeting opened.
 *
 * A connection is solid when a meeting stated it and its quote was found word for
 * word in the transcript; dashed when the model inferred it or the quote was not
 * found. Dashed connections are proposals, not facts, and the panel says so.
 */
import { forceCenter, forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY } from 'd3-force';
import type { SimulationLinkDatum, SimulationNodeDatum } from 'd3-force';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import type { GraphEdge, GraphNode, GraphResponse } from '../api';
import { scopeLabel } from '../scopes';
import { GraphSkeleton } from './Skeleton';
import type { ReloadHandle } from './PullToRefresh';

interface Props {
  /** Scopes the user may filter to, as in the meeting list. */
  scopes: string[];
  onOpenMeeting: (meetingId: string) => void;
  onClose: () => void;
  /** Where to put this panel's reload, for pull to refresh. */
  reload?: ReloadHandle;
  /**
   * The node whose details are open. Held by the app, not here: on a phone each node
   * opened is a screen of its own that going back returns to, even after a meeting
   * opened from it closed this panel.
   */
  selected?: string;
  onSelect: (nodeId?: string) => void;
}

const TYPE: Record<GraphNode['type'], { label: string; stroke: string; fill: string; round: boolean }> = {
  Account: { label: '고객사', stroke: '#8b93a1', fill: '#252a34', round: false },
  Workload: { label: '워크로드', stroke: '#3a4150', fill: '#1f232c', round: false },
  Milestone: { label: '마일스톤', stroke: '#338ced', fill: 'rgba(51,140,237,.16)', round: false },
  Issue: { label: '이슈·리스크', stroke: '#e76624', fill: 'rgba(231,102,36,.16)', round: false },
  Resource: { label: 'AWS 리소스', stroke: '#3a4150', fill: '#1f232c', round: true },
  Response: { label: '대응·결정·약속', stroke: '#00a888', fill: 'rgba(0,168,136,.16)', round: false },
  Person: { label: '사람', stroke: '#5f6879', fill: '#1f232c', round: true },
};
const TYPES = Object.keys(TYPE) as GraphNode['type'][];

const RELATION_LABEL: Record<string, string> = {
  operates: '운영', scheduledFor: '일정', requires: '필요·사용', blocks: '막음', affects: '영향',
  concerns: '대상', addresses: '대응', decides: '정함', owns: '담당', memberOf: '소속',
};

const KIND_LABEL: Record<string, string> = { program: '대응', decision: '결정', commitment: '약속' };
const STATUS_LABEL: Record<string, string> = { open: '진행 중', done: '완료', unknown: '상태 모름' };

/**
 * Above this many things on screen nobody can read the drawing, however it is laid
 * out. The overview then keeps the best-connected ones, and a click or a search
 * redraws just that thing and its neighbours.
 */
const OVERVIEW_MAX = 150;
/** At most this many search hits are drawn with their neighbours. */
const SEARCH_MAX = 20;

type Mode = { kind: 'all' } | { kind: 'top'; total: number } | { kind: 'around'; name: string } | { kind: 'search'; hits: number };

const PERIODS = [
  { days: 30, label: '최근 30일' },
  { days: 90, label: '최근 90일' },
  { days: 180, label: '최근 180일' },
  { days: 365, label: '최근 1년' },
];

interface LaidNode extends SimulationNodeDatum, GraphNode {
  w: number;
  h: number;
}
type LaidEdge = SimulationLinkDatum<LaidNode> & GraphEdge & { key: string };

/** Width of a node box: a rough measure of its label, clamped. */
const boxWidth = (n: GraphNode) => Math.min(220, Math.max(90, n.name.length * 12 + 26));

function layout(nodes: GraphNode[], edges: GraphEdge[]): { nodes: LaidNode[]; edges: LaidEdge[] } {
  const laid: LaidNode[] = nodes.map((n) => ({ ...n, w: boxWidth(n), h: 44 }));
  const byId = new Map(laid.map((n) => [n.id, n]));
  const links: LaidEdge[] = edges
    .filter((e) => byId.has(e.source) && byId.has(e.target))
    .map((e) => ({ ...e, key: `${e.source}|${e.relation}|${e.target}`, source: e.source, target: e.target }));
  const sim = forceSimulation<LaidNode>(laid)
    .force('link', forceLink<LaidNode, LaidEdge>(links).id((n) => n.id).distance(95).strength(0.7))
    .force('charge', forceManyBody().strength(-240))
    .force('center', forceCenter(0, 0))
    // A gentle pull to the middle keeps separate clusters from drifting apart.
    .force('x', forceX(0).strength(0.07))
    .force('y', forceY(0).strength(0.07))
    .force('collide', forceCollide<LaidNode>().radius((n) => n.w / 2 + 10))
    .stop();
  // Settled up front, so the drawing does not jiggle while someone reads it.
  for (let i = 0; i < 320; i++) sim.tick();
  return { nodes: laid, edges: links };
}

/** Where the line from a box's centre towards a point leaves the box. */
function edgePoint(n: LaidNode, tx: number, ty: number): [number, number] {
  const dx = tx - n.x!, dy = ty - n.y!;
  const s = Math.min((n.w / 2 + 4) / Math.abs(dx || 1e-9), (n.h / 2 + 4) / Math.abs(dy || 1e-9));
  return [n.x! + dx * s, n.y! + dy * s];
}

const fmtAt = (sec?: number) => {
  if (sec === undefined) return '';
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};
const fmtDate = (iso: string) => new Date(iso).toLocaleDateString('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric' });

export function GraphPanel({ scopes, onOpenMeeting, onClose, reload, selected, onSelect: setSelected }: Props) {
  const [scope, setScope] = useState('');
  const [days, setDays] = useState(180);
  const [data, setData] = useState<GraphResponse>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [showUnconfirmed, setShowUnconfirmed] = useState(true);
  const [query, setQuery] = useState('');
  const [view, setView] = useState({ x: 0, y: 0, k: 1 });
  const drag = useRef<{ x: number; y: number; vx: number; vy: number } | undefined>(undefined);
  const svgRef = useRef<SVGSVGElement>(null);
  /** The frame size the current view was computed for. */
  const sized = useRef<{ width: number; height: number } | undefined>(undefined);

  useEffect(() => {
    let live = true;
    setLoading(true);
    setError(undefined);
    api
      .graph({ team: scope || undefined, days })
      .then((g) => live && setData(g))
      .catch((err: Error) => live && setError(err.message))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [scope, days]);

  // Pull to refresh: the same graph fetched again, without the skeleton, keeping the
  // selection if that node is still there.
  useEffect(() => {
    if (!reload) return;
    let live = true;
    const fn = async () => {
      try {
        const g = await api.graph({ team: scope || undefined, days });
        if (!live) return;
        setData(g);
        setError(undefined);
        if (selected && !g.nodes.some((n) => n.id === selected)) setSelected(undefined);
      } catch (err) {
        if (live) setError((err as Error).message);
      }
    };
    reload.current = fn;
    return () => {
      live = false;
      if (reload.current === fn) reload.current = undefined;
    };
  }, [reload, scope, days, selected, setSelected]);

  // On a phone the details sit under the graph: bring the graph and them into view
  // when a node opens, rather than leaving them below the fold.
  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (selected && window.matchMedia('(max-width: 700px)').matches) bodyRef.current?.scrollIntoView({ block: 'start' });
  }, [selected]);

  const needle = query.trim().toLowerCase();
  const matches = (n: GraphNode) => !!needle && [n.name, ...n.aliases].some((x) => x.toLowerCase().includes(needle));

  const filtered = useMemo(() => {
    if (!data) return { nodes: [] as GraphNode[], edges: [] as GraphEdge[] };
    const typed = new Set(data.nodes.filter((n) => !hidden.has(n.type)).map((n) => n.id));
    const edges = data.edges.filter((e) => (showUnconfirmed || e.confirmed) && typed.has(e.source) && typed.has(e.target));
    return withEdges(data.nodes.filter((n) => typed.has(n.id)), edges, data.edges.length === 0);
  }, [data, hidden, showUnconfirmed]);

  const big = filtered.nodes.length > OVERVIEW_MAX;

  // What is drawn: everything when it is readable; otherwise one neighbourhood, the
  // search hits with theirs, or the best-connected part.
  const { shown, mode } = useMemo((): { shown: typeof filtered; mode: Mode } => {
    if (!big) return { shown: filtered, mode: { kind: 'all' } };
    const around = (ids: Set<string>) => {
      const keep = new Set(ids);
      for (const e of filtered.edges) {
        if (ids.has(e.source)) keep.add(e.target);
        if (ids.has(e.target)) keep.add(e.source);
      }
      const nodes = filtered.nodes.filter((n) => keep.has(n.id));
      return { nodes, edges: filtered.edges.filter((e) => keep.has(e.source) && keep.has(e.target)) };
    };
    const picked = selected && filtered.nodes.find((n) => n.id === selected);
    if (picked) return { shown: around(new Set([picked.id])), mode: { kind: 'around', name: picked.name } };
    if (needle) {
      const hits = filtered.nodes.filter(matches);
      return { shown: around(new Set(hits.slice(0, SEARCH_MAX).map((n) => n.id))), mode: { kind: 'search', hits: hits.length } };
    }
    const degree = new Map<string, number>();
    for (const e of filtered.edges) {
      degree.set(e.source, (degree.get(e.source) ?? 0) + 1);
      degree.set(e.target, (degree.get(e.target) ?? 0) + 1);
    }
    const top = [...filtered.nodes]
      .sort((a, b) => (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0) || b.meetings.length - a.meetings.length)
      .slice(0, OVERVIEW_MAX);
    const ids = new Set(top.map((n) => n.id));
    return {
      shown: withEdges(top, filtered.edges.filter((e) => ids.has(e.source) && ids.has(e.target)), false),
      mode: { kind: 'top', total: filtered.nodes.length },
    };
    // `matches` reads `needle`, which is listed.
  }, [filtered, big, selected, needle]);

  const laid = useMemo(() => layout(shown.nodes, shown.edges), [shown]);
  const meetingOf = useMemo(() => new Map((data?.meetings ?? []).map((m) => [m.meetingId, m])), [data]);

  // Fit the drawing to the frame whenever the data changes.
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg || laid.nodes.length === 0) return;
    const xs = laid.nodes.flatMap((n) => [n.x! - n.w / 2, n.x! + n.w / 2]);
    const ys = laid.nodes.flatMap((n) => [n.y! - n.h / 2, n.y! + n.h / 2]);
    const [minX, maxX, minY, maxY] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    const { width, height } = svg.getBoundingClientRect();
    sized.current = { width, height };
    // Never below a readable size: a big graph is panned, not shrunk to specks.
    const k = Math.min(1.4, Math.max(0.6, Math.min(width / (maxX - minX + 80), height / (maxY - minY + 80))));
    setView({ k, x: width / 2 - ((minX + maxX) / 2) * k, y: height / 2 - ((minY + maxY) / 2) * k });
  }, [laid]);

  // Keep the middle of the drawing in the middle when the frame changes size — the
  // side pane opening narrows it, and without this the right edge slides out of view.
  const hasDrawing = !loading && laid.nodes.length > 0;
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const observer = new ResizeObserver(() => {
      const now = svg.getBoundingClientRect();
      const last = sized.current ?? now;
      // Compared with the size the view was made for, not the last size seen: a
      // click that both redraws and opens the side pane fits to the new size first.
      const dx = (now.width - last.width) / 2;
      const dy = (now.height - last.height) / 2;
      sized.current = { width: now.width, height: now.height };
      if (dx || dy) setView((v) => ({ ...v, x: v.x + dx, y: v.y + dy }));
    });
    observer.observe(svg);
    return () => observer.disconnect();
  }, [hasDrawing]);

  // On a phone, a node opened in the full drawing comes to the middle of the frame —
  // which just got shorter to make room for its details, and would otherwise leave it
  // at the edge. A drawing of only its neighbourhood is fitted to the frame anyway.
  useEffect(() => {
    const svg = svgRef.current;
    const n = selected && mode.kind !== 'around' ? laid.nodes.find((x) => x.id === selected) : undefined;
    if (!svg || !n || !window.matchMedia('(max-width: 700px)').matches) return;
    const { width, height } = svg.getBoundingClientRect();
    sized.current = { width, height }; // already placed for this size: no shift on resize
    setView((v) => ({ ...v, x: width / 2 - n.x! * v.k, y: height / 2 - n.y! * v.k }));
  }, [selected, laid, mode.kind]);

  // In a drawing of one neighbourhood everything is near; dimming is for the full view.
  const focus = selected && mode.kind === 'all' ? new Set([selected, ...laid.edges.filter((e) => idOf(e.source) === selected || idOf(e.target) === selected).flatMap((e) => [idOf(e.source), idOf(e.target)])]) : undefined;
  const sel = selected ? data?.nodes.find((n) => n.id === selected) : undefined;
  const selEdges = selected ? (data?.edges ?? []).filter((e) => e.source === selected || e.target === selected) : [];

  return (
    <div className="panel graph-panel">
      <div className="ph-row">
        <div>
          <button className="ghost small back" onClick={onClose}>
            ‹ 회의로 돌아가기
          </button>
          <h2 className="wordmark">ONTOLOGY</h2>
        </div>
      </div>
      <p className="muted small graph-lead">
        내가 볼 수 있는 회의에서 뽑은 고객사·워크로드·일정·이슈·대응의 관계입니다. 실선은 회의에서 직접 말하고
        전사문에서 원문을 확인한 연결, 점선은 AI가 추론했거나 원문을 찾지 못해 확인이 필요한 연결입니다.
      </p>

      <div className="graph-toolbar">
        <select value={scope} onChange={(e) => (setScope(e.target.value), setSelected(undefined))} aria-label="공유 범위">
          <option value="">모든 공유 범위</option>
          {scopes.map((s) => (
            <option key={s} value={s}>
              {scopeLabel(s)}
            </option>
          ))}
        </select>
        <select value={days} onChange={(e) => (setDays(Number(e.target.value)), setSelected(undefined))} aria-label="기간">
          {PERIODS.map((p) => (
            <option key={p.days} value={p.days}>
              {p.label}
            </option>
          ))}
        </select>
        <input type="search" placeholder="이름·별칭 찾기" value={query} onChange={(e) => setQuery(e.target.value)} />
        <label className="graph-toggle">
          <input type="checkbox" checked={showUnconfirmed} onChange={(e) => setShowUnconfirmed(e.target.checked)} />
          확인 필요한 연결도 보기
        </label>
      </div>
      <div className="graph-types">
        {TYPES.map((t) => (
          <button
            key={t}
            className={`ghost small graph-type ${hidden.has(t) ? 'off' : ''}`}
            onClick={() => setHidden((h) => { const n = new Set(h); n.has(t) ? n.delete(t) : n.add(t); return n; })}
            title={hidden.has(t) ? '보이기' : '숨기기'}
          >
            <span className="swatch" style={{ borderColor: TYPE[t].stroke, background: TYPE[t].fill, borderRadius: TYPE[t].round ? 999 : 3 }} />
            {TYPE[t].label}
          </button>
        ))}
      </div>

      {error && <div className="alert error">{error}</div>}

      <div className={`graph-body ${sel ? 'has-side' : ''}`} ref={bodyRef}>
        {/* Dragging pans the graph; it must not also pull to refresh. */}
        <div className="graph-canvas" data-no-pull>
          {loading ? (
            <GraphSkeleton />
          ) : laid.nodes.length === 0 && mode.kind === 'search' ? (
            <div className="empty">
              <p>‘{query.trim()}’에 맞는 대상이 없습니다.</p>
            </div>
          ) : laid.nodes.length === 0 ? (
            <div className="empty">
              <p>그래프에 반영된 회의가 없습니다.</p>
              {(data?.pending ?? 0) > 0 && <p className="muted small">아직 반영 중인 회의 {data!.pending}건</p>}
            </div>
          ) : (
            <svg
              ref={svgRef}
              role="img"
              aria-label="ONTOLOGY 그래프"
              onWheel={(e) => {
                const rect = svgRef.current!.getBoundingClientRect();
                const mx = e.clientX - rect.left, my = e.clientY - rect.top;
                const k = Math.min(3, Math.max(0.15, view.k * (e.deltaY < 0 ? 1.12 : 1 / 1.12)));
                setView({ k, x: mx - ((mx - view.x) / view.k) * k, y: my - ((my - view.y) / view.k) * k });
              }}
              onPointerDown={(e) => {
                if ((e.target as Element).closest('.gnode')) return;
                drag.current = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y };
                (e.currentTarget as Element).setPointerCapture(e.pointerId);
              }}
              onPointerMove={(e) => {
                const d = drag.current;
                if (d) setView((v) => ({ ...v, x: d.vx + e.clientX - d.x, y: d.vy + e.clientY - d.y }));
              }}
              onPointerUp={() => (drag.current = undefined)}
              onClick={(e) => {
                if (!(e.target as Element).closest('.gnode')) setSelected(undefined);
              }}
            >
              <defs>
                <marker id="g-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                  <path d="M0,0 L10,5 L0,10 z" fill="#7b8496" />
                </marker>
              </defs>
              <g transform={`translate(${view.x},${view.y}) scale(${view.k})`}>
                {laid.edges.map((e) => {
                  const a = e.source as LaidNode, b = e.target as LaidNode;
                  const [sx, sy] = edgePoint(a, b.x!, b.y!);
                  const [ex, ey] = edgePoint(b, a.x!, a.y!);
                  const dim = focus && !(focus.has(a.id) && focus.has(b.id));
                  const near = focus && !dim;
                  return (
                    <g key={e.key} className={`gedge ${dim ? 'dim' : ''}`}>
                      <line x1={sx} y1={sy} x2={ex} y2={ey} stroke={near ? '#aab2c0' : '#5f6879'} strokeWidth={near ? 2.4 : 1.6}
                        strokeDasharray={e.confirmed ? undefined : '6 5'} markerEnd="url(#g-arrow)" />
                      {near && (
                        <text x={(sx + ex) / 2} y={(sy + ey) / 2 - 4} textAnchor="middle" className="gedge-label">
                          {RELATION_LABEL[e.relation] ?? e.relation}
                        </text>
                      )}
                    </g>
                  );
                })}
                {laid.nodes.map((n) => {
                  const st = TYPE[n.type];
                  const dim = focus && !focus.has(n.id);
                  return (
                    <g
                      key={n.id}
                      className={`gnode ${dim ? 'dim' : ''} ${selected === n.id ? 'sel' : ''} ${matches(n) ? 'hit' : ''}`}
                      transform={`translate(${n.x! - n.w / 2},${n.y! - n.h / 2})`}
                      onClick={() => setSelected(n.id === selected ? undefined : n.id)}
                    >
                      <title>{`${st.label} · ${n.name}${n.aliases.length ? ` (${n.aliases.join(', ')})` : ''} · 회의 ${n.meetings.length}건`}</title>
                      <rect width={n.w} height={n.h} rx={st.round ? n.h / 2 : 7} fill={st.fill} stroke={st.stroke}
                        strokeWidth={selected === n.id ? 2.5 : 1.5} strokeDasharray={n.type === 'Person' ? '5 4' : undefined} />
                      <text x={n.w / 2} y={15} textAnchor="middle" className="gnode-type">{st.label}</text>
                      <text x={n.w / 2} y={32} textAnchor="middle" className="gnode-name">
                        {n.name.length > 17 ? `${n.name.slice(0, 16)}…` : n.name}
                      </text>
                    </g>
                  );
                })}
              </g>
            </svg>
          )}
          {data && (
            <div className="graph-foot muted small">
              {mode.kind === 'top' && (
                <div className="graph-scope-note">
                  대상 {mode.total}개 중 연결이 많은 {laid.nodes.length}개만 그렸습니다. 이름을 찾거나 대상을 누르면 그 주변이 모두 보입니다.
                </div>
              )}
              {mode.kind === 'around' && (
                <div className="graph-scope-note">
                  ‘{mode.name}’과 바로 연결된 대상만 그렸습니다.{' '}
                  <button className="linklike" onClick={() => setSelected(undefined)}>전체 보기</button>
                </div>
              )}
              {mode.kind === 'search' && mode.hits > SEARCH_MAX && (
                <div className="graph-scope-note">맞는 대상 {mode.hits}개 중 {SEARCH_MAX}개와 그 주변만 그렸습니다. 더 좁혀 찾아 보세요.</div>
              )}
              회의 {data.meetings.length}건 · 대상 {laid.nodes.length} · 연결 {laid.edges.length}
              {data.pending > 0 && ` · 반영 대기 ${data.pending}건`} · 휠로 확대, 끌어서 이동
            </div>
          )}
        </div>

        {sel && (
          <aside className="graph-side">
            <div className="gs-head">
              <span className="muted small">{TYPE[sel.type].label}{sel.kind ? ` · ${KIND_LABEL[sel.kind] ?? sel.kind}` : ''}{sel.status ? ` · ${STATUS_LABEL[sel.status] ?? sel.status}` : ''}</span>
              <strong>{sel.name}</strong>
              {sel.aliases.length > 0 && <span className="muted small">다른 이름: {sel.aliases.join(', ')}</span>}
              {sel.when && <span className="small">일자: {sel.when}</span>}
              {sel.details.map((d) => <span key={d} className="small">{d}</span>)}
              <span className="muted small">회의 {sel.meetings.length}건에 등장</span>
            </div>
            <div className="gs-list">
              {selEdges.length === 0 && <p className="muted small">연결이 없습니다.</p>}
              {selEdges.map((e) => {
                const outward = e.source === sel.id;
                const other = data!.nodes.find((n) => n.id === (outward ? e.target : e.source));
                return (
                  <div key={`${e.source}|${e.relation}|${e.target}`} className={`gs-edge ${e.confirmed ? '' : 'unconfirmed'}`}>
                    <div className="gs-rel">
                      {outward ? '→' : '←'} <b>{RELATION_LABEL[e.relation] ?? e.relation}</b>{' '}
                      <button className="linklike" onClick={() => other && setSelected(other.id)}>{other?.name}</button>
                      {!e.confirmed && <span className="gs-flag">확인 필요</span>}
                    </div>
                    {e.evidence.map((ev, i) => {
                      const m = meetingOf.get(ev.meetingId);
                      return (
                        <div key={i} className="gs-ev">
                          {ev.quote && <q>{ev.quote}</q>}
                          <div className="gs-src">
                            <button className="linklike" onClick={() => onOpenMeeting(ev.meetingId)}>
                              {m ? `${fmtDate(m.startUtc)} ${m.title}` : '회의'}
                            </button>
                            {ev.atSec !== undefined && <span className="muted"> · {fmtAt(ev.atSec)}</span>}
                            <span className="muted">
                              {' · '}
                              {ev.basis === 'inferred' ? 'AI 추론' : '직접 언급'}
                              {ev.verified ? '' : ' · 원문 미확인'}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}

/** Nodes with at least one of `edges` — a lone box says nothing — unless there are no edges at all. */
function withEdges(nodes: GraphNode[], edges: GraphEdge[], keepLone: boolean) {
  const linked = new Set(edges.flatMap((e) => [e.source, e.target]));
  return { nodes: keepLone ? nodes : nodes.filter((n) => linked.has(n.id)), edges };
}

function idOf(end: string | number | LaidNode | undefined): string {
  return typeof end === 'object' && end ? end.id : String(end);
}
