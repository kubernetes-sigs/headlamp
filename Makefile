GO111MODULE=on
export GO111MODULE

SERVER_EXE_EXT ?=
DOCKER_CMD ?= docker
DOCKER_BUILDX_CMD ?= buildx
DOCKER_REPO ?= ghcr.io/headlamp-k8s
DOCKER_EXT_REPO ?= docker.io/headlamp
DOCKER_IMAGE_NAME ?= headlamp
DOCKER_PLUGINS_IMAGE_NAME ?= plugins
DOCKER_IMAGE_VERSION ?= $(shell git describe --tags --match 'v*' --always --dirty)
HEADLAMP_SOURCE_COMMIT ?= $(shell git rev-parse HEAD)
DOCKER_IMAGE_EXTRA_TAG ?=
# Detect platform (Windows, macOS, Linux)
ifeq ($(OS),Windows_NT)
    DOCKER_PLATFORM ?= local
else
    UNAME_S := $(shell uname -s)
    ifeq ($(UNAME_S),Darwin)
        UNAME_M := $(shell uname -m)
        ifeq ($(UNAME_M),arm64)
            DOCKER_PLATFORM ?= linux/arm64
        else
            DOCKER_PLATFORM ?= linux/amd64
        endif
    else
        DOCKER_PLATFORM ?= local
    endif
endif
# The plugins container follows the host platform by default, like the main
# image. Override to cross-build, e.g. DOCKER_PLUGINS_PLATFORM=linux/amd64.
DOCKER_PLUGINS_PLATFORM ?= $(DOCKER_PLATFORM)
DOCKER_PUSH ?= false
EMBED_BINARY_NAME := headlamp_app
# Get version and app name from app/package.json
APP_VERSION ?= $(shell node -p "require('./app/package.json').version" 2>/dev/null || echo "unknown")
APP_NAME ?= $(shell node -p "require('./app/package.json').productName" 2>/dev/null || echo "Headlamp")
APP_VERSION := $(APP_VERSION)
APP_NAME := $(APP_NAME)
export APP_VERSION APP_NAME
# The shared driver combines version metadata with caller-supplied Go flags.
BUILD_VERSION_FLAGS := --version-metadata
# embed build flags
EMBED_BUILD_FLAGS := $(BUILD_VERSION_FLAGS) --embed

# Windows reads a binary's publisher details from a VERSIONINFO resource, and
# only a plain x.y.z can fill its numeric fields, so fall back to zeros for
# release candidates and for the "unknown" APP_VERSION above.
APP_VERSION_NUM ?= $(or $(shell node -p "(/^[0-9]+[.][0-9]+[.][0-9]+$$/.test(process.argv[1]||'') ? process.argv[1] : '0.0.0')" "$(APP_VERSION)"),0.0.0)
VERSIONINFO_VERSION := v1.4.1
versioninfo-numeric-flags = \
	-ver-major $(word 1,$(1)) -ver-minor $(word 2,$(1)) -ver-patch $(word 3,$(1)) -ver-build 0 \
	-product-ver-major $(word 1,$(1)) -product-ver-minor $(word 2,$(1)) \
	-product-ver-patch $(word 3,$(1)) -product-ver-build 0
VERSIONINFO_FLAGS = -platform-specific \
	-file-version "$(APP_VERSION)" -product-version "$(APP_VERSION)" \
	$(call versioninfo-numeric-flags,$(subst ., ,$(APP_VERSION_NUM)))
GOOS ?= $(shell go env GOOS)
WINDOWS_VERSIONINFO_PREREQUISITE := $(if $(filter windows,$(GOOS)),backend-versioninfo,)

ifeq ($(OS), Windows_NT)
	SERVER_EXE_EXT = .exe
endif

ifeq ($(OS), Windows_NT)
	UNIXSHELL = false
	ifdef BASH_VERSION
		UNIXSHELL = true
	endif
	ifdef BASH_VERSION
		UNIXSHELL = true
	endif
else
	UNIXSHELL = true
endif

