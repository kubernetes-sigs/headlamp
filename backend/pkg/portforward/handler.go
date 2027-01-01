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

package portforward

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	"golang.org/x/net/http2"
	authv1 "k8s.io/api/authorization/v1"
	corev1 "k8s.io/api/core/v1"
	discoveryv1 "k8s.io/api/discovery/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	v1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/httpstream" //nolint:staticcheck // SA1019: client-go/tools/portforward still uses this; migrate when upstream does.
	utilnet "k8s.io/apimachinery/pkg/util/net"
	"k8s.io/apimachinery/pkg/util/validation"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd/api"
	"k8s.io/client-go/tools/portforward"
	"k8s.io/client-go/transport/spdy"
	streamhttp "k8s.io/streaming/pkg/httpstream"
)

const (
	RUNNING      = "Running"
	STOPPED      = "Stopped"
	RECONNECTING = "Reconnecting"
)

const (
	PodAvailabilityCheckTimer   = 5 // seconds
	PortForwardReadinessTimeout = 30 * time.Second
	maxPortForwardBodyBytes     = 64 << 10
	maxPortForwardIDLength      = 128
	// podLookupTimeout bounds the best-effort pod existence check so a stalled
	// lookup only briefly delays the port-forward attempt.
	podLookupTimeout = 5 * time.Second
)

var portForwardBodyReadTimeout = 5 * time.Second

var inFlightPortForwards sync.Map

type portForwardRequest struct {
	ID               string `json:"id"`
	Namespace        string `json:"namespace"`
	Pod              string `json:"pod"`
	Service          string `json:"service"`
	ServiceNamespace string `json:"serviceNamespace"`
	TargetPort       string `json:"targetPort"`
	Port             string `json:"port"`
}

func validatePortForwardID(id string) error {
	if id == "" || len(id) > maxPortForwardIDLength {
		return fmt.Errorf(
			"invalid portforward id: must be 1-%d characters matching [A-Za-z0-9._-]",
			maxPortForwardIDLength,
		)
	}

	for i := 0; i < len(id); i++ {
		c := id[i]
		isLower := c >= 'a' && c <= 'z'
		isUpper := c >= 'A' && c <= 'Z'
		isDigit := c >= '0' && c <= '9'
		isPunct := c == '.' || c == '_' || c == '-'

		if !isLower && !isUpper && !isDigit && !isPunct {
			return fmt.Errorf(
				"invalid portforward id: must be 1-%d characters matching [A-Za-z0-9._-]",
				maxPortForwardIDLength,
			)
		}
	}

	return nil
}

func validatePortNumber(field, raw string) error {
	port, err := strconv.Atoi(raw)
	if err != nil || port < 1 || port > 65535 || strconv.Itoa(port) != raw {
		return fmt.Errorf("%s must be a valid port number between 1 and 65535", field)
	}

	return nil
}

func decodePortForwardJSON(w http.ResponseWriter, r *http.Request, dst any) error {
	rc := http.NewResponseController(w)
	if err := rc.SetReadDeadline(time.Now().Add(portForwardBodyReadTimeout)); err == nil {
		defer func() { _ = rc.SetReadDeadline(time.Time{}) }()
	}

	r.Body = http.MaxBytesReader(w, r.Body, maxPortForwardBodyBytes)
	dec := json.NewDecoder(r.Body)

	if err := dec.Decode(dst); err != nil {
		return err
	}

	if err := dec.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		if err != nil {
			return err
		}

		return errors.New("request body must contain a single JSON object")
	}

	return nil
}

func (p *portForwardRequest) Validate() error {
	if p.Namespace == "" {
		return fmt.Errorf("namespace is required")
	}

	if errs := validation.IsDNS1123Label(p.Namespace); len(errs) > 0 {
		return fmt.Errorf("invalid namespace: %s", strings.Join(errs, "; "))
	}

	if p.Pod == "" {
		return fmt.Errorf("pod name is required")
	}

	if errs := validation.IsDNS1123Subdomain(p.Pod); len(errs) > 0 {
		return fmt.Errorf("invalid pod name: %s", strings.Join(errs, "; "))
	}

	if p.TargetPort == "" {
		return fmt.Errorf("targetPort is required")
	}

	if err := validatePortNumber("targetPort", p.TargetPort); err != nil {
		return err
	}

	if p.Port != "" {
		if err := validatePortNumber("port", p.Port); err != nil {
			return err
		}
	}

	if p.Service != "" {
		if errs := validation.IsDNS1123Label(p.Service); len(errs) > 0 {
			return fmt.Errorf("invalid service name: %s", strings.Join(errs, "; "))
		}

		if p.ServiceNamespace == "" {
			return fmt.Errorf("serviceNamespace is required when service is set")
		}
	}

	if p.ServiceNamespace != "" {
		if errs := validation.IsDNS1123Label(p.ServiceNamespace); len(errs) > 0 {
			return fmt.Errorf("invalid serviceNamespace: %s", strings.Join(errs, "; "))
		}
	}

	if p.ID != "" {
		if err := validatePortForwardID(p.ID); err != nil {
			return err
		}
	}

	return nil
}

type portForward struct {
	mu               *sync.Mutex
	ID               string `json:"id"`
	closeChan        chan struct{}
	Pod              string       `json:"pod"`
	Service          string       `json:"service"`
	ServiceNamespace string       `json:"serviceNamespace"`
	Namespace        string       `json:"namespace"`
	Cluster          string       `json:"cluster"`
	cacheKey         string       `json:"-"`
	Port             string       `json:"port"`
	TargetPort       string       `json:"targetPort"`
	Status           string       `json:"status"`
	Error            string       `json:"error"`
	rConf            *rest.Config `json:"-"` // needed for reconnect on pod restart
}

