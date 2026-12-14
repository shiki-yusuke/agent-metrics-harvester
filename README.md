# agent-metrics-harvester

A reference harvester for the [`agent-metrics/v1`](https://github.com/shiki-yusuke/ai-agent-skills-playbook/blob/main/docs/protocols/agent-metrics-v1.md)
protocol: it collects AI-coding-agent token/cost telemetry that a pipeline
already posts as a hidden marker on a GitHub PR/issue comment, and turns it
into a queryable JSONL or SQLite store — without ever requiring a
developer-held credential. A second, read-only binary, `agent-metrics-report`
(see [below](#agent-metrics-report-cost-per-merged-pr)), reports estimated
cost per merged PR over that same store.

This repository implements exactly one thing: the harvester side of the
protocol, plus a reference report built on top of it. The marker format, the
upsert-key recipe, the trust model, and the
conformance fixtures it is tested against all live in
[`ai-agent-skills-playbook`](https://github.com/shiki-yusuke/ai-agent-skills-playbook)'s
[`docs/protocols/agent-metrics-v1.md`](https://github.com/shiki-yusuke/ai-agent-skills-playbook/blob/main/docs/protocols/agent-metrics-v1.md)
and [`contracts/agent-metrics/v1/`](https://github.com/shiki-yusuke/ai-agent-skills-playbook/tree/main/contracts/agent-metrics/v1) —
that is the normative contract; this repository vendors a copy for
conformance testing (see [`test/contract/vendor/UPSTREAM.md`](test/contract/vendor/UPSTREAM.md))
but does not redefine it.

## Where this fits

This repository is one stage in a public reference pipeline. Each repository
in it owns exactly one responsibility, and none of them duplicate another's:

```
agent-cost                  local Claude Code / Codex log measurement
        │
        ▼
spec-lane                   delivery control, activity attribution, and
                             agent-metrics:v1 payload emission
        │
        ▼
agent-metrics:v1            hidden marker on a GitHub PR/issue comment
        │
        ▼
agent-metrics-harvester     trust check, collection, storage   <- this repo
        │
        ▼
JSONL / SQLite store
        │
        ▼
agent-metrics-report        aggregate reporting (cost per merged PR)
```

- The `agent-metrics:v1` protocol itself — the marker format, upsert-key
  recipe, and conformance fixtures — is normative in
  [`ai-agent-skills-playbook`](https://github.com/shiki-yusuke/ai-agent-skills-playbook),
  frozen at tag
  [`agent-metrics-v1.0.0`](https://github.com/shiki-yusuke/ai-agent-skills-playbook/releases/tag/agent-metrics-v1.0.0).
  This repository is a *reference* harvester, not the protocol owner.
- [`spec-lane`](https://github.com/shiki-yusuke/spec-lane) is a *reference
  emitter* for that same protocol (`lane emit-metrics`) — one possible
  producer of the markers this harvester consumes. Nothing here is
  spec-lane-specific: any emitter that posts a conformant marker works.
- This repository owns collection and storage only. It does not measure
  token usage itself (that's `agent-cost`, run locally by an emitter), and it
  does not decide what a delivery workflow should attribute a change to
  (that's `spec-lane`). It also does not aggregate across periods or teams —
  that is `agent-metrics-report`'s job, described [below](#agent-metrics-report-cost-per-merged-pr).

## What it does

1. An emitter (e.g. a delivery pipeline, a review bot) posts a PR/issue
   comment that already contains a hidden HTML-comment marker:
   `<!-- agent-metrics:v1 payload_b64=... sha256=... -->`.
2. This harvester scans a repository's issue/PR comments (repo-wide, not
   PR-by-PR), decodes and independently re-verifies every marker it finds,
   authenticates the comment's actual author against an allowlist, and
   upserts the resulting token/cost record into a JSONL or SQLite store.
3. A cursor (per-repository watermark) tracks how far the harvester has
   gotten, so a scheduled run only fetches what's new since last time.

No step in this pipeline needs a developer to run a tool, hold an API key, or
remember to report anything.

## Why "harvester," not "sync" or "bot"

Nothing here writes back to GitHub, resolves anything, or acts on a PR. It
only reads comments and writes to its own store. That asymmetry is
deliberate — see the trust model below.

## Install

This package is **not published to the npm registry** (`package.json` is
`private: true` on purpose) — it is distributed as source in this public
repository, plus the GitHub Action wrapper described below. Building and
running the CLI from source requires Node.js 22.14.0 or later. (better-sqlite3 13 needs Node-API 10, available from 22.14.0.) Node.js 18 and
20 have reached end of life. To build from source, run:

```bash
git clone https://github.com/shiki-yusuke/agent-metrics-harvester.git
cd agent-metrics-harvester
npm install
npm run build
```

This produces `dist/src/cli/main.js` and `dist/src/cli/report-main.js`,
runnable directly with Node. The two `bin` entries
(`agent-metrics-harvester`, `agent-metrics-report`) resolve if you `npm link`
this checkout locally — there is no `npm install -g` / `npx` path from the
registry, since nothing is published there. Most CI usage doesn't need this
step at all: see [GitHub Action](#github-action) below.

## CLI usage

```bash
node dist/src/cli/main.js \
  --repo octo-org/example-repo \
  --store jsonl \
  --store-path ./data/agent-metrics-store.jsonl \
  --allowed-login "spec-lane-bot[bot]" \
  --allowed-app-slug "my-ci-app" \
  --lookback-days 30 \
  --max-api-requests 500 \
  --rate-limit-floor 200 \
  --max-runtime-seconds 240
```

| Flag | Meaning |
|---|---|
| `--repo <owner/repo>` | Repeatable. At least one required. |
| `--store <jsonl\|sqlite>` | Store backend. Default `jsonl`. |
| `--store-path <path>` | Required. File path for the store. Must not contain a `..` segment (rejected outright) -- the Action wrapper builds its actual path by concatenating this onto the state checkout's own directory, and a `..` there would escape it. Absolute paths are fine. |
| `--allowed-login <login>` / `--allowed-app-slug <slug>` | Repeatable. At least one of either is required — see [Trust model](#trust-model). |
| `--initial-since <ISO8601>` / `--lookback-days <n>` | One is required on a repository's *first* run (no checkpoint yet exists). A first run never silently full-scans a repository's entire comment history. |
| `--overlap-seconds <n>` | How far behind the last watermark to re-fetch, to tolerate clock/pagination skew. Default 300. |
| `--max-api-requests <n>` / `--rate-limit-floor <n>` / `--max-runtime-seconds <n>` | Safety valves — see below. |
| `--github-token <token>` | Defaults to `$GITHUB_TOKEN` / `$GH_TOKEN`. |
| `--github-base-url <url>` | For GitHub Enterprise Server. |
| `--max-pages-per-fetch <n>` | Caps pagination per repository per run (independent of the request/runtime valves). |

Each invocation prints a human-readable per-repository summary to `stderr`
and exactly one JSON summary line to `stdout` (consumed by the GitHub Action
wrapper — see below).

## Authentication and token scope

Section 7 of the protocol is explicit: **`sha256` in the marker is a
checksum, not a signature.** It proves a comment wasn't corrupted; it proves
nothing about who posted it. This harvester never treats a decoded payload's
own contents as proof of where it's allowed to land — trust is entirely a
transport-layer decision:

- The comment's actual author (`--allowed-login`) or the GitHub App that
  posted it (`--allowed-app-slug`) must be on an explicit allowlist. There is
  no "trust everyone" default — the CLI refuses to start without at least one
  of these configured.
- The payload's own `repository`/`change` fields are cross-checked against
  the repository/issue the comment actually appeared on. A payload claiming
  to be about a different repository or PR than the one it's attached to is
  rejected.
- The comment author is used once, for that check, and is never written to
  the store (protocol section 7 forbids it as a MUST).

**Token recommendation, in order:**

1. **GitHub App installation token** — scoped to exactly the repositories the
   app is installed on, short-lived, revocable independently of any person's
   account. Preferred.
2. **Fine-grained personal access token** — scoped to the specific
   repositories/permissions this harvester needs (`issues: read` on every
   harvested repo; `contents: write` on the state repository). Second choice.
3. **`GITHUB_TOKEN` (Actions' own default token)** covers *only* the
   repository the workflow runs in. It cannot read comments on any other
   repository, so it is unsuitable the moment `repos` names more than the
   current repository.

## GitHub Action

Requires Actions runner 2.327.1 or newer (the action runs `actions/setup-node` v7). GitHub-hosted runners already satisfy this; self-hosted runners may need an update.

```yaml
name: agent-metrics-harvest
on:
  schedule:
    - cron: "17 */4 * * *"   # every 4 hours -- see "Scheduling" below
  workflow_dispatch: {}

concurrency:
  group: agent-metrics-harvest
  cancel-in-progress: false   # let an in-flight run finish; never overlap two writers

jobs:
  harvest:
    runs-on: ubuntu-latest
    steps:
      - uses: shiki-yusuke/agent-metrics-harvester@v1
        with:
          repos: |
            octo-org/example-repo
            octo-org/another-repo
          allowed-app-slugs: |
            my-ci-app
          lookback-days: "30"   # first run only; subsequent runs use the stored cursor
          github-token: ${{ secrets.HARVESTER_TOKEN }}
```

The action is a thin wrapper: it checks out the state branch, builds and
runs the CLI (all collection/accept/reject logic lives there, not in this
YAML), and commits the state branch back — **only if something changed**. See
[`action.yml`](action.yml) (at the repository root, so `uses:
shiki-yusuke/agent-metrics-harvester@v1` resolves) and the scripts it calls
under [`action/`](action).

The composite action now sets up Node.js 24 (previously 20). This updates
`PATH` for the rest of the calling job, so later steps that invoke `node`
or `npm` use Node.js 24. If a later step needs a different version, add
`actions/setup-node` after the harvester step.

### Scheduling

A schedule on the order of a few hours, plus `workflow_dispatch` for
on-demand runs, is the supported pattern. This harvester does not offer
sub-minute scheduling — GitHub Actions' own `schedule` trigger doesn't
guarantee minute-level precision either, and a harvester polling that
aggressively is solving a freshness problem this protocol was never designed
to promise (it is a scheduled-harvester pattern, not a webhook).

### State branch

The store and its cursor live together on a dedicated **orphan branch**
(`agent-metrics-state` by default), never on the repository's default
branch. This keeps a JSONL/SQLite data file out of the codebase's normal
history and diff noise entirely. Concretely:

- The state branch holds *only* the store file (plus a README the action
  itself writes on first run). It has its own linear commit history,
  disconnected from the default branch's.
- **SQLite's binary file is never committed.** If you pass `--store sqlite`,
  point `store-path` somewhere the Action's own workflow treats as a
  throwaway working file, not the state branch — the state branch pattern
  above is built and tested for the JSONL backend; SQLite is intended for
  local use and for a future always-on runner process, not for a
  git-committed artifact (see [CHANGELOG](CHANGELOG.md)).
- The Action's `concurrency` group (set in *your* calling workflow — the
  action wrapper cannot set this on your behalf) ensures a single writer at a
  time. `commitBatch` (see [Architecture](#architecture)) also enforces this
  defensively at the store layer: a stale expected-checkpoint is rejected
  even if two writers somehow ran concurrently anyway.
- Store and cursor are written together in one `commitBatch` call and
  committed to the state branch as one git commit — there is no way for the
  action to observe "cursor advanced, but the corresponding data didn't
  land," in git history or inside the store file itself.

### Private repositories

If any repository in `repos` is private, put the state branch in a
**dedicated private repository** via the `state-repository` input, rather
than the (possibly public) repository being harvested. The harvester's own
token-scope guidance above already narrows what the token can read; this is
the equivalent narrowing for what can read the *harvested data* back out.

### Cost/traffic-limiting safety valves

A harvester that fetched an entire repository's comment history on every
run, or retried a rate-limited request forever, would be its own outage. All
of the following exist to bound one run, not to be tuned for peak
performance:

- **`--max-api-requests`**: hard stop after this many GitHub API requests,
  mid-pagination if necessary. The comments already fetched are still
  processed and committed; the next run picks up where this one left off.
- **`--rate-limit-floor`**: stop once GitHub's `x-ratelimit-remaining` header
  reaches this value, leaving headroom for anything else sharing the same
  token's rate limit budget.
- **`--max-runtime-seconds`**: hard wall-clock stop, independent of the
  above.
- **403 (secondary rate limit) / 429**: bounded exponential backoff (default
  5 attempts); once exhausted, the run stops cleanly rather than retrying
  forever.
- **`since` + overlap, not a full scan**: every run after the first fetches
  only `watermark − overlap` onward (`--overlap-seconds`, default 300s) —
  never the whole comment history. A first run requires an explicit
  `--initial-since`/`--lookback-days` bound for the same reason.
- **Per-URL ETag**: an unchanged comment page short-circuits to a 304 with
  zero further processing.
- **Per-`(repository, commentId, verified sha)` skip**: a comment already
  fully processed in a previous run (even one refetched again by the overlap
  window) is skipped without re-parsing or re-validating it.

None of these are cleverness for its own sake — each one is here because
omitting it turns "poll a few PRs every few hours" into either an outage risk
or an unbounded bill.

## Architecture

```
src/
  protocol/      marker decode, sha256/base64 verification, RFC 8785 JCS
                  upsert_key recomputation, schema validation, personal-
                  dimension scan -- pure functions, no I/O.
  application/    per-repository harvest orchestration: fetch -> decode ->
                  trust-check -> Goodhart re-check -> one atomic commit.
                  Safety valves and correction ordering live here too.
  sources/github/ repo-wide issue-comments client (plain fetch, ETag,
                  bounded 403/429 backoff) and the CommentSource adapter.
  stores/jsonl/   append-only JSONL journal; commitBatch = snapshot+cursor
                  lines followed by one checkpoint line, replayed on load
                  with any incomplete trailing batch discarded. journal.ts's
                  replay is also reused, read-only, by the report tool below.
  stores/sqlite/  the same Store interface via better-sqlite3; commitBatch =
                  one transaction (checkpoint CAS check + upserts + cursor
                  advance), rolled back atomically on any failure.
  report/         agent-metrics-report's own domain logic (period
                  resolution, team-config, PR-metadata cache, the
                  cost-per-pr metric, A/B comparison, renderers) -- see
                  "agent-metrics-report" below. Reads via SnapshotReader,
                  never touches Store or the harvest CLI's contract.
  cli/            argument parsing and wiring for both binaries -- no
                  protocol/store/report logic of its own.
action/           Scripts the Action wrapper calls: checkout/state-restore ->
                  CLI -> commit, and nothing else. action.yml itself lives at
                  the repository root (required for `uses: owner/repo@ref`
                  to resolve), not in this directory.
test/contract/    conformance against the vendored agent-metrics/v1 fixtures.
test/unit/        crash injection (both stores), store parity (JSONL vs
                  SQLite under an identical operation sequence), the
                  harvest orchestration's own accept/reject/skip paths, and
                  the report tool's own unit/integration coverage.
test/e2e/         offline end-to-end: a fake, network-free GitHub source
                  serving real vendored fixture markers through the real
                  orchestration into both real store backends.
```

The `Store` interface is deliberately four operations, no more:

```ts
readCheckpoint(source)
hasSeenMarker(repository, commentId, markerSha)
readSnapshot(upsertKey)
commitBatch(expectedCheckpoint, nextCheckpoint, snapshots, rejections)
```

`commitBatch` is the one write path, and it is one atomic unit: a store
implementation can never observably advance its cursor without the
corresponding snapshots (and vice versa) having actually landed. See
`test/unit/*-crash-injection.test.ts` for the property this guarantees and
how each backend proves it.

## agent-metrics-report: cost per merged PR

A second, read-only binary in this same package: `agent-metrics-report
cost-per-pr` reads the same JSONL/SQLite store `agent-metrics-harvester`
writes and reports **estimated AI-assisted-coding cost per merged PR** for a
calendar month or ISO week. It never writes to that store, never changes the
harvest CLI's contract, and never introduces a fifth `Store` operation — it
reads through a separate, additive `SnapshotReader` (one method:
`listCurrentSnapshots`).

```bash
node dist/src/cli/report-main.js cost-per-pr \
  --store-path ./data/agent-metrics-store.jsonl \
  --repo octo-org/example-repo \
  --month 2026-07 \
  --compare-month 2026-06 \
  --timezone Asia/Tokyo \
  --metadata-cache ./data/pr-metadata-cache.json \
  --format markdown
```

### Metric definition

```
merged_pr_count            = unique (repository, pr_number) merged in [start, end)
                              for the explicitly given repository set -- including
                              merged PRs that have no cost snapshot at all.
known_estimated_cost_usd   = sum of priced records' estimated_cost_usd, from every
                              *current* snapshot whose OWN generated_at falls in
                              [start, end) -- regardless of whether that snapshot is
                              linked to a PR, linked to a PR that's still open, or
                              linked to a PR that merged in a different period.
```

The denominator and numerator are deliberately independent: they come from
different data sources (a PR-metadata cache vs. the harvest store) and are
checked against the period on different timestamps (`merged_at` vs. the
snapshot's own `generated_at`). A merged PR with zero snapshots still counts
in the denominator; an unlinked or still-open-PR-linked snapshot still counts
in the numerator.

If there is any data-quality gap in scope — an `unpriced`/`unknown` record, a
`priced` record missing its cost figure, or `partial`/`no_data` coverage —
`estimated_cost_per_merged_pr_usd` is `null` and
`estimated_cost_per_merged_pr_lower_bound_usd` is reported instead (the known
cost can only be an undercount, never an overcount, so it's always a valid
lower bound). Nothing missing is ever silently treated as `$0`.

`--repo` (repeatable) or `--team-config <file>` selects the repository set —
never inferred from what happens to be in the store. `--team-config`'s file
format is a **fixed, hand-rolled shape**, not general YAML (this project
takes no runtime dependency beyond `better-sqlite3`, so there's no YAML
library to parse arbitrary YAML with):

```yaml
version: 1
teams:
  - name: platform
    repositories:
      - octo-org/repo-a
      - octo-org/repo-b
  - name: growth
    repositories:
      - octo-org/repo-c
```

A repository may belong to at most one team in the file. `--team <name>`
selects which team's repositories to use when a config defines more than
one; it's optional when the file defines exactly one.

### Honesty fields (always present in the JSON output)

Every report carries a `status` — one of `ok_observed`, `partial_cost`,
`no_telemetry`, `metadata_incomplete`, `insufficient_sample`,
`zero_denominator` — plus a full breakdown under `honesty`: snapshot
counts by coverage status, linked-vs-unlinked snapshot/cost split,
record counts and token totals by pricing status, a
`priced_missing_cost_count`, omission counts by reason, PR-metadata
cache completeness/as-of/API-request-count, and a deterministic
`input_fingerprint` (a hash of exactly which snapshots — by upsert_key and
their marker's verified sha256 — and cache version fed the result, so the
same inputs always reproduce the same fingerprint and the same numbers).
`quality_status` is always the literal `"not_measured"` — this report never
claims anything about code quality, in either direction.

There is no per-PR or per-person breakdown anywhere in the output — group-by
is restricted to `{repository, team, period}` by construction (there is no
generic `--group-by` flag, and no `--author`/`--reviewer` filter exists to
even try).

Withholding a headline number is treated as a feature, not a gap to fill in
later: when the merged-PR sample in scope is too small to be meaningful
(`insufficient_sample`), the derived headline is `null` rather than a number
computed from too little data. The point of this report is not "always
produce a number" — it's "never produce a number that would mislead." See
the code and tests under `src/report/` and `test/unit/cost-per-pr*` for the
exact threshold and precedence rules.

### A/B comparison and its correlation caveat

`--compare-month`/`--compare-week` compares the primary period (`--month`/
`--week` — the period being *evaluated*) against an earlier baseline. Each
metric's improvement percentage is sign-normalized so a positive number
always means "actually got better," and nulls independently (with a reason:
`value_unavailable`, `insufficient_sample`, or `baseline_zero`) rather than
ever dividing by zero or reporting a number from too small a sample. The two
periods must share the same timezone, bucket kind, repository set, and
team-config hash, or the command errors outright rather than showing a
misleading comparison.

A rendered Markdown comparison always ends with two fixed sentences (never
paraphrased, never omitted):

> これは記述的な期間比較であり、AI利用による因果効果を示すものではない。品質は本レポートでは未測定。

("This is a descriptive period comparison, not evidence of a causal effect
from AI usage. Quality is not measured by this report.")

### Cost-control safety valves

The same philosophy as the harvester's own (`--max-api-requests`,
`--rate-limit-floor`, `--max-runtime-seconds`), applied to the PR-metadata
fetch: GitHub Search API queries are bulk (never one request per PR), a
window reporting more than 1000 total results is bisected rather than
falling back to per-PR fetching, and any incompleteness — `incomplete_
results`, a safety-valve stop, or an unsplittable oversized window — marks
that metadata (and therefore the headline `merged_pr_count`) as
`metadata_incomplete` rather than reporting a number that might be wrong.
`--metadata-mode cache-only` never touches the network at all; a fully-
covered *past* period (never a still-open current one) is served from cache
without any request even in `auto` mode.

## Dashboard

`agent-metrics-dashboard` renders one static, zero-dependency HTML page —
five panels (cost, forecast calibration, attribution, freshness, model
cohort), CSS bars instead of a chart library, no CDN, light/dark via
`prefers-color-scheme` — from this repository's own `metrics-data` branch.
`.github/workflows/dashboard.yml` is the primary runner (daily schedule +
`workflow_dispatch`); a local cron is never the system of record.

### Data flow

```
watched repos' PR/issue comments
        |
        v   agent-metrics-harvester (root action.yml, unmodified)
metrics-data branch: agent-metrics-store.jsonl
        |
        |     local lane observations (attribution audit / calibration)
        |            |
        |            v  scripts/push-aggregate.mjs (validate + project + reject)
        v            |
metrics-data branch: aggregates/YYYY-MM.jsonl <----------+
        |
        v   agent-metrics-dashboard (src/dashboard)
dashboard-dist/index.html
        |
        v   actions/upload-pages-artifact + actions/deploy-pages
GitHub Pages
```

The harvester's store and the aggregates directory live on the same
`metrics-data` branch but are written by two independent paths: the
harvest CLI's own `commitBatch` (store), and `scripts/push-aggregate.mjs`
(aggregates, plus a `heartbeat` line the workflow appends after every
run). Both dashboard inputs are read-only from the generator's point of
view — it never writes back to `metrics-data`.

### Sanitized by construction, not by convention

`aggregates/*.jsonl` never holds a raw intent id, a session id, or a task
name — only counts, ratios, and digests
(`intent_digest`/`cohort_digest`, both pre-hashed by the caller before
`push-aggregate.mjs` ever sees them). `scripts/push-aggregate.mjs` runs
the personal-dimension scan (the same
`FORBIDDEN_PERSONAL_DIMENSION_KEYS` protocol/personal-dimension.ts already
enforces on harvested payloads) over every input **before** touching git
at all — a violation rejects the whole line, no orphan branch is created,
nothing is pushed. Any field the target `kind` doesn't recognize is
silently dropped rather than passed through. The dashboard generator's
own reader (`src/dashboard/aggregates-reader.ts`) re-applies that exact
same validator to every line it reads back — not because the write side
is untrusted, but because it is a second, independent enforcement point:
a line that somehow fails projection (a torn trailing write, a stale line
from an older schema version) is silently skipped rather than crashing
the whole dashboard generation. `test/unit/dashboard-render.test.ts` also
machine-scans the final rendered HTML for the same forbidden keys, as a
third, read-time-independent check.

The dashboard never claims a causal effect (spec: "因果を主張しない"). The
model-cohort panel always carries a fixed non-comparability caveat, the
forecast-calibration panel reports `insufficient_data` rather than
computing a confidence interval below the sample floor, and every panel
shows a real N and missing-rate — a denominator that doesn't exist renders
as null, never as a fabricated zero.

### Why an empty panel is empty

Calibration, attribution, and model-cohort can each show zero rows for
completely different reasons — "this pipeline never ran," "this pipeline
ran and found something, but the value is deliberately not published
here," and "not enough data yet" all look identical as a bare "データな
し" notice, which reads to a visitor as "this pipeline doesn't work." The
optional `--empty-reason-config <path>` flag (`src/dashboard/args.ts`,
`empty-reason-config.ts`) points at a JSON file classifying each of those
three panels' empty state as one of `not_produced` (the generating
process has never run), `withheld` (measured, but intentionally not
published at this deployment's publication boundary), or
`insufficient_data` (below the existing sample-size floor — reuses
`CalibrationPanel.sampleStatus`'s own concept rather than re-inventing
it). Each code carries a fixed, honest lead sentence baked into
`render.ts` (so `withheld` can never be misread as "not measured"); an
optional `note` per panel adds the operator's own free-text elaboration,
which **must explain only why the boundary decision was made, never
what is on the other side of it** — no private-side figures, repo names,
or session ids belong in `note`. Omitting the flag (or a given panel's
key) falls back to the original plain "データなし", unchanged.

**This is deliberately a data file, not a code change**: classifying *what*
counts as `withheld` is an operational, publication-boundary judgment —
this repository ships
[`dashboard-empty-reasons.json`](dashboard-empty-reasons.json) at the
repo root as the current operator-maintained answer for this deployment
(`.github/workflows/dashboard.yml`'s "Generate the static dashboard" step
passes `--empty-reason-config repo/dashboard-empty-reasons.json`), and
updating that classification going forward means editing that JSON file,
not this code.

### Required secrets and one-time manual setup

None of the following are configured by this repository's code — they
are deliberately manual, human decisions:

- **Enable GitHub Pages** (one-time): repository Settings → Pages → Build
  and deployment → Source → **GitHub Actions**. Until this is set,
  `actions/deploy-pages` in `dashboard.yml` will fail even though the
  `build` job succeeds.
- **`HARVESTER_TOKEN` secret**: a token with read access to every
  repository in `dashboard.yml`'s `WATCHED_REPOS` (which, unlike the
  harvester's own single-repo default, spans repositories beyond this
  one) and read/write access to this repository's `metrics-data` branch —
  see [Authentication and token scope](#authentication-and-token-scope).
  Without it the harvest step can only ever see this repository's own
  comments. Scope it as narrowly as the token type allows — for a
  fine-grained PAT (or a GitHub App installation token), that's
  **Contents: Read** on each of the three `WATCHED_REPOS` repositories,
  plus **Contents: Read and write** on this repository (for the
  `metrics-data` branch push). One token currently covers both the
  cross-repo read and the same-repo write; splitting those into two
  separate, even-more-narrowly-scoped tokens (a read-only one for
  harvesting, a write-only one for the state branch) is a reasonable
  future hardening step, not done here — see the "Unreleased" section of
  [`CHANGELOG.md`](CHANGELOG.md).
- **`HEALTHCHECK_URL` secret** (optional, but recommended): a dead-man
  ping URL from a service like healthchecks.io. `dashboard.yml`'s
  `notify` job `curl`s it only after a full success (harvest → dashboard
  → Pages deploy). Its *absence as a secret* just logs
  `::warning::dead-man ping unset` and skips — the workflow does not fail
  because of a missing ping URL. Its purpose is the opposite direction: if
  the scheduled workflow itself stops running (a broken cron expression,
  a disabled workflow, an org-wide Actions outage), no ping ever arrives,
  and the monitoring service itself is what notices the silence — nothing
  internal to a workflow that never runs could ever detect that on its
  own.

## Cognitive-debt report (draft)

`agent-metrics-cognitive-debt` (also runnable as `agent-metrics-harvester cognitive-debt`,
same flags, same bytes) writes one
[`cognitive-debt-metrics/v0`](https://github.com/shiki-yusuke/ai-agent-skills-playbook/blob/d2308e2f8f1d3055509e453675932142409b053c/docs/protocols/cognitive-debt-metrics-v0.md)
JSON file. The format is a **DRAFT** with `authority: "none"`. It gates nothing and makes no
LLM call. Every number comes from recorded data only: committed git trees selected by
`--as-of`, plus hashed input files. The output follows the design document. The fields not
covered there are listed in
[`docs/cognitive-debt-decisions.md`](docs/cognitive-debt-decisions.md).

```bash
agent-metrics-cognitive-debt \
  --release-ids ids.json --release-ledger ../release-evidence \
  --ack ack-composite.json --lane-repo ../consumer --lane-evidence ./lane-evidence \
  --explanations ../evidence-docs --evaluations ../release-evidence \
  --as-of 2026-10-01T00:00:00Z --out cognitive-debt.json [--detail] \
  [--ledger-path release-events.jsonl] [--bundles-dir bundles]
```

The report has M1 (age of unresolved high-risk impact assertions), M2 (impact-scan
prediction error per release-lane), ack / coverage (F2), the `missing` and `suppressed_rows`
(min_cell 5) honesty fields, and the six fixed `limits`.

M3 (abstain reasons) is `computed` because the pinned release-evidence shadow-evaluation/v0
schema (`test/contract/vendor/release-evidence/`) defines the wrapper's `input_digest`; with a
pin that does not define it, M3 stays `not_computed` (`awaiting_input_digest`) and no
evaluation pair is read. The computed path reads `shadow-evaluations/<name>/input.json` and
`evaluation.json` from the `--evaluations` commit selected for `--as-of` (never the working
tree). A dir belongs to the resolved release whose `bundle_digest` equals
`input.json.subject.bundle_digest`. Dirs that cannot be attributed (no or unparsable
`input.json`, no string `subject.bundle_digest`, a digest no resolved release has, nested
dirs, dirs with neither file) are not counted anywhere. Each attributed pair is checked in the
design's fixed order (shape, `record_digest`, `input_digest` presence and recomputation from the
`input.json` bytes, same-commit binding in git, cut / contract pin / manifest digest / manifest
subset / receipt subject, real UTC `evaluation_cut`); the first failure is counted under
`m3_abstain_reasons.missing.<code>` and only valid pairs are aggregated into
`evaluation_status`, `by_code_evaluation`, `by_predicate`, `not_applicable`, `abstained`,
`no_candidate_receipt` and `by_month` (min_cell 5 evaluations per month). Codes outside the
fixed closed sets are counted as `other:<code>`.

The output bytes are the RFC 8785 serialization themselves, with no trailing
newline. The same inputs, `--as-of`, version and `--detail` produce identical bytes.

## End-to-end validation

Beyond this repository's own test suite, the public reference pipeline has
been exercised end to end on real GitHub infrastructure: a `spec-lane`
marker was posted to an actual PR comment, collected by this harvester,
persisted to its store, and re-fetched through the unchanged/idempotent
(ETag 304) path on a subsequent run. This is one live run, not a load test
or a claim of broad production usage — it demonstrates the wiring across
repositories, not scale or long-term reliability.

Separately, this repository's own CI runs typecheck, lint, and the full
test suite in an `ubuntu-latest` matrix with Node.js 22, 24, and 26. (An earlier
Node 22/Linux-specific `RangeError` in the deep-nesting-payload guard —
never observed on this project's macOS/Node 24 development environment —
was root-caused and fixed with a stack-constrained local reproduction; see
the CI history for detail.) Green CI here is a statement about this
repository's own correctness on its supported runtime, not a claim that the
whole multi-repository pipeline is validated at any particular scale.

## v1 scope

Not in this repository (see [`CHANGELOG.md`](CHANGELOG.md) for what's
tracked for later): Notion/webhook/GitLab sources, cross-run re-pricing, or
a Claude/Codex/launchd-specific scheduler. The core CLI is deliberately
scheduler-agnostic — it takes flags and runs once — so that a future
always-on runner can drive it without a rewrite. (An M1
[dashboard](#dashboard) was added in 0.3.0 — see that section; it does not
change the harvest CLI's own contract or scope.)

Also not in the report tool specifically: re-pricing, JPY/FX conversion,
seat cost or actual billing, manual budget input, review-result
cross-referencing, any "quality maintained" auto-text, business/BI metrics,
causal inference or significance testing, per-PR or per-individual
breakdowns, an arbitrary `--group-by`/model drill-down, business-day lead
time, or cost accrual-period allocation.

## Development

```bash
npm install
npm run build       # tsc + copy test fixture assets into dist/
npm run typecheck
npm run lint         # biome check .
npm test             # contract + unit + e2e (both binaries)
npm run test:contract
npm run test:unit    # includes report/* unit + offline integration tests
npm run test:e2e
```

## License

[MIT](LICENSE)