# Bootstrap the stdlib-only driver for the host, never for a caller's cross-build
# target. Only these Go subprocesses receive the sanitized environment.
# Probe the executing shell: cmd.exe retains single quotes; POSIX shells remove
# them. Windows Make may fall back to cmd.exe while SHELL still names sh.exe.
# The semicolon prevents Make from launching an external echo directly.
BACKEND_POSIX_SHELL := $(shell echo 'headlamp-posix-shell';)
BACKEND_BOOTSTRAP_SETTINGS = GOENV=off GO111MODULE=off GOTOOLCHAIN=local GOFLAGS= GOWORK=off CGO_ENABLED=0 GOOS= GOARCH= GOEXPERIMENT= GO386= GOAMD64= GOARM= GOARM64= GOMIPS= GOMIPS64= GOPPC64= GORISCV64= GOWASM= GOFIPS140=off
# Resolve once on first use, so unrelated targets do not invoke Go.
ifeq ($(BACKEND_POSIX_SHELL),headlamp-posix-shell)
	BACKEND_BOOTSTRAP_ENV = $(BACKEND_BOOTSTRAP_SETTINGS)
	BACKEND_BUILD_HOST = $(eval BACKEND_BUILD_HOST := $(shell $(BACKEND_BOOTSTRAP_ENV) go env GOHOSTOS GOHOSTARCH))$(BACKEND_BUILD_HOST)
else
	BACKEND_BOOTSTRAP_CMD = $(foreach setting,$(BACKEND_BOOTSTRAP_SETTINGS),set "$(setting)"&&)
	BACKEND_BUILD_HOST = $(eval BACKEND_BUILD_HOST := $(shell $(BACKEND_BOOTSTRAP_CMD) go env GOHOSTOS GOHOSTARCH))$(BACKEND_BUILD_HOST)
	BACKEND_BUILD_ID := $(shell echo %RANDOM%-%RANDOM%-%RANDOM%)
endif
BACKEND_BUILD_TOOL = $(CURDIR)/backend/.build/backend-build-$(word 1,$(BACKEND_BUILD_HOST))-$(word 2,$(BACKEND_BUILD_HOST))
BACKEND_BUILD_EXE_EXT = $(if $(filter windows,$(word 1,$(BACKEND_BUILD_HOST))),.exe)
BACKEND_BUILD_TOOL_WINDOWS = $(BACKEND_BUILD_TOOL)-$(BACKEND_BUILD_ID)-$@$(BACKEND_BUILD_EXE_EXT)

# Use a distinct executable for each recipe so concurrent builds never replace
# a running Windows executable. Go's cache handles unchanged source/toolchains.
ifeq ($(BACKEND_POSIX_SHELL),headlamp-posix-shell)
define build-backend
	@set -e; \
	tool="$(BACKEND_BUILD_TOOL)-$$$$$(BACKEND_BUILD_EXE_EXT)"; \
	trap 'status=$$?; if command -v rm >/dev/null 2>&1; then if ! rm -f "$$tool"; then printf "Failed to remove bootstrap: %s\n" "$$tool" >&2; if [ "$$status" -eq 0 ]; then status=1; fi; fi; else printf "Bootstrap retained (rm unavailable): %s\n" "$$tool" >&2; fi; exit "$$status"' 0; \
	trap 'exit 130' INT; trap 'exit 129' HUP; trap 'exit 143' TERM; \
	$(BACKEND_BOOTSTRAP_ENV) go build -o "$$tool" tools/build-backend.go; \
	cd backend; \
	$(2) "$$tool" $(1)
endef
else
# Separate recipe shells keep bootstrap-only set commands out of the backend.
define build-backend
	$(BACKEND_BOOTSTRAP_CMD) go build -o "$(BACKEND_BUILD_TOOL_WINDOWS)" tools/build-backend.go
	cd backend && $(foreach setting,$(2),set "$(setting)"&&) "$(BACKEND_BUILD_TOOL_WINDOWS)" $(1) && (del /Q "$(subst /,\,$(BACKEND_BUILD_TOOL_WINDOWS))" & if exist "$(subst /,\,$(BACKEND_BUILD_TOOL_WINDOWS))" (echo Failed to remove backend bootstrap: "$(BACKEND_BUILD_TOOL_WINDOWS)" >&2 & exit /B 1)) || (if exist "$(subst /,\,$(BACKEND_BUILD_TOOL_WINDOWS))" del /Q "$(subst /,\,$(BACKEND_BUILD_TOOL_WINDOWS))" & exit /B 1)
