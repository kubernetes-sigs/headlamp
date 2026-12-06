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

package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"

	"github.com/gorilla/mux"
	"github.com/gorilla/websocket"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/auth"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/terminal"
	authenticationv1 "k8s.io/api/authentication/v1"
	authorizationv1 "k8s.io/api/authorization/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
)

const (
	termChannelData     byte = 0
	termChannelResize   byte = 4
	termReadBufSize          = 4096
	termMaxMessageSize       = 64 * 1024
	terminalPodResource      = "pods"
)

const terminalIssuerCookiePrefix = "headlamp-terminal-issuer-"

type terminalIssuer struct {
	URL       string `json:"url"`
	Signature string `json:"signature"`
}

type terminalIssuerCookieContextKey struct{}

type podTerminalHostAccess struct {
	client     kubernetes.Interface
	restConfig *rest.Config
	identity   authenticationv1.UserInfo
}

type podTerminalPermissionsError struct {
	reason string
}

func (e *podTerminalPermissionsError) Error() string {
	return e.reason
}

type registeredTerminalSession struct {
	terminal.Session
	unregister func()
	closeOnce  sync.Once
	closeErr   error
}

func (s *registeredTerminalSession) Close() error {
	s.closeOnce.Do(func() {
		s.closeErr = s.Session.Close()
		s.unregister()
	})

	return s.closeErr
}

// terminalResizeMsg is the frontend's PTY resize message payload.
type terminalResizeMsg struct {
	Width  uint16 `json:"Width"`
	Height uint16 `json:"Height"`
}

func (c *HeadlampConfig) isClusterTerminalEnabled() bool {
	if c == nil || !c.EnableClusterTerminal || c.shouldUseUnsafeServiceAccountToken() {
		return false
	}

	if !c.UseInCluster && runtime.GOOS == "windows" {
		return false
	}

	return true
}

func (c *HeadlampConfig) isClusterTerminalAvailableForContext(kContext *kubeconfig.Context) bool {
	if !c.isClusterTerminalEnabled() || kContext == nil {
		return false
	}

	if kContext.Source == kubeconfig.DynamicCluster {
		return false
	}

	return !c.UseInCluster || c.verifiedPodTerminalHostingContext(kContext) != nil
}

// checkTerminalWebSocketOrigin enforces a strict same-host Origin check.
func checkTerminalWebSocketOrigin(r *http.Request) bool {
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if origin == "" {
		return false
	}

	u, err := url.Parse(origin)
	if err != nil || u.Host == "" {
		return false
	}

	if u.Scheme != httpScheme && u.Scheme != httpsScheme {
		return false
	}

	return strings.EqualFold(u.Host, r.Host)
}

func checkLocalTerminalWebSocketOrigin(r *http.Request) bool {
	// Electron file: pages have an opaque Origin. Local PTY access is limited
	// to that client; the standalone browser frontend has no secure token handoff.
	return strings.TrimSpace(r.Header.Get("Origin")) == "null"
}

func terminalUpgrader(useInCluster bool) websocket.Upgrader {
	subprotocols := []string{
		"base64url.headlamp.connection.k8s.io.configured",
		"base64url.headlamp.connection.k8s.io.stateless",
	}

	if useInCluster {
		return websocket.Upgrader{
			Subprotocols: subprotocols,
			CheckOrigin:  checkTerminalWebSocketOrigin,
		}
	}

	return websocket.Upgrader{
		Subprotocols: subprotocols,
		CheckOrigin:  checkLocalTerminalWebSocketOrigin,
	}
}

