<p align="center"><img src=".github/assets/logo.svg" alt="EmuFramework" width="120"></p>

# EmuFramework

EmuFramework is a metadata-driven TypeScript framework for building and operating business applications. This repository contains the framework source, tests, container definitions, and release tooling. Installation guides, tutorials, usage instructions, and detailed reference material live in the separate [EmuFramework documentation repository](https://github.com/emu479p01/emu-framework-docs).

Current framework version: **1.4.5**

## What it provides

- A browser-based Web Designer for defining Apps, models, forms, lists, menus, views, reports, Functions, Scripts, and permissions.
- Generated responsive business interfaces backed by SQLite, including validation, lookups, line grids, import/export, charts, and reporting.
- Layered metadata customization so solutions can be extended without modifying their original definitions.
- Role-based access control, record and Function permissions, encrypted fields and integration secrets, and authenticated deep links.
- Server-side Functions and Scripts for business rules, transactions, integrations, and asynchronous work.
- REST integration, external reporting and Power BI Views, plus an AI proposal workflow in which metadata changes require human review and approval.
- Docker deployment with persistent storage, backup and restore, health diagnostics, and guarded update recovery.

These capabilities are implemented and tested in the `@emu/core`, `@emu/server`, and `@emu/client` packages in this repository.

## Documentation

Use the [Documentation Index](https://github.com/emu479p01/emu-framework-docs) for:

- installation and upgrade guides;
- user and administrator tutorials;
- Web Designer and framework usage;
- APIs, security, architecture, testing, and other detailed reference material.

This README is intentionally a project landing page rather than a second copy of the manual.

## Versioning and release types

New framework releases use exactly three components: **`Major.Minor.Patch`**.

- **FU — Framework Update:** a breaking structural change increments `Major` and resets `Minor.Patch` to `0.0`; important backward-compatible functionality increments `Minor` and resets `Patch` to `0`.
- **PU — Proactive Update:** bug fixes, hotfixes, and security fixes increment `Patch`.
- A release containing more than one kind of change is classified by its highest-impact change.
- Legacy four-component tags are immutable history. They remain available but are not extended or reused.

The latest canonical English release note remains below because the release workflow copies this marked block into the GitHub Release. The [release-note archive](release-notes/README.md) contains historical notes and guidance for future releases.

<!-- release-notes:start -->
## PU — EmuFramework v1.4.5

### Summary

This patch improves spreadsheet imports, record validation, archiving and sign-in reliability. Administrators can review existing data and access grants after upgrading.

### Improvements

- Administrators can find records that need correction without blocking edits to unrelated fields.
- Administrators can review remaining customization grants for non-administrators and clear sign-in lockouts.

### Fixes

- Spreadsheet imports preserve column positions and handle dates consistently. Exports protect text that spreadsheet software might interpret as a formula.
- The server validates changed values and reports when a record disappeared before the update completed.
- Restored records can be archived again. Archive and restore operations keep the catalog consistent with stored records.
- Sign-in limits distinguish users sharing a proxy. This patch also updates attachment access checks, integration requests, backup handling and API error responses.

### Breaking changes and migration

No manual database migration is required. Existing records are not rewritten. Correct invalid values when editing the affected fields.

### Upgrade notes

1. Back up the data and Designer databases together with file and archive storage. Preserve volume names and secrets.
2. Update both Docker images to 1.4.5. For source installations use Node.js 24.22.3 and pnpm 11.25.0 and run `pnpm install --frozen-lockfile`.
3. Check trusted proxy settings, sign-in, customization grants and outbound integrations. Review any integration that relies on private network destinations before deploying.

### Validation

Run the release policy, type checks, automated tests, production builds and container smoke tests. Verify a representative import and an archive and restore cycle on a copy of your data.

### Known issues

Existing scripts run with server privileges. Review stored code and limit administrator access. The updater still shares the application data volume.
<!-- release-notes:end -->

## Repository structure

- `packages/core` — metadata registry, SQLite data access, schema synchronization, security, and business logic.
- `packages/server` — Fastify APIs, Web Designer services, AI proposal workflow, backup/restore, and system maintenance.
- `packages/client` — Vue web application and Web Designer.
- `docs` — developer guides for metadata features introduced by each release, starting with [localization and Data Entity extensions](docs/developer-guide.md).
- `release-notes` — release-note archive, authoring template, and maintenance guidance.

## Framework development

The repository toolchain uses Node.js 24.22.3 and pnpm 11.25.0. See [Contributing](CONTRIBUTING.md) before proposing a change. The standard verification commands are:

```console
pnpm check:versions
pnpm typecheck
pnpm test
pnpm build
```

## Project links

- [Documentation](https://github.com/emu479p01/emu-framework-docs)
- [Release-note archive](release-notes/README.md)
- [GitHub Releases](https://github.com/emu479p01/emu-framework/releases)
- [Contributing](CONTRIBUTING.md)
- [MIT License](LICENSE)
