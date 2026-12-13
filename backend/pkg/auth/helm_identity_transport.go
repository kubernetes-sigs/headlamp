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

package auth

import (
	"io"
	"net/http"
)

// boundedHelmIdentityTransport bounds SelfSubjectReview responses before
// client-go buffers and decodes caller-selected Kubernetes API data.
type boundedHelmIdentityTransport struct {
	base http.RoundTripper
}

// RoundTrip limits a SelfSubjectReview response before client-go reads it.
func (t boundedHelmIdentityTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	response, err := t.base.RoundTrip(request)
	if err != nil {
		return nil, err
	}

	if response.ContentLength > maxHelmIdentityResponseBytes {
		_ = response.Body.Close()

		return nil, errHelmIdentityResponseTooLarge
	}

	response.Body = &boundedHelmIdentityBody{
		ReadCloser: response.Body,
		remaining:  maxHelmIdentityResponseBytes,
	}

	return response, nil
}

// boundedHelmIdentityBody enforces the byte limit for responses without a
// reliable Content-Length, including chunked success and error bodies.
type boundedHelmIdentityBody struct {
	io.ReadCloser
	remaining int64
}

// Read permits at most the configured identity-response bytes and reports an
// explicit error as soon as an additional byte is observed.
func (b *boundedHelmIdentityBody) Read(buffer []byte) (int, error) {
	if b.remaining <= 0 && maxHelmIdentityResponseBytes > 0 {
		return b.readOverflow()
	}

	limit := min(int64(len(buffer)), b.remaining+1)
	if limit <= 0 {
		return b.ReadCloser.Read(buffer)
	}

	read, err := b.ReadCloser.Read(buffer[:limit])
	if int64(read) <= b.remaining {
		b.remaining -= int64(read)

		return read, err
	}

	return int(b.remaining), errHelmIdentityResponseTooLarge
}

// readOverflow distinguishes an exactly-at-limit EOF from an oversized stream.
func (b *boundedHelmIdentityBody) readOverflow() (int, error) {
	var extra [1]byte

	read, err := b.ReadCloser.Read(extra[:])
	if read > 0 {
		return 0, errHelmIdentityResponseTooLarge
	}

	return 0, err
}
