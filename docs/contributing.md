---
title: Contribution Guidelines
sidebar_label: Contributing
sidebar_position: 4
---

This section has information on how to contribute to Headlamp. It assumes you have cloned
this repository (or your own GitHub fork).
Any contributions to the project are accepted under the terms of the project's
license ([Apache 2.0](https://github.com/kubernetes-sigs/headlamp/blob/main/LICENSE)).

## Code of Conduct

Please refer to the [Kubernetes Community Code of Conduct](https://kubernetes.io/community/code-of-conduct/).

## Development practices

The Headlamp project follows the [Kinvolk Contribution Guidelines](https://github.com/kinvolk/contribution),
which promotes good and consistent contribution practices across Kinvolk's
projects. Before starting to contribute, and in addition to this section, please
read those guidelines.

## Community Monthly Call

We hold a monthly call to discuss the project, the roadmap, and the community.

You can find Headlamp's Community Call event in its [CNCF calendar](https://zoom-lfx.platform.linuxfoundation.org/meetings/headlamp?view=month).

## Filing an issue or feature request

Please use the [project's issue tracker](https://github.com/kubernetes-sigs/headlamp/issues) for filing any bugs you find or features
you think are useful.

### Guidelines for Submitting an Issue

When submitting an issue, follow these guidelines to help maintainers address it efficiently:

**Search for Existing Issues:**

- Use the issue tracker to see if your issue already exists. If it does, consider adding your input to the existing issue instead of opening a new one.
- If the issue doesn't exist, please create a new issue using one of the templates available:
  - [For bug related issues](https://github.com/kubernetes-sigs/headlamp/issues/new?assignees=&labels=bug&projects=&template=bug_report.md&title=)
  - [For feature requests](https://github.com/kubernetes-sigs/headlamp/issues/new?assignees=&labels=enhancement&projects=&template=feature_request.md&title=)

### Security issues

For filing security issues that are sensitive and should not be public, please see our [SECURITY.md](https://github.com/kubernetes-sigs/headlamp/blob/main/SECURITY.md).

## Submitting a Pull Request (PR)

Follow these steps when submitting a PR to ensure it meets the project’s standards.

### 1. Run Tests and Format Your Code

Run the following commands from your project directory:

- `npm run frontend:test` - Run the test suite
- `npm run frontend:lint` - Check code for lint and formatting issues
- `npm run frontend:lint:fix` - Automatically fix lint and formatting issues where possible
- `node tools/check-license-headers.js` - Check that source files have a copyright and license header

These steps ensure your code is functional, well-typed, and formatted consistently.

---

### 2. Follow Commit Guidelines

Use **atomic commits** to keep each commit focused on a single change. Follow this structure for your commit messages:

`<area>: <description of changes>`

- Choose the area from recent commits touching the same files, not the edit
  type. For example, root instruction changes use `AGENTS.md`, not `docs`.
  An optional component follows the area, as in the examples below.
- Start the description with a capitalized imperative verb (`Add`, `Fix`,
  `Remove`) and describe the actual diff, not an older commit's change.
- Keep the title on one physical line of at most 72 characters. Separate any
  body with a blank line and hard-wrap it at 72 characters.

- Commits should be atomic and self-contained. Divide logically separate changes
  to separate commits. This principle is best explained in the Linux Kernel
  [submitting patches](https://www.kernel.org/doc/html/v4.17/process/submitting-patches.html#separate-your-changes) guide.

- Commit messages should explain the intention, _why_ something is done. This,
  too, is best explained in [this section](https://www.kernel.org/doc/html/v4.17/process/submitting-patches.html#describe-your-changes) from the Linux
  Kernel patch submission guide.
  A self-contained title can suffice for a simple change; add a body for
  non-obvious intent or constraints, without inventing motivation or results.

- Commit titles (the first line in a commit) should be meaningful and describe
  _what_ the commit does.

- Before pushing, inspect the actual message with `git log -1 --format=%B`.

- Don't add code you will change in a later commit (it makes it pointless to
  review that commit), nor create a commit to add code an earlier commit should
  have added. Consider squashing the relevant commits instead.

- It's not important to retain your development history when contributing a
  change. Use `git rebase` to squash and order commits in a way that makes them easy to
  review. Keep the final, well-structured commits and not your development history
  that led to the final state.

- Consider reviewing the changes yourself before opening a PR. It is likely
  you will catch errors when looking at your code critically and thus save the
  reviewers (and yourself) time.

- Use the PR's description as a "cover letter" and give the context you think
  reviewers might need. Use the PR's description to explain why you are
  proposing the change, give an overview, raise questions about yet-unresolved
  issues in your PR, list TODO items etc.

#### Examples:

**Good**

- `frontend: HomeButton: Fix so it navigates to home`
- `backend: config: Add enable-dynamic-clusters flag`
- `AGENTS.md: Add scoped agent guides`

**Bad**

- `updates the manifest`
- `Init feature added.`
- `this adds new colors to the dashboard`

For more detailed commit practices, see Kinvolk's [Git contribution guidelines](https://github.com/kinvolk/contribution/tree/master/topics/git.md).

---

### 3. Write a Descriptive PR Description

When opening a PR, make sure to:

- **Summarize your changes** and **why** they are needed.
- **Link to the related issue** via `fixes #ISSUE_NUMBER`, if applicable.
- **Provide steps to test** the changes.

Example:

**This PR fixes the home button bug where the button did not navigate back to the homepage.**

**Steps to Test:**

1. Click on the 'Home' button in the sidebar.
2. Verify that it navigates to the main screen.

---

### 4. Use Labels for Organization

Add relevant labels to your PR to help with triaging and prioritization:

Example:

- enhancement
- documentation

## Coding style

The coding style for the `backend` and `frontend` should be consistent.
For helping and verifying that, we have go and js linters.

For linting the `backend` and `frontend`, use the following commands
(respectively):

```bash
npm run backend:lint
```

```bash
npm run frontend:lint
```

The linters are also run in the CI system, so any PRs you create will be
tested for compliance with the coding style.

To speed up a review from the project's maintainers, please make sure that
the CI checks are passing for your PR.

## Complex contributions

If you have a complex contribution in mind (meaning changes in the architecture
or a lot of LOC changed), it is advisable to first file a GitHub issue and
discuss the implementation with the project's maintainers via [#headlamp](https://kubernetes.slack.com/messages/headlamp) Slack channel.

## Translations

If you want to contribute to the internationalization of Headlamp, please refer to the
dedicated [i18n docs](./development/i18n).

## Commit guidelines

For general guidelines on making PRs/commits easier to review, please check
out Kinvolk's
[contribution guidelines on git](https://github.com/kinvolk/contribution/tree/master/topics/git.md).

## Testing

Major new functionality must include automated tests that exercise the new
behavior. These tests must be part of the project's automated test suite, and
reviewers must verify that they are included before approving the pull request.

The frontend test suite includes Storybook-related tests. New components should
have an associated story when possible.

For running the frontend tests, use the following command:

```bash
npm run frontend:test
```

The backend uses go's testing and can be run by using the following command:

```bash
npm run backend:test
```

Tests will run as part of the CI after a Pull Request is open.

### Choosing which test to add

Pick the smallest test that would fail if the change were wrong:

- **A component's markup:** add or update its Storybook story. The snapshot
  test in `frontend/src/storybook.test.tsx` renders every enabled story and
  compares the DOM, so a separate test that only checks that the component
  renders the same markup adds nothing. Stories whose title ends in `DontTest`
  or that set `parameters.storyshots.disable` are skipped, so they get no
  snapshot coverage. When you change markup, update the affected snapshots.
  The snapshots compare DOM, not how the page looks in a browser, so check
  visual changes by hand and include screenshots in the PR.
- **Logic in a helper, hook or store:** add a Vitest test next to the code
  (`*.test.ts` or `*.test.tsx`). Test the behavior, such as the returned value
  or the state change, not how it is implemented.
- **A user interaction:** add a Vitest test that drives the component, for
  example a click, and checks the result.
- **Backend code:** add a Go test (`*_test.go`) next to the code. Prefer
  `httptest` and real files over mocks, and mock only what you cannot run, such
  as an external API.
- **A flow across the frontend and the backend:** use the Playwright tests in
  `e2e-tests/`. They are slow, so keep them for flows that the other tests
  cannot cover.
- **A bug fix:** add a test that fails without the fix and passes with it.

Tests that tend to be sent back in review:

- A test that repeats what an enabled story snapshot or an existing test
  already checks.
- Several near-identical tests where one table-driven test would do.
- A test with no assertion that would fail if the behavior broke.

## Code review standards

Pull requests are merged through Prow/Tide only after receiving both `lgtm`
from a `reviewers` member (`headlamp-reviewers` or `headlamp-maintainers` in
[OWNERS](https://github.com/kubernetes-sigs/headlamp/blob/main/OWNERS)) and
`approved` from an `approvers` member (`headlamp-maintainers` in `OWNERS`).
Because a PR author cannot apply `lgtm` to their own PR, every merged change
requires review by at least one other person in addition to the author.

Before applying `lgtm` or `approve`, reviewers verify that:

- **Correctness and regressions:** The change solves the stated problem, handles
  edge cases, and does not introduce regressions.
- **Security and sensitive paths:** Untrusted inputs, authentication/RBAC,
  credentials, and manual-review-only files (such as `.github/workflows/*`,
  `Dockerfile*`, `charts/`, `kubernetes-*.yaml`, `SECURITY.md`,
  `SECURITY_CONTACTS`, `OWNERS`, `OWNERS_ALIASES`, `LICENSE`, `NOTICE`, and
  `code-of-conduct.md`) are reviewed carefully.
- **Tests and CI:** Major new behavior and bug fixes include automated tests
  (see [Testing](#testing)), and required CI, lint, and formatting checks pass.
- **Scope and commit hygiene:** Changes stay focused on a single purpose without
  unrelated refactors, and commits follow the [commit guidelines](#2-follow-commit-guidelines)
  with a linear history.
