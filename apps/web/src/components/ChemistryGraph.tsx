import React, { useId, useMemo, useState } from 'react';
import * as d3 from 'd3';
import type { ChemistryEdge, ChemistryGraphData, ChemistryNode, QueryAST } from '@fulcrum/core';
import { blend } from '../lib/contrast';
import { edgeStyle, pairLegendSamples } from '../lib/chemistry-style';
import { edgeDeltaText, edgeView, nodeNetRtgText, signed } from '../lib/chemistry-view';
import { TOKENS } from '../lib/design-tokens';
import { pairSampleNotices } from '../lib/sample-notice';
import { fontUnits } from '../lib/viewbox-text';
import { SampleNotices } from './SampleNotices';
import { useContainerWidth } from './useContainerWidth';

interface ChemistryGraphProps {
  data: ChemistryGraphData;
  ast: QueryAST;
  onToggleTeammate: (playerId: string) => void;
  /** Overrides the measured container width (CSS px); used by narrow-viewport render tests. */
  widthPx?: number;
}

interface PositionedNode extends ChemistryNode {
  x: number;
  y: number;
}

const WIDTH = 640;
const HEIGHT = 420;

const formatSigned = signed;

const ROLE_WORD: Record<ChemistryNode['role'], string> = {
  subject: 'SUBJECT',
  with: 'WITH',
  without: 'W/O',
  neutral: 'ANY',
};

function nodeAriaLabel(node: ChemistryNode): string {
  if (node.role === 'subject') return `${node.name}: subject of this query.`;
  const state =
    node.role === 'with'
      ? 'currently WITH (must be on the floor)'
      : node.role === 'without'
        ? 'currently W/O (must be off the floor)'
        : 'currently not part of the query';
  const next =
    node.role === 'neutral' ? 'require WITH' : node.role === 'with' ? 'switch to W/O' : 'clear it';
  return `${node.name}, ${state}. Press Enter or Space to ${next}. ${node.possessions.toLocaleString()} possessions, net rating ${nodeNetRtgText(node)}.`;
}

