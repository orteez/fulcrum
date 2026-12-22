import type { PlayerMeta, TeamMeta } from '../schema/player.js';

/** Entirely fictional league: no real clubs or people. */
export const HOCKEY_TEAMS: readonly TeamMeta[] = [
  { id: 'hcg', sport: 'hockey', abbr: 'HCG', name: 'Gulls', city: 'Harbor City', primaryColor: '#14506e', secondaryColor: '#d9e4ea' },
  { id: 'nfx', sport: 'hockey', abbr: 'NFX', name: 'Lynx', city: 'Northfield', primaryColor: '#3f5d34', secondaryColor: '#e0c070' },
  { id: 'crm', sport: 'hockey', abbr: 'CRM', name: 'Miners', city: 'Copper Ridge', primaryColor: '#8a4b2a', secondaryColor: '#f0d9b5' },
  { id: 'evs', sport: 'hockey', abbr: 'EVS', name: 'Storm', city: 'Elk Valley', primaryColor: '#4a3f7a', secondaryColor: '#b9c4e0' },
] as const;

type Row = [first: string, last: string, jersey: number, aliases?: string[]];

/** Per team, in slot order: 6 forwards (two lines), 4 defensemen (two pairs), 2 goalies. */
const ROWS: Record<string, readonly Row[]> = {
  hcg: [
    ['Tavio', 'Brennholt', 11, ['brenny']], ['Oren', 'Kastelvik', 17], ['Milo', 'Vanterpool', 19],
    ['Casper', 'Ondrahan', 23], ['Ilkka', 'Morrowind', 27], ['Dax', 'Pellerose', 29],
    ['Soren', 'Quillfeather', 4], ['Bram', 'Halvenstad', 6], ['Yusef', 'Carrowgate', 44], ['Nils', 'Ferrowick', 55],
    ['Anders', 'Wolcombe', 31], ['Piet', 'Zarnecki', 35],
  ],
  nfx: [
    ['Joren', 'Ashgrove', 9, ['ashy']], ['Luka', 'Fennimore', 13], ['Emre', 'Stavrecki', 15],
    ['Kiran', 'Duskwell', 18], ['Matti', 'Orrenfeld', 21], ['Rhett', 'Calloway-Brisk', 24],
    ['Viggo', 'Thornquist', 3], ['Arlo', 'Mapleshaw', 5], ['Dimo', 'Vrancusi', 46], ['Ewan', 'Greaveling', 52],
    ['Tomas', 'Hollingvar', 30], ['Ruben', 'Iskander-Vale', 33],
  ],
  crm: [
    ['Cormac', 'Redfallow', 8, ['reds']], ['Henrik', 'Ulvenborg', 10], ['Paolo', 'Sestrieri', 14],
    ['Zane', 'Kettering-Moss', 16], ['Aksel', 'Drummond-Hale', 20], ['Noor', 'Valcourtney', 22],
    ['Gideon', 'Braskett', 2], ['Lasse', 'Northcutter', 7], ['Felix', 'Omarsson-Pike', 42], ['Iven', 'Craddock-Lune', 58],
    ['Marek', 'Sollowitz', 32], ['Ossian', 'Trevanny', 39],
  ],
  evs: [
    ['Kael', 'Winterbourne', 12, ['winter']], ['Remy', 'Dashworth', 25], ['Stellan', 'Myrvold', 26],
    ['Otto', 'Brisbourne', 28], ['Teemu', 'Larkspur', 36], ['Callan', 'Voss-Marlowe', 37],
    ['Idris', 'Penhallow', 41], ['Sami', 'Ravensmoor', 47], ['Jannik', 'Ostrowe', 53], ['Eero', 'Kilbarrow', 61],
    ['Benedek', 'Farrowgate', 1], ['Ludo', 'Ashcombe', 34],
  ],
};

const SLOTS = [
  ['C', 'Playmaking Center'], ['LW', 'Sniper Wing'], ['RW', 'Power Wing'],
  ['C', 'Two-Way Center'], ['LW', 'Grinder Wing'], ['RW', 'Depth Wing'],
  ['D', 'Offensive Defenseman'], ['D', 'Shutdown Defenseman'], ['D', 'Puck Mover'], ['D', 'Depth Defenseman'],
  ['G', 'Starting Goaltender'], ['G', 'Backup Goaltender'],
] as const;

export const HOCKEY_PLAYERS: readonly PlayerMeta[] = HOCKEY_TEAMS.flatMap((team) =>
  (ROWS[team.id] ?? []).map(([first, last, jersey, aliases], i): PlayerMeta => {
    const [position, archetype] = SLOTS[i]!;
    return {
      id: `${first}_${last}`.toLowerCase().replace(/[^a-z0-9_]/g, '_'),
      sport: 'hockey',
      name: `${first} ${last}`,
      shortName: last,
      teamId: team.id,
      position,
      jersey,
      aliases: aliases ?? [],
      archetype,
    };
  }),
);
