# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A fork of the Raycast Store **GitLab** extension (original author `tonka3000`). It is a Raycast extension written in TypeScript + React, talking to a GitLab instance (gitlab.com or self-hosted) via REST v4 and GraphQL. Fork-specific additions so far: the Azure DevOps CSV export command (`issue_export_azure`, `src/export/`), and extra status/availability options in `src/components/status/`.

## Commands

```sh
npm install
npm run dev          # ray develop — loads the extension into Raycast with hot reload
npm run build        # ray build -e dist — type-checks and builds
npm run lint         # ray lint (ESLint via @raycast/eslint-config + Prettier check + package.json manifest validation)
npm run fix-lint     # ray lint --fix
npm run fix-prettier # prettier --write src
npm run evals        # ray evals — runs the AI-tool evals defined in ai.json
```

There is no unit-test suite. Verification is `npm run build` + `npm run lint`, plus manual testing in Raycast via `npm run dev`. AI tool behaviour is checked with `npm run evals` (evals and AI instructions live in `ai.json`).

Prettier: `printWidth: 120`, double quotes.

## Architecture

### Manifest-driven entry points
`package.json` is the Raycast manifest. Every entry in `commands` maps by `name` to `src/<name>.tsx` (default-exported component), every entry in `tools` maps to `src/tools/<name>.ts` (default-exported async function whose `Input` type is the tool's schema). Adding a command/tool means adding both the manifest entry and the file. Extension-wide preferences (`instance`, `token`, `customcacert`, `ignorecerts`, `primaryaction`, `listdetails`, etc.) and per-command preferences are declared there too; `raycast-env.d.ts` is auto-generated from the manifest by `ray` — don't hand-edit it.

Top-level command files are thin: they usually just render a component from `src/components/` with specific props (e.g. `issue_my.tsx` renders `<MyIssues scope=... state=...>`). The real UI lives in `src/components/`, grouped by domain (`issues*.tsx`, `mr*.tsx`, `project*.tsx`, `todo*`, `status/`, `commits/`), with `*_actions.tsx` files holding the `ActionPanel` actions for each domain.

### API layer
- `src/gitlabapi.ts` — the `GitLab` REST client class (auth via `PRIVATE-TOKEN` header, `fetch(url, params, all)` with automatic Link-header pagination when `all=true`, `post`/`put`, many typed helpers like `getIssues`, `getMergeRequests`, `getTodos`), plus the domain model classes (`Issue`, `MergeRequest`, `Project`, `Todo`, ...) and `jsonDataTo*` mappers from raw REST JSON. `getHttpAgent()` builds the HTTPS agent from the custom CA / cert / ignore-certs preferences — any new network code must use it so self-hosted instances keep working.
- `src/common.ts` — creates the singletons from preferences: `gitlab` (REST) and `getGitLabGQL()` (Apollo client against `<instance>/api/graphql`, Bearer token). Also preference accessors (`getPrimaryActionPreference`, `getCIRefreshInterval`, ...). Components mix REST (`gitlab.*`) and GraphQL (`gql` queries defined inline in the component files) depending on what each GitLab endpoint supports.

### Caching
`src/cache.ts` provides `useCache(key, fetcher, { deps, onFilter, secondsToRefetch, secondsToInvalid })`, the main data-loading hook used by list components: it returns cached JSON from `environment.supportPath/cache/<key>.json` immediately, then refetches if older than `secondsToRefetch` (default 5 min). `receiveLargeCachedObject` is the non-hook equivalent; `clearLargeObjectCache` backs the "clear cache" action. Project-scoped data (members, labels, milestones, MRs) goes through the custom hooks in `src/hooks/`. API request logging and cache logging are toggled by the `activateAPILogging` / `logCaching` constants in `gitlabapi.ts` / `cache.ts`.

### AI extension
`src/tools/*` are Raycast AI tools that call the shared `gitlab` client directly. `ai.json` holds the AI system instructions (format issues/MRs as markdown links; resolve project/issue/MR ids via the search tools first) and the eval cases — update evals when changing tool behaviour.

### Azure CSV export (fork addition)
`src/issue_export_azure.tsx` is a form that takes GitLab issue/work-item URLs, parses them (`export/issue_url.ts`: `/-/issues/`, `/-/work_items/`, incidents, test cases, group epics/work items, `?show=` drawer links), fetches each via the REST issues API (it serves issue/task/incident/test-case work items whatever their URL, `/-/work_items/` included) with a GraphQL fallback for other types and group-level items. GraphQL work item queries go through `export/work_item_gql.ts`, which tries `project.workItems`, `namespace.workItem` and `group.workItem` in turn. It inlines uploaded images/videos into the description as embedded media (`export/media_embed.ts`, using `gitlab.fetchProjectUpload`), and writes an Azure DevOps–compatible CSV (`export/azure_csv.ts`) to the `exportOutputDir` preference (default: Downloads). Issues and tasks alike become a Bug (title contains "bug") or a Product Backlog Item, never an Azure Task, in a flat list without parent-child links.

The export logic itself lives in `src/export/run_export.ts` (no UI). `scripts/azure-skill/` bundles it, with `@raycast/api` replaced by a shim that reads `config.json`/env vars, into a standalone CLI installed as the Claude Code skill `azure-csv-export` (`npm run build:azure-skill`, default target `~/.claude/skills/azure-csv-export`, never overwrites its `config.json`). Rerun it after changing any export code.

### Misc
- `src/icons.ts` — `GitLabIcons` mapping to files in `assets/`.
- `src/components/status/emojis.json` is generated by `scripts/createemojis.js` (downloads the gemoji list).
- `CHANGELOG.md` follows the Raycast Store convention (`## [Title] - YYYY-MM-DD`, newest first).