export const ChemistryGraph: React.FC<ChemistryGraphProps> = ({ data, ast, onToggleTeammate, widthPx }) => {
  const [hoveredEdge, setHoveredEdge] = useState<ChemistryEdge | null>(null);
  const [activeNode, setActiveNode] = useState<ChemistryNode | null>(null);
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '');
  const measured = useContainerWidth<HTMLDivElement>();
  const width = widthPx ?? measured.width;

  // Deterministic settled D3 force simulation (no jitter, no viewport clipping)
  const layout = useMemo(() => {
    const simNodes = data.nodes.map((n, i) => {
      const angle = (i / Math.max(1, data.nodes.length)) * Math.PI * 2;
      const isSubj = n.role === 'subject';
      return {
        ...n,
        x: isSubj ? WIDTH / 2 : WIDTH / 2 + Math.cos(angle) * 145,
        y: isSubj ? HEIGHT / 2 : HEIGHT / 2 + Math.sin(angle) * 120,
      };
    });

    const simLinks = data.edges.map((e) => ({
      source: e.source,
      target: e.target,
      sharedPossessions: e.sharedPossessions,
      netRtgDelta: e.netRtgDelta,
    }));

    const sim = d3
      .forceSimulation(simNodes as d3.SimulationNodeDatum[])
      .force(
        'link',
        d3
          .forceLink(simLinks)
          .id((d) => (d as PositionedNode).playerId)
          .distance(155)
          .strength(0.35),
      )
      .force('charge', d3.forceManyBody().strength(-520))
      .force('center', d3.forceCenter(WIDTH / 2, HEIGHT / 2))
      .force('collide', d3.forceCollide(54))
      .stop();

    for (let i = 0; i < 160; i++) {
      sim.tick();
    }

    const nodes: PositionedNode[] = simNodes.map((n) => ({
      ...n,
      x: Math.max(66, Math.min(WIDTH - 66, n.x)),
      y: Math.max(58, Math.min(HEIGHT - 58, n.y)),
    }));
    const nodeById = new Map(nodes.map((n) => [n.playerId, n]));
    return { nodes, nodeById };
  }, [data.nodes, data.edges]);

  const maxPoss = useMemo(
    () => Math.max(1, ...data.edges.map((e) => e.sharedPossessions)),
    [data.edges],
  );

  const nameOf = (id: string) => layout.nodeById.get(id)?.shortName ?? id;
  const subject = layout.nodeById.get(data.subjectPlayerId);

  const activeEdges = [...data.edges]
    .filter((e) => e.isSubjectEdge)
    .sort((a, b) => (b.netRtgDelta ?? -Infinity) - (a.netRtgDelta ?? -Infinity));

  // Sample warning: subject + WITH-teammate pairs that are thin (the cohort being compared).
  const notices = useMemo(() => {
    const pairs = data.edges
      .filter((e) => e.isSubjectEdge)
      .map((e) => {
        const mateId = e.source === data.subjectPlayerId ? e.target : e.source;
        const mate = data.nodes.find((n) => n.playerId === mateId);
        return { mate, edge: e };
      })
      .filter((x) => x.mate?.role === 'with')
      .map((x) => ({
        label: `${subject?.shortName ?? 'Subject'} + ${x.mate?.shortName ?? ''}`,
        possessions: x.edge.sharedPossessions,
      }));
    return pairSampleNotices(pairs, ast.minPossessions);
  }, [data.edges, data.nodes, data.subjectPlayerId, subject?.shortName, ast.minPossessions]);

  const fsName = fontUnits(11.5, width, WIDTH);
  const fsStat = fontUnits(10, width, WIDTH);
  const fsBadge = fontUnits(8.5, width, WIDTH);

  // The same sentence for the graph edge, its focus state and the sidebar row (interval + low sample included).
  const edgeDetail = (e: ChemistryEdge) =>
    `${nameOf(e.source)} + ${nameOf(e.target)}: ${e.sharedPossessions.toLocaleString()} shared possessions • NetRtg ${formatSigned(e.netRtg)} • ${edgeDeltaText(edgeView(e))} vs team without pair`;

  const detail = hoveredEdge
    ? edgeDetail(hoveredEdge)
    : activeNode
      ? `${activeNode.name} (${activeNode.position}): ${activeNode.possessions.toLocaleString()} possessions • Off ${activeNode.possessions > 0 ? (activeNode.offRtg?.toFixed(1) ?? 'n/a') : 'n/a'} • Def ${activeNode.possessions > 0 ? (activeNode.defRtg?.toFixed(1) ?? 'n/a') : 'n/a'} • Shot share ${(activeNode.shotShare * 100).toFixed(1)}%`
      : 'Hover, focus or tap a player or a line for details.';

  const samples = pairLegendSamples(maxPoss);

  return (
    <div className="chemistry-grid">
      <section className="panel" aria-labelledby="chemistry-title">
        <div className="panel-header">
          <div>
            <h2 id="chemistry-title" className="panel-title">
              Teammate chemistry — {data.team.city} {data.team.name}
            </h2>
            <p className="panel-subtitle">
              Click or press Enter on a teammate to change the question ({data.queryTimeMs.toFixed(1)}ms)
            </p>
          </div>
          <div className="diverging-scale" aria-label="Line colour scale: red worse, grey no change, teal better than team average">
            <span className="tabular">worse</span>
            <span className="scale-ramp" />
            <span className="tabular">better</span>
          </div>
        </div>

        <SampleNotices notices={notices} />

        {/* Visible legend: the three-state click cycle, line encoding and pair-n key */}
        <div className="chem-legend">
          <div className="chem-cycle" role="group" aria-label="Click cycle for each teammate">
            <span className="chem-legend-title">Click cycles each teammate:</span>
            <span className="cycle-step">
              <svg width="22" height="22" viewBox="-11 -11 22 22" aria-hidden="true">
                <circle r="8" fill={TOKENS.surface} stroke={TOKENS.textMuted} strokeWidth="2" />
              </svg>
              Any
            </span>
            <span aria-hidden="true">→</span>
            <span className="cycle-step">
              <svg width="22" height="22" viewBox="-11 -11 22 22" aria-hidden="true">
                <circle r="8" fill={blend(TOKENS.cohortA, 0.2, TOKENS.surface)} stroke={TOKENS.cohortA} strokeWidth="3" />
              </svg>
              WITH
            </span>
            <span aria-hidden="true">→</span>
            <span className="cycle-step">
              <svg width="22" height="22" viewBox="-11 -11 22 22" aria-hidden="true">
                <circle r="8" fill={blend(TOKENS.cohortB, 0.2, TOKENS.surface)} stroke={TOKENS.cohortB} strokeWidth="3" strokeDasharray="3.5 2.5" />
              </svg>
              W/O
            </span>
            <span aria-hidden="true">→</span>
            <span className="cycle-step">Any again</span>
            <span className="chem-legend-note">Every change can be undone (Ctrl/Cmd+Z).</span>
          </div>
          <div className="chem-pairs" role="group" aria-label="Line width key: shared possessions">
            <span className="chem-legend-title">Line width = shared possessions:</span>
            {samples.map((s) => (
              <span key={s.possessions} className="pair-sample tabular">
                <svg width="30" height="12" aria-hidden="true">
                  <line x1="2" y1="6" x2="28" y2="6" stroke={TOKENS.zero} strokeWidth={s.width} strokeLinecap="round" />
                </svg>
                {s.possessions.toLocaleString()}
              </span>
            ))}
            <span className="chem-legend-note">
              Dashed grey line = low sample, within noise or n/a (never coloured by sign).
            </span>
          </div>
        </div>

        <div className="court-frame" ref={measured.ref} style={{ background: 'var(--bg-canvas)', padding: 8 }}>
          <svg
            viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
            className="court-svg"
            role="group"
            aria-labelledby={`chem-title-${uid}`}
            aria-describedby={`chem-desc-${uid}`}
          >
            <title id={`chem-title-${uid}`}>{`Roster chemistry graph for ${data.team.name}`}</title>
            <desc id={`chem-desc-${uid}`}>
              {`${subject?.name ?? 'Subject'} with ${data.nodes.length - 1} teammates. Line width shows shared possessions and colour shows net rating change versus the team baseline of ${formatSigned(data.teamBaselineNetRtg)}. A full table of pairs follows the graph.`}
            </desc>

            {/* Edges (hover and tap show details; the pair table below has the same data) */}
            {data.edges.map((edge) => {
              const s = layout.nodeById.get(edge.source);
              const t = layout.nodeById.get(edge.target);
              if (!s || !t) return null;
              const style = edgeStyle(edge, maxPoss);
              const isHighlighted =
                hoveredEdge?.source === edge.source && hoveredEdge?.target === edge.target;
              return (
                <line
                  key={`${edge.source}-${edge.target}`}
                  x1={s.x}
                  y1={s.y}
                  x2={t.x}
                  y2={t.y}
                  stroke={style.color}
                  strokeWidth={isHighlighted ? style.width + 1.5 : style.width}
                  strokeDasharray={style.dash}
                  strokeLinecap={style.muted ? 'butt' : 'round'}
                  data-muted={style.muted ? 'true' : undefined}
                  className="svg-focusable chem-edge"
                  role="button"
                  tabIndex={0}
                  aria-label={edgeDetail(edge)}
                  style={{ cursor: 'pointer' }}
                  onMouseEnter={() => setHoveredEdge(edge)}
                  onMouseLeave={() => setHoveredEdge(null)}
                  onFocus={() => setHoveredEdge(edge)}
                  onPointerDown={() => setHoveredEdge(edge)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setHoveredEdge(edge);
                    }
                  }}
                />
              );
            })}

            {/* Nodes: keyboard-operable buttons with state labels */}
            {layout.nodes.map((node) => {
              const r = node.role === 'subject' ? 33 : 27;
              const isSubject = node.role === 'subject';
              const strokeColor =
                node.role === 'subject'
                  ? TOKENS.textPrimary
                  : node.role === 'with'
                    ? TOKENS.cohortA
                    : node.role === 'without'
                      ? TOKENS.cohortB
                      : TOKENS.textMuted;
              const bgFill =
                node.role === 'with'
                  ? blend(TOKENS.cohortA, 0.2, TOKENS.surface)
                  : node.role === 'without'
                    ? blend(TOKENS.cohortB, 0.2, TOKENS.surface)
                    : node.role === 'subject'
                      ? TOKENS.surfaceElevated
                      : TOKENS.surface;
              const interactive = !isSubject;
              return (
                <g
                  key={node.playerId}
                  transform={`translate(${node.x}, ${node.y})`}
                  className={interactive ? 'chem-node svg-focusable' : 'chem-node subject'}
                  role={interactive ? 'button' : 'img'}
                  tabIndex={interactive ? 0 : -1}
                  aria-pressed={interactive ? node.role !== 'neutral' : undefined}
                  aria-label={nodeAriaLabel(node)}
                  style={{ cursor: interactive ? 'pointer' : 'default' }}
                  onClick={() => {
                    setActiveNode(node);
                    if (interactive) onToggleTeammate(node.playerId);
                  }}
                  onKeyDown={(e) => {
                    if (interactive && (e.key === 'Enter' || e.key === ' ')) {
                      e.preventDefault();
                      onToggleTeammate(node.playerId);
                    }
                  }}
                  onMouseEnter={() => setActiveNode(node)}
                  onFocus={() => setActiveNode(node)}
                  onPointerDown={() => setActiveNode(node)}
                >
                  <circle
                    r={r + 5}
                    fill="transparent"
                    pointerEvents="all"
                  />
                  <circle
                    r={r}
                    fill={bgFill}
                    stroke={strokeColor}
                    strokeWidth={node.role === 'neutral' ? 2 : 3.5}
                    strokeDasharray={node.role === 'without' ? '7 4' : undefined}
                  />
                  <text
                    y={-2}
                    textAnchor="middle"
                    fill={TOKENS.textPrimary}
                    fontSize={fsName}
                    fontWeight="600"
                  >
                    {node.shortName}
                  </text>
                  <text
                    y={12 + (fsStat - 10) * 0.6}
                    textAnchor="middle"
                    fill={TOKENS.textSecondary}
                    fontSize={fsStat}
                    fontWeight="600"
                  >
                    {`Net ${nodeNetRtgText(node)}`}
                  </text>
                  {node.role !== 'neutral' && (
                    <g transform={`translate(0, ${-r - 4})`}>
                      <rect x="-24" y={-fsBadge - 3} width="48" height={fsBadge + 5} rx="3" fill={strokeColor} />
                      <text y="-1" textAnchor="middle" fill={TOKENS.canvas} fontSize={fsBadge} fontWeight="700">
                        {ROLE_WORD[node.role]}
                      </text>
                    </g>
                  )}
                </g>
              );
            })}
          </svg>
        </div>

        <div className="footnote-bar" aria-live="polite">
          <span>{detail}</span>
          <span>Team baseline NetRtg: {formatSigned(data.teamBaselineNetRtg)}</span>
        </div>

        {data.inferenceBasis?.calibration === 'uncalibrated' && data.inference && (
          <p className="warning-banner" role="status">{data.inference.note}</p>
        )}

        <details className="zone-table-wrap">
          <summary>All player pairs (table)</summary>
          <table className="zone-table">
            <caption className="sr-only">Shared possessions and net rating for every pair of players</caption>
            <thead>
              <tr>
                <th scope="col">Pair</th>
                <th scope="col">Shared possessions</th>
                <th scope="col">Net rating</th>
                <th scope="col">Δ vs team</th>
              </tr>
            </thead>
            <tbody>
              {[...data.edges]
                .sort((a, b) => b.sharedPossessions - a.sharedPossessions)
                .map((e) => (
                  <tr key={`${e.source}-${e.target}`}>
                    <th scope="row">
                      {nameOf(e.source)} + {nameOf(e.target)}
                    </th>
                    <td>{e.sharedPossessions.toLocaleString()}</td>
                    <td>{formatSigned(e.netRtg)}</td>
                    <td>{edgeDeltaText(edgeView(e))}</td>
                  </tr>
                ))}
            </tbody>
          </table>
        </details>
      </section>

      <aside className="panel" aria-label="Roster synergy and ripple sidebar">
        <div>
          <h3 className="panel-title" style={{ fontSize: 15 }}>
            {subject?.shortName ?? 'Subject'} with each teammate
          </h3>
          <p className="panel-subtitle">
            Press a row to cycle that teammate: any → WITH → W/O. Rows are the same actions as the graph nodes.
          </p>
        </div>

        <ul className="halo-list chem-list">
          {activeEdges.map((edge) => {
            const mateId = edge.source === data.subjectPlayerId ? edge.target : edge.source;
            const mate = data.nodes.find((n) => n.playerId === mateId);
            if (!mate) return null;
            const view = edgeView(edge);
            return (
              <li key={mateId}>
                <button
                  type="button"
                  className="chemistry-row"
                  aria-pressed={mate.role !== 'neutral'}
                  aria-label={nodeAriaLabel(mate)}
                  onClick={() => onToggleTeammate(mateId)}
                  onFocus={() => setHoveredEdge(edge)}
                >
                  <div style={{ textAlign: 'left' }}>
                    <div className="halo-metric-name">
                      {mate.shortName}{' '}
                      <span className={`role-pill ${mate.role}`}>
                        {mate.role === 'neutral' ? 'ANY' : mate.role === 'without' ? 'W/O' : 'WITH'}
                      </span>
                    </div>
                    <div className="halo-metric-hint tabular">
                      {edge.sharedPossessions.toLocaleString()} shared poss{edge.lowSample ? ' (low n)' : ''} • {(mate.shotShare * 100).toFixed(1)}% shots
                    </div>
                  </div>
                  <div className="halo-values">
                    <span className={`val-delta tone-${view.tone}${view.muted ? ' noise-muted' : ''}`}>
                      <span className="dir" aria-hidden="true">{view.glyph}</span>
                      {edgeDeltaText(view)} vs team without pair
                    </span>
                    <span className="val-pair">Net {formatSigned(edge.netRtg)}</span>
                  </div>
                </button>
              </li>
            );
          })}
        </ul>
      </aside>
    </div>
  );
};
