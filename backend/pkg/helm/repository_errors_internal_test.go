/*
Copyright 2026 The Kubernetes Authors.

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
*/

package helm

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"helm.sh/helm/v3/pkg/action"
	"helm.sh/helm/v3/pkg/cli"
	"helm.sh/helm/v3/pkg/repo"
)

var (
	indexFailureBody = regexp.MustCompile(
		`^failed to download or parse the repository index \(reference: [0-9a-f]{16}\)\n$`,
	)
	repositoryFailureBody = regexp.MustCompile(`^repository operation failed \(reference: [0-9a-f]{16}\)\n$`)
	errorReferencePattern = regexp.MustCompile(`^[0-9a-f]{16}$`)
)

func TestRepositoryIndexErrorWrapping(t *testing.T) {
	entry := &repo.Entry{Name: "example", URL: "https://example.com/charts"}

	err := newRepositoryIndexError(entry, errRepositoryIndexTooLarge)
	require.ErrorIs(t, err, errRepositoryIndexTooLarge)

	var indexErr *RepositoryIndexError
	require.ErrorAs(t, err, &indexErr)
	assert.Regexp(t, errorReferencePattern, indexErr.Reference)
	assert.Equal(t, msgIndexFailure+" (reference: "+indexErr.Reference+")", err.Error())

	assert.Same(t, err, newRepositoryIndexError(entry, err))

	wrapped := fmt.Errorf("context: %w", err)
	assert.Equal(t, wrapped, newRepositoryIndexError(entry, wrapped))
	require.NoError(t, newRepositoryIndexError(entry, nil))

	other := newRepositoryIndexError(entry, errors.New("other"))
	firstReference := indexErr.Reference

	require.ErrorAs(t, other, &indexErr)
	assert.NotEqual(t, firstReference, indexErr.Reference)
}

func TestRedactURL(t *testing.T) {
	assert.Equal(t, "https://h/x", redactURL("https://u:p@h/x?t=1#f"))
	assert.Equal(t, "https://example.com/charts", redactURL("https://example.com/charts?"))
	assert.Equal(t, "<unparseable>", redactURL("https://example.com/%zz"))
}

//nolint:funlen // One table covers each error mapping.
func TestWriteRepositoryErrorStatusCodes(t *testing.T) {
	tests := []struct {
		name       string
		err        error
		wantStatus int
		wantBody   *regexp.Regexp
	}{
		{
			name:       "index failure",
			err:        fmt.Errorf("saving: %w", newRepositoryIndexError(nil, errors.New("details"))),
			wantStatus: http.StatusBadGateway,
			wantBody:   indexFailureBody,
		},
		{
			name:       "not found",
			err:        fmt.Errorf("lookup: %w", errRepositoryNotFound),
			wantStatus: http.StatusNotFound,
			wantBody:   regexp.MustCompile(`^repository not found\n$`),
		},
		{
			name:       "lock busy",
			err:        errRepositoryLockNotAcquired,
			wantStatus: http.StatusServiceUnavailable,
			wantBody:   regexp.MustCompile(`^repository store is busy, try again\n$`),
		},
		{
			name:       "snapshot busy",
			err:        errRepositorySnapshotTimeout,
			wantStatus: http.StatusServiceUnavailable,
			wantBody:   regexp.MustCompile(`^repository store is busy, try again\n$`),
		},
		{
			name:       "dynamic limit",
			err:        errDynamicRepositoryLimit,
			wantStatus: http.StatusConflict,
			wantBody:   regexp.MustCompile(`^maximum 16 dynamic Helm repositories reached\n$`),
		},
		{
			name:       "too many failures",
			err:        errTooManyRepositoryFailures,
			wantStatus: http.StatusTooManyRequests,
			wantBody:   regexp.MustCompile(`^too many failed repository requests, try again later\n$`),
		},
		{
			name:       "too many in progress",
			err:        errTooManyRepositoryRequests,
			wantStatus: http.StatusTooManyRequests,
			wantBody:   regexp.MustCompile(`^too many repository requests in progress, try again later\n$`),
		},
		{
			name:       "other",
			err:        errors.New("open /var/lib/headlamp/repositories.yaml: permission denied"),
			wantStatus: http.StatusInternalServerError,
			wantBody:   repositoryFailureBody,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			rr := httptest.NewRecorder()
			writeRepositoryError(rr, tc.err)

			assert.Equal(t, tc.wantStatus, rr.Code)
			assert.Regexp(t, tc.wantBody, rr.Body.String())
		})
	}
}

