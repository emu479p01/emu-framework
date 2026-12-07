<p align="center"><img src=".github/assets/logo.svg" alt="EmuFramework" width="120"></p>

# EmuFramework

EmuFramework is a metadata-driven TypeScript framework for building and operating business applications. This repository contains the framework source, tests, container definitions, and release tooling. Installation guides, tutorials, usage instructions, and detailed reference material live in the separate [EmuFramework documentation repository](https://github.com/emu479p01/emu-framework-docs).

Current framework version: **1.4.3**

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
## PU — EmuFramework v1.4.3

### Summary

Fix View filters on boolean fields and store unset booleans as false. A View with a boolean filter such as `isPay eq false` failed with "SQLite3 can only bind numbers, strings, bigints, buffers, and null", and boolean fields that were never switched on were stored as NULL instead of 0.

### Improvements

- None.

### Fixes

- View filters with a literal `true` or `false` on a boolean field now run. `Query.where()` and the list API also accept JS booleans.
- Unset boolean fields are stored as 0 (false) on insert and update, and the saved record holds the same value. Schema sync and app data restore replace existing NULL booleans with 0. A boolean column added to an existing table starts at the field's default.
- `eq null` and `ne null` on a boolean field now mean false and true.
- An `in` View filter bound to a numeric parameter (for example `param.status=0,1`) no longer fails with 422. A parameter shared by an `in` filter and another filter is converted and validated for each filter.
- Booleans inside a unique index keep NULL when unset, so existing unique indexes stay valid; `eq false` still matches those rows.

### Breaking changes and migration

On the first start after the upgrade, NULL values in boolean columns become 0, except for columns that belong to a unique index. Applications that told NULL apart from false in raw SQL should check that logic. Adding a unique index later to a boolean column that already holds data can fail on duplicate `0` values; add the boolean field and its unique index together.

### Upgrade notes

Back up the data and designer databases together. Upgrade both the application and updater images to 1.4.3, then check application and updater health. For source installations, use Node.js 24.22.3 and pnpm 11.25.0 and run `pnpm install --frozen-lockfile`.

### Validation

Local validation on Node.js 24.23.0 and pnpm 11.25.0 passed the version and release policy checks, type checking, and production build. Of 386 automated tests, 385 passed (139 core, 196 server, 45 client, and 6 release policy) and one optional legacy-backup test was skipped. New tests run View filters for every field type (string, int, real, boolean, date, datetime, enum, reference) with literal and parameter values, LEFT JOIN rows, parameters shared by several filters, legacy NULL backfill, field defaults on new columns, and booleans inside unique indexes. GitHub CI and both container image checks are required before merge.

### Known issues

None.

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