endef
endif

all: backend frontend

tools/golangci-lint: backend/go.mod backend/go.sum
ifeq ($(UNIXSHELL), true)
	GOBIN=`pwd`/backend/tools go install github.com/golangci/golangci-lint/v2/cmd/golangci-lint@v2.12.2
else
	powershell -Command "$$env:GOBIN='$(CURDIR)/backend/tools'; go install github.com/golangci/golangci-lint/v2/cmd/golangci-lint@v2.12.2"
endif

# Go emits no VERSIONINFO of its own, which leaves headlamp-server.exe with no
# product name, description or company for allowlisting rules to key on. Build
# the resource for every architecture up front: the _windows_<arch> filename
# suffixes keep the linker from touching it anywhere but Windows, so the
# non-Windows and cross-compiled builds below stay unaffected.
.PHONY: backend-versioninfo backend-versioninfo-host
# The generator is a host tool, so it has to build for the host even while the
# surrounding build cross-compiles. Recursing with the target settings emptied
# is what clears them for both ways of asking for a cross-build: values given
# on the make command line outrank a target-specific assignment, the override
# that would beat them is a parse error on the make 3.81 that ships with macOS,
# and emptying them in the recipe instead would need shell-specific syntax.
backend-versioninfo:
	$(MAKE) backend-versioninfo-host GOOS= GOARCH=

backend-versioninfo-host:
	cd backend/cmd && go run github.com/josephspurrier/goversioninfo/cmd/goversioninfo@$(VERSIONINFO_VERSION) $(VERSIONINFO_FLAGS) versioninfo.json

backend-lint: tools/golangci-lint
ifeq ($(UNIXSHELL), true)
	cd backend && ./tools/golangci-lint run
else
	cd backend && tools\golangci-lint.exe run
endif

backend-lint-fix: tools/golangci-lint
ifeq ($(UNIXSHELL), true)
	cd backend && ./tools/golangci-lint run --fix
else
	cd backend && tools\golangci-lint.exe run --fix
endif

frontend/build: frontend

.PHONY: app
app-prepare: frontend/build
	cd app && npm ci && node --experimental-strip-types ./scripts/setup-plugins.ts
app-build: app-prepare
	cd app && npm run build
app: app-prepare
	cd app && npm run package -- --win --linux --mac
app-win: app-prepare
	cd app && npm run package -- --win --x64 --arm64
app-win-x64: app-prepare
	cd app && npm run package -- --win --x64
app-win-arm64: app-prepare
	cd app && npm run package -- --win --arm64
app-win-msi: app-win-msi-x64
app-win-msi-x64: app-prepare
	cd app && npm run package -- --win --x64
	cd app && MSI_ARCH="x64" node windows/msi/build.js
app-win-msi-arm64: app-prepare
	cd app && npm run package -- --win --arm64
	cd app && MSI_ARCH="arm64" node windows/msi/build.js
app-linux: app-prepare
	cd app && npm run package -- --linux
app-mac: app-prepare
	cd app && npm run package -- --mac
app-test:
	cd app && npm install
	cd app && npm run test
app-tsc:
	cd app && npm install
	cd app && npm run tsc

app/node_modules/.package-lock.json: app/package-lock.json
	cd app && npm ci

.PHONY: app-i18n-check
app-i18n-check: app/node_modules/.package-lock.json
	@echo "Checking app translations. If this fails use: 'npm run i18n' in the app/ folder"
	cd app && npm run i18n-check

.PHONY: backend
backend: $(WINDOWS_VERSIONINFO_PREREQUISITE)
	$(call build-backend,$(BUILD_VERSION_FLAGS) -o ./headlamp-server${SERVER_EXE_EXT} ./cmd)

.PHONY: backend-embed
backend-embed: $(WINDOWS_VERSIONINFO_PREREQUISITE)
	REACT_APP_HEADLAMP_SIDEBAR_DEFAULT_OPEN=false $(MAKE) frontend-build
	$(MAKE) backend-embed-prepare
	$(call build-backend,$(EMBED_BUILD_FLAGS) -o ./headlamp-server${SERVER_EXE_EXT} ./cmd)