// setStatusAndSnapshot updates the Status and Error fields and returns a
// snapshot of the struct. When mu is initialized (production path), both
// the update and the snapshot are performed within a single critical section.
// When mu is nil (e.g. test-only structs not accessed concurrently), the
// update proceeds without locking.
func (pf *portForward) setStatusAndSnapshot(status, errMsg string) portForward {
	if pf.mu != nil {
		pf.mu.Lock()
		defer pf.mu.Unlock()
	}

	pf.Status = status
	pf.Error = errMsg

	return *pf
}

func getFreePort() (int, error) {
	addr, err := net.ResolveTCPAddr("tcp", "localhost:0")
	if err != nil {
		return 0, err
	}

	l, err := net.ListenTCP("tcp", addr)
	if err != nil {
		return 0, err
	}

	defer func() { _ = l.Close() }()

	return l.Addr().(*net.TCPAddr).Port, nil
}

// StartPortForward handles the port forward request.
func StartPortForward(kubeConfigStore kubeconfig.ContextStore, cache cache.Cache[interface{}],
	unsafeUseServiceAccountToken bool,
	contextKey string,
	w http.ResponseWriter, r *http.Request,
) {
	r = r.Clone(r.Context())
	r.Method = http.MethodPost
	RequestHandler(kubeConfigStore, cache, unsafeUseServiceAccountToken, false, contextKey, w, r)
}

//nolint:funlen // Validates and starts a forward using the authenticated owner's cache scope.
func startPortForwardForOwner(kContext *kubeconfig.Context, cache cache.Cache[interface{}],
	unsafeUseServiceAccountToken bool, contextKey, cacheKey string,
	w http.ResponseWriter, r *http.Request,
) {
	var p portForwardRequest

	if err := decodePortForwardJSON(w, r, &p); err != nil {
		logger.Log(logger.LevelError, nil, err, "decoding portforward payload")
		http.Error(w, "failed to marshal port forward payload "+err.Error(), http.StatusBadRequest)

		return
	}

	if p.ID == "" {
		p.ID = uuid.New().String()
	}

	if err := p.Validate(); err != nil {
		logger.Log(logger.LevelError, nil, err, "validating portforward payload")
		http.Error(w, err.Error(), http.StatusBadRequest)

		return
	}

	requestClusterName := mux.Vars(r)["clusterName"]

	// Ensure we don't orphan an existing port-forward by overwriting its cache entry.
	// This check happens before any resource allocation or blocking code so duplicates short-circuit
	// deterministically and avoid unnecessary listener churn.
	if existingPF, err := getPortForwardByID(cache, cacheKey, p.ID); err == nil &&
		(existingPF.Status == RUNNING || existingPF.Status == RECONNECTING) {
		//nolint:goconst // Repeated log message keys are clearer inline than as package constants
		logger.Log(logger.LevelError, map[string]string{"cluster": contextKey, "id": p.ID},
			nil, "portforward ID already exists")
		http.Error(w, "portforward with this ID is already active", http.StatusConflict)

		return
	}

	// Reject duplicates before any resource-consuming work (port alloc, kubeconfig lookup).
	inFlightKey := strings.Join([]string{cacheKey, p.ID}, "\x00")
	if _, loaded := inFlightPortForwards.LoadOrStore(inFlightKey, struct{}{}); loaded {
		logger.Log(logger.LevelError, map[string]string{"cluster": contextKey, "id": p.ID},
			nil, "portforward ID is already starting")
		http.Error(w, "portforward with this ID is already starting", http.StatusConflict)

		return
	}

	defer inFlightPortForwards.Delete(inFlightKey)

	if p.Port == "" {
		freePort, err := getFreePort()
		if err != nil || freePort == 0 {
			logger.Log(logger.LevelError, nil, err, "getting free port")
			http.Error(w, "can't find any available port "+err.Error(), http.StatusInternalServerError)

			return
		}

		p.Port = strconv.Itoa(freePort)
	}

	token := ""

	if !unsafeUseServiceAccountToken || !kContext.UsesInClusterServiceAccountToken() {
		var err error

		token, err = requestToken(r)
		if err != nil {
			logger.Log(logger.LevelWarn, nil, err, "reading portforward credentials")
			http.Error(w, "invalid credentials", http.StatusUnauthorized)

			return
		}
	}

	if token != "" {
		kContext = kContext.Copy()
		kContext.AuthInfo = &api.AuthInfo{Token: token}
	}

	err := startPortForward(kContext, cache, p, token, cacheKey, requestClusterName)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "starting portforward")

		http.Error(w, err.Error(), statusCodeFromError(err))

		return
	}

	w.Header().Set("Content-Type", "application/json")

	if err = json.NewEncoder(w).Encode(p); err != nil {
		logger.Log(logger.LevelError, nil, err, "writing json payload to response write")
		http.Error(w, "failed to write json payload to response write "+err.Error(), http.StatusInternalServerError)

		return
	}
}

// statusError is an error that carries the HTTP status code that should be
// reported to the client when it is returned from a request handler.
type statusError struct {
	code int
	err  error
}

func (e *statusError) Error() string { return e.err.Error() }

func (e *statusError) Unwrap() error { return e.err }

// statusCodeFromError returns the HTTP status code carried by err (or by any
// error it wraps), defaulting to 500 Internal Server Error.
func statusCodeFromError(err error) int {
	var se *statusError
	if errors.As(err, &se) {
		return se.code
	}

	return http.StatusInternalServerError
}

