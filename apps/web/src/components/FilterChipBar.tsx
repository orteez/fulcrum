import React, { useMemo, useState, useEffect } from 'react';
import {
  addPlayerToWowy,
  astToFilterChips,
  cycleContextFlag,
  ensureRootGroup,
  GENERIC_METRIC_VARS,
  getContextFlagState,
  getSportPlugin,
  QueryASTSchema,
  removeChipById,
  setMinPossessions,
  setSubjectPlayer,
  toggleWithWithoutPlayer,
  validateCustomMetricExpression,
  type FilterNode,
  type GroupFilterNode,
  type MetaResponse,
  type QueryAST,
} from '@fulcrum/core';

interface FilterChipBarProps {
  ast: QueryAST;
  meta: MetaResponse;
  onChangeAst: (next: QueryAST) => void;
}

export const FilterChipBar: React.FC<FilterChipBarProps> = ({ ast, meta, onChangeAst }) => {
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [workbenchOpen, setWorkbenchOpen] = useState(false);
  const [jsonText, setJsonText] = useState('');
  const [jsonError, setJsonError] = useState<string | null>(null);

  // Custom metric draft
  const [metricLabel, setMetricLabel] = useState('');
  const [metricExpr, setMetricExpr] = useState('offRtg - xOffRtg');
  const [metricErr, setMetricErr] = useState<string | null>(null);

  useEffect(() => {
    setJsonText(JSON.stringify(ast, null, 2));
  }, [ast]);

  const plugin = useMemo(() => getSportPlugin(ast.sport), [ast.sport]);
  const chips = useMemo(
    () => astToFilterChips(ast, meta.players, plugin),
    [ast, meta.players, plugin],
  );

  const subject = meta.players.find((p) => p.id === ast.subjectPlayerId);
  const teammates = meta.players.filter(
    (p) =>
      p.teamId === subject?.teamId &&
      p.id !== ast.subjectPlayerId &&
      !ast.wowy.withIds.includes(p.id) &&
      !ast.wowy.withoutIds.includes(p.id),
  );

  const rootGroup = ensureRootGroup(ast.filter);

  const updateRootGroup = (nextGroup: GroupFilterNode) => {
    const cleaned =
      nextGroup.children.length === 0
        ? undefined
        : nextGroup.children.length === 1 && nextGroup.op === 'AND' && nextGroup.children[0]
          ? nextGroup.children[0]
          : nextGroup;
    onChangeAst({ ...ast, filter: cleaned });
  };

  const handleAddRule = (kind: 'context' | 'score_diff' | 'period' | 'lineup') => {
    let node: FilterNode;
    if (kind === 'context') {
      node = { type: 'context', flag: 'clutch', value: true };
    } else if (kind === 'score_diff') {
      node = { type: 'range', field: 'score_diff', min: -5, max: 5 };
    } else if (kind === 'period') {
      node = { type: 'range', field: 'period', min: 4, max: 4 };
    } else {
      const opp = meta.players.find((p) => p.teamId !== subject?.teamId) ?? meta.players[0];
      node = {
        type: 'lineup',
        side: 'opponent',
        op: 'has_any',
        playerIds: [opp?.id ?? 'stephen_curry'],
      };
    }
    updateRootGroup({ ...rootGroup, children: [...rootGroup.children, node] });
  };

  const handleRemoveRuleAt = (idx: number) => {
    updateRootGroup({
      ...rootGroup,
      children: rootGroup.children.filter((_, i) => i !== idx),
    });
  };

  const handleToggleNotAt = (idx: number) => {
    const target = rootGroup.children[idx];
    if (!target) return;
    const nextNode: FilterNode =
      target.type === 'not' ? target.child : { type: 'not', child: target };
    updateRootGroup({
      ...rootGroup,
      children: rootGroup.children.map((c, i) => (i === idx ? nextNode : c)),
    });
  };

  const handleApplyJson = () => {
    try {
      const parsed: unknown = JSON.parse(jsonText);
      const valid = QueryASTSchema.parse(parsed);
      setJsonError(null);
      onChangeAst(valid);
    } catch (err) {
      setJsonError(err instanceof Error ? err.message : 'Invalid QueryAST JSON');
    }
  };

  const handleAddCustomMetric = (e: React.FormEvent) => {
    e.preventDefault();
    const label = metricLabel.trim();
    const expr = metricExpr.trim();
    if (!label) {
      setMetricErr('Label required');
      return;
    }
    const check = validateCustomMetricExpression(expr, plugin.customMetricVars);
    if (!check.valid) {
      setMetricErr(check.error ?? 'Invalid expression');
      return;
    }
    const id = label.replace(/[^a-zA-Z0-9]/g, '').slice(0, 20) || `m${ast.customMetrics.length + 1}`;
    const safeId = /^[a-zA-Z]/.test(id) ? id : `m${id}`;
    setMetricErr(null);
    setMetricLabel('');
    onChangeAst({
      ...ast,
      customMetrics: [
        ...ast.customMetrics.filter((m) => m.id !== safeId),
        { id: safeId, label, expression: expr, format: 'signed' as const },
      ].slice(0, 6),
    });
  };

  return (
    <>
      <div className="chip-bar" aria-label="Interactive Query AST chips">
        {/* Subject player selector */}
        <div className="chip">
          <span className="chip-prefix">PLAYER</span>
          <select
            id="subject-player-select"
            className="chip-select"
            value={ast.subjectPlayerId}
            onChange={(e) => onChangeAst(setSubjectPlayer(ast, e.target.value))}
            aria-label="Subject player"
          >
            {meta.teams.map((t) => (
              <optgroup key={t.id} label={`${t.city} ${t.name}`}>
                {meta.players
                  .filter((p) => p.teamId === t.id)
                  .map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.position})
                    </option>
                  ))}
              </optgroup>
            ))}
          </select>
        </div>

        {/* Dynamic AST chips (WITH/WITHOUT/CONTEXT/RANGE/CUSTOM) */}
        {chips
          .filter((c) => c.kind !== 'subject' && c.kind !== 'min_possessions')
          .map((chip) => {
            const isPlayerChip = chip.kind === 'with_player' || chip.kind === 'without_player';
            const cls =
              chip.kind === 'with_player'
                ? 'chip chip-with'
                : chip.kind === 'without_player'
                  ? 'chip chip-without'
                  : chip.kind === 'context'
                    ? 'chip chip-context'
                    : 'chip';
            const isWith = chip.kind === 'with_player';
            return (
              <div key={chip.id} className={cls}>
                {isPlayerChip && chip.refId ? (
                  <>
                    <span className="chip-name">{chip.label}</span>
                    {/* Visible WITH <-> W/O switch (not tooltip-only); every flip is undoable. */}
                    <span className="chip-toggle" role="group" aria-label={`${chip.label}: on the floor or off`}>
                      <button
                        type="button"
                        className="chip-toggle-btn"
                        aria-pressed={isWith}
                        onClick={() => {
                          if (!isWith && chip.refId) onChangeAst(toggleWithWithoutPlayer(ast, chip.refId));
                        }}
                      >
                        WITH
                      </button>
                      <button
                        type="button"
                        className="chip-toggle-btn"
                        aria-pressed={!isWith}
                        onClick={() => {
                          if (isWith && chip.refId) onChangeAst(toggleWithWithoutPlayer(ast, chip.refId));
                        }}
                      >
                        W/O
                      </button>
                    </span>
                  </>
                ) : (
                  <button
                    type="button"
                    className="chip-btn"
                    aria-pressed={chip.kind === 'context' ? chip.flagValue !== false : undefined}
                    title={chip.kind === 'context' ? 'Click to invert this filter' : undefined}
                    onClick={() => {
                      if (chip.kind === 'context' && chip.refId) {
                        const nextVal = chip.flagValue === false;
                        onChangeAst({
                          ...ast,
                          filter: (() => {
                            const grp = ensureRootGroup(ast.filter);
                            const children = grp.children.map((c) =>
                              c.type === 'context' && c.flag === chip.refId
                                ? { ...c, value: nextVal }
                                : c,
                            );
                            return children.length === 1 && children[0]
                              ? children[0]
                              : { type: 'group', op: grp.op, children };
                          })(),
                        });
                      }
                    }}
                  >
                    <span className="chip-prefix">{chip.prefix}</span> {chip.label}
                  </button>
                )}
                {chip.removable && (
                  <button
                    type="button"
                    className="chip-remove"
                    aria-label={`Remove ${chip.label}`}
                    onClick={() => onChangeAst(removeChipById(ast, chip.id))}
                  >
                    ×
                  </button>
                )}
              </div>
            );
          })}

        {/* Add Teammate Popover */}
        {teammates.length > 0 && (
          <div className="add-teammate-wrap">
            <button
              id="add-teammate-btn"
              type="button"
              className="btn"
              aria-expanded={popoverOpen}
              aria-haspopup="true"
              onClick={() => setPopoverOpen((v) => !v)}
            >
              + Teammate
            </button>
            {popoverOpen && (
              <div className="popover-menu" role="group" aria-label="Add teammate">
                {teammates.map((tm) => (
                  <div key={tm.id} className="popover-row">
                    <span>
                      {tm.shortName}{' '}
                      <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>({tm.position})</span>
                    </span>
                    <div className="popover-actions">
                      <button
                        type="button"
                        className="mini-pill with"
                        aria-label={`Add ${tm.shortName} WITH`}
                        onClick={() => {
                          onChangeAst(addPlayerToWowy(ast, tm.id, 'with'));
                          setPopoverOpen(false);
                        }}
                      >
                        +WITH
                      </button>
                      <button
                        type="button"
                        className="mini-pill without"
                        aria-label={`Add ${tm.shortName} W/O`}
                        onClick={() => {
                          onChangeAst(addPlayerToWowy(ast, tm.id, 'without'));
                          setPopoverOpen(false);
                        }}
                      >
                        +W/O
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Min possessions selector */}
        <div className="chip">
          <span className="chip-prefix">MIN</span>
          <select
            id="min-poss-select"
            className="chip-select tabular"
            value={ast.minPossessions}
            onChange={(e) => onChangeAst(setMinPossessions(ast, Number(e.target.value)))}
            aria-label="Minimum possessions threshold"
          >
            {[0, 50, 100, 150, 250, 400].map((v) => (
              <option key={v} value={v}>
                {v === 0 ? 'Any' : `${v} poss`}
              </option>
            ))}
          </select>
        </div>

        <button
          id="power-ast-toggle"
          type="button"
          className={`btn ${workbenchOpen ? 'btn-primary' : ''}`}
          style={{ marginLeft: 'auto' }}
          aria-expanded={workbenchOpen}
          aria-controls="power-ast-drawer"
          onClick={() => setWorkbenchOpen((v) => !v)}
        >
          {workbenchOpen ? 'Hide advanced editor' : 'Advanced editor'}
        </button>
      </div>

      {/* Quick context toggle strip */}
      <div className="quick-contexts">
        <span className="presets-label">Context</span>
        {meta.sport.contextFlags.map((flag) => {
          const state = getContextFlagState(ast, flag.id);
          const isActive = state !== null;
          const label =
            state === false && flag.quickLabelWhenFalse
              ? flag.quickLabelWhenFalse
              : flag.defaultQuickValue === false && state === null
                ? flag.quickLabelWhenFalse ?? flag.shortLabel
                : flag.shortLabel;
          return (
            <button
              key={flag.id}
              type="button"
              className={`ctx-toggle ${isActive ? 'active' : ''}`}
              title={flag.description}
              aria-pressed={isActive}
              onClick={() => onChangeAst(cycleContextFlag(ast, flag.id, flag.defaultQuickValue))}
            >
              {label}
            </button>
          );
        })}
      </div>

      {/* Expandable Power-User AST Workbench */}
      {workbenchOpen && (
        <div className="ast-drawer" id="power-ast-drawer">
          <div>
            <h4 className="ast-section-title">
              <span>Boolean Filter Group</span>
              <span style={{ display: 'inline-flex', gap: 4 }}>
                <button
                  type="button"
                  className="mini-pill"
                  onClick={() =>
                    updateRootGroup({
                      ...rootGroup,
                      op: rootGroup.op === 'AND' ? 'OR' : 'AND',
                    })
                  }
                >
                  OP: {rootGroup.op}
                </button>
                <button type="button" className="mini-pill" onClick={() => handleAddRule('context')}>
                  +Ctx
                </button>
                <button type="button" className="mini-pill" onClick={() => handleAddRule('score_diff')}>
                  +ScoreΔ
                </button>
                <button type="button" className="mini-pill" onClick={() => handleAddRule('period')}>
                  +Qtr
                </button>
                <button type="button" className="mini-pill" onClick={() => handleAddRule('lineup')}>
                  +Opp
                </button>
              </span>
            </h4>

            {rootGroup.children.length === 0 ? (
              <div style={{ color: 'var(--text-muted)', fontSize: 12, marginBottom: 10 }}>
                No extra filter nodes. Add a context, score margin, period, or opponent lineup rule.
              </div>
            ) : (
              rootGroup.children.map((node, idx) => {
                const isNot = node.type === 'not';
                const inner = isNot ? node.child : node;
                return (
                  <div key={idx} className="ast-node-row">
                    <button
                      type="button"
                      className="mini-pill"
                      style={isNot ? { color: 'var(--text-primary)', borderColor: 'var(--text-primary)', borderStyle: 'dashed' } : undefined}
                      aria-pressed={isNot}
                      onClick={() => handleToggleNotAt(idx)}
                      title="Wrap/unwrap with NOT"
                    >
                      {isNot ? 'NOT' : '+NOT'}
                    </button>

                    {inner.type === 'context' && (
                      <>
                        <select
                          className="ast-select"
                          value={inner.flag}
                          onChange={(e) => {
                            const updated: FilterNode = { ...inner, flag: e.target.value };
                            updateRootGroup({
                              ...rootGroup,
                              children: rootGroup.children.map((c, i) =>
                                i === idx ? (isNot ? { type: 'not', child: updated } : updated) : c,
                              ),
                            });
                          }}
                        >
                          {meta.sport.contextFlags.map((f) => (
                            <option key={f.id} value={f.id}>
                              {f.shortLabel}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          className="mini-pill"
                          onClick={() => {
                            const updated: FilterNode = { ...inner, value: !inner.value };
                            updateRootGroup({
                              ...rootGroup,
                              children: rootGroup.children.map((c, i) =>
                                i === idx ? (isNot ? { type: 'not', child: updated } : updated) : c,
                              ),
                            });
                          }}
                        >
                          = {String(inner.value)}
                        </button>
                      </>
                    )}

                    {inner.type === 'range' && (
                      <>
                        <span className="tabular" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                          {inner.field}
                        </span>
                        <input
                          className="ast-input"
                          style={{ width: 64 }}
                          type="number"
                          placeholder="min"
                          value={inner.min ?? ''}
                          onChange={(e) => {
                            const v = e.target.value === '' ? undefined : Number(e.target.value);
                            const updated: FilterNode = { ...inner, min: v };
                            updateRootGroup({
                              ...rootGroup,
                              children: rootGroup.children.map((c, i) =>
                                i === idx ? (isNot ? { type: 'not', child: updated } : updated) : c,
                              ),
                            });
                          }}
                        />
                        <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>to</span>
                        <input
                          className="ast-input"
                          style={{ width: 64 }}
                          type="number"
                          placeholder="max"
                          value={inner.max ?? ''}
                          onChange={(e) => {
                            const v = e.target.value === '' ? undefined : Number(e.target.value);
                            const updated: FilterNode = { ...inner, max: v };
                            updateRootGroup({
                              ...rootGroup,
                              children: rootGroup.children.map((c, i) =>
                                i === idx ? (isNot ? { type: 'not', child: updated } : updated) : c,
                              ),
                            });
                          }}
                        />
                      </>
                    )}

                    {inner.type === 'lineup' && (
                      <>
                        <span className="tabular" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                          {inner.side} {inner.op}
                        </span>
                        <select
                          className="ast-select"
                          value={inner.playerIds[0] ?? ''}
                          onChange={(e) => {
                            const updated: FilterNode = { ...inner, playerIds: [e.target.value] };
                            updateRootGroup({
                              ...rootGroup,
                              children: rootGroup.children.map((c, i) =>
                                i === idx ? (isNot ? { type: 'not', child: updated } : updated) : c,
                              ),
                            });
                          }}
                        >
                          {meta.players.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.shortName}
                            </option>
                          ))}
                        </select>
                      </>
                    )}

                    {inner.type === 'date_range' && (
                      <span className="tabular" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                        date {inner.start ?? '*'} → {inner.end ?? '*'}
                      </span>
                    )}

                    <button
                      type="button"
                      className="chip-remove"
                      onClick={() => handleRemoveRuleAt(idx)}
                      aria-label="Remove filter rule"
                    >
                      ×
                    </button>
                  </div>
                );
              })
            )}

            <h4 className="ast-section-title" style={{ marginTop: 14 }}>
              <span>Custom Metric Expression</span>
              <span style={{ fontSize: 10 }}>no eval()</span>
            </h4>
            <form className="ast-node-row" onSubmit={handleAddCustomMetric}>
              <input
                className="ast-input"
                style={{ width: 110 }}
                placeholder="Label"
                value={metricLabel}
                onChange={(e) => setMetricLabel(e.target.value)}
              />
              <input
                className="ast-input"
                style={{ flex: 1, minWidth: 150 }}
                placeholder="e.g. offRtg - xOffRtg"
                value={metricExpr}
                onChange={(e) => setMetricExpr(e.target.value)}
              />
              <button type="submit" className="mini-pill">
                Add
              </button>
            </form>
            {metricErr && <div className="ast-error">{metricErr}</div>}
            <div style={{ fontSize: 10, color: 'var(--text-muted)', fontFamily: 'var(--font-mono)', marginTop: 4 }}>
              Vars: {[...GENERIC_METRIC_VARS, ...plugin.customMetricVars].join(', ')}
            </div>
            {ast.customMetrics.length > 0 && (
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
                {ast.customMetrics.map((m) => (
                  <span key={m.id} className="chip" style={{ fontSize: 11 }}>
                    {m.label}: <span className="tabular" style={{ color: 'var(--text-secondary)' }}>{m.expression}</span>
                    <button
                      type="button"
                      className="chip-remove"
                      onClick={() =>
                        onChangeAst({
                          ...ast,
                          customMetrics: ast.customMetrics.filter((x) => x.id !== m.id),
                        })
                      }
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>

          <div>
            <h4 className="ast-section-title">
              <span>URL-Serializable Query AST (JSON)</span>
              <span style={{ display: 'inline-flex', gap: 6 }}>
                <button type="button" className="mini-pill" onClick={handleApplyJson}>
                  Apply AST
                </button>
              </span>
            </h4>
            <textarea
              className="ast-textarea"
              value={jsonText}
              onChange={(e) => setJsonText(e.target.value)}
              spellCheck={false}
              aria-label="Raw QueryAST JSON editor"
            />
            {jsonError && <div className="ast-error">{jsonError}</div>}
          </div>
        </div>
      )}
    </>
  );
};
