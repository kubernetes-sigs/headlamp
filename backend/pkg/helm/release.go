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
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/go-playground/validator/v10"
	"github.com/gorilla/schema"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/auth"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"

	"github.com/rs/zerolog"
	zlog "github.com/rs/zerolog/log"
	"helm.sh/helm/v3/pkg/action"
	"helm.sh/helm/v3/pkg/chart"
	"helm.sh/helm/v3/pkg/chart/loader"
	"helm.sh/helm/v3/pkg/cli"
	"helm.sh/helm/v3/pkg/downloader"
	"helm.sh/helm/v3/pkg/getter"
	"helm.sh/helm/v3/pkg/kube"
	"helm.sh/helm/v3/pkg/release"
	"helm.sh/helm/v3/pkg/repo"
	"helm.sh/helm/v3/pkg/storage/driver"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/cli-runtime/pkg/resource"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/tools/clientcmd"
	"sigs.k8s.io/yaml"
)

const (
	success    = "success"
	failed     = "failed"
	processing = "processing"
	// Match Helm's normal total HTTP timeout while keeping the request bounded.
	defaultChartDownloadTimeout  = 120 * time.Second
	chartDownloadSlotWaitTimeout = 30 * time.Second
	maxChartDownloadsPerOwner    = 2
	maxConcurrentChartDownloads  = 8
)

var (
	errChartDownloadSlotTimeout = errors.New("timed out waiting for chart download slot")
	chartDownloadSlots          = newChartDownloadSlotRegistry()
)

// chartDownloadOwnerSlots counts active and waiting operations for one exact
// owner identifier, avoiding stripe-hash collisions between users.
type chartDownloadOwnerSlots struct {
	slots chan struct{}
	refs  int
}

// chartDownloadSlotRegistry applies both per-owner and process-wide admission
// bounds while retaining only owners that currently use or wait for a slot.
type chartDownloadSlotRegistry struct {
	mu     sync.Mutex
	owners map[string]*chartDownloadOwnerSlots
	shared chan struct{}
}

// newChartDownloadSlotRegistry creates an empty bounded download registry.
func newChartDownloadSlotRegistry() *chartDownloadSlotRegistry {
	return &chartDownloadSlotRegistry{
		owners: make(map[string]*chartDownloadOwnerSlots),
		shared: make(chan struct{}, maxConcurrentChartDownloads),
	}
}

// acquire waits for both owner and shared capacity under one total deadline.
func (r *chartDownloadSlotRegistry) acquire(ownerID string, wait time.Duration) (func(), error) {
	owner := r.retainOwner(ownerID)

	timer := time.NewTimer(wait)
	defer timer.Stop()

	select {
	case owner.slots <- struct{}{}:
	case <-timer.C:
		r.releaseOwner(ownerID, owner)

		return nil, errChartDownloadSlotTimeout
	}

	select {
	case r.shared <- struct{}{}:
	case <-timer.C:
		<-owner.slots
		r.releaseOwner(ownerID, owner)

		return nil, errChartDownloadSlotTimeout
	}

	var releaseOnce sync.Once

	return func() {
		releaseOnce.Do(func() {
			<-r.shared
			<-owner.slots
			r.releaseOwner(ownerID, owner)
		})
	}, nil
}

// retainOwner obtains the owner's stable slot channel and prevents its removal
// until this waiter or operation releases it.
func (r *chartDownloadSlotRegistry) retainOwner(ownerID string) *chartDownloadOwnerSlots {
	r.mu.Lock()
	defer r.mu.Unlock()

	owner := r.owners[ownerID]
	if owner == nil {
		owner = &chartDownloadOwnerSlots{
			slots: make(chan struct{}, maxChartDownloadsPerOwner),
		}
		r.owners[ownerID] = owner
	}

	owner.refs++

	return owner
}

// releaseOwner drops a waiter reference and prunes idle owner state.
func (r *chartDownloadSlotRegistry) releaseOwner(ownerID string, owner *chartDownloadOwnerSlots) {
	r.mu.Lock()
	defer r.mu.Unlock()

	owner.refs--
	if owner.refs == 0 && r.owners[ownerID] == owner {
		delete(r.owners, ownerID)
	}
}

// Structured-log field names that recur across many log sites in the helm package.
const (
	logFieldRequest     = "request"
	logFieldReleaseName = "releaseName"
	logFieldChart       = "chart"
)

// Operation names used as the value of the "request" log field.
const (
	opGetRelease        = "get_release"
	opGetReleaseHistory = "get_release_history"
	opUninstallRelease  = "uninstall_release"
)

const (
	helmManagedByLabel             = "app.kubernetes.io/managed-by"
	helmManagedByValue             = "Helm"
	helmReleaseNameAnnotation      = "meta.helm.sh/release-name"
	helmReleaseNamespaceAnnotation = "meta.helm.sh/release-namespace"
)

var errReleaseOwnershipConflict = errors.New("release ownership conflict")

type ListReleaseRequest struct {
	AllNamespaces *bool   `json:"allNamespaces,omitempty"`
	Namespace     *string `json:"namespace,omitempty"`
	All           *bool   `json:"all,omitempty"`
	ByDate        *bool   `json:"byDate,omitempty"`
	Limit         *int    `json:"limit,omitempty"`
	Offset        *int    `json:"offset,omitempty"`
	Filter        *string `json:"filter,omitempty"`
	Uninstalled   *bool   `json:"uninstalled,omitempty"`
	Superseded    *bool   `json:"superseded,omitempty"`
	Uninstalling  *bool   `json:"uninstalling,omitempty"`
	Deployed      *bool   `json:"deployed,omitempty"`
	Failed        *bool   `json:"failed,omitempty"`
	Pending       *bool   `json:"pending,omitempty"`
}

type ListReleaseResponse struct {
	Releases []*release.Release `json:"releases"`
}

// Returns (releases, error) given the request and helm configuration.
func getReleases(req ListReleaseRequest, config *action.Configuration) ([]*release.Release, error) {
	// Get list client
	listClient := action.NewList(config)

	// Removing all these if assignments is not possible, so we disable gocognit linter
	if req.AllNamespaces != nil && *req.AllNamespaces {
		listClient.AllNamespaces = *req.AllNamespaces
	}

	if req.All != nil && *req.All {
		listClient.All = *req.All
	}

	if req.ByDate != nil && *req.ByDate {
		listClient.ByDate = *req.ByDate
	}

	if req.Limit != nil && *req.Limit > 0 {
		listClient.Limit = *req.Limit
	}

	if req.Offset != nil && *req.Offset > 0 {
		listClient.Offset = *req.Offset
	}

	if req.Filter != nil && *req.Filter != "" {
		listClient.Filter = *req.Filter
	}

	if req.Uninstalled != nil && *req.Uninstalled {
		listClient.Uninstalled = *req.Uninstalled
	}

	if req.Superseded != nil && *req.Superseded {
		listClient.Superseded = *req.Superseded
	}

	if req.Uninstalling != nil && *req.Uninstalling {
		listClient.Uninstalling = *req.Uninstalling
	}

	if req.Deployed != nil && *req.Deployed {
		listClient.Deployed = *req.Deployed
	}

	if req.Failed != nil && *req.Failed {
		listClient.Failed = *req.Failed
	}

	if req.Pending != nil && *req.Pending {
		listClient.Pending = *req.Pending
	}

	listClient.Short = true
	listClient.SetStateMask()

	return listClient.Run()
}