// checkPortForwardPermission checks if the current user has permission to create pods/portforward.
// It uses SelfSubjectAccessReview to verify RBAC permissions for the specified namespace and pod.
// Returns an error if permission is denied or if the permission check fails.
func checkPortForwardPermission(clientset *kubernetes.Clientset, namespace, podName string) error {
	ctx := context.Background()

	// Create a SelfSubjectAccessReview to check permissions
	ssar := &authv1.SelfSubjectAccessReview{
		Spec: authv1.SelfSubjectAccessReviewSpec{
			ResourceAttributes: &authv1.ResourceAttributes{
				Namespace:   namespace,
				Verb:        "create",
				Group:       "", // core API group
				Resource:    "pods",
				Subresource: "portforward",
				Name:        podName,
			},
		},
	}

	result, err := clientset.AuthorizationV1().SelfSubjectAccessReviews().Create(ctx, ssar, v1.CreateOptions{})
	if err != nil {
		return fmt.Errorf("failed to check permissions: %w", err)
	}

	if !result.Status.Allowed {
		if !result.Status.Denied && result.Status.EvaluationError != "" {
			return fmt.Errorf("permission evaluation failed: %s", result.Status.EvaluationError)
		}

		reason := "insufficient permissions"
		if result.Status.Reason != "" {
			reason = result.Status.Reason
		}

		return &statusError{code: http.StatusForbidden, err: fmt.Errorf("access denied: %s", reason)}
	}

	return nil
}

// checkPodExists returns a 404 statusError if the pod does not exist. Any
// other failure (for example the user not being allowed to "get" pods, which
// is independent from being allowed to port-forward to them) is ignored so
// that the port-forward attempt itself decides the outcome.
func checkPodExists(clientset *kubernetes.Clientset, namespace, podName string) error {
	ctx, cancel := context.WithTimeout(context.Background(), podLookupTimeout)
	defer cancel()

	_, err := clientset.CoreV1().Pods(namespace).Get(ctx, podName, v1.GetOptions{})
	// client-go also maps unstructured proxy 404s to NotFound.
	if apierrors.IsNotFound(err) && !apierrors.IsUnexpectedServerError(err) {
		return &statusError{code: http.StatusNotFound, err: fmt.Errorf("pod %s/%s not found", namespace, podName)}
	}

	return nil
}

// getKubeClientAndConfig prepares Kubernetes clientset and REST config.
// It takes a kubeconfig context and an optional bearer token.
// It returns the configured clientset, REST config, or an error if setup fails.
func getKubeClientAndConfig(kContext *kubeconfig.Context, token string) (*kubernetes.Clientset, *rest.Config, error) {
	clientset, err := kContext.ClientSetWithToken(token)
	if err != nil {
		return nil, nil, fmt.Errorf("failed to create clientset: %w", err)
	}

	rConf, err := kContext.RESTConfig()
	if err != nil {
		return nil, nil, fmt.Errorf("failed to get REST config: %w", err)
	}

	if token != "" {
		rConf.BearerToken = token
	}

	return clientset, rConf, nil
}

// buildPortForwardDialer returns a dialer that performs the port-forward
// upgrade. Direct API endpoints use SPDY, while path-routed proxies try
// WebSocket first because proxies such as Warpgate can drop SPDY headers.
func buildPortForwardDialer(
	rConf *rest.Config, fullURL *url.URL,
	upgrader spdy.Upgrader, roundTripper http.RoundTripper,
) httpstream.Dialer {
	spdyDialer := spdy.NewDialer(upgrader, &http.Client{Transport: roundTripper}, http.MethodPost, fullURL)
	if strings.HasPrefix(fullURL.Path, "/api/") {
		return spdyDialer
	}

	tunnelingDialer, err := portforward.NewSPDYOverWebsocketDialer(fullURL, rConf)
	if rConf.Dial != nil {
		tunnelingDialer, err = newValidatedSPDYOverWebsocketDialer(fullURL, rConf)
	}

	if err != nil {
		// WebSocket dialer not available (e.g. config conversion failed);
		// keep SPDY-only behavior.
		return spdyDialer
	}

	return podNotFoundFallbackDialer{primary: tunnelingDialer, secondary: spdyDialer}
}

// podNotFoundFallbackDialer preserves a pod's 404 if the proxy rejects the
// WebSocket upgrade and the subsequent SPDY attempt also fails.
type podNotFoundFallbackDialer struct {
	primary, secondary httpstream.Dialer
}

func (d podNotFoundFallbackDialer) Dial(protocols ...string) (httpstream.Connection, string, error) {
	conn, version, primaryErr := d.primary.Dial(protocols...)
	if primaryErr == nil || !shouldFallbackToSPDY(primaryErr) {
		return conn, version, primaryErr
	}

	conn, version, err := d.secondary.Dial(protocols...)
	if err != nil && isPodNotFoundUpgrade(primaryErr) {
		return nil, "", primaryErr
	}

	return conn, version, err
}

func shouldFallbackToSPDY(err error) bool {
	return httpstream.IsUpgradeFailure(err) ||
		streamhttp.IsUpgradeFailure(err) ||
		httpstream.IsHTTPSProxyError(err)
}

func isPodNotFoundUpgrade(err error) bool {
	var (
		upgradeErr          *httpstream.UpgradeFailureError
		streamingUpgradeErr *streamhttp.UpgradeFailureError
	)

	switch {
	case errors.As(err, &upgradeErr):
		err = upgradeErr.Cause
	case errors.As(err, &streamingUpgradeErr):
		err = streamingUpgradeErr.Cause
	}

	// A proxy can return JSON with code 404 but no Kubernetes reason.
	return apierrors.ReasonForError(err) == v1.StatusReasonNotFound
}

