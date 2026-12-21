import React, { useMemo, useState } from 'react';
import * as d3 from 'd3';
import type { ChemistryEdge, ChemistryGraphData, ChemistryNode, QueryAST } from '@fulcrum/core';

interface ChemistryGraphProps {
  data: ChemistryGraphData;
  ast: QueryAST;
  onToggleTeammate: (playerId: string) => void;
}

interface PositionedNode extends ChemistryNode {
  x: number;
  y: number;
}

const WIDTH = 640;
const HEIGHT = 420;

export const ChemistryGraph: React.FC<ChemistryGraphProps> = ({
  data,
  onToggleTeammate,
}) => {
  const [hoveredEdge, setHoveredEdge] = useState<ChemistryEdge | null>(null);
  const [hoveredNode, setHoveredNode] = useState<ChemistryNode | null>(null);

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

  const edgeColor = useMemo(
    () =>
      d3
        .scaleLinear<string>()
        .domain([-8, 0, 8])
        .range(['#ef5b5b', '#4d5563', '#2ec4b6'])
        .clamp(true),
    [],
  );

  const formatSigned = (v: number | null, digits = 1) =>
    v === null ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(digits)}`;

  const activeEdges = [...data.edges]
    .filter((e) => e.isSubjectEdge)
    .sort((a, b) => (b.netRtgDelta ?? -Infinity) - (a.netRtgDelta ?? -Infinity));

  return (
    <div className="chemistry-grid">
      <section className="panel" aria-labelledby="chemistry-title">
        <div className="panel-header">
          <div>
            <h2 id="chemistry-title" className="panel-title">
              Interactive Chemistry Graph — {data.team.city} {data.team.name}
            </h2>
            <p className="panel-subtitle">
              Click any teammate node to cycle neutral → WITH → W/O and inspect ripple effects ({data.queryTimeMs.toFixed(1)}ms)
            </p>
          </div>
          <div className="diverging-scale" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
            <span className="tabular">-8 NetΔ</span>
            <span className="scale-ramp" />
            <span className="tabular">+8 NetΔ</span>
          </div>
        </div>

        <div className="court-frame" style={{ background: 'var(--bg-canvas)', padding: 8 }}>
          <svg
            viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
            className="court-svg"
            role="img"
            aria-label={`Roster chemistry force graph for ${data.team.name}`}
          >
            {/* Edges */}
            {data.edges.map((edge) => {
              const s = layout.nodeById.get(edge.source);
              const t = layout.nodeById.get(edge.target);
              if (!s || !t) return null;
              const width = 1.6 + (edge.sharedPossessions / maxPoss) * 8.4;
              const isHighlighted =
                hoveredEdge?.source === edge.source && hoveredEdge?.target === edge.target;
              const opacity = edge.isSubjectEdge || isHighlighted ? 0.92 : 0.34;
              return (
                <line
                  key={`${edge.source}-${edge.target}`}
                  x1={s.x}
                  y1={s.y}
                  x2={t.x}
                  y2={t.y}
                  stroke={edgeColor(edge.netRtgDelta ?? 0)}
                  strokeWidth={isHighlighted ? width + 1.5 : width}
                  strokeOpacity={opacity}
                  strokeLinecap="round"
                  style={{ cursor: 'pointer', transition: 'stroke-opacity 120ms ease' }}
                  onMouseEnter={() => setHoveredEdge(edge)}
                  onMouseLeave={() => setHoveredEdge(null)}
                />
              );
            })}

            {/* Nodes */}
            {layout.nodes.map((node) => {
              const r = node.role === 'subject' ? 33 : 27;
              const strokeColor =
                node.role === 'subject'
                  ? '#e2a857'
                  : node.role === 'with'
                    ? '#2ec4b6'
                    : node.role === 'without'
                      ? '#ef5b5b'
                      : 'rgba(255,255,255,0.28)';
              const bgFill =
                node.role === 'with'
                  ? '#102927'
                  : node.role === 'without'
                    ? '#2b1518'
                    : node.role === 'subject'
                      ? '#252015'
                      : '#141921';
              return (
                <g
                  key={node.playerId}
                  transform={`translate(${node.x}, ${node.y})`}
                  style={{ cursor: node.role === 'subject' ? 'default' : 'pointer' }}
                  onClick={() => {
                    if (node.role !== 'subject') onToggleTeammate(node.playerId);
                  }}
                  onMouseEnter={() => setHoveredNode(node)}
                  onMouseLeave={() => setHoveredNode(null)}
                >
                  <circle
                    r={r}
                    fill={bgFill}
                    stroke={strokeColor}
                    strokeWidth={node.role === 'neutral' ? 1.8 : 3}
                  />
                  <text
                    y="-2"
                    textAnchor="middle"
                    fill="#eef2f6"
                    fontSize="11.5"
                    fontFamily="Space Grotesk, sans-serif"
                    fontWeight="600"
                  >
                    {node.shortName}
                  </text>
                  <text
                    y="12"
                    textAnchor="middle"
                    fill={(node.netRtg ?? 0) >= 0 ? '#6de0d4' : '#f79292'}
                    fontSize="10"
                    fontFamily="JetBrains Mono, monospace"
                    fontWeight="500"
                  >
                    {formatSigned(node.netRtg)}
                  </text>
                  {node.role !== 'neutral' && (
                    <g transform={`translate(0, ${-r - 4})`}>
                      <rect
                        x="-22"
                        y="-10"
                        width="44"
                        height="13"
                        rx="3"
                        fill={strokeColor}
                      />
                      <text
                        y="-0.5"
                        textAnchor="middle"
                        fill="#0c0f14"
                        fontSize="8.5"
                        fontFamily="JetBrains Mono, monospace"
                        fontWeight="700"
                      >
                        {node.role === 'subject' ? 'SUBJ' : node.role === 'with' ? 'WITH' : 'W/O'}
                      </text>
                    </g>
                  )}
                </g>
              );
            })}
          </svg>
        </div>

        <div className="footnote-bar">
          <span>
            {hoveredEdge
              ? `${layout.nodeById.get(hoveredEdge.source)?.shortName} + ${layout.nodeById.get(hoveredEdge.target)?.shortName}: ${hoveredEdge.sharedPossessions.toLocaleString()} poss • NetRtg ${formatSigned(hoveredEdge.netRtg)} (${formatSigned(hoveredEdge.netRtgDelta)} vs team without pair${hoveredEdge.lowSample ? ', low sample' : ''})`
              : hoveredNode
                ? `${hoveredNode.name} (${hoveredNode.position}): ${hoveredNode.possessions.toLocaleString()} poss • Off ${hoveredNode.offRtg?.toFixed(1) ?? '—'} • Def ${hoveredNode.defRtg?.toFixed(1) ?? '—'} • Shot Share ${(hoveredNode.shotShare * 100).toFixed(1)}%`
                : 'Edge thickness = shared possessions • Color = NetRtg delta vs team baseline'}
          </span>
          <span>Team Base NetRtg: {formatSigned(data.teamBaselineNetRtg)}</span>
        </div>
      </section>

      <aside className="panel" aria-label="Roster synergy and ripple sidebar">
        <div>
          <h3 className="panel-title" style={{ fontSize: 15 }}>
            Subject Pair Synergy &amp; Ripples
          </h3>
          <p className="panel-subtitle">
            Click a teammate to toggle directly inside the active QueryAST
          </p>
        </div>

        <div className="halo-list">
          {activeEdges.map((edge) => {
            const mateId = edge.source === data.subjectPlayerId ? edge.target : edge.source;
            const mate = data.nodes.find((n) => n.playerId === mateId);
            if (!mate) return null;
            const pos = (edge.netRtgDelta ?? 0) >= 0;
            return (
              <button
                key={mateId}
                type="button"
                className="chemistry-row"
                onClick={() => onToggleTeammate(mateId)}
              >
                <div style={{ textAlign: 'left' }}>
                  <div className="halo-metric-name">
                    {mate.shortName}{' '}
                    <span className={`role-pill ${mate.role}`}>
                      {mate.role === 'neutral' ? 'ANY' : mate.role.toUpperCase()}
                    </span>
                  </div>
                  <div className="halo-metric-hint tabular">
                    {edge.sharedPossessions.toLocaleString()} shared poss{edge.lowSample ? ' (low n)' : ''} • {(mate.shotShare * 100).toFixed(1)}% shots
                  </div>
                </div>
                <div className="halo-values">
                  <span className="val-delta" style={{ color: pos ? 'var(--pos-text)' : 'var(--neg-text)' }}>
                    {formatSigned(edge.netRtgDelta)} Δ{edge.netRtgDeltaSE !== null ? ` ±${(1.96 * edge.netRtgDeltaSE).toFixed(1)}` : ''}
                  </span>
                  <span className="val-pair">
                    Net {formatSigned(edge.netRtg)}
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      </aside>
    </div>
  );
};