func (h *Handler) ListRelease(clientConfig clientcmd.ClientConfig, w http.ResponseWriter, r *http.Request) {
	// Parse request
	var req ListReleaseRequest

	decoder := schema.NewDecoder()

	err := decoder.Decode(&req, r.URL.Query())
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldRequest: "list_releases"},
			err, "parsing request")
		http.Error(w, err.Error(), http.StatusBadRequest)

		return
	}

	namespace := ""
	if req.Namespace != nil && *req.Namespace != "" {
		namespace = *req.Namespace
	}

	actionConfig, err := NewActionConfig(clientConfig, namespace)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldRequest: "list_releases"},
			err, "creating action config")
		http.Error(w, err.Error(), http.StatusInternalServerError)

		return
	}

	releases, err := getReleases(req, actionConfig)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldRequest: "list_releases"},
			err, "fetching releases")
		http.Error(w, err.Error(), http.StatusInternalServerError)

		return
	}

	if releases == nil {
		releases = []*release.Release{}
	}

	// Return response
	res := ListReleaseResponse{
		Releases: releases,
	}

	w.Header().Set("Content-Type", "application/json")

	err = json.NewEncoder(w).Encode(res)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldRequest: "list_releases"},
			err, "encoding response")
		http.Error(w, err.Error(), http.StatusInternalServerError)

		return
	}
}

type GetReleaseRequest struct {
	Name      string `json:"name" validate:"required"`
	Namespace string `json:"namespace" validate:"required"`
}

func (req *GetReleaseRequest) Validate() error {
	validate := validator.New()
	return validate.Struct(req)
}

func decodeGetReleaseRequest(r *http.Request) (GetReleaseRequest, error) {
	var req GetReleaseRequest

	decoder := schema.NewDecoder()
	if err := decoder.Decode(&req, r.URL.Query()); err != nil {
		return req, err
	}

	return req, req.Validate()
}

func releaseExists(actionConfig *action.Configuration, name string) error {
	_, err := actionConfig.Releases.Last(name)

	return err
}

// releaseLookupError gives the HTTP status and log message for an error from
// releaseExists, so only a missing release is answered with a 404.
func releaseLookupError(err error) (int, string) {
	switch {
	case errors.Is(err, driver.ErrReleaseNotFound):
		return http.StatusNotFound, "release not found"
	case apierrors.IsForbidden(err):
		return http.StatusForbidden, "checking release: forbidden"
	default:
		return http.StatusInternalServerError, "checking release"
	}
}

func (h *Handler) GetRelease(clientConfig clientcmd.ClientConfig, w http.ResponseWriter, r *http.Request) {
	// Parse request
	req, err := decodeGetReleaseRequest(r)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldRequest: opGetRelease},
			err, "validating request")
		http.Error(w, err.Error(), http.StatusBadRequest)

		return
	}

	actionConfig, err := NewActionConfig(clientConfig, req.Namespace)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldRequest: opGetRelease},
			err, "creating action config")
		http.Error(w, err.Error(), http.StatusInternalServerError)

		return
	}

	// check if release exists
	err = releaseExists(actionConfig, req.Name)
	if err != nil {
		status, message := releaseLookupError(err)
		logger.Log(logger.LevelError, map[string]string{logFieldReleaseName: req.Name, logFieldRequest: opGetRelease},
			err, message)
		http.Error(w, err.Error(), status)

		return
	}

	getClient := action.NewGet(actionConfig)

	result, err := getClient.Run(req.Name)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldRequest: opGetRelease, logFieldReleaseName: req.Name},
			err, "getting release")
		http.Error(w, err.Error(), http.StatusInternalServerError)

		return
	}

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)

	err = json.NewEncoder(w).Encode(result)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldRequest: opGetRelease, logFieldReleaseName: req.Name},
			err, "encoding response")
		http.Error(w, err.Error(), http.StatusInternalServerError)

		return
	}
}

type GetReleaseHistoryRequest struct {
	Name      string `json:"name" validate:"required"`
	Namespace string `json:"namespace" validate:"required"`
}

func (req *GetReleaseHistoryRequest) Validate() error {
	validate := validator.New()
	return validate.Struct(req)
}

func decodeGetReleaseHistoryRequest(r *http.Request) (GetReleaseHistoryRequest, error) {
	var req GetReleaseHistoryRequest

	decoder := schema.NewDecoder()
	if err := decoder.Decode(&req, r.URL.Query()); err != nil {
		return req, err
	}

	return req, req.Validate()
}

type GetReleaseHistoryResponse struct {
	Releases []*release.Release `json:"releases"`
}

func (h *Handler) GetReleaseHistory(clientConfig clientcmd.ClientConfig, w http.ResponseWriter, r *http.Request) {
	// Parse request
	req, err := decodeGetReleaseHistoryRequest(r)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldRequest: opGetReleaseHistory},
			err, "validating request")
		http.Error(w, err.Error(), http.StatusBadRequest)

		return
	}

	actionConfig, err := NewActionConfig(clientConfig, req.Namespace)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldRequest: opGetReleaseHistory},
			err, "creating action config")
		http.Error(w, err.Error(), http.StatusInternalServerError)

		return
	}

	// check if release exists
	err = releaseExists(actionConfig, req.Name)
	if err != nil {
		status, message := releaseLookupError(err)
		logger.Log(logger.LevelError, map[string]string{logFieldReleaseName: req.Name, logFieldRequest: opGetReleaseHistory},
			err, message)
		http.Error(w, err.Error(), status)

		return
	}

	getClient := action.NewHistory(actionConfig)

	result, err := getClient.Run(req.Name)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldRequest: opGetReleaseHistory, logFieldReleaseName: req.Name},
			err, "getting release history")
		http.Error(w, err.Error(), http.StatusInternalServerError)

		return
	}

	resp := GetReleaseHistoryResponse{
		Releases: result,
	}

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)

	err = json.NewEncoder(w).Encode(resp)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldRequest: opGetReleaseHistory, logFieldReleaseName: req.Name},
			err, "encoding response")
		http.Error(w, err.Error(), http.StatusInternalServerError)

		return
	}
}

type UninstallReleaseRequest struct {
	Name      string `json:"name" validate:"required"`
	Namespace string `json:"namespace" validate:"required"`
}

func (req *UninstallReleaseRequest) Validate() error {
	validate := validator.New()
	return validate.Struct(req)
}

func decodeUninstallReleaseRequest(r *http.Request) (UninstallReleaseRequest, error) {
	var req UninstallReleaseRequest

	decoder := schema.NewDecoder()
	if err := decoder.Decode(&req, r.URL.Query()); err != nil {
		return req, err
	}

	return req, req.Validate()
}