// podUpgradeError preserves a Kubernetes NotFound across SPDY and WebSocket upgrades.
func podUpgradeError(resp *http.Response) error {
	if resp == nil || resp.StatusCode != http.StatusNotFound {
		return nil
	}

	var status v1.Status

	err := json.NewDecoder(io.LimitReader(resp.Body, maxPortForwardBodyBytes)).Decode(&status)
	if err != nil || status.Kind != "Status" || status.Reason != v1.StatusReasonNotFound {
		return errors.New("port-forward upgrade returned an unexpected 404 response")
	}

	return &apierrors.StatusError{ErrStatus: status}
}

// podNotFoundUpgrader keeps the status of a failed SPDY upgrade before
// client-go's port forwarder converts the dial error to a string.
type podNotFoundUpgrader struct {
	spdy.Upgrader
}

func (u podNotFoundUpgrader) NewConnection(resp *http.Response) (httpstream.Connection, error) {
	if err := podUpgradeError(resp); err != nil {
		return nil, err
	}

	return u.Upgrader.NewConnection(resp)
}

type statusCapturingDialer struct {
	httpstream.Dialer
	upgradeError chan error
}

func (d statusCapturingDialer) Dial(protocols ...string) (httpstream.Connection, string, error) {
	conn, protocol, err := d.Dialer.Dial(protocols...)
	if isPodNotFoundUpgrade(err) {
		d.upgradeError <- &statusError{code: http.StatusNotFound, err: err}
	}

	return conn, protocol, err
}

// buildPortForwardURL constructs the upstream port-forward URL for a pod,
// preserving any path prefix carried by the kubeconfig server URL (for
// clusters fronted by a path-routing reverse proxy such as Warpgate).
//
// `hostURL.ResolveReference(&url.URL{Path: …})` cannot be used here because
// `ResolveReference` replaces the host path when the reference path is
// absolute, dropping the prefix.
func buildPortForwardURL(host, namespace, podName, targetPort string) (*url.URL, error) {
	hostURL, err := url.Parse(host)
	if err != nil {
		return nil, fmt.Errorf("invalid REST config host: %w", err)
	}

	// url.Parse accepts scheme-less inputs like "example.com" or
	// "kubernetes.default.svc:443" without erroring, producing a relative URL
	// (the latter is parsed as scheme="kubernetes.default.svc", opaque="443").
	// Default to https:// when the host parsed without one, then reject what
	// still has no host.
	if hostURL.Host == "" {
		hostURL, err = url.Parse("https://" + host)
		if err != nil {
			return nil, fmt.Errorf("invalid REST config host: %w", err)
		}
	}

	if hostURL.Host == "" {
		return nil, fmt.Errorf("invalid REST config host %q: missing host", host)
	}

	prefix := strings.TrimSuffix(hostURL.Path, "/")
	hostURL.Path = fmt.Sprintf("%s/api/v1/namespaces/%s/pods/%s/portforward", prefix, namespace, podName)
	query := hostURL.Query()
	// The API server decodes PodPortForwardOptions.ports and forwards each value
	// to the kubelet's singular port query parameter.
	query.Set("ports", targetPort)
	hostURL.RawQuery = query.Encode()

	return hostURL, nil
}

// initPortForwarder sets up the SPDY dialer and creates a new port forwarder.
// It requires a REST config, namespace, pod name, and the port mapping string (e.g., "8080:80").
// It returns the port forwarder instance, stop/ready channels, an error buffer, or an error.
func initPortForwarder(rConf *rest.Config, namespace, podName, portMapping, targetPort string) (
	*portforward.PortForwarder, chan struct{}, chan struct{}, *bytes.Buffer, <-chan error, error,
) {
	roundTripper, upgrader, err := portForwardSPDYRoundTripperFor(rConf)
	if err != nil {
		return nil, nil, nil, nil, nil, fmt.Errorf("failed to create SPDY round tripper: %w", err)
	}

	fullURL, err := buildPortForwardURL(rConf.Host, namespace, podName, targetPort)
	if err != nil {
		return nil, nil, nil, nil, nil, err
	}

	// Path-routed proxies use WebSocket first; direct API endpoints use SPDY.
	upgradeError := make(chan error, 1)
	dialer := statusCapturingDialer{
		Dialer:       buildPortForwardDialer(rConf, fullURL, upgrader, roundTripper),
		upgradeError: upgradeError,
	}

	stopChan, readyChan := make(chan struct{}), make(chan struct{}, 1)
	out, errOut := new(bytes.Buffer), new(bytes.Buffer)

	forwarder, err := portforward.New(dialer, []string{portMapping}, stopChan, readyChan, out, errOut)
	if err != nil {
		return nil, nil, nil, nil, nil, fmt.Errorf("failed to create portforwarder: %w", err)
	}

	return forwarder, stopChan, readyChan, errOut, upgradeError, nil
}

// safeCloseChan attempts to close a channel and recovers from a panic
// if the channel is already closed or nil.
func safeCloseChan(ch chan struct{}) {
	defer func() {
		if r := recover(); r != nil {
			_ = r
		}
	}()

	if ch != nil {
		close(ch)
	}
}

