# Contributing to Fulcrum

Bug reports, fixes, documentation and new data adapters are all welcome. For a large change, open an issue first so we can agree on the approach before you spend time on it.

By contributing you agree that your work is released under the [MIT License](LICENSE). Please follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Set up

You need Node 22 or later and pnpm 10. No database, API key or network access is needed after installing.

```bash
git clone https://github.com/orteez/fulcrum.git
cd fulcrum
pnpm install
pnpm test     # runs from source, no build needed
pnpm dev      # app on http://localhost:5173
```

## Make a change

1. Find the code in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). If it is in a critical area, read what the area guarantees and the decision records it lists.
2. Skim the rules in [AGENTS.md](AGENTS.md) for that part of the code. It is written for coding agents but applies to everyone; most rules exist because of a real bug.
3. Write a test that fails without your change.
4. Run the full check. CI runs the same command:

   ```bash
   pnpm check   # build, typecheck, lint, test, eval gates
   ```

   Some gates measure latency. If one fails on a busy machine, run it again when the machine is idle before looking for a cause.
5. Open a pull request against `main`. Keep it to one subject and say how you checked it.

If you change the `Dockerfile`, startup or seeding, also run `scripts/docker-smoke.sh` (needs Docker).

## Decision records

Write or update a record in `docs/adr/` when you change a guarantee, a public contract, a dependency between packages, or a statistical method. A bug fix that restores documented behaviour doesn't need one.

- **New record:** copy [0000-template.md](docs/adr/0000-template.md), take the next number, and add it to [INDEX.md](docs/adr/INDEX.md). Name its critical areas in the `Areas` line, and list it under those areas in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
- **Changing an earlier decision:** set the earlier record's status to `Accepted (amended by ADR-XXXX)` in the file and the index, and correct the sentence that is no longer true.

`pnpm adr:check` tells you what is missing.

## Data

Never commit real play-by-play data, or anything you don't have the right to redistribute. Fixtures must be made up. To support another source, write a `DatasetAdapter` ([docs/DATA.md](docs/DATA.md)) and test it on a fabricated sample.

## Tools and AI assistants

You may use coding assistants. You are responsible for what you submit: understand it, test it, and be ready to explain it.

## Reporting problems

Use the issue templates. For anything security-related, follow [SECURITY.md](SECURITY.md) instead.