//nolint:funlen // Table of redaction cases.
func TestRedactLogText(t *testing.T) {
	tests := []struct {
		name    string
		text    string
		secrets []string
		want    string
	}{
		{
			name: "user info, query and fragment",
			text: "failed to fetch http://alice:pw123@h:1/index.yaml?token=tok#f: 404 Not Found",
			want: "failed to fetch http://h:1/index.yaml: 404 Not Found",
		},
		{
			name: "quoted URL",
			text: `Get "https://u:` + `p@h/x/index.yaml?t=1": dial tcp: connection refused`,
			want: `Get "https://h/x/index.yaml": dial tcp: connection refused`,
		},
		{
			name: "unparseable URL",
			text: "bad http://u:" + "p@h/%zz?t=1 here",
			want: "bad http://h/%zz here",
		},
		{
			name: "apostrophe in query value",
			text: "failed to fetch https://charts.example/index.yaml?token=prefix'private-suffix: 404 Not Found",
			want: "failed to fetch https://charts.example/index.yaml: 404 Not Found",
		},
		{
			name: "double quote in query value",
			text: `failed to fetch https://charts.example/index.yaml?token=a"private" now`,
			want: `failed to fetch https://charts.example/index.yaml" now`,
		},
		{
			name: "single-quoted URL",
			text: "fetching 'https://charts.example/index.yaml?token=secret-value': refused",
			want: "fetching 'https://charts.example/index.yaml': refused",
		},
		{
			name: "URL without query keeps trailing punctuation",
			text: "fetching 'https://charts.example/index.yaml': refused",
			want: "fetching 'https://charts.example/index.yaml': refused",
		},
		{
			name: "quoted URL with a space in its query",
			text: `Get "https://charts.example/index.yaml?token=prefix private-suffix": dial tcp: refused`,
			want: `Get "https://charts.example/index.yaml": dial tcp: refused`,
		},
		{
			name: "quoted URL with an escaped quote in its query",
			text: `Get "https://charts.example/index.yaml?token=a\" private": refused`,
			want: `Get "https://charts.example/index.yaml": refused`,
		},
		{
			name:    "password inside a known query with a space",
			text:    "failed to fetch https://charts.example/index.yaml?token=prefix private-suffix : 404 Not Found",
			secrets: []string{"prefix", "?token=prefix private-suffix"},
			want:    "failed to fetch https://charts.example/index.yaml[REDACTED] : 404 Not Found",
		},
		{
			name:    "question mark password with a known query",
			text:    "failed to fetch https://charts.example/index.yaml?token=abc private: 404 Not Found",
			secrets: []string{"?", "?token=abc private"},
			want:    "failed to fetch https://charts.example/index.yaml[REDACTED]: 404 Not Found",
		},
		{
			name:    "question mark password with an unknown query",
			text:    "redirected to https://mirror.example/index.yaml?sig=abc: 404 Not Found",
			secrets: []string{"?"},
			want:    "redirected to https://mirror.example/index.yaml: 404 Not Found",
		},
		{
			name:    "password inside user info",
			text:    `Get "https://alice:` + `pw@charts.example/index.yaml": refused`,
			secrets: []string{"pw"},
			want:    `Get "https://charts.example/index.yaml": refused`,
		},
		{
			name:    "known secrets",
			text:    "login with s3cret failed",
			secrets: []string{"", "s3cret"},
			want:    "login with [REDACTED] failed",
		},
		{
			name: "no URL",
			text: "open /var/lib/headlamp/repositories.yaml: permission denied",
			want: "open /var/lib/headlamp/repositories.yaml: permission denied",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			assert.Equal(t, tc.want, redactLogText(tc.text, tc.secrets...))
		})
	}
}

