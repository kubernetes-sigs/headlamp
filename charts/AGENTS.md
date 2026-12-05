# Helm chart agent guide

The charts are deployment infrastructure. Review `charts/headlamp/values.yaml`,
the templates, and the matching test case before changing defaults or
rendering behavior.

## Validate

- Run `bash charts/headlamp/tests/test.sh` from the repository root for
  template snapshots and failing-render cases.
- Use `make helm-update-template-version` for version updates or new cases with
  missing expected files. It skips existing files with current version markers.
- For non-version rendering changes, regenerate each affected expected file
  directly, for example:

  ```sh
  helm template headlamp ./charts/headlamp --values ./charts/headlamp/tests/test_cases/cluster-api.yaml > ./charts/headlamp/tests/expected_templates/cluster-api.yaml
  ```

  For the default case, use `charts/headlamp/values.yaml` and
  `charts/headlamp/tests/expected_templates/default.yaml`.

- When adding a values behavior, add a matching case under
  `charts/headlamp/tests/test_cases/` and expected output under
  `charts/headlamp/tests/expected_templates/`.
- Adding or changing a failing validation belongs under
  `charts/headlamp/tests/failing_test_cases/`.

Do not hand-edit generated expected templates or other synchronized chart
output. Review output diffs for unrelated Helm-version churn.
