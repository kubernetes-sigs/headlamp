# Agent instructions in Headlamp

This guide explains where Headlamp's agent instructions live, why they are
organized this way, and which official references explain their behavior.
AGENTS.md files guide an existing agent; they do not define a custom agent or
guarantee that it follows every instruction.

## Design choices

- **A small shared root, with directory-specific guides.** Shared scope, safety,
  and contribution rules belong in the root. Package commands and local pitfalls
  belong near the files they affect, so unrelated tasks need less context.
- **Actionable guidance instead of a repository inventory.** Keep exact commands,
  working directories, and recurring mistakes in the guides. Link to maintained
  source and documentation rather than duplicating versions or listing every
  file.
- **Focused checks rather than unconditional full builds.** A small regression
  needs checks that exercise it. Global coverage thresholds, broad formatters,
  network-dependent suites, and generated output have different purposes.
- **Shared knowledge verified against code.** Repository memories from frequent
  agent use inform the guides, but only current, contributor-wide facts are
  included. Personal preferences and assumptions about unmerged features are
  not a substitute for checking the implementation.
- **Existing examples and templates remain separate.** Example guides ship with
  bundled examples; generated-plugin instructions serve a different workflow.
  Keeping these files avoids changing what plugin authors receive.
- **Plain Markdown, not persona configuration.** AGENTS.md needs no YAML
  frontmatter or custom-agent definition. Custom agents and reusable skills are
  separate mechanisms, not prerequisites for this layout.
- **Instructions are not enforcement.** Permissions, tests, CI, branch
  protections, and human review enforce boundaries. Stronger wording in an
  instruction file does not replace those controls.
- **Meaningful messages, not compulsory filler.** A self-contained subject can
  suffice for a simple change. Add a body for non-obvious intent or constraints;
  never invent release benefits or test results to fill one.
- **Delegated reports are handoffs, not final PR state.** A subagent can finish
  against a head that another task or maintainer then changes. Verify the
  published SHA and refresh review/check status; review only changed content
  rather than repeating an unchanged code analysis.

GitHub coding and review agent logs also informed these choices. They showed
repeated snapshot line-ending churn, requests for incomplete commit metadata,
partial review-thread samples, and descriptions that no longer matched the
final diff. The root guide therefore asks agents to diagnose generated-file
changes, stage explicit paths, and keep PR descriptions current. Detailed
head, pagination, and CI handling belong in the PR review instructions rather
than every coding task's shared root.

## Where guidance lives

Paths in the guides are repository-root-relative unless stated otherwise.

