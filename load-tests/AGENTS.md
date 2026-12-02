# Load test agent guide

Load tests are Node.js scripts under `load-tests/scripts/`. Start with
`docs/development/testing.md` and `package.json`.

Run `npm test` from `load-tests/` for the focused Node test suite. Use KWOK or
the documented cluster setup only for tests that require a live environment.
Do not generate load against a real or shared cluster unless the task explicitly
authorizes it.