func TestEntrySecrets(t *testing.T) {
	entry := &repo.Entry{
		URL:      "https://alice:" + "url-pass@charts.example/?token=prefix private-suffix#part one",
		Password: "entry-pass",
	}

	assert.Equal(t, []string{
		"entry-pass",
		"url-pass",
		"?token=prefix private-suffix",
		"#part one",
		"#part%20one",
	}, entrySecrets(entry))
	assert.Equal(t, []string{""}, entrySecrets(&repo.Entry{URL: "https://charts.example/"}))
	assert.Nil(t, entrySecrets(nil))
}

type capturedLogEntry struct {
	fields map[string]string
	err    interface{}
	msg    string
}

// String flattens an entry so tests can search everything that was logged.
func (e capturedLogEntry) String() string {
	return fmt.Sprintf("%s %v %v", e.msg, e.fields, e.err)
}

func captureLogs(t *testing.T) func() []capturedLogEntry {
	t.Helper()

	var (
		mu      sync.Mutex
		entries []capturedLogEntry
	)

	previous := logger.SetLogFunc(func(_ uint, fields map[string]string, err interface{}, msg string) {
		mu.Lock()
		defer mu.Unlock()

		entries = append(entries, capturedLogEntry{fields: fields, err: err, msg: msg})
	})

	t.Cleanup(func() { logger.SetLogFunc(previous) })

	return func() []capturedLogEntry {
		mu.Lock()
		defer mu.Unlock()

		return append([]capturedLogEntry(nil), entries...)
	}
}

// assertLogsOmit fails if any captured log entry contains one of values.
func assertLogsOmit(t *testing.T, entries []capturedLogEntry, values ...string) {
	t.Helper()

	require.NotEmpty(t, entries)

	for _, entry := range entries {
		for _, value := range values {
			assert.NotContains(t, entry.String(), value)
		}
	}
}

func TestRepositoryErrorLogsOmitCredentials(t *testing.T) {
	const (
		inURL       = "value-in-url-1"
		inQuery     = "value-in-query-2"
		inBasicAuth = "value-in-basic-auth-3"
	)

	logs := captureLogs(t)
	entry := &repo.Entry{
		Name:     "example",
		URL:      "https://alice:" + inURL + "@charts.example.com/?token=" + inQuery,
		Password: inBasicAuth,
	}
	cause := fmt.Errorf(
		"failed to fetch https://alice:%s@charts.example.com/index.yaml?token=%s: rejected %s",
		inURL, inQuery, inBasicAuth,
	)

	err := newRepositoryIndexError(entry, cause)
	require.ErrorIs(t, err, cause)

	writeRepositoryError(httptest.NewRecorder(), errors.New(cause.Error()), inBasicAuth)

	entries := logs()
	require.Len(t, entries, 2)
	assert.Contains(t, entries[0].String(), "https://charts.example.com/index.yaml")
	assertLogsOmit(t, entries, inURL, inQuery, inBasicAuth)
}

func TestRepositoryErrorLogsOmitQueryWhenPasswordOverlaps(t *testing.T) {
	for _, password := range []string{"prefix", "?"} {
		t.Run(password, func(t *testing.T) {
			logs := captureLogs(t)
			entry := &repo.Entry{
				Name:     "example",
				URL:      "https://charts.example/?token=prefix private-suffix",
				Password: password,
			}
			cause := errors.New("failed to fetch https://charts.example/index.yaml?token=prefix private-suffix : 404")

			require.ErrorIs(t, newRepositoryIndexError(entry, cause), cause)

			entries := logs()
			require.Len(t, entries, 1)
			assert.Contains(t, entries[0].String(), "https://charts.example/index.yaml")
			assertLogsOmit(t, entries, "private-suffix", "token=")
		})
	}
}

