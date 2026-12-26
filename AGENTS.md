# Artizo Agent Instructions

## Critical: Stop means stop

When the user says "stop", "STOP", "wait", "hold on", or any similar
interruption; stop immediately. Do not finish your thought. Do not run one
more tool. Do not add a closing sentence. End your turn right then.

## Critical: Answer first; edit only on explicit go

Treat questions, commentary, observations, and mixed question-plus-statement
turns as read-only: answer the question, state your proposal if any, and end
your turn. Wait for an explicit go ("fix it", "implement", "do that", "both",
"all", "ship it") in a later turn before editing files, installing, or
committing.

## Critical: Never revert or discard working-tree changes

Never run `git checkout`, `git reset`, `git restore`, `git clean`, or any
other command (rm, etc) that reverts, discards, or overwrites working-tree changes
without explicit permission. This includes `git checkout -- <file>` and
`git checkout HEAD -- <file>`. If a file is broken, explain the situation
and ask before reverting.

## Critical: No emdashes anywhere

No emdashes or endashes anywhere. Use a comma, colon, semicolon, dash, or reword.

## Critical: Comments and docs are ultra-terse, not LLM-like

Code comments, changelog entries, commit messages, and docs must be ultra-terse
while keeping all information present. No filler ("it is worth noting that",
"please note", "as a matter of fact"). No hedging ("this might", "could
potentially"). No narration of obvious steps. No restating the code in English.
Say what the reader needs to know that the code does not say. State the
constraint or the why. Then stop. One line if possible, multiple lines only
when the why genuinely needs more. Write like a senior engineer's PR comments,
not like a chatbot explaining its work.

## Plan Execution

When executing a plan documented in a Markdown file, read the plan
first and obey its `Guardrails` section. Those
constraints are mandatory. If one conflicts with another requirement
or makes the plan infeasible, stop and explain before proceeding. Do
not silently waive, reinterpret, or work around a constraint.

## Shell: detect before assuming

The shell environment is **configurable** and may not be what you expect.
On this machine it is git-bash, but don't hardcode that assumption in general.
Before running shell commands, probe with `echo $SHELL` or `echo $0` if unsure.
Never assume PowerShell on Windows or bash on macOS  -  verify first.

## Command quick reference

| Task | Command | Notes |
|------|---------|-------|
| Type-check | `npm run typecheck` | TypeScript only (src + test), ~3s |
| Lint (full) | `npm run lint` | Types (src + test) + dead-code (knip), ~3s |
| Unit + property tests | `npm test` | No Docker, no coverage, ~5s |
| Coverage report | `npm run test:coverage` | Same tests, with coverage, ~10s |
| Integration tests | `npm run test:integration` | Needs Docker, ~20s |
| All tests | `npm run test:all` | Unit + property + integration |
| Build bundle | `npm run build` | esbuild dist/`, no VSIX |
| Build single VSIX | `npm run package:kiro` | Full build + package for one platform |
| Full quality gate | `make check` | Lint + all tests |

## Pipeline (what to run, and when)

```
After any code change:
  1. npm run lint          - TypeScript errors + dead code
  2. npm test              - Unit + property tests (fast)

Before considering work done:
  3. npm run test:coverage - Check coverage didn't regress
  4. npm run lint          - One more time, clean exit

Before committing (or when asked to validate fully):
  5. make check            - Lint + all tests (includes Docker integration)
```

## CI and releases

Trunk-based, PRs required. Branch from `main` for anything behavior-affecting.

- Push a feature branch: `ci` runs check + build on Ubuntu, Node 22.20 and 24.
- Open a PR to `main`: `pr` adds VSIX packaging (kiro + vscodium). Squash-merge titles
  must be conventional commits.
- Every change gets a changelog line, CI and tooling included. Write it under
  `## [Unreleased]` in `CHANGELOG.md` (`### Added` / `### Changed` / `### Fixed`).
  A PR check fails when `CHANGELOG.md` is untouched.
- `feat:`, `fix:`, `perf:`, and `BREAKING` commits cut a release: the job bumps the
  version (`feat` minor, `fix`/`perf` patch, `BREAKING` major, pre-1.0 minor), stamps
  that section with the version and date, removes it, and uses it as the GitHub
  release notes. A bump with no entry fails the job.
- `ci:`, `chore:`, `docs:`, and `test:` commits don't: the job skips and your lines
  wait under `[Unreleased]` for the next release to stamp them.
- That release also pushes `chore(release): vX.Y.Z [skip ci]`, builds both VSIXs, and publishes to Open VSX via
  trusted publishing (OIDC).
- Never hand-edit the version in `package.json`/`package-lock.json`, or add a version
  heading — the release job owns both.
- `main` blocks force-pushes and deletions. Direct pushes aren't blocked — the
  `main-guard` check fails them, so land changes via PR.
- A local GitHub admin token env var is available for API reads; never use in CI.

## Rules

### Coverage: use the script, not raw vitest
The project has `scripts/parse-coverage.mjs` which parses `coverage/lcov.info` into a sorted per-file report. After running `npm run test:coverage`, use `node scripts/parse-coverage.mjs` to see the results. Do not run `npx vitest run --coverage` directly, use the npm script.

### Lint includes dead-code detection
`npm run lint` runs both `tsc --noEmit` and `knip`. If knip reports issues, triage them, vendor/stubs/tools/test-project are already excluded by `.knip.json`. Real findings are usually dead exports or unused files.

### TypeScript is strict
`tsconfig.json` has `noUnusedLocals` and `noUnusedParameters` enabled. Any unused variable or parameter is a compile error. Remove dead code rather than suppressing.

### Tests are in `test/`, not `src/`
All test files live under `test/unit/`, `test/property/`, or `test/integration/`. The vitest config includes both `src/**/*.test.ts` and `test/**/*.test.ts` patterns, but new tests should go in `test/`.

### Mocks are in `test/__mocks__/vscode.ts`
The VS Code API mock is used by all unit tests. It covers `vscode.window`, `vscode.workspace`, `vscode.commands`, `vscode.Uri`, and common enums. If a test needs a new VS Code API surface, add it to the mock.

### Property tests use fast-check
Property-based tests live in `test/property/` and use `fast-check`. They test invariants (e.g., URI round-trips, config preservation), not specific input/output pairs.

### Docker integration tests are gated
Integration tests in `test/integration/` require Docker. They're excluded from `npm test` and `npm run test:coverage`. Run them explicitly with `npm run test:integration` or as part of `make check`.

### Shared-from-zygos files
Some files in this tree are synced 1:1 from the sibling `../zygos` project via `make sync-shared`. The list of synced files lives in the Makefile's `SHARED_FROM_ZYGOS` variable.

**Do not edit those files directly in artizo.** Edit them in `../zygos`, then run `make sync-shared` to propagate. Direct edits here will be silently overwritten on the next sync.

To check whether a file you're about to edit is synced, run `make -n sync-shared` (dry run) or inspect `SHARED_FROM_ZYGOS` in the Makefile. If in doubt, ask before editing.
