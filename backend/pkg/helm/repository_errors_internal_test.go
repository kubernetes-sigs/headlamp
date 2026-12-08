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
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"regexp"
	"sync"
	"testing"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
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