// UninstallRelease validates the request and asynchronously uninstalls an
// authorized release, publishing status only in this handler's owner/namespace.

func uninstallResourceKey(info *resource.Info) string {
	return info.Mapping.Resource.String() + "/" + info.Name
}

func uninstallResourceKept(info *resource.Info) (bool, error) {
	accessor, err := meta.Accessor(info.Object)
	if err != nil {
		return false, fmt.Errorf("reading manifest metadata for %s: %w", uninstallResourceDescription(info), err)
	}

	return accessor.GetAnnotations()["helm.sh/resource-policy"] == "keep", nil
}

func uninstallResourceDescription(info *resource.Info) string {
	kind := info.Mapping.GroupVersionKind.Kind
	if kind == "" {
		kind = info.Mapping.Resource.Resource
	}

	return fmt.Sprintf("%s %q in namespace %q", kind, info.Name, info.Namespace)
}

func uninstallTargetOwnership(
	info *resource.Info,
	releaseName, releaseNamespace string,
) (exists, owned bool, err error) {
	existing, err := resource.NewHelper(info.Client, info.Mapping).Get(info.Namespace, info.Name)
	if apierrors.IsNotFound(err) {
		return false, false, nil
	}

	if err != nil {
		return false, false, fmt.Errorf("checking %s: %w", uninstallResourceDescription(info), err)
	}

	accessor, err := meta.Accessor(existing)
	if err != nil {
		return true, false, fmt.Errorf("reading metadata for %s: %w", uninstallResourceDescription(info), err)
	}

	labels := accessor.GetLabels()
	annotations := accessor.GetAnnotations()
	owned = labels[helmManagedByLabel] == helmManagedByValue &&
		annotations[helmReleaseNameAnnotation] == releaseName &&
		annotations[helmReleaseNamespaceAnnotation] == releaseNamespace

	return true, owned, nil
}

func releaseOwnershipConflict(releaseName, action, description string) error {
	return fmt.Errorf(
		"%w: refusing to %s release %q: %s",
		errReleaseOwnershipConflict, action, releaseName, description,
	)
}

func validateRequestedReleaseTarget(
	info *resource.Info,
	releaseName, releaseNamespace, action string,
	skipKeptResources bool,
) (kept bool, err error) {
	kept, err = uninstallResourceKept(info)
	if err != nil || (kept && skipKeptResources) {
		return kept, err
	}

	exists, owned, err := uninstallTargetOwnership(info, releaseName, releaseNamespace)
	if err != nil {
		return false, err
	}

	if exists && !owned {
		return false, releaseOwnershipConflict(
			releaseName,
			action,
			uninstallResourceDescription(info)+" is not owned by this release",
		)
	}

	return false, nil
}

func validateLegacyReleaseTarget(
	info, contextInfo *resource.Info,
	releaseName, releaseNamespace, action string,
	failOnForbidden bool,
) error {
	if uninstallResourceKey(contextInfo) != uninstallResourceKey(info) {
		return fmt.Errorf(
			"legacy namespace manifest entry does not match the requested namespace entry for %s",
			uninstallResourceDescription(info),
		)
	}

	if contextInfo.Namespace == info.Namespace {
		return nil
	}

	exists, owned, err := uninstallTargetOwnership(contextInfo, releaseName, releaseNamespace)
	if apierrors.IsForbidden(err) {
		if failOnForbidden {
			return err
		}

		logger.Log(
			logger.LevelWarn,
			map[string]string{"namespace": contextInfo.Namespace, logFieldReleaseName: releaseName},
			err,
			"unable to check for legacy uninstall resources; uninstall may leave resources in the kubeconfig namespace",
		)

		return nil
	}

	if err != nil {
		return err
	}

	if exists && owned {
		return releaseOwnershipConflict(
			releaseName,
			action,
			fmt.Sprintf(
				"legacy resource %s is owned by the release, not the object in requested namespace %q",
				uninstallResourceDescription(contextInfo),
				releaseNamespace,
			),
		)
	}

	return nil
}

func validateReleaseTargets(
	requestedResources, contextResources kube.ResourceList,
	releaseName, releaseNamespace, action string,
	failOnForbidden, skipKeptResources bool,
) error {
	if contextResources != nil && len(requestedResources) != len(contextResources) {
		return fmt.Errorf(
			"building legacy namespace resources returned %d entries; requested namespace returned %d",
			len(contextResources),
			len(requestedResources),
		)
	}

	for i, info := range requestedResources {
		kept, err := validateRequestedReleaseTarget(
			info, releaseName, releaseNamespace, action, skipKeptResources,
		)
		if err != nil {
			return err
		}

		if kept || contextResources == nil {
			continue
		}

		if err := validateLegacyReleaseTarget(
			info,
			contextResources[i],
			releaseName,
			releaseNamespace,
			action,
			failOnForbidden,
		); err != nil {
			return err
		}
	}

	return nil
}

func validateUninstallTargets(
	requestedResources, contextResources kube.ResourceList,
	releaseName, releaseNamespace string,
) error {
	return validateReleaseTargets(
		requestedResources, contextResources, releaseName, releaseNamespace, "uninstall", false, true,
	)
}

func validateReleaseActionTargets(
	actionConfig *action.Configuration,
	clientConfig clientcmd.ClientConfig,
	releaseName, releaseNamespace, action string,
	failOnForbidden, skipKeptResources bool,
	skipUninstalled bool,
) error {
	rel, err := actionConfig.Releases.Last(releaseName)
	if err != nil {
		return err
	}

	if skipUninstalled && rel.Info != nil && rel.Info.Status == release.StatusUninstalled {
		return nil
	}

	if strings.TrimSpace(rel.Manifest) == "" {
		return nil
	}

	requestedResources, err := actionConfig.KubeClient.Build(strings.NewReader(rel.Manifest), false)
	if err != nil {
		return fmt.Errorf("building release resources in requested namespace: %w", err)
	}

	contextNamespace, _, err := clientConfig.Namespace()
	if err != nil {
		return fmt.Errorf("reading kubeconfig namespace: %w", err)
	}

	if contextNamespace == "" || contextNamespace == releaseNamespace {
		return validateReleaseTargets(
			requestedResources, nil, releaseName, releaseNamespace,
			action, failOnForbidden, skipKeptResources,
		)
	}

	contextClient := kube.New(&restConfigGetter{clientConfig: clientConfig})

	contextResources, err := contextClient.Build(strings.NewReader(rel.Manifest), false)
	if err != nil {
		return fmt.Errorf("building release resources in kubeconfig namespace: %w", err)
	}

	return validateReleaseTargets(
		requestedResources, contextResources, releaseName, releaseNamespace,
		action, failOnForbidden, skipKeptResources,
	)
}

func validateUninstallReleaseTargets(
	actionConfig *action.Configuration,
	clientConfig clientcmd.ClientConfig,
	req UninstallReleaseRequest,
) error {
	return validateReleaseActionTargets(
		actionConfig, clientConfig, req.Name, req.Namespace, "uninstall", false, true, true,
	)
}

