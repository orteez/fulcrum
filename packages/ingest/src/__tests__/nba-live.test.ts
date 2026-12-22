import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { NBAPlugin } from '@fulcrum/core';
import { verifyManifestChecksums } from '@fulcrum/engine';
import { ADAPTERS } from '../index.js';
import { forEachCsvRow, parseCsv } from '../adapters/csv.js';
import { nbaLiveAdapter } from '../adapters/nba-live.js';
import { buildDataset } from '../pipeline.js';
import { writeIngestedDataset } from '../writer.js';

/** Entirely fabricated feed: invented players and plays in the published column layout. */

const dirs: string[] = [];
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fulcrum-live-'));
  dirs.push(dir);
  return dir;
};
afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const PBP = [
  'gameId', 'orderNumber', 'period', 'clock', 'actionType', 'subType', 'descriptor', 'teamTricode', 'personId',
  'playerName', 'playerNameI', 'assistPersonId', 'shotResult', 'xLegacy', 'yLegacy', 'scoreHome', 'scoreAway',
];
const SHOTS = ['GAME_ID', 'PLAYER_ID', 'PLAYER_NAME', 'GAME_DATE', 'HTM', 'VTM'];
const HOME = 'BOS';
const AWAY = 'DEN';
const h = (n: number) => String(100 + n);
const a = (n: number) => String(200 + n);

type Play = Partial<Record<(typeof PBP)[number], string>>;

function play(period: number, clock: string, actionType: string, teamTricode: string, personId: string, extra: Play = {}): Play {
  const [m, s] = clock.split(':');
  const named = personId !== '0';
  return {
    period: String(period),
    clock: `PT${m}M${s}.00S`,
    actionType,
    teamTricode,
    personId,
    playerName: named ? `Player${personId}` : '',
    playerNameI: named ? `P. Player${personId}` : '',
    ...extra,
  };
}

const shot = (made: boolean, x = 0, y = 250): Play => ({ shotResult: made ? 'Made' : 'Missed', xLegacy: String(x), yLegacy: String(y) });

/** One game: home scores 6, away 2. Home #1 leaves in Q1; in Q2 most players leave no trace. */
const GAME: Play[] = [
  play(1, '11:30', '3pt', HOME, h(1), { ...shot(true), assistPersonId: h(2), scoreHome: '3', scoreAway: '0' }),
  play(1, '11:00', '2pt', AWAY, a(1), shot(false, 20, 20)),
  play(1, '10:58', 'rebound', HOME, h(3), { subType: 'defensive' }),
  play(1, '10:30', 'turnover', HOME, h(4)),
  play(1, '10:30', 'steal', AWAY, a(5)),
  play(1, '10:00', 'foul', AWAY, a(2), { subType: 'personal' }),
  play(1, '10:00', 'freethrow', HOME, h(5), { subType: '1 of 1', shotResult: 'Made', scoreHome: '4' }),
  play(1, '09:30', 'foul', AWAY, a(6), { subType: 'technical' }),
  play(1, '09:00', 'substitution', HOME, h(1), { subType: 'out' }),
  play(1, '09:00', 'substitution', HOME, h(6), { subType: 'in' }),
  play(1, '08:00', 'turnover', HOME, '0', { subType: 'shot clock' }),
  play(1, '07:00', '2pt', HOME, h(6), { ...shot(true, 0, 10), scoreHome: '6' }),
  play(1, '06:00', '2pt', AWAY, a(3), { ...shot(true, -10, 10), scoreAway: '2' }),
  play(1, '05:59', 'rebound', AWAY, a(4), { subType: 'defensive' }),
  play(1, '00:00', 'heave', HOME, '0'),
  play(2, '11:00', '3pt', HOME, h(2), { ...shot(false, 230, 0), scoreHome: '6', scoreAway: '2' }),
  play(2, '10:58', 'rebound', AWAY, a(1), { subType: 'defensive' }),
];

const csv = (header: readonly string[], rows: Array<Record<string, string | undefined>>) =>
  [header.join(','), ...rows.map((r) => header.map((c) => r[c] ?? '').join(','))].join('\n') + '\n';

/** `count` identical games on consecutive days; `edit` may damage one game's plays. */
function writeFeed(count: number, edit: (game: number, plays: Play[]) => Play[] = (_, p) => p): string {
  const dir = tmp();
  const pbp: Play[] = [];
  const detail: Array<Record<string, string>> = [];
  for (let g = 1; g <= count; g++) {
    const id = String(22500000 + g);
    edit(g, GAME.map((p) => ({ ...p }))).forEach((p, i) => pbp.push({ ...p, gameId: id, orderNumber: String((i + 1) * 10) }));
    const date = new Date(Date.UTC(2025, 9, 20 + g)).toISOString().slice(0, 10).replaceAll('-', '');
    detail.push({ GAME_ID: id, PLAYER_ID: h(1), PLAYER_NAME: 'Ada Example', GAME_DATE: date, HTM: HOME, VTM: AWAY });
  }
  // One file beside the other in a subfolder, as the published archives unpack.
  fs.mkdirSync(path.join(dir, 'cdnnba_2025'));
  fs.writeFileSync(path.join(dir, 'cdnnba_2025', 'cdnnba_2025.csv'), csv(PBP, pbp));
  fs.writeFileSync(path.join(dir, 'shotdetail_2025.csv'), csv(SHOTS, detail));
  return dir;
}

