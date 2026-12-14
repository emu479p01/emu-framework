<p align="center"><img src=".github/assets/logo.svg" alt="EmuFramework" width="120"></p>

# EmuFramework

EmuFramework is a metadata-driven TypeScript framework for building and operating business applications. This repository contains the framework source, tests, container definitions, and release tooling. Installation guides, tutorials, usage instructions, and detailed reference material live in the separate [EmuFramework documentation repository](https://github.com/emu479p01/emu-framework-docs).

Current framework version: **1.4.4**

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
## PU — EmuFramework v1.4.4

### Summary

Framework administrators now control changes to executable Designer content. This update also revises migrated Designer access, limits login attempts and restricts updater access to Docker.

### Improvements

- Review code differences before approving AI proposals.
- Review revoked customization grants in Security Users and restore access individually where appropriate.

### Fixes

- Designer and AI approvals enforce code permissions on the server. Rejecting a proposal also requires access to its scope.
- Login requests are limited to 10 per minute per IP address. Five failed attempts lock the account for 15 minutes.
- The updater checks the installed version, validates restore files and state, and uses timing-safe token comparison.

### Breaking changes and migration

Only framework administrators can create, change or delete scripts, functions and their extensions. This also applies when removing an app or model would delete code or changing a layer would alter execution. Existing code continues to run. Designers can still edit forms with the appropriate access. Regranting customization access does not grant code authoring rights.

On first startup the migration revokes customization grants marked as migration-created for non-administrators. Review the affected users after startup. Grants last edited by an administrator remain in place. An older migration may have overwritten the attribution of an earlier manual grant. Check the audit list and regrant any such access in Users & Security.

### Upgrade notes

1. Back up the data and Designer databases together, along with file and archive storage. Record the current volume names.
2. For Docker deployments, update the Compose definition as well as both images. Preserve existing volume names and secrets. Deploy the pinned socket proxy with the updater and application at 1.4.4. Keep the proxy on its private network. Use a direct directory path for restore staging. Symbolic links in the path or its contents are rejected.
3. For source installations, use Node.js 24.22.3 and pnpm 11.25.0 and run `pnpm install --frozen-lockfile`.
4. Behind a reverse proxy, set `EMU_TRUST_PROXY` to trusted proxy addresses or CIDRs, or a fixed hop count where every request follows the same route. The default trusts no proxy. The value `true` is rejected. IP limits apply per server process.
5. Check application and updater health, review Designer access and verify that login limits work with your reverse proxy. The updater refuses downgrades and updates from an unknown version by default.

### Validation

Run version and release checks, type checking, automated tests, production builds and the Docker integration checks before deployment.

### Known issues

Existing scripts still run with server privileges. Review stored code and limit administrator access. The Docker proxy limits API access but cannot validate all container creation settings. The updater still shares the application data volume.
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