func (c *HeadlampConfig) validateTerminalRequest(
	w http.ResponseWriter,
	r *http.Request,
) (string, *kubeconfig.Context, bool) {
	clusterName := mux.Vars(r)["clusterName"]
	if strings.TrimSpace(clusterName) == "" {
		http.Error(w, "cluster path parameter is required", http.StatusBadRequest)
		return "", nil, false
	}

	kContext := (*kubeconfig.Context)(nil)
	if resolved, ok := r.Context().Value(resolvedClusterContextKey{}).(resolvedClusterContext); ok {
		kContext = resolved.context
	} else {
		var err error

		kContext, err = c.KubeConfigStore.GetContext(clusterName)
		if err != nil {
			http.Error(w, "cluster not found", http.StatusNotFound)
			return "", nil, false
		}
	}

	if kContext == nil {
		http.Error(w, "cluster not found", http.StatusNotFound)
		return "", nil, false
	}

	if kContext.Source == kubeconfig.DynamicCluster {
		http.Error(w, "cluster terminal is not supported for dynamic clusters", http.StatusForbidden)
		return "", nil, false
	}

	return clusterName, kContext.Copy(), true
}

func (c *HeadlampConfig) terminalPreflight(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !c.EnableClusterTerminal {
			http.Error(w, "cluster terminal is disabled", http.StatusNotFound)
			return
		}

		if c.shouldUseUnsafeServiceAccountToken() {
			http.Error(w, "cluster terminal is not supported with unsafe-use-service-account-token", http.StatusForbidden)
			return
		}

		if r.Header.Get("KUBECONFIG") != "" {
			http.Error(w, "cluster terminal is not supported for dynamic kubeconfig headers", http.StatusForbidden)
			return
		}

		if !c.checkLocalTerminalBackendToken(w, r) {
			return
		}

		clusterName := mux.Vars(r)["clusterName"]
		if issuerCookie, err := r.Cookie(
			terminalIssuerCookiePrefix + auth.SanitizeClusterName(clusterName),
		); err == nil {
			ctx := context.WithValue(r.Context(), terminalIssuerCookieContextKey{}, issuerCookie.Value)
			r = r.WithContext(ctx)
		}

		next.ServeHTTP(w, r)
	})
}

func (c *HeadlampConfig) checkLocalTerminalBackendToken(w http.ResponseWriter, r *http.Request) bool {
	if c.UseInCluster {
		return true
	}

	if os.Getenv("HEADLAMP_BACKEND_TOKEN") == "" {
		http.Error(w, "backend token must be configured for local cluster terminal", http.StatusForbidden)
		return false
	}

	authed := false

	auth.NewBackendTokenMiddleware(false)(http.HandlerFunc(func(_ http.ResponseWriter, _ *http.Request) {
		authed = true
	})).ServeHTTP(w, r)

	return authed
}

//nolint:funlen // Owns the complete WebSocket auth, reservation, upgrade, and teardown sequence.
func (c *HeadlampConfig) handleClusterTerminalWS(w http.ResponseWriter, r *http.Request) {
	clusterName, kContext, ok := c.validateTerminalRequest(w, r)
	if !ok {
		return
	}

	username, userToken, sessionReservation, ok := c.authenticateTerminalUser(
		w,
		r,
		clusterName,
		kContext,
	)
	if !ok {
		return
	}

	reservationOwned := sessionReservation != nil
	defer func() {
		if reservationOwned {
			c.releaseTerminalReservation(username, userToken, clusterName, sessionReservation)
		}
	}()

	hostAccess, ok := c.preparePodTerminalHostAccess(w, r, username, userToken, kContext)
	if !ok {
		return
	}

	upgradeHeaders, err := c.terminalUpgradeHeaders(r, clusterName, userToken)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}

	upgrader := terminalUpgrader(c.UseInCluster)

	conn, err := upgrader.Upgrade(w, r, upgradeHeaders)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldCluster: clusterName}, err, "upgrading terminal websocket")
		return
	}

	defer func() {
		_ = conn.Close()
	}()

	conn.SetReadLimit(termMaxMessageSize)

	sess, err := c.openTerminalSession(
		r,
		clusterName,
		username,
		userToken,
		kContext,
		hostAccess,
		sessionReservation,
	)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldCluster: clusterName}, err, "opening terminal session")
		_ = conn.WriteMessage(websocket.CloseMessage,
			websocket.FormatCloseMessage(websocket.CloseInternalServerErr, err.Error()))

		return
	}

	reservationOwned = false

	defer func() {
		if err := sess.Close(); err != nil {
			logger.Log(logger.LevelError, map[string]string{logFieldCluster: clusterName},
				err, "cleaning up terminal session")
		}
	}()

	pumpTerminalWebSocket(conn, sess)
}