// monitorPodAndManagePortForward runs in a goroutine and periodically checks if the
// target pod for a port-forward is still running. If the pod is not running
// (or if an unrecoverable error occurs during check), it signals the port-forward
// to stop by closing its stopChan and updates its status in the cache.
// For service-backed port-forwards, it attempts automatic reconnection to a new pod.
// It stops when the associated port-forward's closeChan is closed.
func monitorPodAndManagePortForward(
	clientset *kubernetes.Clientset,
	cache cache.Cache[interface{}],
	pfDetails *portForward,
) {
	ticker := time.NewTicker(PodAvailabilityCheckTimer * time.Second)
	defer ticker.Stop()

	logParams := map[string]string{"id": pfDetails.ID, "pod": pfDetails.Pod, "namespace": pfDetails.Namespace}

	for {
		select {
		case <-ticker.C:
			if handlePodCheck(clientset, cache, pfDetails, logParams) {
				return
			}
		case <-pfDetails.closeChan:
			// closeChan only fires for user-initiated stop/delete
			// (forwardPortsAsync does NOT close it).
			logger.Log(logger.LevelInfo, logParams, nil,
				"Pod monitor stopping: port forward closeChan was closed.")

			return
		}
	}
}

// handlePodCheck checks if the monitored pod is still alive and either
// triggers reconnection (service-backed) or marks the PF stopped (direct).
// Returns true when the caller (monitor loop) should exit.
func handlePodCheck(
	clientset *kubernetes.Clientset,
	cache cache.Cache[interface{}],
	pfDetails *portForward,
	logParams map[string]string,
) bool {
	err := checkIfPodIsRunning(clientset, pfDetails.Namespace, pfDetails.Pod)
	if err == nil {
		return false // pod is fine
	}

	if isTransientPodCheckError(err) {
		logger.Log(logger.LevelInfo, logParams, err, "transient pod status lookup failure, continuing")
		return false
	}

	// If this port-forward is backed by a Service, attempt auto-reconnect
	// to a replacement pod instead of immediately stopping.
	if pfDetails.Service != "" {
		logger.Log(logger.LevelInfo, logParams, err,
			"pod unavailable, attempting reconnect via service")

		pfSnapshot := pfDetails.setStatusAndSnapshot(RECONNECTING, "")
		portforwardstore(cache, pfSnapshot)

		// Close the old forwarder's stop channel so its goroutine
		// exits, then allocate a fresh one. attemptReconnect's
		// backoff select listens on closeChan for user-initiated
		// cancellation; without a new channel, the select would
		// fire immediately on the already-closed channel.
		safeCloseChan(pfDetails.closeChan)

		pfDetails.mu.Lock()
		pfDetails.closeChan = make(chan struct{})
		pfDetails.mu.Unlock()

		if attemptReconnect(clientset, cache, pfDetails) {
			return true // new monitor goroutine started by runAndMonitorPortForward
		}
		// All reconnect attempts failed — fall through to stop
	}

	errMsg := fmt.Sprintf("Pod %s/%s check failed: %v", pfDetails.Namespace, pfDetails.Pod, err)
	logger.Log(logger.LevelError, logParams, errors.New(errMsg), "stopping port-forward due to pod status")

	pfSnapshot := pfDetails.setStatusAndSnapshot(STOPPED, errMsg)
	portforwardstore(cache, pfSnapshot)
	safeCloseChan(pfDetails.closeChan)

	return true
}

// isTransientPodCheckError identifies lookup failures that provide no evidence
// that the target Pod has stopped. The monitor retries them on its next tick.
func isTransientPodCheckError(err error) bool {
	var status apierrors.APIStatus

	if errors.As(err, &status) {
		code := status.Status().Code

		return code == http.StatusTooManyRequests || code == http.StatusRequestTimeout ||
			(code >= http.StatusInternalServerError && code < 600) || apierrors.IsServerTimeout(err) || apierrors.IsTimeout(err)
	}

	// client-go wraps response-body read errors after the HTTP round trip.
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		return true
	}

	var streamErr http2.StreamError

	if errors.As(err, &streamErr) {
		// Retry interrupted streams without treating protocol or security failures
		// as transient.
		code := streamErr.Code

		return code == http2.ErrCodeNo || code == http2.ErrCodeInternal ||
			code == http2.ErrCodeRefusedStream || code == http2.ErrCodeCancel
	}

	return utilnet.IsConnectionRefused(err) || utilnet.IsConnectionReset(err) ||
		utilnet.IsTimeout(err) || utilnet.IsProbableEOF(err) || utilnet.IsHTTP2ConnectionLost(err)
}

// resolveServicePod queries the EndpointSlice API for the given service and
// returns the name and namespace of the first ready, non-terminating pod backing the service.
func resolveServicePod(
	clientset kubernetes.Interface, serviceNamespace, serviceName string,
) (podName string, podNamespace string, err error) {
	slices, err := clientset.DiscoveryV1().EndpointSlices(serviceNamespace).List(
		context.Background(), v1.ListOptions{
			LabelSelector: discoveryv1.LabelServiceName + "=" + serviceName,
		})
	if err != nil {
		return "", "", fmt.Errorf("failed to list endpointslices for service %s/%s: %w",
			serviceNamespace, serviceName, err)
	}

	for i := range slices.Items {
		for j := range slices.Items[i].Endpoints {
			ep := &slices.Items[i].Endpoints[j]
			if ep.Conditions.Ready != nil && !*ep.Conditions.Ready {
				continue
			}

			// Services with publishNotReadyAddresses can mark terminating endpoints ready.
			if ep.Conditions.Terminating != nil && *ep.Conditions.Terminating {
				continue
			}

			if ep.TargetRef != nil && ep.TargetRef.Kind == "Pod" {
				ns := serviceNamespace
				if ep.TargetRef.Namespace != "" {
					ns = ep.TargetRef.Namespace
				}

				return ep.TargetRef.Name, ns, nil
			}
		}
	}

	return "", "", fmt.Errorf("no ready endpoints for service %s/%s",
		serviceNamespace, serviceName)
}

