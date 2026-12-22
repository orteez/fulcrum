# ADR-0017: Dataset Integrity & Atomic Seeding

- **Status:** Accepted (amended by ADR-0024)
- **Date:** 2026-12-20
- **Deciders:** Fulcrum Engineering
- **Areas:** dataset-lifecycle

> **Amendment (ADR-0024):** `external` Parquet is now validated at boot, not trusted by file magic alone; `ingested` is a third manifest source, and an interrupted ingest is refused rather than replaced with synthetic data.

## Context

Expert review found that the dataset lifecycle was not crash-safe or honest about provenance:

- `writeDatasetToParquet` streamed four `COPY` statements straight to their final paths and `hasParquetDataset` only checked that the files existed. A `SIGTERM` during the first seed left a 0-byte `events.parquet`; the next boot saw four files, skipped seeding, and crash-looped forever on DuckDB's "No magic bytes".
- `index.ts` registered signal handlers only after `await createServer(...)`, i.e. after the seed, so the seed was the one phase that could not be shut down cleanly. Shutdown also had no re-entrancy guard or deadline.
- Two replicas starting against one volume both seeded and raced to overwrite each other's files.
- Auto-seed ran whenever files were missing, so a mistyped `DATA_DIR`, a half-restored volume or a mounted real dataset could be silently overwritten or shadowed by synthetic data, and nothing in `/api/health` said the data was synthetic.
- `FulcrumQueryRunner.create` leaked its DuckDB instance on any boot failure.
- The seed runs inside server boot (port closed ~8s by default, ~101s at 9x scale) while the Docker `start-period` was 25s.

## Decision

1. **Atomic writes + manifest last** (`packages/engine/src/generator.ts`, `dataset.ts`). Each Parquet file is written into a private `.seed-<pid>-<rand>/` directory inside the data dir, each file is `fsync`ed and its size and `sha256` recorded, then the files are renamed into place in one synchronous block and `MANIFEST.json` (`schemaVersion`, `generatorVersion`, `source`, `seed`, `games`, row counts, per-file `bytes` + `sha256`) is written LAST via temp-file + rename. A `.seed-in-progress` marker brackets the rename block so a crash inside it is recognisable as "our own interrupted seed".
2. **Readiness requires the manifest.** `hasParquetDataset` is true only for a parseable manifest at the supported `schemaVersion` whose files exist and match the recorded sizes. `inspectDataset` classifies a directory as `empty | valid | version-mismatch | external | interrupted | invalid`; zero-byte or torn Parquet (checked via the `PAR1` magic) can never be `external`. `verifyManifestChecksums` performs the full sha256 audit (tests and operators; not on the boot path).
3. **Seed policy** (`bootstrap.ts: ensureDataset`). Auto-seed happens only for an `empty` directory (dot-entries such as `.seed-*`, the lock and `lost+found` do not count) or an `interrupted` seed of ours. A non-empty directory without a valid manifest is never overwritten: complete external Parquet is served as `source: 'external'`; anything else fails with a message naming `FORCE_RESEED=1`. Env `AUTO_SEED` (normalized with `.trim() || undefined`; `0` forbids seeding) and `FORCE_RESEED=1` (wipe dataset files + regenerate, one boot) implement this. Synthetic seeding logs a loud `SYNTHETIC DATA` line.
4. **Exclusive seed lock with stale recovery.** `.seed.lock` is created with `open('wx')` (`{pid, host, startedAt}`). A lock is stale when its owner pid is dead on the same host, or its mtime is older than 10 minutes (the seed blocks the event loop, so no heartbeat is relied on). Losers poll until the manifest validates (default 5 min timeout, then an actionable error) and then use the winner's dataset; if the winner dies, a loser takes over. Stale `.seed-*` temp dirs are swept under the lock.
5. **Signals before seeding.** `packages/api/src/lifecycle.ts` provides an idempotent shutdown controller (re-entrancy guard, 10s forced-exit watchdog, an `AbortSignal` passed through `createServer` -> `ensureDataset` -> `writeDatasetToParquet`). `index.ts` installs `SIGTERM`/`SIGINT` handlers before boot; a signal mid-seed aborts at the next await, removes the temp dir, releases the lock, and exits 0. `SIGKILL` cannot be handled, but leaves only `.seed-*` debris and a dead-pid lock that the next boot recovers from.
6. **Provenance in `/api/health`**: `dataset.source` (`synthetic | external | ingested`) and, with `HEALTH_DETAIL=1` and `?detail=1` (ADR-0015), the manifest's `schemaVersion/generatorVersion/seed/games/createdAt`. Health also runs `SELECT 1` through `runQueryAll`, answering `503 {status:'degraded'}` when DuckDB is unreachable.
7. **Versioning.** A manifest `schemaVersion` mismatch, or a `generatorVersion` mismatch on synthetic data, fails fast with a message instead of serving possibly incompatible rows; explicit reseed (`FORCE_RESEED=1`, or `pnpm seed --force`) is the documented path. The legacy-Parquet fallback (no `defense_context_flags`) is kept, now logs a warning, and is covered by a dedicated test asserting it equals the current dual-perspective data; the `COALESCE(opp.context_flags, s.context_flags)` tail only applies to stints with no mirrored opponent stint.
8. **`FulcrumQueryRunner.create` closes the DuckDB instance on any failure** (`create` -> `init` split with `try/catch`).
9. **Deployment.** `pnpm seed` (compiled: `node packages/engine/dist/seed.js`) is idempotent, lock-protected and is the production init step; boot-time auto-seed remains for local use. The Docker `HEALTHCHECK` `start-period` is 120s. `docker-compose.yml` uses a named volume (bind mounts need `chown 1000:1000`).