func TestRepositoryErrorLogsOmitQueryWithSpaces(t *testing.T) {
	const inQuery = "private-suffix"

	logs := captureLogs(t)
	entry := &repo.Entry{Name: "example", URL: "https://charts.example/?token=prefix " + inQuery}
	cause := errors.New("failed to fetch https://charts.example/index.yaml?token=prefix " + inQuery + " : 404 Not Found")

	require.ErrorIs(t, newRepositoryIndexError(entry, cause), cause)

	entries := logs()
	require.Len(t, entries, 1)
	assert.Contains(t, entries[0].String(), "https://charts.example/index.yaml")
	assertLogsOmit(t, entries, inQuery)
}

// unresolvableHostURL has a 64-byte label, which isn't a valid domain name,
// so the resolver rejects it locally without sending a DNS query.
var unresolvableHostURL = "http://" + strings.Repeat("a", 64) + ".invalid/"

func callRepositoryHandler(
	t *testing.T,
	handler func(http.ResponseWriter, *http.Request),
	method, name, repositoryURL string,
) *httptest.ResponseRecorder {
	t.Helper()

	return callRepositoryHandlerWithBody(t, handler, method, map[string]string{"name": name, "url": repositoryURL})
}

func callRepositoryHandlerWithBody(
	t *testing.T,
	handler func(http.ResponseWriter, *http.Request),
	method string,
	fields map[string]string,
) *httptest.ResponseRecorder {
	t.Helper()

	body, err := json.Marshal(fields)
	require.NoError(t, err)

	req := httptest.NewRequestWithContext(
		context.Background(),
		method,
		"/clusters/minikube/helm/repositories",
		bytes.NewReader(body),
	)
	rr := httptest.NewRecorder()
	handler(rr, req)

	return rr
}

func callAddRepo(t *testing.T, settings *cli.EnvSettings, name, repositoryURL string) *httptest.ResponseRecorder {
	t.Helper()

	h := &Handler{EnvSettings: settings}

	return callRepositoryHandler(t, h.AddRepo, http.MethodPost, name, repositoryURL)
}

func callUpdateRepo(t *testing.T, settings *cli.EnvSettings, name, repositoryURL string) *httptest.ResponseRecorder {
	t.Helper()

	h := &Handler{EnvSettings: settings}

	return callRepositoryHandler(t, h.UpdateRepository, http.MethodPut, name, repositoryURL)
}

func newStaticRepositoryServer(t *testing.T, status int, body []byte) *httptest.Server {
	t.Helper()

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(status)
		_, _ = w.Write(body)
	}))
	t.Cleanup(server.Close)

	return server
}

func closedServerURL(t *testing.T) string {
	t.Helper()

	var listenConfig net.ListenConfig

	listener, err := listenConfig.Listen(context.Background(), "tcp", "127.0.0.1:0")
	require.NoError(t, err)

	address := listener.Addr().String()
	require.NoError(t, listener.Close())

	return "http://" + address
}

type indexFailureCase struct {
	name  string
	setup func(t *testing.T) (repositoryURL, caFile string)
}

