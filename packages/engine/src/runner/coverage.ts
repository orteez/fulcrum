import type { FilterNode, QueryAST, SportPlugin } from '@fulcrum/core';

/** What the loaded dataset actually records (ADR-0029). */
export interface DatasetCoverage {
  /** Distinct `stints.season` values, ascending. */
  seasons: readonly string[];
  /** Context flags that appear on at least one stint, on either side. */
  recordedFlags: ReadonlySet<string>;
}

const needsRecording = (plugin: SportPlugin, coverage: DatasetCoverage, flag: string) =>
  plugin.getContextFlagById(flag)?.requiresRecording === true && !coverage.recordedFlags.has(flag);

/** Filter nodes in the tree (iterative: order does not matter). */
function walk(filter: FilterNode | undefined): FilterNode[] {
  const out: FilterNode[] = [];
  const stack = filter ? [filter] : [];
  while (stack.length > 0) {
    const node = stack.pop()!;
    out.push(node);
    if (node.type === 'group') stack.push(...node.children);
    else if (node.type === 'not') stack.push(node.child);
  }
  return out;
}

function unrecordedFlags(ast: QueryAST, plugin: SportPlugin, coverage: DatasetCoverage): string[] {
  const flags = walk(ast.filter).flatMap((n) =>
    n.type === 'context' && needsRecording(plugin, coverage, n.flag) ? [n.flag] : [],
  );
  return [...new Set(flags)].sort();
}

/**
 * The AST the SQL is generated from. A filter on a flag the dataset never records matches nothing: under
 * `value: false` or a `not`, "never recorded" would otherwise read as "every stint".
 */
export function coveredAst(ast: QueryAST, plugin: SportPlugin, coverage: DatasetCoverage): QueryAST {
  return unrecordedFlags(ast, plugin, coverage).length > 0
    ? { ...ast, filter: { type: 'group', op: 'OR', children: [] } }
    : ast;
}

/** Drops balance covariates the dataset cannot measure (0% vs 0% would read as "checked and balanced"). */
export function coveredPlugin(plugin: SportPlugin, coverage: DatasetCoverage): SportPlugin {
  const balanceCovariates = plugin.balanceCovariates.filter(
    (d) => !('flag' in d) || !needsRecording(plugin, coverage, d.flag),
  );
  return balanceCovariates.length === plugin.balanceCovariates.length ? plugin : { ...plugin, balanceCovariates };
}

export function coverageWarnings(ast: QueryAST, plugin: SportPlugin, coverage: DatasetCoverage): string[] {
  const warnings = unrecordedFlags(ast, plugin, coverage).map(
    (flag) =>
      `This dataset does not record "${plugin.getContextFlagById(flag)?.label ?? flag}", so a filter on it matches nothing.`,
  );
  const have = new Set(coverage.seasons);
  const unknown = [
    ...new Set(walk(ast.filter).flatMap((n) => (n.type === 'season' ? n.seasons.filter((s) => !have.has(s)) : []))),
  ].sort();
  if (unknown.length > 0) {
    warnings.push(`Season ${unknown.join(', ')} is not in this dataset (it holds ${coverage.seasons.join(', ')}).`);
  }
  if (coverage.seasons.length > 1) {
    warnings.push(
      `League percentiles and zone priors pool all ${coverage.seasons.length} seasons in this dataset (${coverage.seasons.join(', ')}), whatever the query filters on.`,
    );
  }
  return warnings;
}
