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
	"crypto/rand"
	"encoding/hex"
	"errors"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strings"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	"helm.sh/helm/v3/pkg/repo"
)

const (
	msgIndexFailure    = "failed to download or parse the repository index"
	msgRepositoryError = "repository operation failed"
	msgRepositoryBusy  = "repository store is busy, try again"
	// errorReferenceBytes keeps every reference ID 16 hex characters long.
	errorReferenceBytes = 8
	redactedText        = "[REDACTED]"
)

var (
	// quotedURLInText matches a URL inside a Go-quoted string, as in url.Error
	// text, up to the closing quote, so query values with spaces are covered.
	quotedURLInText = regexp.MustCompile(`"([A-Za-z][A-Za-z0-9+.-]*://(?:[^"\\]|\\.)*)"`)
	// urlInText matches a URL up to the next whitespace. Quotes are part of the
	// match, because query values can contain them.
	urlInText = regexp.MustCompile(`[A-Za-z][A-Za-z0-9+.-]*://\S+`)
	// urlTrailer is punctuation or quotes that end a URL token in text.
	urlTrailer    = regexp.MustCompile(`["'.,;:)\]}>]+$`)
	userInfoInURL = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9+.-]*://([^/?#]*@)`)
)

// RepositoryIndexError reports that a repository index couldn't be downloaded
// or parsed. Error returns a stable, user-facing message with a reference ID;
// the underlying error stays available through errors.Is/As and is logged,
// without credentials or query strings, under the same reference.
type RepositoryIndexError struct {
	Reference string
	cause     error
}

// Error returns the user-facing message without the underlying details.
func (e *RepositoryIndexError) Error() string {
	return msgIndexFailure + " (reference: " + e.Reference + ")"
}

// Unwrap returns the underlying error.
func (e *RepositoryIndexError) Unwrap() error {
	return e.cause
}

// newRepositoryIndexError wraps cause in a RepositoryIndexError and logs the
// details once. Errors that are already wrapped are returned unchanged.
func newRepositoryIndexError(entry *repo.Entry, cause error) error {
	if cause == nil {
		return nil
	}

	var existing *RepositoryIndexError
	if errors.As(cause, &existing) {
		return cause
	}

	reference := newErrorReference()
	fields := map[string]string{
		"reference": reference,
		"reason":    indexFailureReason(cause),
	}

	if entry != nil {
		fields["repository"] = entry.Name
		fields["url"] = redactURL(entry.URL)
	}

	logger.Log(
		logger.LevelError,
		fields,
		redactedError(cause, entrySecrets(entry)...),
		"repository index download failed",
	)

	return &RepositoryIndexError{Reference: reference, cause: cause}
}

// indexFailureReason returns a short category for log filtering.
func indexFailureReason(err error) string {
	var netErr net.Error

	switch {
	case errors.Is(err, errRepositoryIndexTooLarge):
		return "too_large"
	case errors.As(err, &netErr) && netErr.Timeout():
		return "timeout"
	case errors.As(err, &netErr):
		return "network"
	default:
		return "http_or_parse"
	}
}

// redactURL drops user info, query and fragment so logged URLs carry no
// credentials or tokens.
func redactURL(raw string) string {
	parsed, err := url.Parse(raw)
	if err != nil {
		return "<unparseable>"
	}

	parsed.User = nil
	parsed.RawQuery = ""
	parsed.ForceQuery = false
	parsed.Fragment = ""
	parsed.RawFragment = ""

	return parsed.String()
}

// entrySecrets returns the credentials of entry that must never be logged:
// its password, the password in its URL, and the URL's query string and
// fragment. The query and fragment are kept with their "?" or "#" so a short
// value doesn't match unrelated text.
func entrySecrets(entry *repo.Entry) []string {
	if entry == nil {
		return nil
	}

	secrets := []string{entry.Password}

	parsed, err := url.Parse(entry.URL)
	if err != nil {
		return secrets
	}

	if password, ok := parsed.User.Password(); ok {
		secrets = append(secrets, password)
	}

	if parsed.RawQuery != "" {
		secrets = append(secrets, "?"+parsed.RawQuery)
	}

	if parsed.Fragment != "" {
		secrets = append(secrets, "#"+parsed.Fragment, "#"+parsed.EscapedFragment())
	}

	return secrets
}

// redactedError returns a copy of err for logging, with credentials, query
// strings and the given secrets removed from its text.
func redactedError(err error, secrets ...string) error {
	return errors.New(redactLogText(err.Error(), secrets...))
}

// redactSpan is a part of a log text to hide. URL parts are removed; text
// that is only covered by a secret is replaced with redactedText.
type redactSpan struct {
	start, end int
	secret     bool
}