func validateUpgradeReleaseTargets(
	actionConfig *action.Configuration,
	clientConfig clientcmd.ClientConfig,
	req UpgradeReleaseRequest,
) error {
	return validateReleaseActionTargets(
		actionConfig, clientConfig, req.Name, req.Namespace, "upgrade", true, false, false,
	)
}

func uninstallValidationHTTPStatus(err error) int {
	var apiStatus apierrors.APIStatus
	if errors.As(err, &apiStatus) {
		code := int(apiStatus.Status().Code)
		if code >= http.StatusBadRequest && code <= 599 {
			return code
		}
	}

	if errors.Is(err, errReleaseOwnershipConflict) {
		return http.StatusConflict
	}

	return http.StatusInternalServerError
}

func writeUninstallAcceptedResponse(w http.ResponseWriter, req UninstallReleaseRequest) {
	response := map[string]string{
		"message": "uninstall request accepted",
	}

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusAccepted)

	err := json.NewEncoder(w).Encode(response)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldRequest: opUninstallRelease, logFieldReleaseName: req.Name},
			err, "encoding response")
		http.Error(w, err.Error(), http.StatusInternalServerError)
	}
}

func (h *Handler) UninstallRelease(clientConfig clientcmd.ClientConfig, w http.ResponseWriter, r *http.Request) {
	// Parse request
	req, err := decodeUninstallReleaseRequest(r)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldRequest: opUninstallRelease},
			err, "validating request")
		http.Error(w, err.Error(), http.StatusBadRequest)

		return
	}

	actionConfig, err := NewActionConfig(clientConfig, req.Namespace)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldRequest: opUninstallRelease},
			err, "creating action config")
		http.Error(w, err.Error(), http.StatusInternalServerError)

		return
	}

	// check if release exists
	err = releaseExists(actionConfig, req.Name)
	if err != nil {
		status, message := releaseLookupError(err)
		logger.Log(logger.LevelError, map[string]string{logFieldReleaseName: req.Name, logFieldRequest: opUninstallRelease},
			err, message)
		http.Error(w, err.Error(), status)

		return
	}

	err = validateUninstallReleaseTargets(actionConfig, clientConfig, req)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{
			logFieldReleaseName: req.Name,
			logFieldRequest:     opUninstallRelease,
		}, err, "validating uninstall targets")
		http.Error(w, err.Error(), uninstallValidationHTTPStatus(err))

		return
	}

	err = h.setReleaseStatusForNamespace("uninstall", req.Namespace, req.Name, processing, nil)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldRequest: opUninstallRelease, logFieldReleaseName: req.Name},
			err, "setting status")
		http.Error(w, err.Error(), http.StatusInternalServerError)

		return
	}

	h.startReleaseOperation(func(ctx context.Context) {
		h.uninstallRelease(ctx, req, actionConfig)
	})

	writeUninstallAcceptedResponse(w, req)
}

// uninstallRelease runs one accepted uninstall in the background, bounded by
// the release operation timeout (see newReleaseOperationContext).
func (h *Handler) uninstallRelease(
	ctx context.Context,
	req UninstallReleaseRequest,
	actionConfig *action.Configuration,
) {
	uninstallClient := action.NewUninstall(actionConfig)
	uninstallClient.Timeout = releaseOperationTimeoutFor(ctx)

	status := success

	err := releaseOperationEnded(ctx)
	if err == nil {
		_, err = uninstallClient.Run(req.Name)
	}

	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldReleaseName: req.Name, "namespace": req.Namespace},
			err, "uninstalling release")

		status = failed
	}

	h.setReleaseStatusSilentForNamespace("uninstall", req.Namespace, req.Name, status, err)
}

type RollbackReleaseRequest struct {
	Name      string `json:"name" validate:"required"`
	Namespace string `json:"namespace" validate:"required"`
	Revision  int    `json:"revision" validate:"required"`
}

func (req *RollbackReleaseRequest) Validate() error {
	validate := validator.New()
	return validate.Struct(req)
}

func decodeRollbackReleaseRequest(r *http.Request) (RollbackReleaseRequest, error) {
	var req RollbackReleaseRequest

	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		return req, err
	}

	return req, req.Validate()
}

func (h *Handler) RollbackRelease(clientConfig clientcmd.ClientConfig, w http.ResponseWriter, r *http.Request) {
	// Parse request and validate
	req, err := decodeRollbackReleaseRequest(r)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "validating request for rollback")
		http.Error(w, err.Error(), http.StatusBadRequest)

		return
	}

	actionConfig, err := NewActionConfig(clientConfig, req.Namespace)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldRequest: "rollback_release"},
			err, "creating action config")
		http.Error(w, err.Error(), http.StatusInternalServerError)

		return
	}

	// check if release exists
	err = releaseExists(actionConfig, req.Name)
	if err != nil {
		status, message := releaseLookupError(err)
		logger.Log(logger.LevelError, map[string]string{logFieldReleaseName: req.Name},
			err, message)
		http.Error(w, err.Error(), status)

		return
	}

	err = h.setReleaseStatusForNamespace("rollback", req.Namespace, req.Name, processing, nil)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "setting status")
		http.Error(w, err.Error(), http.StatusInternalServerError)

		return
	}

	h.startReleaseOperation(func(ctx context.Context) {
		h.rollbackRelease(ctx, req, actionConfig)
	})

	response := map[string]string{
		"message": "rollback request accepted",
	}

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusAccepted)

	err = json.NewEncoder(w).Encode(response)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "encoding response")
		http.Error(w, err.Error(), http.StatusInternalServerError)

		return
	}
}

// rollbackRelease runs one accepted rollback in the background, bounded by
// the release operation timeout (see newReleaseOperationContext).
func (h *Handler) rollbackRelease(
	ctx context.Context,
	req RollbackReleaseRequest,
	actionConfig *action.Configuration,
) {
	rollbackClient := action.NewRollback(actionConfig)
	rollbackClient.Version = req.Revision
	rollbackClient.Timeout = releaseOperationTimeoutFor(ctx)

	status := success

	err := releaseOperationEnded(ctx)
	if err == nil {
		err = rollbackClient.Run(req.Name)
	}

	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldReleaseName: req.Name},
			err, "rolling back release")

		status = failed
	}

	h.setReleaseStatusSilentForNamespace("rollback", req.Namespace, req.Name, status, err)
}

type CommonInstallUpdateRequest struct {
	Name        string `json:"name" validate:"required"`
	Namespace   string `json:"namespace" validate:"required"`
	Description string `json:"description" validate:"required"`
	Values      string `json:"values"`
	Chart       string `json:"chart" validate:"required"`
	Version     string `json:"version" validate:"required"`
}

type InstallRequest struct {
	CommonInstallUpdateRequest
	CreateNamespace  bool `json:"createNamespace"`
	DependencyUpdate bool `json:"dependencyUpdate"`
}