# New multi-platform build targets
.PHONY: backend-embed-all
backend-embed-all:
	$(MAKE) backend-embed-darwin-check
	REACT_APP_HEADLAMP_SIDEBAR_DEFAULT_OPEN=false $(MAKE) frontend-build
	$(MAKE) backend-embed-prepare
	$(MAKE) backend-embed-clean
	@echo "Building all platforms with version: $(VERSION)"
	$(MAKE) backend-embed-windows VERSION=$(VERSION)
	$(MAKE) backend-embed-darwin VERSION=$(VERSION)
	$(MAKE) backend-embed-linux VERSION=$(VERSION)
	@echo "All builds completed successfully for version $(VERSION)!"

.PHONY: backend-embed-all-compressed
backend-embed-all-compressed: backend-embed-all
	@echo "Compressing all binaries with version: $(VERSION)..."
	cd backend/dist && for file in *; do \
		if [ -f "$$file" ] && [[ ! "$$file" == *.tar.gz ]]; then \
			tar -czf "$$file.tar.gz" "$$file" && \
			rm "$$file"; \
		fi \
	done
	@echo "✓ All binaries compressed successfully for version $(VERSION)!"

.PHONY: backend-embed-prepare
backend-embed-prepare:
	@echo "Preparing static files for embedding..."
	@if [ -d backend/pkg/spa/static ]; then rm -rf backend/pkg/spa/static; fi
	@mkdir -p backend/pkg/spa/static
ifeq ($(OS),Windows_NT)
	@echo "Copying frontend dist to backend/static..."
	# /E: Copies directories and subdirectories, including empty ones
	# /I: Assumes destination is a directory if copying multiple files
	# /Y: Suppresses prompting to confirm overwriting existing files	
	@xcopy /E /I /Y frontend\build backend\pkg\spa\static