// attemptReconnect tries to re-establish a port-forward by finding a new pod
// behind the same service. It retries up to 3 times with exponential backoff
// (5s, 10s, 20s). Returns true if reconnection succeeded.
func attemptReconnect(
	clientset *kubernetes.Clientset,
	cache cache.Cache[interface{}],
	pfDetails *portForward,
) bool {
	logParams := map[string]string{
		"id": pfDetails.ID, "service": pfDetails.Service,
		"serviceNamespace": pfDetails.ServiceNamespace,
	}
	backoffs := []time.Duration{5 * time.Second, 10 * time.Second, 20 * time.Second}

	for attempt, delay := range backoffs {
		logger.Log(logger.LevelInfo, logParams, nil,
			fmt.Sprintf("reconnect attempt %d/%d, waiting %s", attempt+1, len(backoffs), delay))

		// Use a select so the backoff sleep is cancellable when the user
		// stops or deletes the port-forward during a retry window.
		select {
		case <-time.After(delay):
		case <-pfDetails.closeChan:
			logger.Log(logger.LevelInfo, logParams, nil, "reconnect cancelled during backoff")
			return false
		}

		ok, abort := tryReconnectOnce(clientset, cache, pfDetails, logParams)
		if abort {
			return false
		}

		if ok {
			return true
		}

		// Not ok and not abort → retry on next iteration.
	}

	logger.Log(logger.LevelError, logParams, nil, "all reconnect attempts exhausted")

	return false
}

// storeReconnecting persists the RECONNECTING status to the cache.
func storeReconnecting(cache cache.Cache[interface{}], pfDetails *portForward) {
	portforwardstore(cache, pfDetails.setStatusAndSnapshot(RECONNECTING, ""))
}

// tryReconnectOnce resolves a new pod for the service, initialises a fresh
// port-forwarder, swaps closeChan safely, and starts monitoring.
// It returns (true, false) on success, (false, true) to abort retries,
// or (false, false) when the caller should retry.
//
//nolint:cyclop // Reconnection state machine handles complex recovery branches
func tryReconnectOnce(
	clientset *kubernetes.Clientset,
	cache cache.Cache[interface{}],
	pfDetails *portForward,
	logParams map[string]string,
) (ok bool, abort bool) {
	newPod, podNamespace, err := resolveServicePod(
		clientset, pfDetails.ServiceNamespace, pfDetails.Service)
	if err != nil {
		logger.Log(logger.LevelError, logParams, err, "resolving service endpoint for reconnect")
		storeReconnecting(cache, pfDetails)

		return false, false
	}

	if pfDetails.rConf == nil {
		logger.Log(logger.LevelError, logParams, nil, "no REST config available for reconnect")
		return false, true
	}

	portMapping := pfDetails.Port + ":" + pfDetails.TargetPort

	forwarder, stopChan, readyChan, errOut, upgradeError, err := initPortForwarder(
		pfDetails.rConf, podNamespace, newPod, portMapping, pfDetails.TargetPort,
	)
	if err != nil {
		logger.Log(logger.LevelError, logParams, err, "re-initializing port forwarder")
		storeReconnecting(cache, pfDetails)

		return false, false
	}

	// Swap closeChan to the new forwarder's stopChan and update pod info.
	pfDetails.mu.Lock()
	oldCloseChan := pfDetails.closeChan
	pfDetails.closeChan = stopChan
	pfDetails.Pod = newPod
	pfDetails.Namespace = podNamespace
	pfDetails.mu.Unlock()

	safeCloseChan(oldCloseChan)

	err = runAndMonitorPortForward(clientset, cache, pfDetails, forwarder, readyChan, errOut, upgradeError)
	if err != nil {
		logger.Log(logger.LevelError, logParams, err, "reconnected forwarder failed readiness")
		// handlePortForwardError closed closeChan; allocate a fresh one
		// so the next backoff select doesn't abort remaining retries.
		pfDetails.mu.Lock()
		pfDetails.closeChan = make(chan struct{})
		pfDetails.mu.Unlock()
		storeReconnecting(cache, pfDetails)

		return false, false
	}

	logger.Log(logger.LevelInfo, logParams, nil,
		fmt.Sprintf("successfully reconnected to pod %s/%s", podNamespace, newPod))

	return true, false
}

func handlePortForwardError(
	cache cache.Cache[interface{}],
	pfDetails *portForward,
	logParams map[string]string,
	errMsg string,
) error {
	logger.Log(logger.LevelError, logParams, errors.New(errMsg), "portforward error")

	pfSnapshot := pfDetails.setStatusAndSnapshot(STOPPED, errMsg)

	portforwardstore(cache, pfSnapshot)
	safeCloseChan(pfDetails.closeChan)

	return errors.New(errMsg)
}

// Helper to handle success and update state.
func handlePortForwardSuccess(
	cache cache.Cache[interface{}],
	pfDetails *portForward,
	logParams map[string]string,
) {
	pfSnapshot := pfDetails.setStatusAndSnapshot(RUNNING, "")
	portforwardstore(cache, pfSnapshot)
	logger.Log(logger.LevelInfo, logParams, nil, "Port forward ready and running.")
}

