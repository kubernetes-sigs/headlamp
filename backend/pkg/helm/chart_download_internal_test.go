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
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"helm.sh/helm/v3/pkg/action"
	"helm.sh/helm/v3/pkg/chart"
	"helm.sh/helm/v3/pkg/chartutil"
)

const singleChartIndex = `apiVersion: v1
entries:
  demo:
    - apiVersion: v2
      name: demo
      version: 1.0.0
      urls: [%q]
`

// newPrivateChartRepository serves an index that lists the demo chart at
// chartURL and only answers requests with the repository's credentials.
func newPrivateChartRepository(t *testing.T, chartURL string, serveArchive http.HandlerFunc) string {
	t.Helper()

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if username, password, _ := r.BasicAuth(); username != "alice" || password != "secret" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}

		if r.URL.Path == "/index.yaml" {
			_, _ = fmt.Fprintf(w, singleChartIndex, chartURL)
			return
		}

		serveArchive(w, r)
	}))
	t.Cleanup(server.Close)

	return server.URL
}

func TestLocateChartKeepsCredentialsWithTheirRepository(t *testing.T) {
	archive, err := chartutil.Save(&chart.Chart{Metadata: &chart.Metadata{
		APIVersion: chart.APIVersionV2,
		Name:       "demo",
		Version:    "1.0.0",
		Type:       "application",
	}}, t.TempDir())
	require.NoError(t, err)

	tests := []struct {
		name            string
		otherHost       bool
		passCredentials bool
		wantUsername    string
	}{
		{name: "chart on the repository host", wantUsername: "alice"},
		{name: "chart on another host", otherHost: true},
		{
			name:            "chart on another host that credentials may be passed to",
			otherHost:       true,
			passCredentials: true,
			wantUsername:    "alice",
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			usernames := make(chan string, 1)
			serveArchive := func(w http.ResponseWriter, r *http.Request) {
				username, _, _ := r.BasicAuth()
				usernames <- username

				http.ServeFile(w, r, archive)
			}

			chartURL := "demo-1.0.0.tgz"

			if test.otherHost {
				mirror := httptest.NewServer(http.HandlerFunc(serveArchive))
				t.Cleanup(mirror.Close)

				chartURL = mirror.URL + "/demo-1.0.0.tgz"
			}

			located, err := locateChartWithTimeout(action.ChartPathOptions{
				RepoURL:            newPrivateChartRepository(t, chartURL, serveArchive),
				Username:           "alice",
				Password:           "secret",
				PassCredentialsAll: test.passCredentials,
				Version:            "1.0.0",
			}, "demo", newIsolatedEnvSettings(t), time.Minute)
			require.NoError(t, err)
			assert.FileExists(t, located)
			assert.Equal(t, test.wantUsername, <-usernames)
		})
	}
}

func TestLocateChartReportsUnavailableChart(t *testing.T) {
	repositoryURL := newPrivateChartRepository(t, "demo-1.0.0.tgz", http.NotFound)

	tests := []struct {
		name, chart, wantError string
	}{
		{"chart that is not in the index", "missing", `chart "missing"`},
		{"archive that the repository no longer has", "demo", "404 Not Found"},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			_, err := locateChartWithTimeout(action.ChartPathOptions{
				RepoURL:  repositoryURL,
				Username: "alice",
				Password: "secret",
				Version:  "1.0.0",
			}, test.chart, newIsolatedEnvSettings(t), time.Minute)
			require.ErrorContains(t, err, test.wantError)
		})
	}
}