## Consequences

### Positive
- A kill at any instant leaves either the previous valid dataset or an empty/recoverable directory; the crash-loop class is gone.
- Concurrent replicas seed exactly once; real data is never silently replaced by synthetic data; operators can see which they are serving.
- Boot failures no longer leak DuckDB memory; shutdown during a seed is clean and bounded.

### Trade-offs
- `external` datasets (user-supplied Parquet without a manifest) have their contents validated at boot (ADR-0024) but no recorded sizes to compare with; add a manifest (`source: 'external'`) to get size checks.
- Boot validates sizes, not hashes (hashing 100s of MB on every boot is wasteful); a same-size corruption is only caught by `verifyManifestChecksums`.
- A `SIGKILL` between the first rename and the manifest write is recovered automatically only because of the `.seed-in-progress` marker; a `SIGKILL` of an unrelated writer that bypasses `ensureDataset` is not.
- `generatorVersion` must be bumped by hand when generator output changes (guarded by the ADR-0010 fingerprint test).

## Measurables & Verification

- `packages/engine/src/__tests__/integrity.test.ts`: atomic layout and manifest contents; zero-byte `events.parquet` rejected; same-size bit-flip caught by the checksum verifier; AUTO_SEED/FORCE_RESEED policy; version mismatch; 4 concurrent `ensureDataset` calls seed exactly once; stale-lock recovery; and two real child-process tests (`SIGTERM` mid-seed exits 0 with an empty dir; `SIGKILL` mid-seed is recovered by the next boot).
- `packages/engine/src/__tests__/governance.test.ts`: the legacy-Parquet COALESCE fallback is exercised and warned.
- `packages/api/src/__tests__/governance.test.ts`: `/api/health` provenance + 503 on DuckDB failure; non-empty dir never overwritten; shutdown controller re-entrancy and forced-exit watchdog.
- `pnpm eval` gate "Integrity & Governance Audit" re-asserts the zero-byte rejection and no-silent-overwrite invariants on every run.
- `scripts/docker-smoke.sh` runs the hardened container, sends `SIGTERM` during the first-boot seed, asserts exit 0 and an empty volume, then restarts on the same volume.

## Amendment (2026-12-21): restart-safe seed lock, durability, external datasets

An independent review found that decision 4 deadlocked a restarted container and that two durability gaps remained.

- **A restarted container was blocked by its own lock.** The lock held only `{pid, host}`. In Docker the entrypoint is pid 1 and the hostname survives `docker restart`/`docker start`, so after a `SIGKILL` mid-seed the new incarnation found `{pid: 1, host: same}`, saw a "live" owner (itself) and waited up to the 10 minute `staleMs` while the 5 minute wait timeout crash-looped the boot. The lock now also stores a per-process random `nonce` and a per-acquisition `token`. Same host + same pid + a different (or missing) nonce is a previous incarnation and is stale immediately; same host + another dead pid is stale; everything else (live pid, other host, torn file) is stale only when the heartbeat stopped: the owner `utimes()` the lock every 15s while seeding and a lock is abandoned after `staleMs` (10 min) without a heartbeat, so a long seed is never stolen from a live owner.
- **Takeover is atomic.** A waiter that judges a lock stale serialises on a `.seed.lock.takeover` guard, re-reads the lock under it (it must still carry the token it judged), moves it aside with a unique name (`rename`), re-verifies the moved file and puts a fresh lock back if it displaced one by mistake; then it retries `open('wx')`. Two waiters can therefore never both become the seeder. `release()` and the heartbeat act only on a lock whose token is ours, so a displaced owner can never delete its successor's lock. `docker-compose.yml` adds `init: true` (tini as pid 1) and `stop_grace_period: 60s`.
- **Directory fsync.** `fsyncDir` runs after the marker write/clear, after the commit renames and inside `writeFileAtomic`, so a power loss cannot resurrect a pre-rename name. The temp dir, DuckDB instance and connection in `writeDatasetToParquet` are created inside the `try`, so a failure while starting DuckDB no longer leaks `.seed-*`.
- **Auto-wipe invariant.** `interrupted` (and therefore an automatic wipe + reseed) now requires the seed-in-progress marker AND an absent manifest. The commit phase removes the manifest before the first rename and writes it last, so a present manifest next to the marker means a stale marker (crash between `writeManifest` and `clearSeedInProgress`); a later size mismatch is then `invalid` and needs `FORCE_RESEED=1` instead of being silently wiped.
- **External pre-manifest datasets** are still served (never auto-migrated) but now log one `WARN` and expose `dataset.warnings` (`/api/health?detail=1`, `HEALTH_DETAIL=1`). Their contents are validated since ADR-0024; sizes and checksums still cannot be.

Limitations: a same-host lock whose pid is dead is recovered immediately even if the "dead" owner is in another PID namespace sharing the hostname and volume (give replicas distinct hostnames); the heartbeat cannot fire while a synchronous generator step blocks the event loop, which `staleMs` (10 min) covers.

Verification: `packages/engine/src/__tests__/integrity.test.ts` (same-pid/foreign-nonce lock; the former "times out on a live same-pid lock" assertion encoded the bug and now uses a real held lock; heartbeat; 8 racing waiters with mutual exclusion; 4 REAL processes seeding exactly once, also against a dead incarnation's lock; a live foreign process is never stolen from; marker invariant; temp dir cleanup; dir fsync; external warnings), the `Integrity & Governance Audit` eval gate, and `scripts/docker-smoke.sh` (`SIGKILL` mid-seed then `docker start` of the same container).
