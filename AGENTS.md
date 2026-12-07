# AGENTS.md

## Commands (run from repo root; npm only)
- `npm ci`
- `npm run lint` (Biome 2) / `npm run typecheck` (source and tests) / `npm run build` / `npm test`
- `npm run lint:fix` applies Biome's safe fixes, including import organization.
- `npm run test:contract`, `npm run test:unit`, and `npm run test:e2e` run individual suites after `npm run build`. The test commands use Node's glob expansion and require Node 22.14.0 or later.

## Architecture
- `src/protocol/` handles marker decoding and validation. `src/application/` coordinates harvesting through the GitHub source in `src/sources/github/` and the JSONL and SQLite backends in `src/stores/`.
- `src/cli/` wires the harvester and report commands. `src/report/` reads snapshots for cost-per-PR reports. `src/aggregates/` and `src/dashboard/` handle aggregate data and dashboard rendering. `src/cognitive-debt/` implements the cognitive-debt report.
- `action.yml` and `action/` wire the GitHub Action. Tests live in `test/contract/`, `test/unit/`, and `test/e2e/`.

## Gotchas
- CI tests a Node 22, 24, and 26 matrix. `npm test` builds first through `pretest`. The build compiles TypeScript and copies test fixtures into `dist/`.
- Keep the vendored fixtures in `test/contract/vendor/` in sync with their upstream pins. Biome excludes that directory.
- Biome keeps v1 recommended rules as explicit errors and keeps import organization enabled.
