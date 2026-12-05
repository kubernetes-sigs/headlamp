# Backend agent guide

The backend is a Go module in `backend/`. Read
`docs/development/backend.md` and nearby package tests before editing.

## Commands

Run repository wrappers from the root:

- `npm run backend:test`
- `npm run backend:lint`
- `npm run backend:build`

For a focused regression, run `go test -p 1 ./pkg/<package> -run '^TestName$'`
from `backend/`. Use `go test -p 1 ./pkg/<package>` for the package suite and
reserve the test wrapper for backend-wide changes. The
repository test wrapper uses `-p 1`, so do not launch parallel copies of the
full backend suite.

## Backend conventions

- Preserve the existing HTTP, Kubernetes client, authorization, and
  kubeconfig error semantics.
- Add real package-level tests where practical; mock only external boundaries.
- Keep request bodies and proxy behavior bounded, and validate input at the
  existing trust boundary.
- From `backend/`, use `gofmt -w pkg/<package>/<file>.go` with explicit changed
  paths. `npm run backend:format` formats multiple packages; reserve it for
  intentional broad formatting and check for unrelated churn.
- Do not modify generated API or Kubernetes data unless the source of truth
  requires it.

For runtime behavior, `npm run backend:start` is the documented development
server. It uses development-only settings and must not be treated as a
production deployment.