else
	@echo "Copying frontend dist to backend/static..."
	@cp -R frontend/build/* backend/pkg/spa/static/
endif

.PHONY: backend-embed-clean
backend-embed-clean:
	@cd backend && rm -rf dist
	@mkdir -p backend/dist

# Windows builds
.PHONY: backend-embed-windows
backend-embed-windows: 
	@echo "Building all Windows architectures with version $(VERSION)..."
	$(MAKE) backend-embed-windows-arm64 VERSION=$(VERSION)
	$(MAKE) backend-embed-windows-amd64 VERSION=$(VERSION)
	$(MAKE) backend-embed-windows-386 VERSION=$(VERSION)
	@echo "✓ Completed all Windows builds for version $(VERSION)"

backend-embed-windows-arm64: backend-versioninfo
	@echo "Building for windows/arm64 with version $(VERSION)..."
	$(call build-backend,$(EMBED_BUILD_FLAGS) -o dist/$(EMBED_BINARY_NAME)_$(VERSION)_windows_arm64.exe ./cmd,CGO_ENABLED=0 GOOS=windows GOARCH=arm64)
	@echo "✓ Built: $(EMBED_BINARY_NAME)_$(VERSION)_windows_arm64.exe"

backend-embed-windows-amd64: backend-versioninfo
	@echo "Building for windows/amd64 with version $(VERSION)..."
	$(call build-backend,$(EMBED_BUILD_FLAGS) -o dist/$(EMBED_BINARY_NAME)_$(VERSION)_windows_amd64.exe ./cmd,CGO_ENABLED=0 GOOS=windows GOARCH=amd64)
	@echo "✓ Built: $(EMBED_BINARY_NAME)_$(VERSION)_windows_amd64.exe"

backend-embed-windows-386: backend-versioninfo
	@echo "Building for windows/386 with version $(VERSION)..."
	$(call build-backend,$(EMBED_BUILD_FLAGS) -o dist/$(EMBED_BINARY_NAME)_$(VERSION)_windows_386.exe ./cmd,CGO_ENABLED=0 GOOS=windows GOARCH=386)
	@echo "✓ Built: $(EMBED_BINARY_NAME)_$(VERSION)_windows_386.exe"

# macOS(darwin) builds
.PHONY: backend-embed-darwin-check
ifneq ($(ALLOW_DARWIN_CGO_CROSS_COMPILE),1)
ifneq ($(BACKEND_POSIX_SHELL),headlamp-posix-shell)
backend-embed-darwin-check:
	@echo "Darwin embedded builds require macOS or ALLOW_DARWIN_CGO_CROSS_COMPILE=1 with a Darwin SDK" && exit /b 1
else
backend-embed-darwin-check:
	@if [ "$(word 1,$(BACKEND_BUILD_HOST))" != "darwin" ]; then \
		echo "Darwin embedded builds require macOS or ALLOW_DARWIN_CGO_CROSS_COMPILE=1 with a Darwin SDK"; \
		exit 1; \
	fi
endif
else
backend-embed-darwin-check:
endif

.PHONY: backend-embed-darwin
backend-embed-darwin: backend-embed-darwin-check
	@echo "Building all Darwin architectures with version $(VERSION)..."
	$(MAKE) backend-embed-darwin-amd64 VERSION=$(VERSION)
	$(MAKE) backend-embed-darwin-arm64 VERSION=$(VERSION)
	@echo "✓ Completed all Darwin builds for version $(VERSION)"

backend-embed-darwin-amd64: backend-embed-darwin-check
	@echo "Building for darwin/amd64 with version $(VERSION)..."
	$(call build-backend,$(EMBED_BUILD_FLAGS) -o dist/$(EMBED_BINARY_NAME)_$(VERSION)_darwin_amd64 ./cmd,CGO_ENABLED=1 GOOS=darwin GOARCH=amd64)
	@echo "✓ Built: $(EMBED_BINARY_NAME)_$(VERSION)_darwin_amd64"

backend-embed-darwin-arm64: backend-embed-darwin-check
	@echo "Building for darwin/arm64 with version $(VERSION)..."
	$(call build-backend,$(EMBED_BUILD_FLAGS) -o dist/$(EMBED_BINARY_NAME)_$(VERSION)_darwin_arm64 ./cmd,CGO_ENABLED=1 GOOS=darwin GOARCH=arm64)
	@echo "✓ Built: $(EMBED_BINARY_NAME)_$(VERSION)_darwin_arm64"

# Linux builds
.PHONY: backend-embed-linux
backend-embed-linux:
	@echo "Building all Linux architectures with version $(VERSION)..."
	$(MAKE) backend-embed-linux-amd64 VERSION=$(VERSION)
	$(MAKE) backend-embed-linux-arm64 VERSION=$(VERSION)
	$(MAKE) backend-embed-linux-386 VERSION=$(VERSION)
	@echo "✓ Completed all Linux builds for version $(VERSION)"

backend-embed-linux-amd64:
	@echo "Building for linux/amd64 with version $(VERSION)..."
	$(call build-backend,$(EMBED_BUILD_FLAGS) -o dist/$(EMBED_BINARY_NAME)_$(VERSION)_linux_amd64 ./cmd,CGO_ENABLED=0 GOOS=linux GOARCH=amd64)
	@echo "✓ Built: $(EMBED_BINARY_NAME)_$(VERSION)_linux_amd64"

backend-embed-linux-arm64:
	@echo "Building for linux/arm64 with version $(VERSION)..."
	$(call build-backend,$(EMBED_BUILD_FLAGS) -o dist/$(EMBED_BINARY_NAME)_$(VERSION)_linux_arm64 ./cmd,CGO_ENABLED=0 GOOS=linux GOARCH=arm64)
	@echo "✓ Built: $(EMBED_BINARY_NAME)_$(VERSION)_linux_arm64"

backend-embed-linux-386:
	@echo "Building for linux/386 with version $(VERSION)..."
	$(call build-backend,$(EMBED_BUILD_FLAGS) -o dist/$(EMBED_BINARY_NAME)_$(VERSION)_linux_386 ./cmd,CGO_ENABLED=0 GOOS=linux GOARCH=386)
	@echo "✓ Built: $(EMBED_BINARY_NAME)_$(VERSION)_linux_386"

.PHONY: backend-test
backend-test:
	cd backend && go test -v -p 1 ./...

.PHONY: backend-fuzz
backend-fuzz:
	npm run backend:fuzz

.PHONY: backend-coverage
backend-coverage:
	cd backend && go test -v -p 1 -coverprofile=coverage.out ./...
	cd backend && go tool cover -func=coverage.out

.PHONY: backend-coverage-html
backend-coverage-html:
	cd backend && go test -v -p 1 -coverprofile=coverage.out ./...
	cd backend && go tool cover -html=coverage.out

.PHONY: backend-format
backend-format:
	cd backend && go fmt ./cmd/ ./pkg/**

frontend-install:
	cd frontend && npm install

frontend-install-ci:
	cd frontend && npm ci

.PHONY: frontend
frontend: frontend-install
	cd frontend && npm run build

.PHONY: frontend-build
frontend-build:
	cd frontend && npm run build

.PHONY: frontend-build-vite
frontend-build-vite:
	cd frontend && npm run build:vite

.PHONY: frontend-build-storybook
frontend-build-storybook:
	cd frontend && npm run build-storybook

run-backend:
	@echo "**** Warning: Running with Helm and dynamic-clusters endpoints enabled. ****"

ifeq ($(UNIXSHELL),true)
	HEADLAMP_BACKEND_TOKEN=headlamp HEADLAMP_CONFIG_ENABLE_HELM=true HEADLAMP_CONFIG_ENABLE_DYNAMIC_CLUSTERS=true HEADLAMP_CONFIG_ALLOW_KUBECONFIG_CHANGES=true ./backend/headlamp-server -dev -proxy-urls https://artifacthub.io/* -listen-addr=127.0.0.1
else
	@echo "**** Running on Windows without bash or zsh. ****"
	@cmd /c "set HEADLAMP_BACKEND_TOKEN=headlamp&& set HEADLAMP_CONFIG_ENABLE_HELM=true&& set HEADLAMP_CONFIG_ENABLE_DYNAMIC_CLUSTERS=true&& set HEADLAMP_CONFIG_ALLOW_KUBECONFIG_CHANGES=true&& backend\headlamp-server -dev -proxy-urls https://artifacthub.io/* -listen-addr=127.0.0.1"
endif

run-dev:
	@echo "Starting Headlamp backend in dev mode with Air..."
	cd backend && air

run-backend-with-metrics:
	@echo "**** Running backend with Prometheus metrics enabled ****"
ifeq ($(UNIXSHELL),true)
	HEADLAMP_BACKEND_TOKEN=headlamp \
    HEADLAMP_CONFIG_METRICS_ENABLED=true \
    HEADLAMP_CONFIG_ENABLE_HELM=true \
    HEADLAMP_CONFIG_ENABLE_DYNAMIC_CLUSTERS=true \
    HEADLAMP_CONFIG_ALLOW_KUBECONFIG_CHANGES=true \
	./backend/headlamp-server -dev -proxy-urls https://artifacthub.io/* -listen-addr=127.0.0.1
else
	@echo "**** Running on Windows without bash or zsh. ****"
	@cmd /c "set HEADLAMP_BACKEND_TOKEN=headlamp&& set HEADLAMP_CONFIG_METRICS_ENABLED=true&& set HEADLAMP_CONFIG_ENABLE_HELM=true&& set HEADLAMP_CONFIG_ENABLE_DYNAMIC_CLUSTERS=true&& set HEADLAMP_CONFIG_ALLOW_KUBECONFIG_CHANGES=true&& backend\headlamp-server -dev -proxy-urls https://artifacthub.io/* -listen-addr=127.0.0.1"
endif

run-backend-with-traces:
	@echo "**** Running backend with distributed tracing enabled ****"
ifeq ($(UNIXSHELL),true)
	HEADLAMP_BACKEND_TOKEN=headlamp \
    HEADLAMP_CONFIG_TRACING_ENABLED=true \
    HEADLAMP_CONFIG_ENABLE_HELM=true \
    HEADLAMP_CONFIG_ENABLE_DYNAMIC_CLUSTERS=true \
    HEADLAMP_CONFIG_ALLOW_KUBECONFIG_CHANGES=true \
	./backend/headlamp-server -dev -proxy-urls https://artifacthub.io/* -listen-addr=127.0.0.1
else
	@echo "**** Running on Windows without bash or zsh. ****"
	@cmd /c "set HEADLAMP_BACKEND_TOKEN=headlamp&& set HEADLAMP_CONFIG_TRACING_ENABLED=true&& set HEADLAMP_CONFIG_ENABLE_HELM=true&& set HEADLAMP_CONFIG_ENABLE_DYNAMIC_CLUSTERS=true&& set HEADLAMP_CONFIG_ALLOW_KUBECONFIG_CHANGES=true&& backend\headlamp-server -dev -proxy-urls https://artifacthub.io/* -listen-addr=127.0.0.1"
endif

run-frontend:
ifeq ($(UNIXSHELL),true)
	cd frontend && nice -16 npm start
else
	cd frontend && npm start
endif

run-app:
	cd app && npm install && node --experimental-strip-types ./scripts/setup-plugins.ts && npm run start

run-only-app:
	cd app && npm install && node --experimental-strip-types ./scripts/setup-plugins.ts && npm run dev-only-app

frontend-lint:
	cd frontend && npm run lint && npm run format-check

frontend-lint-fix:
	cd frontend && npm run lint -- --fix && npm run format

.PHONY: frontend-tsc
frontend-tsc:
	cd frontend && npm run tsc

.PHONY: frontend-i18n-check
frontend-i18n-check:
	@echo "Checking translations. If this fails use: 'npm run i18n'"
	cd frontend && npm run i18n -- --fail-on-update

frontend-test:
	cd frontend && npm run test -- --coverage

frontend-test-a11y:
	cd frontend && npm run test:a11y

# Runs the browser-level Playwright checks for the global Storybook MSW mocks.
# The Playwright config boots `storybook dev` itself, so frontend deps must be
# installed before this target runs.
.PHONY: e2e-test-storybook
e2e-test-storybook:
	cd e2e-tests && npm run test:storybook

.PHONY: lint
lint: backend-lint frontend-lint

.PHONY: lint-fix
lint-fix: backend-lint-fix frontend-lint-fix

.PHONY: plugins-test
plugins-test:
	cd plugins/headlamp-plugin && ./test-headlamp-plugin.js
	cd plugins/headlamp-plugin && ./test-plugins-examples.sh
	cd plugins/pluginctl && npm ci
	cd plugins/pluginctl && npm run build:tests && node ./dist/src/plugin-management.e2e.js
	cd plugins/pluginctl && npm run test:unit
	cd plugins/pluginctl && npm run test:desktop-characterization
	cd plugins/pluginctl && npm run test:cli
	cd plugins/pluginctl && npm run test

# IMAGE_BASE can be used to specify a base final image.
#   IMAGE_BASE=debian:latest make image
image:
	@if [ -n "${IMAGE_BASE}" ]; then \
		BUILD_ARG="--build-arg IMAGE_BASE=${IMAGE_BASE}"; \
	else \
		BUILD_ARG=""; \
	fi; \
	if [ -n "$(DOCKER_IMAGE_EXTRA_TAG)" ]; then \
		EXTRA_TAG="-t $(DOCKER_REPO)/$(DOCKER_IMAGE_NAME):$(DOCKER_IMAGE_EXTRA_TAG)"; \
	else \
		EXTRA_TAG=""; \
	fi; \
	$(DOCKER_CMD) $(DOCKER_BUILDX_CMD) build \
	--pull \
	--platform=$(DOCKER_PLATFORM) \
	--build-arg HEADLAMP_SOURCE_COMMIT=$(HEADLAMP_SOURCE_COMMIT) \
	$$BUILD_ARG \
	--push=$(DOCKER_PUSH) \
	-t $(DOCKER_REPO)/$(DOCKER_IMAGE_NAME):$(DOCKER_IMAGE_VERSION) \
	$$EXTRA_TAG \
	-f Dockerfile \
	.

.PHONY: image-verify-digests

image-verify-digests:
	@echo "Verifying Docker image digests..."
	@npm run image:verify-image-digests

.PHONY: build-plugins-container
# Set INSTALL_JOBS to limit how many example plugins install their dependencies in parallel.
build-plugins-container:
	$(DOCKER_CMD) $(DOCKER_BUILDX_CMD) build \
	--pull \
	--platform=$(DOCKER_PLUGINS_PLATFORM) \
	--push=$(DOCKER_PUSH) \
	$(if $(INSTALL_JOBS),--build-arg INSTALL_JOBS=$(INSTALL_JOBS)) \
	-t $(DOCKER_REPO)/$(DOCKER_PLUGINS_IMAGE_NAME):$(DOCKER_IMAGE_VERSION) -f \
	Dockerfile.plugins \
	.

LATEST_TAG ?= $(shell git tag --list --sort=version:refname 'v*' | grep -v -- '-' | tail -1 | sed 's/^.//')
docker-ext:
	$(DOCKER_CMD) $(DOCKER_BUILDX_CMD) build \
	--platform=linux/amd64,linux/arm64 \
	--push \
	-t $(DOCKER_EXT_REPO)/$(DOCKER_IMAGE_NAME)-docker-extension:${LATEST_TAG} \
	-t $(DOCKER_EXT_REPO)/$(DOCKER_IMAGE_NAME)-docker-extension:latest -f \
	./docker-extension/Dockerfile \
	./docker-extension

.PHONY: docs
docs:
	cd frontend && npm install && npm run build-typedoc

.PHONY: storybook
storybook:
	cd frontend && npm install && npm run storybook

i18n:
	cd app && npm run i18n
	cd frontend && npm run i18n

HELM_VERSION ?= v4.3.1
YQ_VERSION ?= v4.54.1
HELM = $(CURDIR)/bin/helm
YQ = $(CURDIR)/bin/yq

.PHONY: helm
helm: ## Download helm locally if necessary.
	GOBIN=$(CURDIR)/bin go install helm.sh/helm/v4/cmd/helm@$(HELM_VERSION)

.PHONY: yq
yq: ## Download yq locally if necessary.
	GOBIN=$(CURDIR)/bin go install github.com/mikefarah/yq/v4@$(YQ_VERSION)

.PHONY: helm-chart-package
helm-chart-package: helm yq ## Package a chart into a versioned chart archive file.
	HELM="$(HELM)" YQ="$(YQ)" \
	DEST_CHART_DIR=$(DEST_CHART_DIR) \
	GIT_TAG="$(DOCKER_IMAGE_VERSION)" \
	IMAGE_REGISTRY="$(DOCKER_REPO)" \
	IMAGE_REPOSITORY="$(DOCKER_IMAGE_NAME)" \
	HELM_CHART_PUSH=$(HELM_CHART_PUSH) \
	./tools/helm-chart-package.sh

.PHONY: helm-chart-push
helm-chart-push: HELM_CHART_PUSH=true
helm-chart-push: helm-chart-package

.PHONY: helm-template-test
helm-template-test:
	node --test charts/headlamp/scripts/sync-plugin-settings-schemas.test.mjs
	node charts/headlamp/scripts/sync-plugin-settings-schemas.mjs --check
	charts/headlamp/tests/test.sh

.PHONY: helm-update-template-version
helm-update-template-version:
	charts/headlamp/tests/update-version.sh

# TODO: add windows compatibility
.PHONY: run-jaeger
run-jaeger:
	@echo "Starting Jaeger container..."
	@docker rm -f jaeger 2>/dev/null || true
	@docker run -d --name jaeger \
        -p 16686:16686 \
        -p 4317:4317 \
        -p 4318:4318 \
        -e COLLECTOR_OTLP_ENABLED=true \
        jaegertracing/all-in-one:latest
	@echo "Jaeger UI will be available at http://localhost:16686"
	@echo "OTLP endpoints: grpc://localhost:4317, http://localhost:4318"

.PHONY: run-prometheus
run-prometheus:
	@echo "Starting Prometheus container..."
	@docker rm -f prometheus 2>/dev/null || true
	@docker run -d \
        --name prometheus \
        --network host \
        -p 9090:9090 \
        -v $(PWD)/backend/pkg/telemetry/prometheus.yaml:/etc/prometheus.yaml \
        prom/prometheus:latest --config.file=/etc/prometheus.yaml
	@echo "Prometheus UI will be available at http://localhost:9090"

.PHONY: run-monitoring
run-monitoring: run-jaeger run-prometheus
	@echo "Monitoring stack is ready:"
	@echo "- Jaeger UI: http://localhost:16686"
	@echo "- Prometheus UI: http://localhost:9090"

.PHONY: stop-monitoring
stop-monitoring:
	@echo "Stopping monitoring containers..."
	@docker rm -f jaeger prometheus 2>/dev/null || true
	@echo "Monitoring containers stopped"
