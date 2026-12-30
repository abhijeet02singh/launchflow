# LaunchFlow — Universal Automation Engine

LaunchFlow is a modular, production-oriented automation and release management platform inspired by `release-it`, GitHub Actions, and modern CI/CD workflows.

## Architecture

This repository is a TypeScript monorepo managed with `pnpm` workspaces:

- `apps/cli`: Commander-based CLI entry point (`launchflow`)
- `packages/core`: Foundational domain types, contracts, permission levels, and lifecycle definitions
- `packages/logger`: Structured terminal logger with automatic secret redaction
- `packages/*`: Modular engine packages (detector, config, setup-engine, workflow-engine, lifecycle, executor, permissions, snapshot-manager, diff-engine, plugin-system, providers, github-adapter, versioning, release-engine, metadata-manager)
- `templates/`: Project & CI/CD workflow templates
- `tests/`: Unit and CLI integration test suites

## Phase 1 Status

- [x] Monorepo & TypeScript strict configuration
- [x] `@launchflow/core` contracts & domain types
- [x] `@launchflow/logger` with secret redaction
- [x] `@launchflow/cli` with modular command registration (`init`, `plan`, `run`, `release`, `preview`, `apply`, `revert`, `status`, `history`, `doctor`)
- [x] Real environment diagnostics in `launchflow doctor`
- [x] Vitest unit and CLI execution tests

## Quick Start

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
pnpm cli --help
pnpm cli doctor
```

