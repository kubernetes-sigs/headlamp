# E2E test agent guide

Read `e2e-tests/README.md` before running infrastructure-dependent tests.
The Playwright suites may require Docker, kind, kubectl, Helm, a built
frontend/backend, and cluster credentials.

Run from `e2e-tests/` and use the narrowest existing suite:

- `npm run test:unit`
- `npm run test:base-url`
- `npm run test:storybook -- <Playwright arguments>`
- `npx playwright test <spec> --project=chromium`

Run setup scripts only when the selected spec requires them. Do not delete
clusters or generated credentials indiscriminately; remove only resources
created by the test run and preserve unrelated kind clusters and local config.
Keep screenshots out of the repository; attach them to PRs instead.
