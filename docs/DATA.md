# Using real data

No real data ships with Fulcrum and nothing is downloaded or scraped. You supply files you are entitled to use (see [ADR-0024](adr/0024-real-data-ingestion-and-external-dataset-validation.md), which also lists the limits).

```bash
pnpm ingest nba-csv path/to/source-dir --out ./data --force
# then restart the server: a running one keeps the old data in memory
```

The uncertainty constants behind the constant-sigma intervals were measured on the synthetic generator. On any other data, measure them first; until then those numbers are shown muted and are never flagged (ADR-0019 Amendment B):

```bash
pnpm calibrate ./data   # writes ./data/CALIBRATION.json; restart the server
```

It needs at least 30 games and 1000 stints.

`--out` defaults to `DATA_DIR`, then `./data`. Without `--force` a non-empty directory is left alone. The write is atomic with a `MANIFEST.json` (`source: "ingested"`); if it is interrupted mid-commit the server refuses to boot until you re-run it.

## The `nba-csv` layout

A directory of five CSV files with header rows (a complete fabricated example is in `packages/ingest/fixtures/mini-league`). Ids use `A-Z a-z 0-9 _ -`.

| File | Columns |
| --- | --- |
| `teams.csv` | `id,abbr,name,city,primary_color,secondary_color` (colors `#rrggbb`) |
| `players.csv` | `id,name,short_name,team_id,position,jersey,aliases,archetype` (`aliases` are `;`-separated) |
| `games.csv` | `game_id,date,season,game_type,home_team_id,away_team_id` (`date` `YYYY-MM-DD`, `game_type` `regular` or `playoffs`) |
| `starters.csv` | `game_id,period,team_id,player_ids` (five `;`-separated ids; period 1 required, later periods carry over if omitted) |
| `pbp.csv` | `game_id,seq,period,clock,event_type,team_id,player_id,player_in_id,made,points,x,y` |

`seq` orders rows within a game. `clock` is time remaining (`M:SS` or `M:SS.f`; periods past 4 are 5-minute overtimes). `event_type` is `shot` (`made` 0/1, `points` 2/3, `x` -25..25 and `y` 0..47 in half-court feet with the hoop at `0,4.75`), `free_throw` (`made`), `turnover`, `rebound` (`player_id` may be empty), or `substitution` (`player_id` leaves, `player_in_id` enters).

`points` is authoritative: a shot whose coordinates sit on the other side of the three-point line is moved to the matching zone, and ingest reports how many. `home_team_id` becomes the `home` filter, and `season` can be filtered ("2025-26 season") ([ADR-0029](adr/0029-real-data-shot-value-home-and-season.md)).

## The `nba-live` layout

NBA live play-by-play as published by [shufinskiy/nba_data](https://github.com/shufinskiy/nba_data): `cdnnba_<year>.csv` (the plays) with `shotdetail_<year>.csv` (dates, home team, full names), plus the `_po_` pair for playoffs, where `2025` means 2025-26. Put them in one directory, or one folder below it (as the archives unpack). The repository's code is Apache-2.0; the data is the NBA's, so check you may use it. Keep it outside this repository.

```bash
mkdir -p ~/nba-source && cd ~/nba-source
for n in cdnnba_2025 cdnnba_po_2025 shotdetail_2025 shotdetail_po_2025; do
  curl -sSfL https://github.com/shufinskiy/nba_data/raw/main/datasets/$n.tar.xz | tar -xJ
done
cd - && pnpm ingest nba-live ~/nba-source --out ~/nba-dataset
pnpm calibrate ~/nba-dataset
DATA_DIR=~/nba-dataset pnpm dev
```

One season takes about 75 s and 1.6 GB of memory to ingest. Limits: period-start lineups are inferred, positions and jersey numbers are blank, and games that cannot be reconstructed are skipped with a warning (7 of 1290 in 2025-26); ingest fails if more than 5% are.

Other layouts need their own `DatasetAdapter` (`packages/ingest/src/types.ts`).

## Bringing your own Parquet

A directory with the four Parquet files and no manifest (or a manifest with `source: "external"`) is validated at boot (columns, ids, lineup sizes, overlaps, dates, flags). Errors stop the boot; warnings appear in `/api/health?detail=1`. `EXTERNAL_DATASET_UNSAFE_SKIP_VALIDATION=1` serves it anyway.
