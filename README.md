<p align="center"><img src=".github/assets/logo.svg" alt="EmuFramework" width="120"></p>

# EmuFramework

EmuFramework is a metadata-driven TypeScript framework for building and operating business applications. This repository contains the framework source, tests, container definitions, and release tooling. Installation guides, tutorials, usage instructions, and detailed reference material live in the separate [EmuFramework documentation repository](https://github.com/emu479p01/emu-framework-docs).

Current framework version: **1.4.2**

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
## PU — EmuFramework v1.4.2

### Summary

Update the Node.js runtime and production dependencies for security fixes. The production dependency audit went from 75 advisories to zero.

### Fixes

- Upgrade Node.js to 24.22.3 in the development toolchain, CI, release builds, and both container images. The supported Node.js range is `^22.23.5 || ^24.22.3`.
- Upgrade Fastify to 5.12.8 with `@fastify/cookie` 11, `@fastify/multipart` 10, and `@fastify/static` 11. Upgrade Nodemailer to 10.6.1, csv-parse to 7.0.3, ECharts to 6.1.0, Vue to 3.5.46, and AJV to 8.20.0.
- Apply workspace overrides for `@fastify/busboy`, `fast-uri`, `brace-expansion`, and `uuid` to pick up patched transitive dependencies.
- Update development dependencies within their existing major versions, including concurrently, `@vue/test-utils`, and `@types/nodemailer`.
- Keep the JSON error response when a thrown error carries a non-HTTP status code; such errors now return 500 instead of Fastify's raw error payload.

### Breaking changes and migration

Existing applications can upgrade with their current API integrations, metadata, and databases. TypeScript embedders of `@emu/server` now receive Fastify 5's `FastifyInstance` return type from `buildServer`. Embedded charts use the ECharts 6 default color palette, so pie, donut, bar and line charts look different from 1.4.1; chart data and layout are unchanged. Two Fastify error messages changed wording (malformed JSON bodies and unsupported media types); their status codes and the `{ error }` shape are unchanged.

### Upgrade notes

Back up the data and designer databases together. Upgrade both the application and updater images to 1.4.2, then check application and updater health. For source installations, use Node.js 24.22.3 and pnpm 11.25.0 and run `pnpm install --frozen-lockfile`.

### Validation

Local validation on Node.js 24.22.3 and pnpm 11.25.0 passed the frozen-lockfile install, version and release policy checks, type checking, and production build. Of 354 automated tests, 353 passed (135 core, 167 server, 45 client, and 6 release policy) and one optional legacy-backup test was skipped. The production audit found zero advisories. The full audit reported 17 advisories in the development dependency graph. The persistent-database upgrade check from 1.3.0 to 1.4.2 passed, and the built app served the SPA, a static asset, and the expected API responses over HTTP. A manual HTTP comparison with 1.4.1 covered login cookies, attachment upload limits, CSV and Excel import and export, SMTP delivery to a local sink, JSON body limits and error statuses, and a Chromium check of all five embedded chart types. GitHub CI and both container image checks are required before merge. The release has not been published yet.

### Known issues

Remaining advisories in the development dependency graph for Vite 5, Vitest 2, tinypool, esbuild, and glob/minimatch are deferred to a later FU.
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
