/*
Copyright 2025 The Kubernetes Authors.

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
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"

	"helm.sh/helm/v3/cmd/helm/search"
	"helm.sh/helm/v3/pkg/cli"
	"helm.sh/helm/v3/pkg/helmpath"
	"helm.sh/helm/v3/pkg/repo"
)

// ListAllChartsResponse is the stable JSON response for chart discovery. Charts
// is always a non-nil slice, including when no scoped repository exists.
type ListAllChartsResponse struct {
	Charts []chartInfo `json:"charts"`
}

// chartInfo is the public-safe chart projection; repository credential and
// local cache-path details are intentionally excluded from JSON.
type chartInfo struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	Version     string `json:"version"`
	AppVersion  string `json:"appVersion"`
	Repository  string `json:"repository"`
}

// listCharts reads settings-owned repository config/cache state in place while
// holding repository state locks. A missing config represents an empty user
// store; missing indexes and malformed data are errors because silently
// returning partial chart discovery could hide poisoning.
func listCharts(filter string, settings *cli.EnvSettings) ([]chartInfo, error) {
	stateLock, fileStateLock, err := acquireRepositoryReadState(settings)
	if err != nil {
		return nil, err
	}
	defer stateLock.Unlock()
	defer func() { _ = fileStateLock.Unlock() }()

	// read repo file
	repoFile, err := repo.LoadFile(settings.RepositoryConfig)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []chartInfo{}, nil
		}

		return nil, err
	}

	chartInfos := make([]chartInfo, 0)

	for _, re := range repoFile.Repositories {
		index := search.NewIndex()

		name := re.Name
		repoIndexFile := filepath.Join(settings.RepositoryCache, helmpath.CacheIndexFile(name))

		indexFile, err := repo.LoadIndexFile(repoIndexFile)
		if err != nil {
			return nil, err
		}

		index.AddRepo(name, indexFile, true)

		for _, chart := range index.All() {
			if filter != "" {
				if strings.Contains(strings.ToLower(chart.Name), strings.ToLower(filter)) {
					chartInfos = append(chartInfos, chartInfo{
						Name:        chart.Name,
						Description: chart.Chart.Description,
						Version:     chart.Chart.Version,
						AppVersion:  chart.Chart.AppVersion,
						Repository:  name,
					})
				}
			} else {
				chartInfos = append(chartInfos, chartInfo{
					Name:        chart.Name,
					Description: chart.Chart.Description,
					Version:     chart.Chart.Version,
					AppVersion:  chart.Chart.AppVersion,
					Repository:  name,
				})
			}
		}
	}

	return chartInfos, nil
}

// ListCharts lists charts from the handler's repository state, optionally
// filtering by the filter query. It returns 200 with an empty charts array when
// no configuration exists and 500 without a partial response for read errors.
func (h *Handler) ListCharts(w http.ResponseWriter, r *http.Request) {
	filterTerm := r.URL.Query().Get("filter")

	chartInfos, err := listCharts(filterTerm, h.EnvSettings)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "listing charts")
		http.Error(w, err.Error(), http.StatusInternalServerError)

		return
	}

	response := ListAllChartsResponse{
		Charts: chartInfos,
	}

	writeJSONResponse(w, http.StatusOK, response)
}
