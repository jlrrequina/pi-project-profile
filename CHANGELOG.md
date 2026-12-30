# Changelog

## Unreleased

## 1.8.1 — 2026-12-30

- Tested with π 1.12.0. The tests now run on `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui` 1.12.0 (1.8.0 was tested on 1.9.1) and pass. The supported π versions do not change. The extension code did not change.

## 1.8.0 — 2026-12-16

- **The agent can keep 50 notes per repository instead of 25.** In a large repository, the agent's notes filled all 25 places. `remember` then refused a new note 20 times in 14 sessions, and in 7 of those sessions the agent saved nothing after the refusal. The automatic dream starts at once near the limit, so it ran after almost every note change there (22 dreams since 1.6.0). The limit is now 50, and the dream starts at once from 40 agent notes (80% of the limit) instead of 20.
- **A note that is too long is refused, not cut.** `remember`, `/profile note` and the automatic dream cut a note at 300 characters (evidence at 200) with "…" and reported success, so the end of the note was lost without a word. In the sessions measured, 35 of 103 `remember` calls were longer than 300 characters, and 16 of 48 stored agent notes ended in "…". Such a note is now refused with its length ("the note is 342 characters (max 300)"), and the agent shortens it and calls again. The limits stay 300 and 200, so notes stay short. Notes saved before keep their text.
- Tested with π 1.9.1. The tests now run on `@earendil-works/pi-coding-agent` 1.9.1 (1.7.0 was tested on 1.7.0) and pass. The supported π versions do not change.

## 1.7.0 — 2026-12-05

- **The agent's run no longer waits for the test and build prompt.** In a repository where you had not yet allowed or denied tests or builds, the first verification of each session asked twice (tests, then builds) and waited for each answer, up to 90 seconds. A user who was away held the agent's result for up to three minutes, in every session: in the sessions measured, the first verification of a session took 180–197 s where later ones took 23 s at p90. The verification now goes on without the tier and leaves the prompt open. A Yes applies from the next verification, and `/verify test` runs the tests at once. `run_checks` does not wait either; `/verify` still waits, because you typed it. One prompt is open at a time, and the end of the session closes it.
- The review no longer reports a stale lockfile, and so no longer sends the agent back, when a shell command (`npm install`, `pnpm add`) rewrote the lockfile and the task committed it. The lockfile was then in no list of changed files, because the working tree was clean again. A lockfile written after the task started now counts as updated.
- The history keeps what each automatic dream cost (tokens, and dollars when the provider reports them), and `/profile history` adds it up next to the dreams. Before, the cost was told once and then lost, so whether the dreams earn their cost could not be measured.

## 1.6.1 — 2026-12-01

- `/profile notes rm <id>` and the `forget_note` tool find a note whose id is all digits. A note id is 6 hex characters, so about 6 in 100 ids have digits only, such as `060599`. Both read such an id as a position in the list and reported that the note did not exist. An id now matches first, and a number that is no note's id is still a position.
- Tested with π 1.7.0. The tests now run on `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui` 1.7.0 (1.6.0 was tested on 1.5.2) and pass. The supported π versions do not change.

## 1.6.0 — 2026-11-27

- **The automatic dream: memory consolidates itself.** After a run settles in an interactive session, the session's model checks the agent's notes against the repository in the background. It starts when the notes have changed since the last dream (or the sleep pass flagged an agent note), and 24 hours and 3 sessions have passed since that dream; from 20 agent notes on, it does not wait. Its tools only read: files inside the repository, never `.env` files, keys or credential files, and credentials in known formats are masked. It ends with one set of changes, and the extension checks each change before it applies it: wrong or duplicated agent notes go, overlapping ones are merged, evidence is added. A user note it can only propose for removal, with the `/profile notes rm` command. At most 12 model calls, once per session, and one π process per repository at a time (a lock file); when the session ends first, nothing applies and a later session tries again. One notification says what changed and what it cost. Print, JSON and RPC sessions never start it; `profile.autoDream: false` turns it off. Before, the notes were consolidated only when the user typed `/profile dream`. This is the only model call that the extension starts by itself.
- Notes saved by one session are no longer lost when another session on the same repository writes. Each session wrote its own copy of the notes, so a note that another session had saved since this one started disappeared at this session's next write. Each change now starts from the file, under a lock file.
- History: a note change made in a dream is marked `dream: true`, and an automatic dream is recorded as `{ "kind": "dream", "auto": true }` after its changes. The next dream does not count a dream's own changes as new material.