func (c *HeadlampConfig) releaseTerminalReservation(
	username, userToken, clusterName string,
	reservation *terminal.SessionReservation,
) {
	if reservation == nil {
		return
	}

	if c.UseInCluster {
		c.TerminalTokens.Release(username, userToken, clusterName)
		return
	}

	c.TerminalTokens.ReleaseLocalSession(reservation)
}

func (c *HeadlampConfig) preparePodTerminalHostAccess(
	w http.ResponseWriter,
	r *http.Request,
	username, userToken string,
	kContext *kubeconfig.Context,
) (*podTerminalHostAccess, bool) {
	if !c.UseInCluster {
		return nil, true
	}

	hostAccess, err := c.authorizePodTerminalHostForUser(
		r.Context(),
		username,
		userToken,
		kContext,
	)
	if err == nil {
		return hostAccess, true
	}

	var permissionsErr *podTerminalPermissionsError
	if errors.As(err, &permissionsErr) {
		http.Error(w, permissionsErr.Error(), http.StatusForbidden)
	} else {
		http.Error(w, "failed to authorize cluster terminal", http.StatusInternalServerError)
	}

	return nil, false
}

func (c *HeadlampConfig) terminalUpgradeHeaders(
	r *http.Request,
	clusterName, userToken string,
) (http.Header, error) {
	headers := http.Header{}
	if !c.UseInCluster {
		return headers, nil
	}

	backendURL, err := c.terminalBackendURL()
	if err != nil {
		return nil, err
	}

	issuerURLList, err := c.terminalIssuerURLs(r, clusterName, userToken)
	if err != nil {
		return nil, err
	}

	foundIssuer := false

	for _, issuerURL := range issuerURLList {
		if issuerURL == backendURL {
			foundIssuer = true
			break
		}
	}

	if !foundIssuer {
		issuerURLList = append(issuerURLList, backendURL)
	}

	issuerCookieValue, err := c.encodeTerminalIssuerCookie(userToken, issuerURLList)
	if err != nil {
		return nil, err
	}

	issuerCookie := &http.Cookie{
		Name:     terminalIssuerCookiePrefix + auth.SanitizeClusterName(clusterName),
		Value:    issuerCookieValue,
		Path:     auth.GetCookiePath(c.BaseURL, clusterName),
		MaxAge:   int(terminal.DefaultMaxDuration.Seconds()),
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteLaxMode,
	}
	headers.Add("Set-Cookie", issuerCookie.String())

	return headers, nil
}

func (c *HeadlampConfig) terminalIssuerSigningKey(token string) ([]byte, error) {
	if c.ClusterTerminalIssuerSigningKeyFile == "" {
		return []byte(token), nil
	}

	key, err := os.ReadFile(c.ClusterTerminalIssuerSigningKeyFile) //nolint:gosec,nolintlint // Operator-configured key.
	if err != nil {
		return nil, fmt.Errorf("reading terminal issuer signing key: %w", err)
	}

	return key, nil
}

func (c *HeadlampConfig) encodeTerminalIssuerCookie(
	signingToken string,
	issuerURLs []string,
) (string, error) {
	key, err := c.terminalIssuerSigningKey(signingToken)
	if err != nil {
		return "", err
	}

	entries := make([]terminalIssuer, 0, len(issuerURLs))
	for _, issuerURL := range issuerURLs {
		entries = append(entries, terminalIssuer{
			URL:       issuerURL,
			Signature: signTerminalIssuer(key, issuerURL),
		})
	}

	encoded, err := json.Marshal(entries)
	if err != nil {
		return "", err
	}

	return base64.RawURLEncoding.EncodeToString(encoded), nil
}