func (req *InstallRequest) Validate() error {
	validate := validator.New()
	return validate.Struct(req)
}

func handleError(w http.ResponseWriter, releaseName string, err error, message string, status int) {
	logger.Log(logger.LevelError, map[string]string{logFieldReleaseName: releaseName}, err, message)
	http.Error(w, err.Error(), status)
}

func (h *Handler) returnResponse(w http.ResponseWriter, reqName string, statusCode int, message string) {
	response := map[string]string{
		"message": message,
	}

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(statusCode)

	err := json.NewEncoder(w).Encode(response)
	if err != nil {
		handleError(w, reqName, err, "encoding response", http.StatusInternalServerError)
		return
	}
}

func (h *Handler) InstallRelease(clientConfig clientcmd.ClientConfig, w http.ResponseWriter, r *http.Request) {
	// parse request
	var req InstallRequest

	err := json.NewDecoder(r.Body).Decode(&req)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "parsing request for install")
		http.Error(w, err.Error(), http.StatusBadRequest)

		return
	}

	err = req.Validate()
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "validating request for install")
		http.Error(w, err.Error(), http.StatusBadRequest)

		return
	}

	if status, err := h.checkChartRef(req.Chart); err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldChart: req.Chart}, err, "validating chart for install")
		http.Error(w, err.Error(), status)

		return
	}

	actionConfig, err := NewActionConfig(clientConfig, req.Namespace)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldRequest: "install_release"},
			err, "creating action config")
		http.Error(w, err.Error(), http.StatusInternalServerError)

		return
	}

	err = h.setReleaseStatusForNamespace("install", req.Namespace, req.Name, processing, nil)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "setting status")
		http.Error(w, err.Error(), http.StatusInternalServerError)

		return
	}

	h.startReleaseOperation(func(ctx context.Context) {
		h.installRelease(ctx, req, actionConfig)
	})

	h.returnResponse(w, req.Name, http.StatusAccepted, "install request accepted")
}

// Returns the chart, and err, and if dependencyUpdate is true then we also update the chart dependencies.
func (h *Handler) getChart(
	actionName string,
	reqChart string,
	reqName string,
	chartPathOptions action.ChartPathOptions,
	dependencyUpdate bool,
	settings *cli.EnvSettings,
) (*chart.Chart, error) {
	return h.getChartForNamespace(actionName, "", reqChart, reqName, chartPathOptions, dependencyUpdate, settings)
}

// getChartForNamespace loads a chart from an isolated repository snapshot.
// Snapshot or dependency errors are recorded in the request's action/namespace
// status, and the caller receives the error for accepted-worker handling.
func (h *Handler) getChartForNamespace(
	actionName, namespace, reqChart, reqName string,
	chartPathOptions action.ChartPathOptions,
	dependencyUpdate bool,
	settings *cli.EnvSettings,
) (*chart.Chart, error) {
	releaseOwnerSlot, err := acquireChartDownloadOwnerSlot(
		h.chartDownloadOwnerID,
		chartDownloadSlotWaitTimeout,
	)
	if err != nil {
		h.logActionState(
			zlog.Error(),
			err,
			actionName,
			namespace,
			reqChart,
			reqName,
			failed,
			"waiting for chart download slot",
		)

		return nil, err
	}
	defer releaseOwnerSlot()

	snapshotSettings, cleanup, err := snapshotRepositorySettings(settings)
	if err != nil {
		h.logActionState(
			zlog.Error(),
			err,
			actionName,
			namespace,
			reqChart,
			reqName,
			failed,
			"snapshotting repository state",
		)

		return nil, err
	}
	defer cleanup()

	return h.loadChart(
		actionName,
		namespace,
		reqChart,
		reqName,
		chartPathOptions,
		dependencyUpdate,
		snapshotSettings,
	)
}

// acquireChartDownloadOwnerSlot admits one chart operation for its exact owner
// and returns an idempotent release function on success.
func acquireChartDownloadOwnerSlot(ownerID string, wait time.Duration) (func(), error) {
	if ownerID == "" {
		ownerID = "shared"
	}

	return chartDownloadSlots.acquire(ownerID, wait)
}

// loadChart locates and loads a chart from an already-isolated snapshot.
func (h *Handler) loadChart(
	actionName, namespace, reqChart, reqName string,
	chartPathOptions action.ChartPathOptions,
	dependencyUpdate bool,
	settings *cli.EnvSettings,
) (*chart.Chart, error) {
	deadline := time.Now().Add(defaultChartDownloadTimeout)

	locateTimeout, err := remainingChartPreparationTimeout(deadline)
	if err != nil {
		return nil, err
	}

	chartPath, err := locateChartWithTimeout(
		chartPathOptions,
		reqChart,
		settings,
		locateTimeout,
	)
	if err != nil {
		h.logActionState(zlog.Error(), err, actionName, namespace, reqChart, reqName, failed, "locating chart")
		return nil, err
	}

	// load chart
	chart, err := loader.Load(chartPath)
	if err != nil {
		h.logActionState(zlog.Error(), err, actionName, namespace, reqChart, reqName, failed, "loading chart")
		return nil, err
	}

	// chart is installable only if it is of type application or empty
	if chart.Metadata.Type != "" && chart.Metadata.Type != "application" {
		typeErr := fmt.Errorf("chart type %q is not installable", chart.Metadata.Type)
		h.logActionState(zlog.Error(), typeErr, actionName, namespace, reqChart, reqName,
			failed, "chart is not installable")

		return nil, typeErr
	}

	if err := h.updateChartDependencies(
		chart,
		chartPathOptions,
		chartPath,
		dependencyUpdate,
		settings,
		actionName,
		namespace,
		reqChart,
		reqName,
		deadline,
	); err != nil {
		return nil, err
	}

	return chart, nil
}

// refreshChartDependencyIndexes downloads the indexes of the repositories that
// dependencies refer to. Only remote index downloads are paced on failure, so
// charts whose dependencies are all local don't wait for or use the budget.
func (h *Handler) refreshChartDependencyIndexes(
	dependencies []*chart.Dependency,
	settings *cli.EnvSettings,
	deadline time.Time,
) error {
	if !dependencyRepositoryRefreshNeeded(dependencies, settings) {
		return nil
	}

	// The install worker has no request context, so failures are paced in
	// the background and delay the published status instead. The delay ends
	// at the chart preparation deadline.
	refreshCtx, cancelRefresh := context.WithDeadline(context.Background(), deadline)
	defer cancelRefresh()

	return h.fetchRepositoryIndex(refreshCtx, func() error {
		return refreshDependencyRepositoryIndexesWithDeadline(dependencies, settings, deadline)
	})
}

