import type { FilterNode } from '../ast/query-ast.js';

/** A sport module's golden natural-language evaluation case. */
export interface GoldenNlCase {
  id: string;
  query: string;
  expected: {
    subjectPlayerId: string;
    withIds: string[];
    withoutIds: string[];
    minPossessions: number;
    filter?: FilterNode;
  };
}