func signTerminalIssuer(key []byte, issuerURL string) string {
	mac := hmac.New(sha256.New, key)
	_, _ = mac.Write([]byte(issuerURL))

	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func (c *HeadlampConfig) terminalIssuerURLs(
	r *http.Request,
	clusterName string,
	signingTokens ...string,
) ([]string, error) {
	cookie, err := r.Cookie(terminalIssuerCookiePrefix + auth.SanitizeClusterName(clusterName))
	cookieValue := ""

	if err == nil {
		cookieValue = cookie.Value
	} else if preserved, ok := r.Context().Value(terminalIssuerCookieContextKey{}).(string); ok {
		cookieValue = preserved
	}

	if cookieValue == "" {
		return nil, nil
	}

	decoded, err := base64.RawURLEncoding.DecodeString(cookieValue)
	if err != nil {
		return nil, nil
	}

	var entries []terminalIssuer
	if err := json.Unmarshal(decoded, &entries); err != nil {
		return nil, nil
	}

	issuerURLs := make([]string, 0, len(entries))
	for _, entry := range entries {
		for _, signingToken := range signingTokens {
			key, keyErr := c.terminalIssuerSigningKey(signingToken)
			if keyErr != nil {
				return nil, keyErr
			}

			if hmac.Equal(
				[]byte(entry.Signature),
				[]byte(signTerminalIssuer(key, entry.URL)),
			) {
				issuerURLs = append(issuerURLs, entry.URL)
				break
			}
		}
	}

	return issuerURLs, nil
}

func (c *HeadlampConfig) authenticateTerminalUser(
	w http.ResponseWriter,
	r *http.Request,
	clusterName string,
	kContext *kubeconfig.Context,
) (string, string, *terminal.SessionReservation, bool) {
	requiresUserAuth := kContext.RequiresUserAuthentication()
	c.normalizeClusterCredentials(r, clusterName, kContext)
	token := requestBearerToken(r)

	if !c.UseInCluster && !requiresUserAuth && token == "" {
		return "", token, nil, true
	}

	if token == "" {
		http.Error(w, "authentication token required", http.StatusUnauthorized)
		return "", "", nil, false
	}

	if c.TerminalTokens == nil {
		c.TerminalTokens = terminal.NewSessionTokenStore()
	}

	reservation := c.TerminalTokens.ReserveSessionAuthentication(token, clusterName)
	if reservation == nil {
		http.Error(w, "authentication session has been revoked", http.StatusUnauthorized)

		return "", "", nil, false
	}

	if !c.UseInCluster && !requiresUserAuth {
		return "", token, reservation, true
	}

	cs, err := userClientForContext(kContext, token, 1)
	if err != nil {
		c.TerminalTokens.ReleaseLocalSession(reservation)
		http.Error(w, "failed to create kubernetes client", http.StatusUnauthorized)

		return "", "", nil, false
	}

	username, err := terminal.VerifyUserWithClient(r.Context(), cs)
	if err != nil {
		c.TerminalTokens.ReleaseLocalSession(reservation)
		http.Error(w, "invalid or unauthorized authentication token", http.StatusUnauthorized)

		return "", "", nil, false
	}

	if c.UseInCluster && !c.TerminalTokens.PromotePodSession(reservation, username) {
		c.TerminalTokens.ReleaseLocalSession(reservation)
		http.Error(w, "cluster terminal session limit reached", http.StatusTooManyRequests)

		return "", "", nil, false
	}

	return username, token, reservation, true
}

func (c *HeadlampConfig) openTerminalSession(
	r *http.Request,
	clusterName, username, userToken string,
	kContext *kubeconfig.Context,
	hostAccess *podTerminalHostAccess,
	reservation *terminal.SessionReservation,
) (terminal.Session, error) {
	if c.UseInCluster {
		return c.openPodTerminalSession(
			r,
			clusterName,
			username,
			userToken,
			kContext,
			hostAccess,
			reservation,
		)
	}

	kubeconfigYAML, err := buildSingleContextKubeconfig(clusterName, kContext, userToken)
	if err != nil {
		return nil, err
	}

	session, err := terminal.NewLocalPTYSession(terminal.LocalPTYConfig{
		Context:        r.Context(),
		KubeConfigYAML: kubeconfigYAML,
		ContextName:    clusterName,
	})
	if err != nil {
		return nil, err
	}

	if reservation == nil {
		return session, nil
	}

	unregister, err := c.TerminalTokens.RegisterLocalSession(reservation, func() {
		_ = session.Close()
	})
	if err != nil {
		_ = session.Close()
		return nil, err
	}

	return &registeredTerminalSession{
		Session:    session,
		unregister: unregister,
	}, nil
}

// authorizePodTerminalHost verifies the requester's identity and exact host-cluster
// permissions, then returns a client carrying only that requester's token.
func (c *HeadlampConfig) authorizePodTerminalHost(
	ctx context.Context,
	userToken string,
	kContext *kubeconfig.Context,
) (*podTerminalHostAccess, error) {
	return c.authorizePodTerminalHostForUser(ctx, "", userToken, kContext)
}

func (c *HeadlampConfig) authorizePodTerminalHostForUser(
	ctx context.Context,
	expectedUsername, userToken string,
	kContext *kubeconfig.Context,
) (*podTerminalHostAccess, error) {
	hostContext := c.verifiedPodTerminalHostingContext(kContext)
	if c == nil || !c.UseInCluster || hostContext == nil {
		return nil, &podTerminalPermissionsError{
			reason: "pod terminal provisioning is limited to the in-cluster connection",
		}
	}

	restConfig, err := userRESTConfigForContext(hostContext, userToken, 10)
	if err != nil {
		return nil, fmt.Errorf("building requester hosting-cluster config: %w", err)
	}

	client, err := kubernetes.NewForConfig(restConfig)
	if err != nil {
		return nil, fmt.Errorf("creating requester hosting-cluster client: %w", err)
	}

	identity, err := verifyPodTerminalHostIdentity(ctx, client, expectedUsername)
	if err != nil {
		return nil, err
	}

	for _, attribute := range terminalPodPermissions(c.ClusterTerminalNamespace) {
		review, reviewErr := client.AuthorizationV1().SelfSubjectAccessReviews().Create(
			ctx,
			&authorizationv1.SelfSubjectAccessReview{
				Spec: authorizationv1.SelfSubjectAccessReviewSpec{
					ResourceAttributes: &attribute,
				},
			},
			metav1.CreateOptions{},
		)
		if reviewErr != nil {
			return nil, fmt.Errorf("checking %s %s permission: %w",
				attribute.Verb, terminalResourceName(attribute), reviewErr)
		}

		if !review.Status.Allowed {
			return nil, &podTerminalPermissionsError{
				reason: fmt.Sprintf(
					"not authorized to %s %s in namespace %s",
					attribute.Verb,
					terminalResourceName(attribute),
					attribute.Namespace,
				),
			}
		}
	}

	return &podTerminalHostAccess{
		client:     client,
		restConfig: restConfig,
		identity:   identity,
	}, nil
}

func verifyPodTerminalHostIdentity(
	ctx context.Context,
	client kubernetes.Interface,
	expectedUsername string,
) (authenticationv1.UserInfo, error) {
	identity, err := terminal.VerifyUserIdentityWithClient(ctx, client)
	if err != nil {
		return authenticationv1.UserInfo{}, &podTerminalPermissionsError{
			reason: "the requester's hosting-cluster identity could not be verified",
		}
	}

	if expectedUsername != "" && identity.Username != expectedUsername {
		return authenticationv1.UserInfo{}, &podTerminalPermissionsError{
			reason: "the selected cluster identity does not match the hosting-cluster identity",
		}
	}

	return identity, nil
}

func terminalPodPermissions(namespace string) []authorizationv1.ResourceAttributes {
	namespace = defaultTerminalNamespace(namespace)

	return []authorizationv1.ResourceAttributes{
		{Namespace: namespace, Verb: "create", Resource: terminalPodResource},
		{Namespace: namespace, Verb: "get", Resource: terminalPodResource},
		{Namespace: namespace, Verb: "delete", Resource: terminalPodResource},
		{Namespace: namespace, Verb: "create", Resource: terminalPodResource, Subresource: "exec"},
	}
}

// verifiedPodTerminalHostingContext only permits provisioning through a known
// in-cluster endpoint. A non-in-cluster presentation is accepted only when
// its endpoint and trust material exactly match that trusted connection.
func (c *HeadlampConfig) verifiedPodTerminalHostingContext(
	kContext *kubeconfig.Context,
) *kubeconfig.Context {
	if c == nil || !c.UseInCluster || kContext == nil || kContext.Cluster == nil {
		return nil
	}

	if kContext.Source == kubeconfig.InCluster {
		return kContext
	}

	if kContext.Source == kubeconfig.DynamicCluster || c.KubeConfigStore == nil {
		return nil
	}

	contexts, err := c.KubeConfigStore.GetContexts()
	if err != nil {
		return nil
	}

	for _, hosting := range contexts {
		if hosting != nil &&
			hosting.Source == kubeconfig.InCluster &&
			sameTerminalHostingCluster(kContext.Cluster, hosting.Cluster) {
			return hosting
		}
	}

	return nil
}

func sameTerminalHostingCluster(candidate, hosting *api.Cluster) bool {
	if candidate == nil || hosting == nil ||
		candidate.InsecureSkipTLSVerify || hosting.InsecureSkipTLSVerify {
		return false
	}

	candidateServer := canonicalClusterServer(candidate.Server)

	hostingServer := canonicalClusterServer(hosting.Server)
	if candidateServer == "" || candidateServer != hostingServer {
		return false
	}

	if candidate.TLSServerName != hosting.TLSServerName ||
		candidate.ProxyURL != hosting.ProxyURL {
		return false
	}

	candidateCA, candidateErr := terminalClusterCA(candidate)
	hostingCA, hostingErr := terminalClusterCA(hosting)

	return candidateErr == nil &&
		hostingErr == nil &&
		len(candidateCA) == len(hostingCA) &&
		string(candidateCA) == string(hostingCA)
}

func canonicalClusterServer(raw string) string {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil ||
		parsed.Host == "" ||
		(parsed.Scheme != httpScheme && parsed.Scheme != httpsScheme) ||
		parsed.User != nil ||
		parsed.RawQuery != "" ||
		parsed.Fragment != "" {
		return ""
	}

	parsed.Scheme = strings.ToLower(parsed.Scheme)
	parsed.Host = strings.ToLower(parsed.Host)
	parsed.Path = strings.TrimRight(parsed.Path, "/")

	return parsed.String()
}

func terminalClusterCA(cluster *api.Cluster) ([]byte, error) {
	if cluster == nil {
		return nil, errors.New("cluster is required")
	}

	if len(cluster.CertificateAuthorityData) > 0 {
		return append([]byte(nil), cluster.CertificateAuthorityData...), nil
	}

	if cluster.CertificateAuthority == "" {
		return nil, nil
	}

	return os.ReadFile(filepath.Clean(cluster.CertificateAuthority))
}

func terminalResourceName(attribute authorizationv1.ResourceAttributes) string {
	if attribute.Subresource != "" {
		return attribute.Resource + "/" + attribute.Subresource
	}

	return attribute.Resource
}

func (c *HeadlampConfig) openPodTerminalSession(
	r *http.Request,
	clusterName, username, userToken string,
	kContext *kubeconfig.Context,
	hostAccess *podTerminalHostAccess,
	reservation *terminal.SessionReservation,
) (terminal.Session, error) {
	sessionToken, err := c.TerminalTokens.IssueReserved(reservation, terminal.DefaultMaxDuration)
	if err != nil {
		return nil, fmt.Errorf("issuing terminal session token: %w", err)
	}

	if hostAccess == nil {
		c.TerminalTokens.Revoke(sessionToken)
		return nil, errors.New("requester hosting-cluster access is required")
	}

	backendURL, err := c.terminalBackendURL()
	if err != nil {
		c.TerminalTokens.Revoke(sessionToken)
		return nil, err
	}

	var caData []byte
	if c.ClusterTerminalCACertFile != "" {
		caData, err = os.ReadFile(filepath.Clean(c.ClusterTerminalCACertFile))
		if err != nil {
			c.TerminalTokens.Revoke(sessionToken)
			return nil, fmt.Errorf("reading terminal backend CA: %w", err)
		}
	}

	contextNamespace := ""
	if kContext != nil && kContext.KubeContext != nil {
		contextNamespace = kContext.KubeContext.Namespace
	}

	sess, err := terminal.NewPodSession(r.Context(), terminal.PodSessionConfig{
		Client:           hostAccess.client,
		RestConfig:       hostAccess.restConfig,
		Namespace:        defaultTerminalNamespace(c.ClusterTerminalNamespace),
		Image:            defaultTerminalImage(c.ClusterTerminalImage),
		ClusterName:      clusterName,
		Username:         username,
		UserID:           hostAccess.identity.UID,
		ProxyServerURL:   backendURL,
		ProxyCAData:      caData,
		ContextNamespace: contextNamespace,
		SessionToken:     sessionToken,
		OnClose: func() {
			c.TerminalTokens.Revoke(sessionToken)
			c.TerminalTokens.Release(username, userToken, clusterName)
		},
	})
	if err != nil {
		c.TerminalTokens.Revoke(sessionToken)
		return nil, err
	}

	return sess, nil
}

func defaultTerminalNamespace(ns string) string {
	if ns != "" {
		return ns
	}

	return "headlamp-terminals"
}

func defaultTerminalImage(img string) string {
	if img != "" {
		return img
	}

	return "alpine/k8s:1.31.4"
}

func (c *HeadlampConfig) terminalBackendURL() (string, error) {
	rawURL := strings.TrimSpace(c.ClusterTerminalBackendURL)
	if rawURL == "" {
		if c.TLSCertPath == "" || c.TLSKeyPath == "" {
			return "", errors.New(
				"cluster terminal requires a pod-reachable HTTPS backend URL; " +
					"configure --cluster-terminal-backend-url and --cluster-terminal-ca-file as needed",
			)
		}

		podIP, err := localPodIP()
		if err != nil {
			return "", err
		}

		rawURL = httpsScheme + "://" + net.JoinHostPort(podIP, fmt.Sprint(c.Port))
	}

	backendURL, err := url.Parse(rawURL)
	if err != nil || backendURL.Host == "" ||
		backendURL.Scheme != httpsScheme ||
		backendURL.User != nil ||
		backendURL.RawQuery != "" || backendURL.Fragment != "" {
		return "", fmt.Errorf("invalid cluster terminal backend URL %q", rawURL)
	}

	backendURL.Path = strings.TrimRight(backendURL.Path, "/")

	basePath := strings.TrimRight("/"+strings.Trim(c.BaseURL, "/"), "/")
	if basePath != "/" &&
		backendURL.Path != basePath &&
		!strings.HasSuffix(backendURL.Path, basePath) {
		backendURL.Path += basePath
	}

	return strings.TrimRight(backendURL.String(), "/"), nil
}

func localPodIP() (string, error) {
	addresses, err := net.InterfaceAddrs()
	if err != nil {
		return "", fmt.Errorf("listing local pod addresses: %w", err)
	}

	for _, address := range addresses {
		ip, _, parseErr := net.ParseCIDR(address.String())
		if parseErr == nil && ip != nil && ip.IsGlobalUnicast() && !ip.IsLoopback() {
			return ip.String(), nil
		}
	}

	return "", errors.New("no pod-reachable local IP address found; configure --cluster-terminal-backend-url")
}

//nolint:funlen // Serializes the complete effective context without dropping namespace or TLS.
func buildSingleContextKubeconfig(clusterName string, kContext *kubeconfig.Context, token string) ([]byte, error) {
	if kContext == nil || kContext.Cluster == nil {
		return nil, errors.New("cluster configuration is missing")
	}

	restConfig, err := kContext.RESTConfig()
	if err != nil {
		return nil, fmt.Errorf("building effective cluster client config: %w", err)
	}

	cluster := &api.Cluster{
		Server:                   restConfig.Host,
		InsecureSkipTLSVerify:    restConfig.Insecure,
		TLSServerName:            restConfig.ServerName,
		CertificateAuthority:     restConfig.CAFile,
		CertificateAuthorityData: append([]byte(nil), restConfig.CAData...),
		DisableCompression:       restConfig.DisableCompression,
		ProxyURL:                 kContext.Cluster.ProxyURL,
	}

	authInfo := &api.AuthInfo{}
	if kContext.AuthInfo != nil {
		authInfo = kContext.AuthInfo.DeepCopy()
	}

	if token != "" {
		authInfo.Token = token
		authInfo.TokenFile = ""
		authInfo.AuthProvider = nil
		authInfo.Exec = nil
		authInfo.Username = ""
		authInfo.Password = ""
		authInfo.ClientCertificate = ""
		authInfo.ClientCertificateData = nil
		authInfo.ClientKey = ""
		authInfo.ClientKeyData = nil
	}

	apiProxy, err := kContext.APIProxy()
	if err != nil {
		return nil, fmt.Errorf("reading cluster API proxy settings: %w", err)
	}

	if apiProxy != nil {
		authInfo.ClientCertificate = ""
		authInfo.ClientCertificateData = nil
		authInfo.ClientKey = ""
		authInfo.ClientKeyData = nil
	}

	context := &api.Context{
		Cluster:  clusterName,
		AuthInfo: clusterName,
	}
	if kContext.KubeContext != nil {
		context = kContext.KubeContext.DeepCopy()
		context.Cluster = clusterName
		context.AuthInfo = clusterName
	}

	cfg := api.NewConfig()
	cfg.Clusters[clusterName] = cluster
	cfg.AuthInfos[clusterName] = authInfo
	cfg.Contexts[clusterName] = context
	cfg.CurrentContext = clusterName

	return clientcmd.Write(*cfg)
}

func pumpSessionToWS(conn *websocket.Conn, sess terminal.Session, errCh chan<- error) {
	buf := make([]byte, termReadBufSize)

	for {
		n, err := sess.Read(buf)
		if n > 0 {
			msg := make([]byte, n+1)
			msg[0] = termChannelData
			copy(msg[1:], buf[:n])

			if writeErr := conn.WriteMessage(websocket.BinaryMessage, msg); writeErr != nil {
				errCh <- writeErr
				return
			}
		}

		if err != nil {
			if errors.Is(err, io.EOF) {
				errCh <- nil
			} else {
				errCh <- err
			}

			return
		}
	}
}

func pumpWSToSession(conn *websocket.Conn, sess terminal.Session, errCh chan<- error) {
	for {
		_, msg, err := conn.ReadMessage()
		if err != nil {
			errCh <- err
			return
		}

		if len(msg) == 0 {
			continue
		}

		switch msg[0] {
		case termChannelData:
			if len(msg) > 1 {
				if _, writeErr := sess.Write(msg[1:]); writeErr != nil {
					errCh <- writeErr
					return
				}
			}
		case termChannelResize:
			var resize terminalResizeMsg
			if jsonErr := json.Unmarshal(msg[1:], &resize); jsonErr == nil {
				_ = sess.Resize(resize.Width, resize.Height)
			}
		}
	}
}

func pumpTerminalWebSocket(conn *websocket.Conn, sess terminal.Session) {
	errCh := make(chan error, 2)

	go pumpSessionToWS(conn, sess, errCh)
	go pumpWSToSession(conn, sess, errCh)

	select {
	case <-sess.Done():
	case err := <-errCh:
		_ = err
	}
}
