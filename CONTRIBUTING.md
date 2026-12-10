# Contributing to DYPAI

Thanks for helping. This file explains how a change gets in.

## Before you start

- For anything bigger than a small fix, open an issue first so we can agree
  on the approach before you write code.
- Security problems: do **not** open a public issue. See [SECURITY.md](SECURITY.md).
- Read [AGENTS.md](AGENTS.md): layout, tests and rules (they apply to humans too).

## Pull request flow

1. Fork, create a branch (`fix/<name>`, `feature/<name>`).
2. Make the change **with tests** (see AGENTS.md → "How to run the tests").
3. Run locally: `cd engine && bun run test:isolated`, and `selfhost/test/smoke.sh`
   if you touched `selfhost/` or anything the box uses.
4. Sign off every commit (DCO, below): `git commit -s`.
5. Open the PR using the template. Link the issue (`Closes #123`).
6. CI runs on GitHub's public runners: typecheck, engine unit tests, the
   end-to-end smoke test, and a secret scan (gitleaks).
7. An automated review bot may comment on the PR. Its comments are advice;
   address them or explain why not.
8. **A maintainer approves and merges every PR.** Nothing is merged
   without a maintainer's review, including changes from maintainers.

## Developer Certificate of Origin (DCO)

Every commit must carry a `Signed-off-by:` line with your real name and
email, certifying the [Developer Certificate of Origin 1.1](https://developercertificate.org/):
that you wrote the change or otherwise have the right to submit it under
this project's license.

```bash
git commit -s -m "fix(engine): handle empty body in http-request"
```

Forgot? `git commit --amend -s` (last commit) or
`git rebase --signoff main` (all commits of your branch).

By contributing you agree that your contribution is licensed under the
project license, AGPL-3.0-only.


## Style

- TypeScript on Bun. Follow the style of the file you are editing.
- Small PRs with one purpose each are reviewed fastest.
- Write commit messages as `type(scope): what changed` (`fix`, `feat`,
  `test`, `docs`, `chore`).