// redactLogText removes user info, query strings and fragments from URLs in
// text and replaces every non-empty secret. All parts are found in the
// original text and hidden together, so hiding one can't stop another from
// being found: a secret may contain spaces that end an unquoted URL, or
// characters such as "?" that mark where a query starts.
func redactLogText(text string, secrets ...string) string {
	spans := secretSpans(text, secrets)

	for _, loc := range quotedURLInText.FindAllStringSubmatchIndex(text, -1) {
		spans = append(spans, urlSpans(text, loc[2], loc[3])...)
	}

	for _, loc := range urlInText.FindAllStringIndex(text, -1) {
		end := loc[1] - len(urlTrailer.FindString(text[loc[0]:loc[1]]))
		spans = append(spans, urlSpans(text, loc[0], end)...)
	}

	return applyRedactSpans(text, spans)
}

// secretSpans returns every occurrence of each non-empty secret in text,
// including overlapping ones.
func secretSpans(text string, secrets []string) []redactSpan {
	var spans []redactSpan

	for _, secret := range secrets {
		if secret == "" {
			continue
		}

		for offset := 0; offset < len(text); {
			index := strings.Index(text[offset:], secret)
			if index < 0 {
				break
			}

			start := offset + index
			spans = append(spans, redactSpan{start: start, end: start + len(secret), secret: true})
			offset = start + 1
		}
	}

	return spans
}

// urlSpans returns the user info and the query string and fragment of the URL
// in text[start:end].
func urlSpans(text string, start, end int) []redactSpan {
	var spans []redactSpan

	raw := text[start:end]
	if loc := userInfoInURL.FindStringSubmatchIndex(raw); loc != nil {
		spans = append(spans, redactSpan{start: start + loc[2], end: start + loc[3]})
	}

	if index := strings.IndexAny(raw, "?#"); index >= 0 {
		spans = append(spans, redactSpan{start: start + index, end: end})
	}

	return spans
}

// applyRedactSpans hides the merged spans in text. A merged span is removed
// when every secret in it lies within one of its URL parts, and replaced with
// redactedText otherwise.
func applyRedactSpans(text string, spans []redactSpan) string {
	if len(spans) == 0 {
		return text
	}

	sort.Slice(spans, func(i, j int) bool { return spans[i].start < spans[j].start })

	var out strings.Builder

	last := 0

	for i := 0; i < len(spans); {
		group := []redactSpan{spans[i]}
		end := spans[i].end

		for i++; i < len(spans) && spans[i].start <= end; i++ {
			group = append(group, spans[i])
			end = max(end, spans[i].end)
		}

		out.WriteString(text[last:group[0].start])

		if secretOutsideURL(group) {
			out.WriteString(redactedText)
		}

		last = end
	}

	out.WriteString(text[last:])

	return out.String()
}

// secretOutsideURL reports whether a secret in group isn't fully inside one
// of the group's URL parts.
func secretOutsideURL(group []redactSpan) bool {
	for _, secret := range group {
		if !secret.secret {
			continue
		}

		inside := false

		for _, part := range group {
			if !part.secret && part.start <= secret.start && secret.end <= part.end {
				inside = true
				break
			}
		}

		if !inside {
			return true
		}
	}

	return false
}

// newErrorReference returns a random, fixed-length ID that links a response
// to its server log entry.
func newErrorReference() string {
	var b [errorReferenceBytes]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "0000000000000000"
	}

	return hex.EncodeToString(b[:])
}

// writeRepositoryError writes a consistent response for repository routes.
// Index failures and unexpected errors return a fixed message with a reference
// ID; details are logged without credentials or the given secrets. Only known
// fixed-text errors are returned as-is.
func writeRepositoryError(w http.ResponseWriter, err error, secrets ...string) {
	var (
		indexErr    *RepositoryIndexError
		throttleErr *repositoryThrottleError
	)

	switch {
	case errors.As(err, &indexErr):
		http.Error(w, indexErr.Error(), http.StatusBadGateway)
	case errors.As(err, &throttleErr):
		w.Header().Set("Retry-After", throttleErr.retryAfter)
		http.Error(w, throttleErr.Error(), http.StatusTooManyRequests)
	case errors.Is(err, errRepositoryNotFound):
		http.Error(w, errRepositoryNotFound.Error(), http.StatusNotFound)
	case errors.Is(err, errRepositoryLockNotAcquired), errors.Is(err, errRepositorySnapshotTimeout):
		http.Error(w, msgRepositoryBusy, http.StatusServiceUnavailable)
	case errors.Is(err, errDynamicRepositoryLimit):
		http.Error(w, errDynamicRepositoryLimit.Error(), http.StatusConflict)
	default:
		reference := newErrorReference()
		logger.Log(
			logger.LevelError,
			map[string]string{"reference": reference},
			redactedError(err, secrets...),
			"repository operation failed",
		)
		http.Error(w, msgRepositoryError+" (reference: "+reference+")", http.StatusInternalServerError)
	}
}