//nolint:funlen // One table covers each kind of index failure.
func indexFailureCases() []indexFailureCase {
	return []indexFailureCase{
		{
			name: "not a Helm index",
			setup: func(t *testing.T) (string, string) {
				return newStaticRepositoryServer(t, http.StatusOK, []byte("foo: bar\nbaz: qux\n")).URL, ""
			},
		},
		{
			name: "not YAML",
			setup: func(t *testing.T) (string, string) {
				return newStaticRepositoryServer(t, http.StatusOK, []byte{0x00, 0xff, 0x7b, 0x3a, 0x5b}).URL, ""
			},
		},
		{
			name: "HTTP 404",
			setup: func(t *testing.T) (string, string) {
				return newStaticRepositoryServer(t, http.StatusNotFound, nil).URL, ""
			},
		},
		{
			name: "HTTP 500",
			setup: func(t *testing.T) (string, string) {
				return newStaticRepositoryServer(t, http.StatusInternalServerError, nil).URL, ""
			},
		},
		{
			name: "connection failure",
			setup: func(t *testing.T) (string, string) {
				return closedServerURL(t), ""
			},
		},
		{
			name: "timeout",
			setup: func(t *testing.T) (string, string) {
				previous := generalRepositoryIndexDownloadTimeout
				generalRepositoryIndexDownloadTimeout = 50 * time.Millisecond

				t.Cleanup(func() { generalRepositoryIndexDownloadTimeout = previous })

				server := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
					select {
					case <-r.Context().Done():
					case <-time.After(5 * time.Second):
					}
				}))
				t.Cleanup(server.Close)

				return server.URL, ""
			},
		},
		{
			name: "oversized index",
			setup: func(t *testing.T) (string, string) {
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
					w.Header().Set("Content-Length", strconv.FormatInt(maxRepositoryIndexBytes+1, 10))
					w.WriteHeader(http.StatusOK)
				}))
				t.Cleanup(server.Close)

				return server.URL, ""
			},
		},
		{
			name: "unresolvable host",
			setup: func(_ *testing.T) (string, string) {
				return unresolvableHostURL, ""
			},
		},
		{
			name: "missing CA file",
			setup: func(t *testing.T) (string, string) {
				validIndex := []byte("apiVersion: v1\nentries: {}\n")

				return newStaticRepositoryServer(t, http.StatusOK, validIndex).URL,
					filepath.Join(t.TempDir(), "missing-ca.pem")
			},
		},
	}
}

// seedRepositoryEntry writes entry directly so fields that requests can't set,
// such as CAFile, are present before the handler runs.
func seedRepositoryEntry(t *testing.T, settings *cli.EnvSettings, entry *repo.Entry) {
	t.Helper()

	repoFile := repo.NewFile()
	repoFile.Update(entry)
	require.NoError(t, repoFile.WriteFile(settings.RepositoryConfig, defaultNewConfigFileMode))
}

func assertStandardIndexFailure(t *testing.T, rr *httptest.ResponseRecorder) {
	t.Helper()

	assert.Equal(t, http.StatusBadGateway, rr.Code)
	assert.Regexp(t, indexFailureBody, rr.Body.String())
}

func TestAddRepoReturnsStandardErrorForIndexFailures(t *testing.T) {
	setRepositoryFailurePacing(t, 0, 0)

	for _, tc := range indexFailureCases() {
		t.Run(tc.name, func(t *testing.T) {
			settings := newIsolatedEnvSettings(t)
			repositoryURL, caFile := tc.setup(t)

			if caFile != "" {
				seedRepositoryEntry(t, settings, &repo.Entry{Name: "example", URL: repositoryURL, CAFile: caFile})
			}

			assertStandardIndexFailure(t, callAddRepo(t, settings, "example", repositoryURL))
		})
	}
}

func TestUpdateRepositoryReturnsStandardErrorForIndexFailures(t *testing.T) {
	setRepositoryFailurePacing(t, 0, 0)

	for _, tc := range indexFailureCases() {
		t.Run(tc.name, func(t *testing.T) {
			settings := newIsolatedEnvSettings(t)
			repositoryURL, caFile := tc.setup(t)
			seedRepositoryEntry(t, settings, &repo.Entry{
				Name:   "example",
				URL:    repositoryURL,
				CAFile: caFile,
			})

			assertStandardIndexFailure(t, callUpdateRepo(t, settings, "example", repositoryURL))
		})
	}
}