// updateChartDependencies refreshes only referenced indexes and completes Helm
// dependency preparation without allowing a second unbounded update phase.
// Helm updates only unpacked chart directories, so a packaged chart missing
// dependencies fails before any dependency index is refreshed.
func (h *Handler) updateChartDependencies(
	loaded *chart.Chart,
	chartPathOptions action.ChartPathOptions,
	chartPath string,
	dependencyUpdate bool,
	settings *cli.EnvSettings,
	actionName, namespace, reqChart, reqName string,
	deadline time.Time,
) error {
	if loaded.Metadata.Dependencies == nil || !dependencyUpdate {
		return nil
	}

	missingErr := action.CheckDependencies(loaded, loaded.Metadata.Dependencies)
	if missingErr == nil {
		return nil
	}

	if info, err := os.Stat(chartPath); err == nil && !info.IsDir() {
		packagedErr := fmt.Errorf("packaged charts must include their dependencies: %w", missingErr)
		h.logActionState(zlog.Error(), packagedErr, actionName, namespace, reqChart, reqName,
			failed, "checking packaged chart dependencies")

		return packagedErr
	}

	if err := h.refreshChartDependencyIndexes(loaded.Metadata.Dependencies, settings, deadline); err != nil {
		h.logActionState(zlog.Error(), err, actionName, namespace, reqChart, reqName,
			failed, "refreshing dependency repositories")

		return err
	}

	if _, err := remainingChartPreparationTimeout(deadline); err != nil {
		h.logActionState(zlog.Error(), err, actionName, namespace, reqChart, reqName,
			failed, "waiting for chart preparation deadline")

		return err
	}

	manager := &downloader.Manager{
		// Helm writes progress to Out and panics if it is nil.
		Out:        io.Discard,
		ChartPath:  chartPath,
		Keyring:    chartPathOptions.Keyring,
		SkipUpdate: true,
		Getters: deadlineChartGetters(
			getter.All(settings, getter.WithTimeout(defaultChartDownloadTimeout)),
			deadline,
		),
		RepositoryConfig: settings.RepositoryConfig,
		RepositoryCache:  settings.RepositoryCache,
	}

	if err := manager.Update(); err != nil {
		h.logActionState(zlog.Error(), err, actionName, namespace, reqChart, reqName,
			failed, "updating dependencies")

		return err
	}

	return nil
}

// remainingChartPreparationTimeout returns the positive duration left in the
// single end-to-end chart preparation deadline.
func remainingChartPreparationTimeout(deadline time.Time) (time.Duration, error) {
	remaining := time.Until(deadline)
	if remaining <= 0 {
		return 0, context.DeadlineExceeded
	}

	return remaining, nil
}

// deadlineChartGetters wraps Helm providers so every request observes the
// remaining total preparation deadline rather than restarting a timeout.
func deadlineChartGetters(providers getter.Providers, deadline time.Time) getter.Providers {
	bounded := make(getter.Providers, len(providers))
	for index, provider := range providers {
		bounded[index] = provider
		original := provider.New
		bounded[index].New = func(options ...getter.Option) (getter.Getter, error) {
			delegate, err := original(options...)
			if err != nil {
				return nil, err
			}

			return &deadlineChartGetter{
				delegate: delegate,
				deadline: deadline,
			}, nil
		}
	}

	return bounded
}

// deadlineChartGetter applies the remaining preparation time to one Getter.
type deadlineChartGetter struct {
	delegate getter.Getter
	deadline time.Time
}

// Get rejects expired preparation and bounds a delegate request by the
// remaining deadline.
func (g *deadlineChartGetter) Get(href string, options ...getter.Option) (*bytes.Buffer, error) {
	remaining, err := remainingChartPreparationTimeout(g.deadline)
	if err != nil {
		return nil, err
	}

	options = append(options, getter.WithTimeout(remaining))

	return g.delegate.Get(href, options...)
}

// locateChartWithTimeout preserves Helm's repository and verification behavior
// while bounding every HTTP chart and provenance request. Local chart paths use
// Helm directly because they perform no network download.
func locateChartWithTimeout(
	options action.ChartPathOptions,
	name string,
	settings *cli.EnvSettings,
	timeout time.Duration,
) (string, error) {
	name = strings.TrimSpace(name)
	if _, err := os.Stat(name); err == nil ||
		filepath.IsAbs(name) ||
		strings.HasPrefix(name, ".") {
		return options.LocateChart(name, settings)
	}

	deadline := time.Now().Add(timeout)
	providers := deadlineChartGetters(getter.All(settings), deadline)
	download := newChartDownloader(options, settings, providers, timeout)

	if options.Verify {
		download.Verify = downloader.VerifyAlways
	}

	name, err := resolveChartDownloadReference(options, name, providers, &download)
	if err != nil {
		return "", err
	}

	if err := os.MkdirAll(settings.RepositoryCache, privateRepositoryFolderMode); err != nil {
		return "", err
	}

	filename, _, err := download.DownloadTo(
		name,
		strings.TrimSpace(options.Version),
		settings.RepositoryCache,
	)
	if err != nil {
		return "", err
	}

	return filepath.Abs(filename)
}

// newChartDownloader mirrors Helm's chart download options with one bounded
// total timeout and the selected authentication/TLS compatibility settings.
func newChartDownloader(
	options action.ChartPathOptions,
	settings *cli.EnvSettings,
	providers getter.Providers,
	timeout time.Duration,
) downloader.ChartDownloader {
	return downloader.ChartDownloader{
		Out:     os.Stdout,
		Keyring: options.Keyring,
		Getters: providers,
		Options: []getter.Option{
			getter.WithTimeout(timeout),
			getter.WithPassCredentialsAll(options.PassCredentialsAll),
			getter.WithTLSClientConfig(options.CertFile, options.KeyFile, options.CaFile),
			getter.WithInsecureSkipVerifyTLS(options.InsecureSkipTLSverify),
			getter.WithPlainHTTP(options.PlainHTTP),
			getter.WithBasicAuth(options.Username, options.Password),
		},
		RepositoryConfig: settings.RepositoryConfig,
		RepositoryCache:  settings.RepositoryCache,
	}
}

// resolveChartDownloadReference preserves Helm URL resolution while stripping
// credentials when the resulting chart target is outside the repository origin.
func resolveChartDownloadReference(
	options action.ChartPathOptions,
	name string,
	providers getter.Providers,
	download *downloader.ChartDownloader,
) (string, error) {
	if options.RepoURL == "" {
		download.Options = append(
			download.Options,
			getter.WithBasicAuth(options.Username, options.Password),
		)

		return name, nil
	}

	chartURL, err := repo.FindChartInAuthAndTLSAndPassRepoURL(
		options.RepoURL,
		options.Username,
		options.Password,
		name,
		strings.TrimSpace(options.Version),
		options.CertFile,
		options.KeyFile,
		options.CaFile,
		options.InsecureSkipTLSverify,
		options.PassCredentialsAll,
		providers,
	)
	if err != nil {
		return "", err
	}

	passCredentials, err := chartDownloadCredentialsAreAllowed(options, chartURL)
	if err != nil {
		return "", err
	}

	if !passCredentials {
		download.Options = append(download.Options, getter.WithBasicAuth("", ""))

		return chartURL, nil
	}

	download.Options = append(
		download.Options,
		getter.WithBasicAuth(options.Username, options.Password),
	)

	return chartURL, nil
}