// handlePortForwardReadiness waits for the port forward to be ready, handling potential
// errors from errOut, timeouts, or premature stop signals.
// It updates the portForward details in the cache based on the outcome.
func handlePortForwardReadiness(
	cache cache.Cache[interface{}],
	pfDetails *portForward,
	readyChan chan struct{},
	errOut *bytes.Buffer,
	logParams map[string]string,
	forwardErrChan <-chan error,
) error {
	select {
	case <-readyChan:
		if errOut.String() != "" {
			return handlePortForwardError(cache, pfDetails, logParams,
				fmt.Sprintf("portforward failed, stderr: %s", errOut.String()))
		}

		handlePortForwardSuccess(cache, pfDetails, logParams)
	case err, ok := <-forwardErrChan:
		if !ok {
			return handlePortForwardError(cache, pfDetails, logParams, "portforward stopped before ready")
		}

		if err == nil {
			return handlePortForwardError(cache, pfDetails, logParams, "portforward failed: nil error received")
		}

		failure := handlePortForwardError(cache, pfDetails, logParams, err.Error())
		if statusCodeFromError(err) == http.StatusNotFound {
			return &statusError{code: http.StatusNotFound, err: failure}
		}

		return failure
	case <-time.After(PortForwardReadinessTimeout):
		return handlePortForwardError(cache, pfDetails, logParams, "timeout waiting for portforward to be ready")
	case <-pfDetails.closeChan:
		msg := "portforward stopped before becoming ready"

		if pfDetails.mu != nil {
			pfDetails.mu.Lock()
		}

		if pfDetails.Status == RUNNING {
			pfDetails.Status = STOPPED
		}

		if pfDetails.Error == "" {
			pfDetails.Error = msg
		}

		pfSnapshot := *pfDetails

		if pfDetails.mu != nil {
			pfDetails.mu.Unlock()
		}

		portforwardstore(cache, pfSnapshot)
		logger.Log(logger.LevelInfo, logParams, nil, msg)

		return errors.New(msg)
	}

	return nil
}

// forwardPortsAsync runs ForwardPorts in a goroutine, reporting errors via
// forwardErrChan. It does NOT close closeChan or set port-forward status
// on exit — the monitor goroutine owns all lifecycle decisions (reconnect
// vs stop) and detects pod death independently via its polling ticker.
func forwardPortsAsync(
	forwarder *portforward.PortForwarder,
	forwardErrChan chan error,
	upgradeError <-chan error,
	logParams map[string]string,
) {
	go func() {
		defer close(forwardErrChan)

		if err := forwarder.ForwardPorts(); err != nil {
			logger.Log(logger.LevelError, logParams, err, "ForwardPorts() failed")

			select {
			case upgradeErr := <-upgradeError:
				err = upgradeErr
			default:
			}

			// Report the error to the readiness handler if it's still
			// listening. Do NOT set status or close closeChan here —
			// the monitor goroutine decides whether to reconnect or stop.
			select {
			case forwardErrChan <- err:
			default:
			}

			return
		}

		logger.Log(logger.LevelInfo, logParams, nil, "ForwardPorts() exited cleanly.")
	}()
}

// runAndMonitorPortForward starts the actual port forwarding in a goroutine,
// then handles its readiness, and if ready, starts another goroutine to
// monitor the target pod's status.
func runAndMonitorPortForward(
	clientset *kubernetes.Clientset,
	cache cache.Cache[interface{}],
	pfDetails *portForward,
	forwarder *portforward.PortForwarder,
	readyChan chan struct{},
	errOut *bytes.Buffer,
	upgradeError <-chan error,
) error {
	logParams := map[string]string{
		"id": pfDetails.ID, "pod": pfDetails.Pod, "port": pfDetails.Port, "targetPort": pfDetails.TargetPort,
	}
	forwardErrChan := make(chan error, 1)

	forwardPortsAsync(forwarder, forwardErrChan, upgradeError, logParams)

	err := handlePortForwardReadiness(cache, pfDetails, readyChan, errOut, logParams, forwardErrChan)
	if err != nil {
		return err
	}

	go monitorPodAndManagePortForward(clientset, cache, pfDetails)

	return nil
}

// startPortForward starts a port forward. This is the internal function that was refactored.
// It sets up Kubernetes clients, initializes the port forwarder, and manages its lifecycle.
func startPortForward(kContext *kubeconfig.Context, cache cache.Cache[interface{}],
	p portForwardRequest, token string, clusterName string, requestClusterName string,
) error {
	clientset, rConf, err := getKubeClientAndConfig(kContext, token)
	if err != nil {
		return fmt.Errorf("failed to setup Kubernetes client/config: %w", err)
	}

	// Check RBAC permissions before attempting port forward
	err = checkPortForwardPermission(clientset, p.Namespace, p.Pod)
	if err != nil {
		return fmt.Errorf("permission check failed: %w", err)
	}

	err = checkPodExists(clientset, p.Namespace, p.Pod)
	if err != nil {
		return err
	}

	portMapping := p.Port + ":" + p.TargetPort

	var (
		forwarder           *portforward.PortForwarder
		stopChan, readyChan chan struct{}
		errOut              *bytes.Buffer
		upgradeError        <-chan error
		errInit             error
	)

	forwarder, stopChan, readyChan, errOut, upgradeError, errInit = initPortForwarder(
		rConf, p.Namespace, p.Pod, portMapping, p.TargetPort,
	)
	if errInit != nil {
		return fmt.Errorf("failed to initialize port forwarder: %w", errInit)
	}

	pfDetails := &portForward{
		mu:               &sync.Mutex{},
		ID:               p.ID,
		closeChan:        stopChan,
		Pod:              p.Pod,
		Cluster:          requestClusterName,
		cacheKey:         clusterName,
		Namespace:        p.Namespace,
		Service:          p.Service,
		ServiceNamespace: p.ServiceNamespace,
		TargetPort:       p.TargetPort,
		Status:           RUNNING,
		Port:             p.Port,
		Error:            "",
		rConf:            rConf,
	}

	return runAndMonitorPortForward(clientset, cache, pfDetails, forwarder, readyChan, errOut, upgradeError)
}