| Guide                                                                                                 | Focus                                                                              |
| ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| [Root](https://github.com/kubernetes-sigs/headlamp/blob/main/AGENTS.md)                               | Shared scope, safety, validation, generated files, and PR work                     |
| [Frontend](https://github.com/kubernetes-sigs/headlamp/blob/main/frontend/AGENTS.md)                  | React/TypeScript checks, snapshots, list state, and SDK dependency synchronization |
| [Backend](https://github.com/kubernetes-sigs/headlamp/blob/main/backend/AGENTS.md)                    | Focused Go tests, formatting, and server behavior                                  |
| [Desktop](https://github.com/kubernetes-sigs/headlamp/blob/main/app/AGENTS.md)                        | Electron checks and security-sensitive desktop boundaries                          |
| [Documentation](https://github.com/kubernetes-sigs/headlamp/blob/main/docs/AGENTS.md)                 | Markdown/MDX, published links, generated documentation, and proportionate checks   |
| [Plugins](https://github.com/kubernetes-sigs/headlamp/blob/main/plugins/AGENTS.md)                    | Package-local checks, dependency synchronization, templates, and runtime imports   |
| [Pluginctl](https://github.com/kubernetes-sigs/headlamp/blob/main/plugins/pluginctl/AGENTS.md)        | CLI validation and network-dependent test boundaries                               |
| [Charts](https://github.com/kubernetes-sigs/headlamp/blob/main/charts/AGENTS.md)                      | Helm rendering, expected-template regeneration, and human review                   |
| [E2E tests](https://github.com/kubernetes-sigs/headlamp/blob/main/e2e-tests/AGENTS.md)                | Focused browser suites and infrastructure precautions                              |
| [ESLint configuration](https://github.com/kubernetes-sigs/headlamp/blob/main/eslint-config/AGENTS.md) | Shared rules and generated configuration                                           |
| [Load tests](https://github.com/kubernetes-sigs/headlamp/blob/main/load-tests/AGENTS.md)              | Local checks and live-cluster precautions                                          |
| [i18n tool](https://github.com/kubernetes-sigs/headlamp/blob/main/tools/i18n/AGENTS.md)               | Translation CLI checks and locale changes                                          |
| [Releaser](https://github.com/kubernetes-sigs/headlamp/blob/main/tools/releaser/AGENTS.md)            | Local validation and safeguards around publishing                                  |

Individual guides under
[`plugins/examples/`](https://github.com/kubernetes-sigs/headlamp/tree/main/plugins/examples/)
are copied by the [example bundler](https://github.com/kubernetes-sigs/headlamp/blob/main/plugins/headlamp-plugin/scripts/bundle-examples.js).
The SDK also provides a [default plugin guide](https://github.com/kubernetes-sigs/headlamp/blob/main/plugins/headlamp-plugin/template/AGENTS.md)
and a separate [opt-in harness guide](https://github.com/kubernetes-sigs/headlamp/blob/main/plugins/headlamp-plugin/template-agents/AGENTS.md).
These describe generated plugins rather than replacing repository guidance.
Some retained example instructions are stale: the [activity guide](https://github.com/kubernetes-sigs/headlamp/blob/main/plugins/examples/activity/AGENTS.md)
lists a `package` script absent from its [package scripts](https://github.com/kubernetes-sigs/headlamp/blob/main/plugins/examples/activity/package.json).
Check local scripts before using an inherited example workflow.

## Repository-specific decisions and their sources

| Decision                                                      | Why, and where to learn more                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Use the frontend package's test command for a focused check   | The [root wrapper](https://github.com/kubernetes-sigs/headlamp/blob/main/package.json) adds coverage; [Vitest](https://github.com/kubernetes-sigs/headlamp/blob/main/frontend/vitest.config.ts) applies global thresholds that are inappropriate for a small subset.                                                                           |
| Format explicit changed files                                 | Root and frontend wrappers can touch multiple packages. Their scopes are visible in the [frontend scripts](https://github.com/kubernetes-sigs/headlamp/blob/main/frontend/package.json).                                                                                                                                                       |
| Synchronize frontend dependencies with the SDK                | The [synchronizer](https://github.com/kubernetes-sigs/headlamp/blob/main/plugins/headlamp-plugin/dependencies-sync.js) copies runtime and dev dependencies with explicit exclusions; [SDK scripts](https://github.com/kubernetes-sigs/headlamp/blob/main/plugins/headlamp-plugin/package.json) check drift and regenerate dependent lockfiles. |
| Distinguish empty lists from failed or partial requests       | [useKubeObjectList](https://github.com/kubernetes-sigs/headlamp/blob/main/frontend/src/lib/k8s/api/v2/useKubeObjectList.ts) can return empty items on failure and per-cluster entries with partial namespace data. Consumers must inspect error, loading, and success states.                                                                  |
| Treat generated documentation as output                       | The [frontend development guide](development/frontend.md) explains API and Storybook generation. Intentional source, story, test, or doc-comment changes can require regeneration; unrelated prose changes do not.                                                                                                                             |
| Keep CLI and network-dependent plugin tests distinct          | The [pluginctl testing guide](https://github.com/kubernetes-sigs/headlamp/blob/main/plugins/pluginctl/README.md) distinguishes isolated CLI fixtures from unit/coverage workflows that contact package hosts.                                                                                                                                  |
| Distinguish Helm version updates from other rendering changes | The [version updater](https://github.com/kubernetes-sigs/headlamp/blob/main/charts/headlamp/tests/update-version.sh) creates missing outputs but skips existing files with current version markers; the [chart guide](https://github.com/kubernetes-sigs/headlamp/blob/main/charts/AGENTS.md) also documents direct rendering.                 |
| Use website-relative links only within the documentation tree | Source files outside that tree need absolute GitHub URLs, not website paths. See the linking patterns in [contributor guidance](contributing.md).                                                                                                                                                                                              |
| Check commit structure separately from meaning                | Correct syntax and line lengths do not establish truthful scope or intent. Compare the message with same-file history and the actual diff; see the [commit guidance](contributing.md#2-follow-commit-guidelines).                                                                                                                              |

## Client behavior

The project intends shared and scoped guidance to work together without
conflicts. Discovery and precedence are client-specific:

- **Copilot on GitHub** documents nearest-file precedence for agent instructions.
  See its [repository-instruction guide](https://docs.github.com/en/copilot/how-tos/copilot-on-github/customize-copilot/add-custom-instructions/add-repository-instructions).
- **Copilot CLI** combines applicable files without a general precedence order
  between them. Its [custom-instruction guide](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-custom-instructions)
  documents locations and `/instructions` for inspecting discovery.
- **VS Code** uses the selected harness, not merely the selected model, to load
  instructions. Its [custom-instruction guide](https://code.visualstudio.com/docs/agent-customization/custom-instructions)
  explains the Instructions list, request References, and Agent Debug Logs.
- **Codex** builds an initial chain from global guidance and the repository root
  down to the working directory. Its [AGENTS.md guide](https://developers.openai.com/codex/guides/agents-md)
  explains overrides, filename fallbacks, and its default 32 KiB project limit.
- **Gemini CLI** defaults to `GEMINI.md`. Its filename configuration is described
  below; selecting a Gemini model inside another harness does not change that
  harness's instruction loader.

Inspect the client's loaded instructions and actual tool activity rather than
relying only on a model saying it read a file. Start a fresh session when
checking instruction edits, or use the client's documented reload mechanism.

## Gemini CLI setup

The [Gemini context guide](https://geminicli.com/docs/cli/gemini-md/) describes
global, workspace, and just-in-time context. To reuse AGENTS.md files, merge
this optional example into the project's `.gemini/settings.json`:

```json
{
  "context": {
    "fileName": ["AGENTS.md", "GEMINI.md"]
  }
}
```

No Gemini settings file is added by this PR. The official
[configuration reference](https://geminicli.com/docs/reference/configuration/)
explains settings precedence; its [schema](https://github.com/google-gemini/gemini-cli/blob/main/schemas/settings.schema.json)
accepts a string or string array for `context.fileName`.
Use `/memory show` to inspect concatenated context and `/memory reload` to rescan
it in versions documented by the guide. Loading context does not prove that the
agent follows it.

## Supporting observations

PR state can change after delegation or history rewrites. The review guidance
therefore checks the published head, paginated review state, and log-based CI
classification. These are safeguards motivated by the logs, not measured claims
that a particular review procedure produces better results.

The tested root guide was 6,244 bytes rather than 21,338 bytes, a 70.7% text-size
reduction. Early trials did not demonstrate better prefix selection, and one
comparison failed complete baseline-instruction exposure. All earlier results
were retained rather than replaced or pooled as independent evidence.
These results describe an earlier frozen revision, not the exact final text.
The experimental message checker and instructions requiring it were subsequently
removed from the proposed changes.

After tuning on known failures, the candidate was frozen before ten new
Rene-authored historical changes were replayed on the same files under both
layouts. Copilot CLI 1.0.2 used the default `claude-haiku-4.5`, with identical
history/source support, a common checker, and one message-only review per task.
Complete instruction payloads and unchanged code during review were verified.

| Held-out message result                                 |  Main | Tuned guidance |
| ------------------------------------------------------- | ----: | -------------: |
| First draft passed structural preflight                 |  3/10 |           8/10 |
| Final message passed the shared checker/review workflow | 10/10 |          10/10 |
| Primary scope supported by inspected same-file history  |  9/10 |           9/10 |
| Exact primary scope of the selected Rene commit         |  6/10 |           6/10 |
| Supported, complete message (AI-assisted assessment)    |  8/10 |           9/10 |

Deduplicated per-request usage across the held-out initial/review sessions was
2,420,151 input tokens for main and 1,812,807 for the candidate (25.1% fewer).
These totals include cache reads/writes and repeated tool-turn context, not just
instructions, and are not a billing-cost claim. Resume shutdown counters were
checked rather than blindly summed.

The shared checker contributed to final format compliance; that is not an
instruction-only improvement. Historical prefixes were tied, and alternatives
can be valid. This small, one-model, explicitly supplied-context test does not
establish natural instruction discovery or general coding superiority. Only
syntax checks and AI-assisted patch review ran: the candidate still produced a
broken timestamp test in one held-out case. No held-out failure was fixed,
retried, or used to retune the candidate. The attempted Gemini run was unavailable,
so no Gemini performance result is claimed. The [PR discussion](https://github.com/illume/headlamp/pull/168)
records the motivating review findings and changes.

## GitHub Copilot references

- [Adding repository custom instructions](https://docs.github.com/en/copilot/how-tos/copilot-on-github/customize-copilot/add-custom-instructions/add-repository-instructions):
  instruction types, file locations, and setup.
- [Custom instructions](https://docs.github.com/en/copilot/concepts/prompting-and-context/custom-instructions):
  effective authoring and the limits of instruction following.
- [Instruction support reference](https://docs.github.com/en/copilot/reference/custom-instructions-support):
  support varies by client and feature.
- The repository's [Copilot review instructions](https://github.com/kubernetes-sigs/headlamp/blob/main/.github/copilot-instructions.md)
  remain separate from its general agent guides.

## Further reading

- [AGENTS.md format](https://agents.md/): plain Markdown, nested scopes, and examples.
- [VS Code codebase customization](https://code.visualstudio.com/docs/agents/guides/customize-copilot-guide):
  choosing instructions, skills, or custom agents and verifying their effect.
- [Anthropic best practices](https://code.claude.com/docs/en/best-practices):
  concise context and the difference between model guidance and enforced checks;
  not a specification for AGENTS.md discovery.
- [Gemini prompt design](https://ai.google.dev/gemini-api/docs/prompting-strategies):
  clear, specific instructions and iterative refinement.
- [Google agent evaluation](https://docs.cloud.google.com/gemini-enterprise-agent-platform/optimize/evaluation/agent-evaluation):
  cases, traces, scoring, and analysis.
- [GitHub's 2,500-repository authoring article](https://github.blog/ai-and-ml/github-copilot/how-to-write-a-great-agents-md-lessons-from-over-2500-repositories/):
  commands, examples, and boundaries. Its custom-agent examples are not YAML or
  persona requirements for ordinary AGENTS.md files.
