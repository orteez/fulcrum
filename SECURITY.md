# Security policy

## Reporting a vulnerability

Please don't open a public issue. Use GitHub's private form: [Report a vulnerability](https://github.com/orteez/fulcrum/security/advisories/new).

Include the version or commit, what an attacker can do, and the steps to reproduce it. This is a volunteer project, so there is no guaranteed response time. We will credit you in the advisory unless you ask us not to.

## Supported versions

Fixes go to the latest commit on `main`. There are no maintained release branches.

## What Fulcrum does and doesn't protect

Fulcrum is a read-only analytics server. By design it has **no authentication**: anyone who can reach it can read the dataset it serves. Put it behind a proxy that authenticates users if the data is private. See [Before you expose it](docs/OPERATIONS.md#before-you-expose-it).

In scope, for example:

- SQL injection, or reading files or data outside the loaded dataset
- Getting past the rate limiter, query deadline, or size and depth limits
- Error messages or logs that reveal SQL, file paths or secrets such as `LLM_API_KEY`
- Script injection in the web app, or in exported SVG or CSV files
- Replacing or corrupting a dataset without an explicit `FORCE_RESEED=1` or `--force`

Out of scope:

- Access to a server that was exposed without an authenticating proxy
- Effects of options whose name contains `UNSAFE`
- Flooding that needs more traffic than one server can take

The design behind these protections is in [ADR-0015](docs/adr/0015-api-error-semantics-and-edge-hardening.md), [ADR-0017](docs/adr/0017-dataset-integrity-and-atomic-seeding.md) and [ADR-0018](docs/adr/0018-resource-governance-and-query-limits.md).
