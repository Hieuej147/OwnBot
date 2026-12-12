# Contributing to OwnBot

Keep each change focused and testable. Use English for code, comments, test names, log and error messages, commits, and pull requests. Preserve multilingual test data.

## Fork and branch

1. Fork the repository in GitHub and clone your fork.
2. Open the upstream repository’s **Code** menu and copy its clone URL. Add it as `upstream`, fetch `main`, and create a branch for the change.
3. Follow [Development](docs/development.md) to start the app. Use a fresh development environment or the documented local worktree helper.

```bash
read -r -p 'Upstream clone URL: ' upstream_url
git remote add upstream "$upstream_url"
git fetch upstream main
git switch -c docs/example upstream/main
```

Use a short branch name that describes your change. Examples include `fix/approval-resume` and `docs/provider-setup`. Match the commit style in this repository, such as `fix(runner): recover a stopped run` or `docs: explain provider setup`. Common prefixes include `feat`, `fix`, `test`, `docs`, and `ci`.

## Run the relevant checks

| Change | Checks |
| --- | --- |
| Documentation | `pnpm check:docs`. Check that relative links and listed commands work from the stated directory. |
| TypeScript | `pnpm typecheck`, `pnpm test`, and focused tests for the changed area. |
| Postgres, API persistence, authorization, or policy | `pnpm test:postgres` as well as the relevant unit tests. Verify schema upgrades on existing data. |
| Browser flow | `pnpm test:e2e` with fake providers. Add sample-data screenshots to the PR when it changes the UI. |
| Computer image, Docker lifecycle, screen, or network | Use the focused [Docker checks](docs/development.md#docker-tests) and build affected images. |
| Python agent or MCP example | Run the tests listed in the example’s README. |

For a bug fix, first reproduce the problem with a failing test. Run the same test after the change and report both results. For ordering tests use a controllable barrier. Read persisted events in sequence order. Start with [Development](docs/development.md#test-changes) for test database and browser setup.

## Update documentation with behavior

Update the closest public guide when you change a command, default, route, environment variable, or user workflow. Check it against the current code and keep examples runnable. Use placeholders for domains and accounts. Note where a command runs and what it needs.

Add new guides to the [documentation index](docs/README.md). The docs check looks at files Git knows about. If a new guide is ignored, add that specific Markdown file explicitly so the PR includes it.

## Handle dependencies and secrets

- Pin exact versions released at least 14 days ago. Record the version, license, and reason in the PR. Ask for maintainer approval before introducing a dependency or an install-script exception.
- Install with `--ignore-scripts` and include the lockfile with dependency changes.
- Keep `.env`, credentials, private URLs, and real user data out of commits, logs, screenshots, and public reports.
- Use test databases and provider fixtures. Report which live or opt-in checks you ran.

## Open a pull request

Push your branch to your fork and open a focused PR against `main`. Use the [PR template](.github/pull_request_template.md). Describe the user-visible change, why it matters, and how you tested it. Link the issue if one exists. For migration, auth, or computer changes, note deployment impact and how you verified the boundary.

Respond to review feedback and update the PR with verification results. Report failed or skipped checks with their reason. Wait for green CI before merging.

## Use coding assistants

Read [AGENTS.md](AGENTS.md) and the instructions in the areas you touch. Keep validation, ownership, policy, and audit checks intact. Review the resulting diff yourself and run the same checks you would for any other contribution. Agents need explicit authorization to push, open a PR, or merge.

OwnBot accepts contributions under the [MIT License](LICENSE) for its own code. Report security issues privately through [SECURITY.md](SECURITY.md).