// chartDownloadCredentialsAreAllowed applies Helm's same-origin credential
// forwarding rule unless the caller explicitly enabled pass-credentials-all.
func chartDownloadCredentialsAreAllowed(
	options action.ChartPathOptions,
	chartURL string,
) (bool, error) {
	repositoryURL, err := url.Parse(options.RepoURL)
	if err != nil {
		return false, err
	}

	chartTarget, err := url.Parse(chartURL)
	if err != nil {
		return false, err
	}

	return options.PassCredentialsAll ||
		(repositoryURL.Scheme == chartTarget.Scheme && repositoryURL.Host == chartTarget.Host), nil
}

// verifyUserTimeout bounds the whoami request, so an unreachable API server
// fails the install instead of blocking it.
var verifyUserTimeout = 10 * time.Second

var errUnauthorizedUser = auth.ErrUnauthorizedUser

// VerifyUserWithClient performs a SelfSubjectReview whoami check using cs and
// returns the authenticated username, rejecting empty and system:anonymous users.
func VerifyUserWithClient(ctx context.Context, cs kubernetes.Interface) (string, error) {
	reviewCtx, cancel := context.WithTimeout(ctx, verifyUserTimeout)
	defer cancel()

	return auth.VerifyUserWithClient(reviewCtx, cs)
}

// VerifyUser performs a Kubernetes whoami check before a chart fetch. It returns
// false for invalid, anonymous, denied, or unavailable identity results; callers
// must not treat a false result as authorization for any release operation.
func VerifyUser(actionConfig *action.Configuration, req InstallRequest) bool {
	restConfig, err := actionConfig.RESTClientGetter.ToRESTConfig()
	if err != nil {
		logger.Log(logger.LevelError,
			map[string]string{logFieldChart: req.Chart, logFieldReleaseName: req.Name},
			err, "getting REST config to verify user")

		return false
	}

	cs, err := auth.NewHelmVerificationClient(restConfig)
	if err != nil {
		logger.Log(logger.LevelError,
			map[string]string{logFieldChart: req.Chart, logFieldReleaseName: req.Name},
			err, "creating client to verify user")

		return false
	}

	reviewCtx, cancel := context.WithTimeout(context.Background(), verifyUserTimeout)
	defer cancel()

	if _, err := auth.VerifyUserWithClient(reviewCtx, cs); err != nil {
		if errors.Is(err, errUnauthorizedUser) {
			logger.Log(logger.LevelError, map[string]string{logFieldChart: req.Chart, logFieldReleaseName: req.Name},
				errors.New("insufficient privileges"), "user is not authorized to perform this operation")
		} else {
			logger.Log(logger.LevelError,
				map[string]string{logFieldChart: req.Chart, logFieldReleaseName: req.Name},
				err, "checking user identity")
		}

		return false
	}

	return true
}

// installRelease runs one accepted install in the background, bounded by the
// release operation timeout (see newReleaseOperationContext).
//
//nolint:funlen // Keeps the install steps and their status updates together.
func (h *Handler) installRelease(
	ctx context.Context,
	req InstallRequest,
	actionConfig *action.Configuration,
) {
	installClient := action.NewInstall(actionConfig)
	installClient.ReleaseName = req.Name
	installClient.Namespace = req.Namespace
	installClient.Description = req.Description
	installClient.CreateNamespace = req.CreateNamespace
	installClient.Version = req.Version

	if err := releaseOperationEnded(ctx); err != nil {
		h.logActionState(zlog.Error(), err, "install", req.Namespace, req.Chart, req.Name, failed,
			"install not started")

		return
	}

	if !VerifyUser(actionConfig, req) {
		h.logActionState(
			zlog.Error(),
			errors.New("insufficient privileges"),
			"install",
			req.Namespace,
			req.Chart,
			req.Name,
			failed,
			"user authorization failed",
		)

		return
	}

	chart, err := h.getChartForNamespace("install", req.Namespace, req.Chart, req.Name,
		installClient.ChartPathOptions, req.DependencyUpdate, h.EnvSettings)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldChart: req.Chart, logFieldReleaseName: req.Name},
			err, "getting chart")

		return
	}

	decodedBytes, err := base64.StdEncoding.DecodeString(req.Values)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldChart: req.Chart, logFieldReleaseName: req.Name},
			err, "decoding values")
		h.setReleaseStatusSilentForNamespace("install", req.Namespace, req.Name, failed, err)

		return
	}

	values := make(map[string]interface{})
	if err = yaml.Unmarshal(decodedBytes, &values); err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldChart: req.Chart, logFieldReleaseName: req.Name},
			err, "unmarshalling values")
		h.setReleaseStatusSilentForNamespace("install", req.Namespace, req.Name, failed, err)

		return
	}

	// Preparation may have used up the operation's time, so check again and
	// give Helm only what is left.
	if err := releaseOperationEnded(ctx); err != nil {
		h.logActionState(zlog.Error(), err, "install", req.Namespace, req.Chart, req.Name, failed,
			"install not started")

		return
	}

	installClient.Timeout = releaseOperationTimeoutFor(ctx)

	if _, err = installClient.Run(chart, values); err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldChart: req.Chart, logFieldReleaseName: req.Name},
			err, "installing chart")
		h.setReleaseStatusSilentForNamespace("install", req.Namespace, req.Name, failed, err)

		return
	}

	h.setReleaseStatusSilentForNamespace("install", req.Namespace, req.Name, success, nil)
}

type UpgradeReleaseRequest struct {
	CommonInstallUpdateRequest
}

func (req *UpgradeReleaseRequest) Validate() error {
	validate := validator.New()
	return validate.Struct(req)
}

func (h *Handler) UpgradeRelease(clientConfig clientcmd.ClientConfig, w http.ResponseWriter, r *http.Request) {
	// Parse request and validate
	var req UpgradeReleaseRequest

	err := json.NewDecoder(r.Body).Decode(&req)
	if err != nil {
		handleError(w, req.Name, err, "parsing request for upgrade release", http.StatusBadRequest)
		return
	}

	err = req.Validate()
	if err != nil {
		handleError(w, req.Name, err, "validating request for upgrade release", http.StatusBadRequest)
		return
	}

	if status, err := h.checkChartRef(req.Chart); err != nil {
		handleError(w, req.Name, err, "validating chart for upgrade release", status)
		return
	}

	actionConfig, err := NewActionConfig(clientConfig, req.Namespace)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldRequest: "upgrade_release"},
			err, "creating action config")
		http.Error(w, err.Error(), http.StatusInternalServerError)

		return
	}

	// check if release exists
	err = releaseExists(actionConfig, req.Name)
	if err != nil {
		status, message := releaseLookupError(err)
		handleError(w, req.Name, err, message, status)

		return
	}

	err = h.setReleaseStatusForNamespace("upgrade", req.Namespace, req.Name, processing, nil)
	if err != nil {
		handleError(w, req.Name, err, "setting status", http.StatusInternalServerError)
		return
	}

	h.startReleaseOperation(func(ctx context.Context) {
		h.upgradeRelease(ctx, req, actionConfig, clientConfig)
	})

	h.returnResponse(w, req.Name, http.StatusAccepted, "upgrade request accepted")
}

