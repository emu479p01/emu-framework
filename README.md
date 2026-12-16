<p align="center"><img src=".github/assets/logo.svg" alt="EmuFramework" width="120"></p>

# EmuFramework

EmuFramework is a metadata-driven TypeScript framework for building and operating business applications. This repository contains the framework source, tests, container definitions, and release tooling. Installation guides, tutorials, usage instructions, and detailed reference material live in the separate [EmuFramework documentation repository](https://github.com/emu479p01/emu-framework-docs).

Current framework version: **1.4.6**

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
## PU — EmuFramework v1.4.6

### Summary

This patch improves sign-in protection, file imports and the reliability of exports, archiving and database updates.

### Improvements

- The export dialog warns when a file will contain only the first portion of the results. PDF reports mark incomplete output.
- Administrators can page through a cached validation report. Use `?refresh=1` on the first page after correcting data. Pass the first page’s `scanId` on later pages to detect another administrator’s refresh. Results expire after five minutes. If a later page returns HTTP 409, restart from the first page.

### Fixes

- Data Entity CSV packages preserve spreadsheet-sensitive text on round trips. Imports handle Excel dates consistently and report invalid files more clearly.
- Import jobs clean up temporary files. Archive operations check for concurrent edits.
- Schema synchronization tracks managed indexes and reports the affected table when an update fails.
- HTTP integrations preserve HEAD requests across 303 redirects.
- Sign-in throttling and archive size checks have been strengthened.

### Breaking changes and migration

Data Entity workbooks must name the main sheet `Header`. Rename the first sheet before importing older workbooks. On upgrade, declared indexes matching the previous framework SQL format are reconciled with current metadata. Check for duplicate values before adding unique constraints and review schema warnings at startup.

### Upgrade notes

1. Back up the data and Designer databases, attachments and archive storage together.
2. Upgrade both container images to 1.4.6. For source installations use Node.js 24.22.3 and pnpm 11.25.0 and run `pnpm install --frozen-lockfile`.
3. Verify trusted proxy settings and test a representative sign-in, import, export and archive cycle.

### Validation

Run the release policy checks, type checks, automated tests and production builds. Test schema changes on a database copy before deployment.

### Known issues

Custom indexes with the same name and exact SQL format as framework indexes cannot be distinguished automatically. Review such indexes before upgrading. Older CSV packages cannot distinguish a literal apostrophe before a formula from one added by the exporter.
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