describe('nba-live adapter', () => {
  it('is registered and builds lineups, totals and names from the feed', async () => {
    expect(ADAPTERS.get('nba-live')).toBe(nbaLiveAdapter);
    const built = await buildDataset(nbaLiveAdapter, writeFeed(1), NBAPlugin);

    const home = built.stints.filter((s) => s.offense_team_id === 'bos');
    const sum = (f: 'points' | 'fga' | 'fg3a' | 'fta' | 'tov') => home.reduce((n, s) => n + s[f], 0);
    expect([sum('points'), sum('fga'), sum('fg3a'), sum('fta'), sum('tov')]).toEqual([6, 3, 2, 1, 2]);
    expect(built.events).toHaveLength(5);

    const first = home.find((s) => s.period === 1 && s.start_sec === 0)!;
    expect([...first.offense_ids].sort()).toEqual([h(1), h(2), h(3), h(4), h(5)]);
    // The bench player with only a technical foul did not start.
    expect([...first.defense_ids].sort()).toEqual([a(1), a(2), a(3), a(4), a(5)]);
    // Q2: players with no row carry over, and the substitute stays on.
    const second = home.find((s) => s.period === 2)!;
    expect([...second.offense_ids].sort()).toEqual([h(2), h(3), h(4), h(5), h(6)]);

    expect(built.games).toEqual([
      { game_id: '22500001', date: '2025-10-21', season: '2025-26', game_type: 'regular', home_team_id: 'bos', away_team_id: 'den' },
    ]);
    expect(built.players.find((p) => p.id === h(1))).toMatchObject({ name: 'Ada Example', shortName: `Player${h(1)}`, teamId: 'bos' });
    expect(built.players.find((p) => p.id === h(2))!.name).toBe(`P. Player${h(2)}`);
    expect(built.players.some((p) => p.id === a(6))).toBe(false);
    expect(built.warnings.join()).not.toMatch(/final score|skipped/);

    const out = tmp();
    await writeIngestedDataset(out, built);
    expect(verifyManifestChecksums(out)).toBe(true);
  });

  it('warns when a rebuilt game does not add up to the final score', async () => {
    const dir = writeFeed(1, (_, plays) => plays.map((p) => (p.period === '2' ? { ...p, scoreHome: '9' } : p)));
    const built = await buildDataset(nbaLiveAdapter, dir, NBAPlugin);
    expect(built.warnings.join()).toMatch(/1 game\(s\) do not add up/);
  });

  it('skips an unreconstructable game but still counts it for rest days', async () => {
    // Game 2's home team never shows a fifth player.
    const dir = writeFeed(30, (g, plays) => (g === 2 ? plays.filter((p) => p.personId !== h(5)) : plays));
    const built = await buildDataset(nbaLiveAdapter, dir, NBAPlugin);
    expect(built.games).toHaveLength(29);
    expect(built.warnings.join()).toMatch(/1 game\(s\) skipped.*22500002/);
    const third = built.stints.filter((s) => s.game_id === '22500003');
    expect(third.every((s) => s.context_flags.includes('b2b'))).toBe(true);
  });

  it('fails when too many games are rejected', async () => {
    const dir = writeFeed(3, (g, plays) => (g === 2 ? plays.filter((p) => p.personId !== h(5)) : plays));
    await expect(buildDataset(nbaLiveAdapter, dir, NBAPlugin)).rejects.toThrow(/has the feed changed/);
  });

  it('needs both files of a season', async () => {
    const dir = writeFeed(1);
    fs.rmSync(path.join(dir, 'shotdetail_2025.csv'));
    await expect(buildDataset(nbaLiveAdapter, dir, NBAPlugin)).rejects.toThrow(/no matching shotdetail_2025/);
  });
});

describe('chunked CSV reading', () => {
  it('matches the whole-file reader wherever a chunk splits', () => {
    const text = '\uFEFFname,note\r\n"Jokić, N.","said ""hi""\nthere"\r\n\r\nplain,x\r\n';
    const file = path.join(tmp(), 't.csv');
    fs.writeFileSync(file, text);
    const read = (rows: ReturnType<typeof parseCsv>) => rows.map((r) => [r.line, r.get('name'), r.get('note')]);
    const whole = read(parseCsv(text, 't.csv', ['name']));
    expect(whole).toEqual([
      [2, 'Jokić, N.', 'said "hi"\nthere'],
      [4, 'plain', 'x'],
    ]);
    for (const bytes of [1, 2, 3, 7, 1024]) {
      const rows: ReturnType<typeof parseCsv> = [];
      forEachCsvRow(file, ['name'], (r) => rows.push(r), bytes);
      expect(read(rows)).toEqual(whole);
    }
  });
});
