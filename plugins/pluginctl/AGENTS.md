# Pluginctl agent guide

Pluginctl is a Node.js CLI and library for plugin installation and management.
Read `plugins/pluginctl/README.md` and nearby tests before changing behavior.

Run from `plugins/pluginctl/`:

- `npm run test:unit -- --runInBand`
- `npm run test:cli`

Run `npm run test:coverage` only when broad coverage validation is needed.
The CLI suite is isolated; the unit suite, coverage, and legacy workflow tests
require access to Artifact Hub and plugin archives. Mock external package hosts
in new unit tests and preserve real-process CLI coverage for extraction,
packaging, and argument validation behavior.