func TestRepositoryRoutesKeepValidationAndNotFoundMessages(t *testing.T) {
	settings := newIsolatedEnvSettings(t)

	rr := callAddRepo(t, settings, "../x", "https://example.com")
	assert.Equal(t, http.StatusBadRequest, rr.Code)
	assert.Equal(t, "name must not contain path separators or '..'\n", rr.Body.String())

	rr = callUpdateRepo(t, settings, "missing", "https://example.com")
	assert.Equal(t, http.StatusNotFound, rr.Code)
	assert.Equal(t, "repository not found\n", rr.Body.String())

	h := &Handler{EnvSettings: settings}
	removeReq := httptest.NewRequestWithContext(
		context.Background(),
		http.MethodDelete,
		"/clusters/minikube/helm/repositories/remove?name=missing",
		nil,
	)
	removeRR := httptest.NewRecorder()
	h.RemoveRepo(removeRR, removeReq)
	assert.Equal(t, http.StatusNotFound, removeRR.Code)
	assert.Equal(t, "repository not found\n", removeRR.Body.String())

	server := newStaticRepositoryServer(t, http.StatusOK, []byte("apiVersion: v1\nentries: {}\n"))
	rr = callAddRepo(t, settings, "example", server.URL)
	assert.Equal(t, http.StatusOK, rr.Code)
	assert.JSONEq(t, `{"message":"success"}`, rr.Body.String())
}

func TestRepositoryRoutesUseReferenceForUnexpectedErrors(t *testing.T) {
	settings := newIsolatedEnvSettings(t)
	require.NoError(t, os.WriteFile(settings.RepositoryConfig, []byte(":::invalid-yaml"), 0o600))

	h := &Handler{EnvSettings: settings}
	listRR := httptest.NewRecorder()
	h.ListRepo(listRR, httptest.NewRequestWithContext(
		context.Background(),
		http.MethodGet,
		"/clusters/minikube/helm/repositories",
		nil,
	))
	assert.Equal(t, http.StatusInternalServerError, listRR.Code)
	assert.Regexp(t, repositoryFailureBody, listRR.Body.String())

	rr := callUpdateRepo(t, settings, "example", "https://example.com")
	assert.Equal(t, http.StatusInternalServerError, rr.Code)
	assert.Regexp(t, repositoryFailureBody, rr.Body.String())
}

func TestRepositoryErrorsUseReferenceIDs(t *testing.T) {
	setRepositoryFailurePacing(t, 0, 0)

	logs := captureLogs(t)
	settings := newIsolatedEnvSettings(t)
	server := newStaticRepositoryServer(t, http.StatusNotFound, nil)

	rr := callAddRepo(t, settings, "example", server.URL)
	assertStandardIndexFailure(t, rr)

	reference := regexp.MustCompile(`reference: ([0-9a-f]{16})`).FindStringSubmatch(rr.Body.String())[1]

	var matching []capturedLogEntry

	for _, entry := range logs() {
		if entry.fields["reference"] == reference {
			matching = append(matching, entry)
		}
	}

	require.Len(t, matching, 1)
	assert.Equal(t, "repository index download failed", matching[0].msg)
	assert.Equal(t, "http_or_parse", matching[0].fields["reason"])
	assert.Equal(t, "example", matching[0].fields["repository"])
	assert.Equal(t, server.URL, matching[0].fields["url"])

	cause, ok := matching[0].err.(error)
	require.True(t, ok)

	var indexErr *RepositoryIndexError
	assert.NotErrorAs(t, cause, &indexErr)
	assert.Contains(t, cause.Error(), "404 Not Found")
}

// newDependencyChart writes an unpacked chart whose only dependency uses
// dependencyURL, so loading it refreshes that repository's index.
func newDependencyChart(t *testing.T, dependencyURL string) string {
	t.Helper()

	chartPath := filepath.Join(t.TempDir(), "parent")
	require.NoError(t, os.MkdirAll(chartPath, privateRepositoryFolderMode))
	require.NoError(t, os.WriteFile(
		filepath.Join(chartPath, "Chart.yaml"),
		[]byte(fmt.Sprintf(
			"apiVersion: v2\nname: parent\nversion: 1.0.0\ndependencies:\n"+
				"- name: child\n  version: 1.0.0\n  repository: %s\n",
			dependencyURL,
		)),
		privateRepositoryFileMode,
	))

	return chartPath
}

