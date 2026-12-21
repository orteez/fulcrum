import type { FilterNode } from '../ast/query-ast.js';
import type { GoldenNlCase } from '../nl/golden.js';

const c = (
  id: string,
  query: string,
  subjectPlayerId: string,
  extra: { withIds?: string[]; withoutIds?: string[]; minPossessions?: number; filter?: FilterNode } = {},
): GoldenNlCase => ({
  id,
  query,
  expected: { subjectPlayerId, withIds: [], withoutIds: [], minPossessions: 100, ...extra },
});

const ctx = (flag: string, value = true): FilterNode => ({ type: 'context', flag, value });
const period = (min: number, max?: number): FilterNode => ({ type: 'range', field: 'period', min, ...(max ? { max } : {}) });

export const HOCKEY_GOLDEN_NL_CASES: readonly GoldenNlCase[] = [
  c('hk_with', 'Brennholt with Kastelvik', 'tavio_brennholt', { withIds: ['oren_kastelvik'] }),
  c('hk_without', 'Brennholt without Quillfeather', 'tavio_brennholt', { withoutIds: ['soren_quillfeather'] }),
  c('hk_mixed', 'Ashgrove w/ Fennimore w/o Thornquist', 'joren_ashgrove', {
    withIds: ['luka_fennimore'],
    withoutIds: ['viggo_thornquist'],
  }),
  c('hk_nickname', 'brenny with Vanterpool', 'tavio_brennholt', { withIds: ['milo_vanterpool'] }),
  c('hk_goalie', 'Redfallow without Sollowitz', 'cormac_redfallow', { withoutIds: ['marek_sollowitz'] }),
  c('hk_playoffs', 'Winterbourne playoffs', 'kael_winterbourne', { filter: ctx('playoffs') }),
  c('hk_no_blowout', 'Winterbourne no blowouts', 'kael_winterbourne', { filter: ctx('blowout', false) }),
  c('hk_road', 'Ashgrove on the road', 'joren_ashgrove', { filter: ctx('home', false) }),
  c('hk_late_close', 'Redfallow clutch', 'cormac_redfallow', { filter: ctx('late_close') }),
  c('hk_third', 'Brennholt third period', 'tavio_brennholt', { filter: period(3, 3) }),
  c('hk_p2', 'Brennholt p2', 'tavio_brennholt', { filter: period(2, 2) }),
  c('hk_ot', 'Brennholt overtime', 'tavio_brennholt', { filter: period(4) }),
  c('hk_min_poss', 'Kastelvik min 250 poss', 'oren_kastelvik', { minPossessions: 250 }),
];