## 1.5.2 — 2026-11-22

- Tested with π 1.5.2. The tests now run on `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui` 1.5.2 (1.5.1 was tested on 1.5.0) and pass. The supported π versions do not change. The extension code did not change.

## 1.5.1 — 2026-11-14

- The tool schemas import `Type` from `typebox`, not from `@earendil-works/pi-ai`. Since 1.5.0 the published pi-ai does not export `Type`; π still maps the old import, but only for compatibility. π 0.87.0 and later provide `typebox` to extensions, so the supported π versions do not change. In `peerDependencies`, `typebox` replaces `@earendil-works/pi-ai`.

## 1.5.0 — 2026-11-09

Memory, after [Anthropic's components of agent memory](https://www.anthropic.com/research/components-of-agent-memory): a small injected layer of notes that carry how they were verified, a channel for the agent to write them, and a sleep phase that checks memory against ground truth. Nothing here calls a model on its own, and nothing is written into the repository.

- **Notes carry author, date, evidence and an id.** `user.notes` was a list of strings; a note is now `{ id, text, by: "user" | "agent", at, evidence }`. Stored profiles from earlier versions load unchanged (string notes become user notes with a stable id). The prompt shows `(user 3f9a1c) …` and `(agent 8b02e4) … — evidence: …` within `profile.maxNotesChars` (1200) and references the rest by path; before, notes beyond the twelfth were dropped without a word. `/profile notes` lists ids, dates and stale flags; `/profile notes rm <id|n>` removes one (only `clear` existed); `/profile set <key> default` removes an override (only `-`, which disables, existed).
- **The agent can remember.** `remember({ text, evidence })` saves a note for the repository: a fact its files do not show and that cost effort to learn, with how the agent knows it. At most 25 agent notes per repository, duplicates are refused, and the user is told of each one. `forget_note({ id, reason })` removes a note of the agent's own; the user's notes only during a dream. A repair-round message asks the agent to save the cause once the fix is confirmed, when that cause was a project fact the profile did not show, and to skip it when the cause was its own change. `profile.agentNotes: false` removes the tools and the request.
- **Sleep pass at session start** (and `/profile refresh`): a note that names a path that no longer exists is flagged `[may be stale: …]` in the prompt and to the user; a command override that detection now reproduces is reported with the command that drops it. Nothing is removed without the user.
- **`/profile dream`** sends the agent the notes with ids, the overrides and the verification history, and asks it to check each note against the repository, remove what is wrong or duplicated, merge, add evidence, keep the set small and change no file. The run may remove the user's notes; the next user prompt or the run's end closes that window.
- **Gate history** (`/profile history`): one JSON line per verdict, repair round, environment failure, review finding, baseline and note change, per repository, under `~/.pi/agent/project-profile/history/` — dates, labels and counts, never code or output; the file rewrites itself past 256 KB. The report shows tasks, first-attempt failures per check with the auto-fix that was offered, environment failures by session, review findings, pre-existing failures and patterns ("lint failed on the first attempt in 6 of 14 tasks"). The three previous releases each opened with such a review, made by reading every session transcript.
- **The pre-existing-failure baseline survives between sessions** (`verify.baselineCache`, under `~/.pi/agent/project-profile/baselines/`): the last full-run diagnostics of each project-wide check are kept with a fingerprint of the tree — HEAD, every dirty or untracked file with its content stamp, the detected manifests, the installed-dependency markers (`node_modules/.package-lock.json`, `.modules.yaml`, `.venv`, …) — for three days. A session that starts on the same tree knows what already failed before the agent's first write, with no background run and none of its race ("a run that finishes after the agent's first write is discarded"). Any change to the fingerprint, no git, an unreadable status or an expired entry means no cache; `/profile forget` drops it.
- **Storage is bounded and visible.** `/profile storage` lists profiles, history, baselines, logs and this repository's files with sizes; `/profile storage prune` and every session start remove files of repositories whose root is gone (a profile with notes, overrides or permissions is kept: an unmounted disk is not a deleted project), baselines past their life, profiles and history not visited for 120 days, and leftovers of interrupted writes. A visit now touches the profile, so a repository used daily whose manifests never change no longer loses its notes after 120 days. `/profile forget` drops the profile, notes, history and baseline of the repository.

## 1.4.0 — 2026-10-27

From a review of every gate message in the author's sessions since 1.2.0: 14 of 32 repair rounds and 6 of 13 review reports came from the defects below, not from the agent's work.

- **A workspace script is an automatic check only when every package script it runs is read-only.** At the root of a pnpm workspace, `turbo run lint` ran `apps/backend`'s `eslint … --fix`: the gate rewrote 33 files in one session, the agent restored them, and the restored files then failed the backend's lint. 12 of the 32 repair rounds came from this. A workspace-wide script (turbo, nx, lerna, `pnpm -r`, `npm --workspaces`, …) that reaches a package script with `--fix`/`--write` or `--watch` is no check now, and neither is a CI step that calls it. Each package is checked with its own read-only checks, and the profile notes why. `DETECTOR_VERSION` 15.
- Committing or staging is no change. Change detection compared git status letters, so a commit started the checks again, and a deletion left by the previous session was reported as "test file deleted" when the next session committed it. It compares file content now (existence, size, modification time).
- Per-file checks get only files that exist. Removing a merged worktree sent `node --check` a file that was gone ("Cannot find module"): a repair round for nothing. A related-tests run (`vitest related`, `pytest <files>`) that involves a deleted file becomes the full run.
- The JSON syntax check reads tool configs as JSONC. `.oxlintrc.json`, `.eslintrc.json`, other dot-files, `tsconfig*.json`, `turbo.json`, `biome.json`, `deno.json` and `.vscode/` files may have comments and trailing commas. `package.json` and data files stay strict JSON.
- Failure summaries show the errors that Node prints with `inspect` (`eN [Error]: Missing credentials …`, `[Error: Failed to collect page data …]`), and stack traces keep their limit of 3 frames when frames without a function name are mixed in. A `next build` that failed on a missing `OPENAI_API_KEY` showed nine stack frames and not the line that named the key, so the agent had to read the log.
- Docs and lockfiles alone start no check. A README change ran the project's lint, and a lockfile change ran the typecheck and the lint, because those checks also read `.md`, `.json` or `.yml` files. Syntax checks still parse a changed lockfile.
- Review of the agent's changes:
  - A test file deleted with its whole worktree or clone (`git worktree remove` after a merge) is no deleted test. One cleanup reported nine and asked for them back.
  - Files in `ignoreDirs` are not reviewed. A patched `node_modules/<pkg>/package.json` asked for `npm install` at the project root.
  - `fit(`, `fdescribe(`, `xit(`, `xtest(` and `xdescribe(` count only with a test name as the first argument. A function called `fit` was reported as a focused test.
  - In JS and TS files, a suppression counts only as a directive that opens a comment, and a focus or skip marker only in code, the way ESLint, TypeScript and the test runners read them. A test title, a fixture string or a comment that mentions `@ts-ignore`, `eslint-disable` or `fit(` is no finding. This repository's own tests got a follow-up turn to remove a focused test that did not exist.
  - Weakening gets the follow-up turn only when it can hide a check that failed in this task: a `@ts-ignore` while the typecheck fails, a `.skip` while tests fail. Lint suppressions added while tests failed no longer ask the agent to undo them (3 of the 4 such follow-ups that were not worktree removals). The message says "made these changes" instead of "added these", because a deletion is not an addition.
- Checks that cannot run are reported once per cause, with the directory: three messages for typecheck, lint and format became one. A missing executable is named as the cause. With no `pnpm` on `PATH` (π started on a Node version without it), the message said "dependencies not installed — run `pnpm install`"; it now says "`pnpm` not found on PATH; install it with `npm install -g pnpm` or `corepack enable pnpm`". An executable installed mid-session is found without a restart (misses are not cached), so `/profile refresh` turns the checks back on. A relative executable (`./gradlew`, `vendor/bin/phpstan`) is looked up in the check's directory, not in π's.
- CI squash-merges Dependabot's npm updates when every CI job passes. They change only development dependencies, not the published code, so they do not start a release. GitHub Actions updates still need a manual merge: the workflow token cannot merge changes to workflow files.

## 1.3.2 — 2026-10-20

- A `[verification]` follow-up that sends the agent back (a repair round, the give-up message, a review finding that needs a fix) now ends with a request for a complete summary of the whole task, updated with the fixes and the verification result. Before, the agent ended with a reply to the check only, mostly that the failure existed before the task (18 of 30 repair rounds in the author's sessions since 1.2.0). That reply became the last message: the task summary moved up out of view, `pi -p` printed the reply, and `/copy` copied it. The give-up message no longer asks for a separate short summary; it asks for what still fails, what was tried, the best hypothesis and the next step in the final message.

## 1.3.1 — 2026-10-16

- The development dependencies follow π 1.0.4 (`@earendil-works/pi-ai`, `pi-coding-agent`, `pi-tui`); the peer range stays `>=0.87.0`. Typecheck and tests also pass against π 1.3.0, the latest release. The extension's code is unchanged.
- CI uses `actions/setup-node` 7.1.0 and `actions/upload-artifact` 7.0.2.

## 1.3.0 — 2026-10-03

- `/profile` now shows `disabled this session: <reason>` next to a check the gate disabled. The report looked the check up by id while the gate stores `id@cwd` (the doctor already used the right key), so the annotation never appeared.
- A check the gate cannot run (tool missing, dependencies not installed, timeout) is now reported to the model once per session as a `[verification]` message, not only as a UI toast the model never sees. Before, the model kept the prompt's promise that the check runs automatically and could report success without any check having run.
- The prompt section's `Verification:` line no longer promises checks that cannot run yet. When every automatic check is unavailable (typically before the first install), it names the commands and the reason instead of "runs … automatically".
- `run_checks` declares `outputSchema` and returns `structuredContent` (`{ status, runs: [{ id, label, status, exitCode, durationMs, summary }] }`), so codemode scripts calling `tools.run_checks()` get data instead of text (π 1.0.0 extension API). It also declares tool `annotations` (`idempotentHint: true`, not read-only, not destructive) for permission extensions, and reports "verification unavailable" as a tool error.
- A weekly `Host compatibility` workflow typechecks and tests against the latest π release, so an upstream API change shows up without waiting for a Dependabot bump.
- The development dependencies follow π 1.0.0 (`@earendil-works/pi-ai`, `pi-coding-agent`, `pi-tui`); the peer range stays `>=0.87.0`.
- Tests: the mock π API now captures command handlers, so `/profile` (`set`, `tests`, `verify`, `note`, `notes`, `show`, `forget`, unknown subcommands) and `/verify` (`lint`, `cancel`, red result sent to the model) run under test; per-turn checks, the repair loop's two stop conditions, superseded notes, re-delivery of scoped instructions after compaction, and user overrides in `effectiveChecks` are pinned as well.
- Detection: a `run:` step that continues a command with a trailing backslash (`cargo clippy \` + `--all-targets -- -D warnings`) is one command now. Before, the first line alone became the CI run and a lint check that could not execute. `DETECTOR_VERSION` 14.

## 1.2.0 — 2026-09-30

From a review of every gate failure in the author's own sessions: all of them were failures that existed before the task (a monorepo root `tsc` over 552 files, 805 lint warnings and 424 unformatted files on `main`, a stale `dist`), and the agent spent turns and `git stash` proving it.

- **Baseline before the first write.** The agent's first read in a project directory starts that project's project-wide typecheck and lint once, in the background, on the untouched tree (the session root at the first prompt as well; at most four directories per session; workspace-wide scripts such as `turbo run lint` are not started this way). What fails there is the pre-existing baseline for the whole session, so the first prompt is no longer the one where every old failure is blamed on the agent. A run that finishes after a write, a shell change or a new prompt is discarded; a run stopped by the gate never marks a check as disabled. The user sees `already fails on the untouched tree (N diagnostics)` once; the agent sees `no new failures` instead of a repair round.
- Detection: a workspace root whose `tsconfig.json` only extends a base config (no `include`, `files` or `references`) gets no synthesized `tsc --noEmit -p tsconfig.json` — that command compiles every package with the base options (thousands of bogus errors, a 2 MB log per run); typecheck runs per package instead, and the profile says so. `DETECTOR_VERSION` 13.
- Output pruning: eslint's stylish output as `next lint` prints it (`54:13  Warning: …`) and prettier's `[warn] <file>` lines are diagnostics now; the file header above a stylish block is kept with its lines and is part of the baseline key, so the same rule in two files is two known failures. Before, both outputs were reduced to pnpm's `ELIFECYCLE Command failed` line with "805 more lines".
- Fix hints: a failing project-wide format script (`prettier --check .`) suggests `prettier --write <the files you changed>` instead of the project's `format` script, which would rewrite every unformatted file in the tree; when only the project script is available, the hint says it rewrites everything and to check `git status`. Paths with shell-special characters (`app/(admin)/…`) are quoted.
- `run_checks` and `/verify` without files at an umbrella directory (no manifest at the root) run the single nested project, or name the nested projects when there are several, instead of answering "no applicable checks".
- A session started in the home directory gets no profile: nothing is injected into the prompt (the layout of `~` is private and no check can run there), nothing is cached, verification stays off.
- The "no changes since the last failure" message no longer contradicts the instruction to stop when a failure is pre-existing.

## 1.1.0 — 2026-09-29

- **Bundled Agent Skill** `project-profile` (`/skill:project-profile`): an operating and troubleshooting guide the model loads on demand — how to read the `<project_profile>` section, what each `[verification]` message means and what to do, the `run_checks` tool, every `/profile` and `/verify` command, a symptom → fix table and all configuration keys. Declared in the `pi` manifest and listed in the π package catalog as a skill.
- `llms.txt` (llmstxt.org format) at the package root and on the site, linking the README, skill, changelog, contributor and security documents for language models and agents.
- Landing site at <https://jlrrequina.github.io/pi-project-profile/> (static; Open Graph and Twitter cards, `SoftwareApplication`/`SoftwareSourceCode`/`FAQPage` structured data, `sitemap.xml`), published by a pinned Pages workflow.
- README: tagline, downloads and catalog badges, *Why* and *How it works*, the full list of instruction files detected, an FAQ (Claude Code/Cursor/Codex/Copilot compatibility, repository safety, tests, prompt caching, overriding a detection, headless runs) and links.
- Fixed: the npm description was 503 characters and the registry stores 255, so npm search, the package page and the π catalog cut it mid-sentence ("…verifies the agent's changes after"). It is now 248 characters and front-loaded. Keywords reworked (`agents-md`, `claude-md`, `cursorrules`, `copilot-instructions`, `guardrails`, `context-engineering`, …).
- Releases attach the tarball's provenance bundle as `<tarball>.intoto.jsonl` (SLSA v1 statement, signature, certificate and transparency-log entry), verified in the workflow before publishing; `gh attestation verify <tarball> --bundle <tarball>.intoto.jsonl -R jlrrequina/pi-project-profile` checks a download without GitHub's attestation store. See SECURITY.md.
- Property-based tests (`test/properties.test.ts`, [fast-check](https://fast-check.dev), dev dependency only): the release version order and changelog moves, the pre-existing-failure baseline (line numbers, timings, CRLF, output order and trailing whitespace never make a known failure new; counts are a multiset difference), secrets never echoed by the diff review, and the prompt section's independence from volatile fields and from the order or path separators of π's loaded-file list.
- Tests guard the discoverability metadata: description length, catalog keyword and manifest entries, skill frontmatter (name = directory, limits, documented commands and config keys exist), `llms.txt` structure and link targets, site ↔ sitemap ↔ workflow agreement; the tarball smoke test requires the skill and `llms.txt`.

## 1.0.1 — 2026-09-29

- Fixed: paths from tool calls are resolved through symlinks, so files in a symlinked checkout are grouped with their project, shown relative to it and attributed correctly by the review of changes.
- Fixed: the "N known" count of pre-existing failures no longer includes package-manager wrapper lines (`npm error Lifecycle script … failed`).
- Releases are published from GitHub Actions: npm trusted publishing with provenance for the tagged commit, and the same tarball, with a build attestation, on the GitHub release.

## 1.0.0 — 2026-09-29

- **Pre-existing failures.** Diagnostics recorded before a prompt form its baseline (normalised: no line numbers or timings, error codes kept, counted as a multiset). Only new diagnostics make the gate red, reach the agent and form the no-progress signature; a check that fails only with known diagnostics is reported once to the user, does not cost a repair round and no longer blocks the test tier. `/verify` still shows everything.
- **Review of the agent's changes** (`verify.guard`): added suppressions (`@ts-ignore`, `eslint-disable`, `# type: ignore`, `# noqa`, `#[allow]`, `//nolint`, …), skipped or focused tests, stubs, loosened check configs, deleted test files and removed test cases, secrets (masked, never echoed), unignored `.env` files and dependency changes without a lockfile update. Attribution uses the content captured before the agent's first write, or git `HEAD` for files that were clean when the prompt started. Secrets, stale lockfiles and `.only` get one follow-up turn; weakening added while checks were failing gets one follow-up turn.
- **Auto-fix hints**: failing format/lint checks come with the exact writing command for the files they ran on (`prettier --write`, `biome check --write`, `eslint --fix`, `ruff check --fix`, `gofmt -w`, `cargo fmt`, …) or the repo's own `format`/`fix` script.
- **Instructions on demand** (`profile.scopedInstructions`): nested `AGENTS.md`/`AGENTS.override.md`/`CLAUDE.md` that π does not load, and glob-scoped rules (Cursor `.mdc` globs/alwaysApply, Copilot `.instructions.md` applyTo, Windsurf `trigger: glob`) are appended to the first tool result that touches a matching file, once per session (again after compaction).
- **Generated files**: `.gitattributes` linguist-generated patterns and `DO NOT EDIT`/`@generated` headers; editing one adds a note with the regenerate command. The profile lists generated paths and a `generate` command (package scripts, Makefile/just/Task targets, buf, sqlc, Prisma).
- **Test conventions and single-test commands** in the profile (`*.test.ts` next to source, `test_*.py` in tests/, …; `vitest run <file> -t`, `pytest <file>::<test>`, `go test -run`, `cargo test -p`, rspec, phpunit, gradle, maven, dotnet, swift, mix, dart, deno).
- **`/profile doctor`**: required vs installed runtimes (node, python, go, rust, bun), tool and dependency availability, and the commands that would fix them (never run).
- **Parallel checks**: read-only tiers run concurrently (`verify.concurrency`, auto = half the cores, max 4); tools sharing a lock (cargo, gradle, go, …) stay serial; tests and builds run one at a time.
- **Windows**: separator-safe home guard, `/verify` paths, context-file matching and cross-drive files; CI on Linux, macOS and Windows (Node 22.18 and 24).
- Fixed: availability is judged on the command that actually runs, so a narrowed `vitest related` run no longer needs the package manager of the full command on PATH.
- Fixed: shell linters found on PATH (shellcheck, hadolint) are added only when the repository has such files, and never hide the project's own CI or Makefile lint check — detection no longer depends on what happens to be installed.
- Detector version 12.

## 0.2.0 — 2026-09-29

- Scoped test runs: when the changed files allow it, the test tier runs `vitest related --run`, `jest --findRelatedTests`, `go test ./<pkg>/...`, `cargo test -p <package>` (workspace root package; members already run in their own directory) or `pytest <changed test files>` instead of the whole suite. Config/manifest changes, unknown file kinds and ambiguous mappings fall back to the full run; previously failing checks keep their file list across repair rounds. The binary is still resolved at run time.
- `verify.perTurn` (default off): run the syntax + fast tiers after every turn that changed files (tool writes, or a git peek when a shell tool ran) and append a non-continuing informational note when red. Earlier per-turn notes are superseded to keep context small.
- Monorepos: a package's files are checked with the package's own scripts/binaries in its directory, rendered with the workspace's package manager (a member without its own lockfile inherits pnpm/yarn/bun/npm from the workspace root). When the root also runs a workspace-wide command for the same check (`turbo`, `nx`, `pnpm -r`, `--workspaces`, `tsc -b` over references, ...) the package-level duplicate is skipped.
- `cargo check` runs without `--all-targets` unless a test/bench/example target, `#[cfg(test)]` code or a manifest changed.
- Windows: executables resolve through `PATHEXT` (`npm` → `npm.cmd`), `node_modules/.bin/*.cmd` shims and venv `Scripts/` are used, `.cmd`/`.bat` and CI `sh -c` commands run through the shell, and timeouts kill the child directly (no process groups).
- Fixed: boundary handlers now keep entries queued by earlier extensions instead of replacing the draft chain.
- Fixed: a tool installed mid-session (e.g. `vendor/bin/phpstan` after `composer install`) is no longer reported missing until restart.
- Detector version 10 (new `scope` and `coversWorkspace` fields on checks).

## 0.1.0 — 2026-09-29

Initial release.

- Profile: stack / commands / conventions / CI / instruction-file detection for ~30 ecosystems, cached under `~/.pi/agent/project-profile/`, injected as a static `<project_profile>` system-prompt section.
- Verify: `agent_before_settle` gate that runs the project's own checks by tier (syntax → fast → lint automatic; test/build confirmed once per repo), prunes failures, and drives a bounded repair loop (`maxRepairRounds`, stops on no changes or identical failure).
- Environment failures (missing tools, uninstalled deps, timeouts, services down) notify the user and disable the check for the session instead of looping the agent.
- `/profile`, `/verify` commands and the `run_checks` tool.
- Project-root resolution never climbs to the home directory (a stray `~/package.json` or a dotfiles repo at `~` must not turn `~` into the project).