func newDependencyTestHandler(t *testing.T) *Handler {
	t.Helper()

	settings := newIsolatedEnvSettings(t)
	require.NoError(t, repo.NewFile().WriteFile(settings.RepositoryConfig, privateRepositoryFileMode))

	h := &Handler{
		Cache:                cache.New[interface{}](),
		EnvSettings:          settings,
		chartDownloadOwnerID: "owner",
	}
	require.NoError(t, h.setReleaseStatusForNamespace("install", "team-a", "release", processing, nil))

	return h
}

func loadDependencyChart(t *testing.T, h *Handler, chartPath string) error {
	t.Helper()

	_, err := h.getChartForNamespace(
		"install",
		"team-a",
		chartPath,
		"release",
		action.ChartPathOptions{},
		true,
		h.EnvSettings,
	)

	return err
}

func TestDependencyRefreshFailureUsesStandardMessage(t *testing.T) {
	setRepositoryFailurePacing(t, 0, 0)

	server := newStaticRepositoryServer(t, http.StatusOK, []byte("foo: bar\n"))
	h := newDependencyTestHandler(t)

	var indexErr *RepositoryIndexError
	require.ErrorAs(t, loadDependencyChart(t, h, newDependencyChart(t, server.URL)), &indexErr)

	status, err := h.getReleaseStatusForNamespace("install", "team-a", "release")
	require.NoError(t, err)
	assert.Equal(t, failed, status.Status)
	require.NotNil(t, status.Err)
	assert.Regexp(t, `failed to download or parse the repository index \(reference: [0-9a-f]{16}\)$`, *status.Err)
	assert.NotContains(t, *status.Err, "foo")
}

func TestDependencyRefreshLogsOmitCredentials(t *testing.T) {
	const inURL = "value-in-dependency-url"

	setRepositoryFailurePacing(t, 0, 0)

	logs := captureLogs(t)
	server := newStaticRepositoryServer(t, http.StatusNotFound, nil)
	dependencyURL := strings.Replace(server.URL, "://", "://alice:"+inURL+"@", 1)
	h := newDependencyTestHandler(t)

	var indexErr *RepositoryIndexError
	require.ErrorAs(t, loadDependencyChart(t, h, newDependencyChart(t, dependencyURL)), &indexErr)
	assertLogsOmit(t, logs(), inURL)
}

func TestRepositoryRouteLogsOmitCredentials(t *testing.T) {
	setRepositoryFailurePacing(t, 0, 0)

	const (
		inURL       = "value-in-url-1"
		inQuery     = "value-in-query-2"
		inBasicAuth = "value-in-basic-auth-3"
	)

	logs := captureLogs(t)

	for _, tc := range indexFailureCases() {
		t.Run(tc.name, func(t *testing.T) {
			repositoryURL, caFile := tc.setup(t)
			credentialURL := strings.Replace(repositoryURL, "://", "://alice:"+inURL+"@", 1) + "?token=" + inQuery
			body := map[string]string{"name": "example", "url": credentialURL, "password": inBasicAuth}

			addSettings := newIsolatedEnvSettings(t)
			if caFile != "" {
				seedRepositoryEntry(t, addSettings, &repo.Entry{Name: "example", URL: credentialURL, CAFile: caFile})
			}

			addHandler := &Handler{EnvSettings: addSettings}
			assertStandardIndexFailure(t, callRepositoryHandlerWithBody(t, addHandler.AddRepo, http.MethodPost, body))

			updateSettings := newIsolatedEnvSettings(t)
			seedRepositoryEntry(t, updateSettings, &repo.Entry{Name: "example", URL: credentialURL, CAFile: caFile})

			updateHandler := &Handler{EnvSettings: updateSettings}
			assertStandardIndexFailure(t, callRepositoryHandlerWithBody(
				t, updateHandler.UpdateRepository, http.MethodPut, body,
			))
		})
	}

	assertLogsOmit(t, logs(), inURL, inQuery, inBasicAuth)
}