func checkIfPodIsRunning(clientset *kubernetes.Clientset, namespace string, pod string) error {
	ctx := context.Background()

	p, err := clientset.CoreV1().Pods(namespace).Get(ctx, pod, v1.GetOptions{})
	if err != nil {
		return err
	}

	// A pod that has been deleted but is still in its termination grace period
	// reports Phase: Running. Check DeletionTimestamp to catch this case.
	if p.DeletionTimestamp != nil {
		return errors.New("pod is terminating")
	}

	if p.Status.Phase != corev1.PodRunning {
		return errors.New("pod is not running")
	}

	return nil
}

// stopOrDeletePortForwardRequest is the payload for stop or delete port forward request handler.
type stopOrDeletePortForwardRequest struct {
	ID           string `json:"id"`
	StopOrDelete bool   `json:"stopOrDelete"`
}

func (r *stopOrDeletePortForwardRequest) Validate() error {
	if r.ID == "" {
		return errors.New("invalid request, id is required")
	}

	return validatePortForwardID(r.ID)
}

// StopOrDeletePortForward handles stop or delete port forward request.
func StopOrDeletePortForward(sessions cache.Cache[interface{}], contextKey string,
	w http.ResponseWriter, r *http.Request,
) {
	var p stopOrDeletePortForwardRequest

	err := decodePortForwardJSON(w, r, &p)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "decoding delete portforward payload")
		http.Error(w, err.Error(), http.StatusBadRequest)

		return
	}

	if err := p.Validate(); err != nil {
		logger.Log(logger.LevelError, nil, err, "validating delete portforward payload")
		http.Error(w, err.Error(), http.StatusBadRequest)

		return
	}

	err = stopOrDeletePortForward(sessions, contextKey, p.ID, p.StopOrDelete)
	if err == nil {
		if _, err := w.Write([]byte("stopped")); err != nil {
			logger.Log(logger.LevelError, nil, err, "writing response")
			http.Error(w, "failed to write response "+err.Error(), http.StatusInternalServerError)
		}

		return
	}

	status := http.StatusInternalServerError
	if errors.Is(err, cache.ErrNotFound) {
		status = http.StatusNotFound
	}

	http.Error(w, "failed to delete port forward "+err.Error(), status)
}

// GetPortForwards handles get port forwards request.
func GetPortForwards(cache cache.Cache[interface{}], contextKey string,
	w http.ResponseWriter, r *http.Request,
) {
	cluster := mux.Vars(r)["clusterName"]
	if cluster == "" {
		logger.Log(logger.LevelError, nil, errors.New("cluster is required"), "getting portforwards")
		http.Error(w, "cluster is required", http.StatusBadRequest)

		return
	}

	ports := getPortForwardList(cache, contextKey)

	w.Header().Set("Content-Type", "application/json")

	if err := json.NewEncoder(w).Encode(ports); err != nil {
		logger.Log(logger.LevelError, nil, err, "writing json payload to response")
		http.Error(w, "failed to write json payload to response "+err.Error(), http.StatusInternalServerError)

		return
	}
}

type portForwardPayload struct {
	ID               string `json:"id"`
	Pod              string `json:"pod"`
	Service          string `json:"service"`
	ServiceNamespace string `json:"serviceNamespace"`
	Cluster          string `json:"cluster"`
	Namespace        string `json:"namespace"`
	Port             string `json:"port"`
	TargetPort       string `json:"targetPort"`
	Status           string `json:"status"`
	Error            string `json:"error"`
}

// GetPortForwardByID handles get port forward by id request.
func GetPortForwardByID(cache cache.Cache[interface{}], contextKey string,
	w http.ResponseWriter, r *http.Request,
) {
	cluster := mux.Vars(r)["clusterName"]
	if cluster == "" {
		logger.Log(logger.LevelError, nil, errors.New("cluster is required"), "getting portforward by id")
		http.Error(w, "cluster is required", http.StatusBadRequest)

		return
	}

	id := r.URL.Query().Get("id")
	if id == "" {
		logger.Log(logger.LevelError, nil, errors.New("id is required"), "getting portforward by id")
		http.Error(w, "id is required", http.StatusBadRequest)

		return
	}

	if err := validatePortForwardID(id); err != nil {
		logger.Log(logger.LevelError, nil, err, "validating portforward id")
		http.Error(w, err.Error(), http.StatusBadRequest)

		return
	}

	p, err := getPortForwardByID(cache, contextKey, id)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "getting portforward by id")
		http.Error(w, "no portforward running with id "+id, http.StatusNotFound)

		return
	}

	portForwardStruct := portForwardPayload{
		ID:               p.ID,
		Pod:              p.Pod,
		Namespace:        p.Namespace,
		Cluster:          cluster,
		Service:          p.Service,
		ServiceNamespace: p.ServiceNamespace,
		Port:             p.Port,
		TargetPort:       p.TargetPort,
		Status:           p.Status,
		Error:            p.Error,
	}

	w.Header().Set("Content-Type", "application/json")

	if err := json.NewEncoder(w).Encode(portForwardStruct); err != nil {
		logger.Log(logger.LevelError, nil, err, "writing json payload to response")
		http.Error(w, "failed to write json payload "+err.Error(), http.StatusInternalServerError)

		return
	}
}