// logActionState records one owner/namespace-scoped action transition and logs
// chart/action metadata alongside the supplied terminal error.
func (h *Handler) logActionState(zlog *zerolog.Event,
	err error,
	action string,
	namespace string,
	chart string,
	releaseName string,
	status string,
	message string,
) {
	if err != nil {
		zlog = zlog.Err(err)
	}

	zlog.Str("chart", chart).
		Str("action", action).
		Str("releaseName", releaseName).
		Str("status", status).
		Msg(message)

	h.setReleaseStatusSilentForNamespace(action, namespace, releaseName, status, err)
}

// decodeReleaseValues decodes the API's base64 YAML values payload.
func decodeReleaseValues(encoded string) (map[string]interface{}, error) {
	decoded, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return nil, err
	}

	values := make(map[string]interface{})
	if err := yaml.Unmarshal(decoded, &values); err != nil {
		return nil, err
	}

	return values, nil
}

// upgradeRelease runs one accepted upgrade in the background, bounded by the
// release operation timeout (see newReleaseOperationContext).
//
//nolint:funlen // Keeps the upgrade steps and their status updates together.
func (h *Handler) upgradeRelease(
	ctx context.Context,
	req UpgradeReleaseRequest,
	actionConfig *action.Configuration,
	clientConfig clientcmd.ClientConfig,
) {
	// find chart
	upgradeClient := action.NewUpgrade(actionConfig)
	upgradeClient.Namespace = req.Namespace
	upgradeClient.Description = req.Description
	upgradeClient.Version = req.Version

	if err := releaseOperationEnded(ctx); err != nil {
		h.logActionState(zlog.Error(), err, "upgrade", req.Namespace, req.Chart, req.Name, failed,
			"upgrade not started")

		return
	}

	if !VerifyUser(actionConfig, InstallRequest{CommonInstallUpdateRequest: req.CommonInstallUpdateRequest}) {
		h.logActionState(
			zlog.Error(),
			errors.New("insufficient privileges"),
			"upgrade",
			req.Namespace,
			req.Chart,
			req.Name,
			failed,
			"user authorization failed",
		)

		return
	}

	if err := releaseOperationEnded(ctx); err != nil {
		h.logActionState(zlog.Error(), err, "upgrade", req.Namespace, req.Chart, req.Name, failed,
			"upgrade not started")

		return
	}

	if err := validateUpgradeReleaseTargets(actionConfig, clientConfig, req); err != nil {
		h.logActionState(
			zlog.Error(),
			err,
			"upgrade",
			req.Namespace,
			req.Chart,
			req.Name,
			failed,
			"validating existing release targets failed",
		)

		return
	}

	chart, err := h.getChartForNamespace(
		"upgrade", req.Namespace, req.Chart, req.Name,
		upgradeClient.ChartPathOptions, true, h.EnvSettings,
	)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldChart: req.Chart, logFieldReleaseName: req.Name},
			err, "getting chart")

		return
	}

	values, err := decodeReleaseValues(req.Values)
	if err != nil {
		h.logActionState(
			zlog.Error(),
			err,
			"upgrade",
			req.Namespace,
			req.Chart,
			req.Name,
			failed,
			"values un-marshalling failed",
		)

		return
	}

	// Preparation may have used up the operation's time, so check again and
	// give Helm only what is left.
	if err := releaseOperationEnded(ctx); err != nil {
		h.logActionState(zlog.Error(), err, "upgrade", req.Namespace, req.Chart, req.Name, failed,
			"upgrade not started")

		return
	}

	upgradeClient.Timeout = releaseOperationTimeoutFor(ctx)

	_, err = upgradeClient.Run(req.Name, chart, values)
	if err != nil {
		h.logActionState(zlog.Error(), err, "upgrade", req.Namespace, req.Chart, req.Name, failed, "chart upgrade failed")

		return
	}

	h.logActionState(zlog.Info(), nil, "upgrade", req.Namespace, req.Chart, req.Name, success,
		"chart upgradeable is successful")
}

// ActionStatusRequest identifies one release action. Namespace may be omitted
// for legacy polling; it then resolves to the most recently updated matching
// namespace within the caller's owner scope.
type ActionStatusRequest struct {
	Name      string `json:"name" validate:"required"`
	Action    string `json:"action" validate:"required"`
	Namespace string `json:"namespace"`
}

// Validate rejects malformed action names and missing ownership dimensions.
func (a *ActionStatusRequest) Validate() error {
	validate := validator.New()

	err := validate.Struct(a)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{"action": a.Action, logFieldReleaseName: a.Name},
			err, "validating request for status")

		return err
	}

	if a.Action != "install" && a.Action != "upgrade" && a.Action != "uninstall" && a.Action != "rollback" {
		return errors.New("invalid action")
	}

	return nil
}

// actionStatusNamespaceForRequest returns the requested namespace or, when it
// is omitted, the most recently updated live namespace in this handler's
// compatibility alias. It errors when no live candidate exists or the alias has
// overflowed.
func (h *Handler) actionStatusNamespaceForRequest(
	request ActionStatusRequest,
) (string, error) {
	if request.Namespace != "" {
		return request.Namespace, nil
	}

	return h.actionStatusNamespace(request.Action, request.Name)
}

// GetActionStatus reports the status of one release action, reading only status
// owned by this handler's verified user/authority scope. A request without a
// namespace reports the most recently updated matching namespace in that scope
// and answers 400 when none is live or the alias has overflowed; status is never
// resolved from another owner.
func (h *Handler) GetActionStatus(clientConfig clientcmd.ClientConfig, w http.ResponseWriter, r *http.Request) {
	var request ActionStatusRequest

	err := schema.NewDecoder().Decode(&request, r.URL.Query())
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "parsing request for status")
		http.Error(w, err.Error(), http.StatusBadRequest)

		return
	}

	err = request.Validate()
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "validating request for status")
		http.Error(w, err.Error(), http.StatusBadRequest)

		return
	}

	namespace, err := h.actionStatusNamespaceForRequest(request)
	if err != nil {
		http.Error(w, "namespace is required for this action status", http.StatusBadRequest)
		return
	}

	stat, err := h.getReleaseStatusForNamespace(request.Action, namespace, request.Name)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "getting status")
		http.Error(w, err.Error(), http.StatusInternalServerError)

		return
	}

	response := map[string]string{
		"status": stat.Status,
	}

	if stat.Status == success {
		response["message"] = "action completed successfully"
	}

	if stat.Status == failed {
		errMsg := "unknown error"
		if stat.Err != nil {
			errMsg = *stat.Err
		}

		response["message"] = "action failed with error: " + errMsg
	}

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusAccepted)

	err = json.NewEncoder(w).Encode(response)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "encoding response")
		http.Error(w, err.Error(), http.StatusInternalServerError)

		return
	}
}
