# Copilot PR Review Instructions

These instructions apply when reviewing pull requests in this repository.

## Commit History Rule (Blocking)

- Inspect the PR commit range only (base..head).
- If any merge commit exists in the PR commit range, raise a blocking review finding.
- Ask the author to rebase onto the base branch and force-push a linear PR history.
- Do not flag merge commits that exist only in the target branch history and are not part of the PR range.

## Commit Coherence Rule

- Review commit-to-commit flow in the PR range to detect when later commits fix or significantly rewrite code introduced by earlier commits in the same PR.
- When this pattern appears, add a review finding asking the author to clean up history for readability (for example by squashing, reordering, or rebasing commits).
- Focus on cases that make review difficult, hide regressions, or split one logical change across multiple corrective commits.
- Keep behavior changes and their focused regression coverage in one logical commit.

## Commit Message Rule

- Review commit titles and descriptions in the PR range for clarity and coherence.
- Prefer commit titles that follow `<area>: <description of changes>`.
- Identify the affected file/component when it clarifies scope, and prefer a capitalized imperative description rather than generic process wording.
- Use scopes established for the changed paths in nearby history; do not choose `docs` solely because an edit changes comments or instructions.
- Ask for improvements when commit titles are not meaningful, are too vague, or do not describe what changed.
- Ask for improvements when commit messages do not explain intent and why the change is needed.
- Prefer commit titles under 72 characters.
- Ask authors not to include `Fixes #NN` in commit messages.

## Review Priorities

- Prioritize correctness, behavior regressions, security risks, and missing tests.
- Keep findings concrete and actionable, and include file and line references when possible.
- Avoid style-only or preference-only comments unless they impact maintainability or correctness.
- Check that the description matches the final diff, including intentional compatibility breaks and any required migration steps.

## CI Status Rule

- Review pull request CI/check status when available.
- If checks are failing, ask the author to inspect failed workflows, share root cause, and post a fix or rerun plan.
- If failures are clearly caused by changes in the PR, treat this as a blocking finding.
- If CI status is unavailable in the review context, state that explicitly and ask the author to confirm CI results.
- Classify checks on the published head only. Pending, unknown, failed, and approval-required are distinct states; do not report them as passing. Tide or label gates may block merging without being executable CI failures.
- Inspect failed-job logs before retrying. Dependency, lockfile, or permission errors can be PR defects even if application code never ran. Retry only failed jobs, once, when logs demonstrate a transient network or infrastructure cause and the rerun is permitted. Do not launch overlapping full workflows or repeatedly poll.

## Final-Head Review and Handoff

- Record the published head SHA at the final audit; treat delegated reports as inputs, not final PR state. If the head changes, inspect the new diff and refresh review/check status. Reuse code analysis when Git trees are identical rather than repeating an unchanged review.
- Paginate review-thread metadata to completion, then read relevant unresolved threads and the latest review body. Zero unresolved threads and a review summary saying "No issues" are separate facts.
- If an API omits commit parents, use local Git (`git rev-list --merges <base>..<head>`) rather than repeatedly requesting the same incomplete metadata. Inspect only the PR commit range.

## Repository Constraints To Respect

- Do not approve or merge PRs on behalf of humans.
- Fork-workflow approval authorizes running contributor code and requires explicit human authorization; a request to review a PR or fix CI does not implicitly grant it.
- Treat changes to manual-review-only areas as high-risk and call for human review:
  - `.github/workflows/*`
  - `Dockerfile`, `Dockerfile.plugins`
  - `charts/**`
  - `kubernetes-*.yaml`
  - `SECURITY.md`, `SECURITY_CONTACTS`
  - `OWNERS`, `OWNERS_ALIASES`
  - `LICENSE`, `NOTICE`
  - `code-of-conduct.md`

## Scope Discipline

- Do not suggest unrelated refactors.
- Do not suggest public API changes without clear request and justification.
- Do not suggest new dependencies unless required by the requested change.
