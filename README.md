# IsAgentReady.com

[![CI](https://github.com/isagentready/isagentready/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/isagentready/isagentready/actions/workflows/ci.yml)
[![Licence: AGPL-3.0](https://img.shields.io/github/license/isagentready/isagentready)](LICENSE)

IsAgentReady scans websites for technical agent readiness. It checks discovery files, readable content, interactive surfaces, agent interfaces, and security controls. It produces scored reports, public rankings, monitoring alerts, and site audits.

## Stack

- **Runtime:** TypeScript on Cloudflare (Workers, Containers, D1, R2, Durable Objects, Workflows, Queues, Browser Rendering)
- **Infrastructure:** Alchemy (`alchemy.run.ts`)
- **Application core:** Effect 4 (`packages/*`, `apps/*`, `lib/*`)
- **Web frontend:** TanStack Start + React + Tailwind CSS v4 (`apps/web`, `packages/ui`)
- **HTML parser:** `parse5` (`packages/scanner`)
- **Toolchain:** Node 24.11.1 or later, pnpm 11, Vite+ (`vp`), `tsrs`, oxlint, oxfmt, fallow
- **Configuration:** Varlock (`.env.schema`)

## Quick start

Prerequisites: Node 24.11.1 or later, pnpm 11, and Docker (for the scan runner containers).

```bash
pnpm install
```

`pnpm install` installs workspace dependencies, applies the Effect diagnostics patches to oxlint and `tsrs`, and writes the font data of the PDF report and the OG image. See [NOTICE.md](NOTICE.md) for font licence details.

Start the complete local stack without a Cloudflare account:

```bash
tooling/dev-without-credentials.sh --stage local
```

Run a single scan from the command line:

```bash
pnpm scan https://example.com
```

## Verification commands

```bash
pnpm check       # Format, lint and tsrs type check (warnings fail)
pnpm test        # Unit tests across all workspace packages
pnpm fallow      # Dead code, duplication, complexity and boundary checks
pnpm test:stack  # Full stack integration tests in local workerd and Docker
```

## Project structure

- `apps/`: deployable units (`api` Worker, `scan-runner` containers, `web` TanStack Start Worker)
- `packages/`: product packages (`scanner`, `report`, `db`, `rendering`, `monitoring`, `site-audits`, `ui`, `i18n`, and page packages)
- `lib/`: standalone libraries with no product imports (`outbound-transport`, `email-address`, `test-support`)
- `tools/`: command-line tools (`scan`, `benchmarks`, `deploy`, `env`)
- `tooling/`: lint rules, fallow architecture rules, font fetch scripts, local D1 helper, and credential-free dev script
- `test/stack/`: full-stack tests
- `docs/`: architecture, feature specifications, development guides, and operations docs. Start at [docs/README.md](docs/README.md).

## Methodology

New scans use methodology `2027-01`:

- An access gate checks whether the site serves readable content to automated clients.
- Four weighted categories score applicable checkpoints: Access and discovery (35%), Readable content (35%), Interaction (15%), and Agent interfaces (15%, applied when an interface is advertised).
- Letter grades map to five bands: F (0-39), D (40-59), C (60-74), B (75-89), A (90-100).

See [docs/architecture/methodology-2027-01.md](docs/architecture/methodology-2027-01.md) for the complete specification.

## Built with fallow

This repository uses [fallow](https://fallow.tools) as a required quality gate (`pnpm fallow`). Fallow checks the complete TypeScript workspace for dead code, unused exports and dependencies, duplication, complexity, and module boundary rules (`tooling/fallow/architecture.jsonc` and `.fallowrc.json`).

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) before you open a pull request at <https://github.com/isagentready/isagentready>.

## Security

Read [SECURITY.md](SECURITY.md) to report a security issue privately.

## Licence

This project is licensed under the GNU Affero General Public License v3.0. See [LICENSE](LICENSE).

Font licences are listed in [NOTICE.md](NOTICE.md).
