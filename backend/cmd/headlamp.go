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

package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	oidc "github.com/coreos/go-oidc/v3/oidc"
	"github.com/google/uuid"
	"github.com/gorilla/handlers"
	"github.com/gorilla/mux"
	auth "github.com/kubernetes-sigs/headlamp/backend/pkg/auth"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/clusterdiscovery"
	cfg "github.com/kubernetes-sigs/headlamp/backend/pkg/config"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/headlampconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/helm"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/k8cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/networkpolicy"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/plugins"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/portforward"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/serviceproxy"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/spa"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/telemetry"
	"github.com/prometheus/client_golang/prometheus/promhttp"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/trace"
	"golang.org/x/sync/singleflight"
	corev1 "k8s.io/api/core/v1"
	policyv1 "k8s.io/api/policy/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	v1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/validation"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"

	"golang.org/x/oauth2"
)

const (
	httpScheme  = "http"
	httpsScheme = "https"
)

// HeadlampConfig augments persisted and CLI configuration with runtime state
// shared by the server's handlers.
type HeadlampConfig struct {
	*headlampconfig.HeadlampConfig
	// proxyURLMu guards compilation and publication of immutable matchers.
	proxyURLMu sync.Mutex
	// compiledProxyURLs contains complete, independently compiled URL tuples.
	compiledProxyURLs []proxyURLMatcher
	statelessCacheMu  sync.Mutex
	oidcStateReader   io.Reader
	helmHandler       *helm.Handler
	// discoveryHubClusterKey identifies the in-cluster connection before mounted contexts are loaded.
	discoveryHubClusterKey string
	// filePolicyOnce constructs filePolicy once after the server's paths are known.
	filePolicyOnce sync.Once
	// filePolicy enforces separation of administrator and managed kubeconfig paths.
	filePolicy *kubeconfig.FilePolicy
	// filePolicyErr retains initialization errors for all later policy consumers.
	filePolicyErr error
	// kubeConfigPersistenceDir pins the directory selected by backend policy setup.
	kubeConfigPersistenceDir string
	// deleteMu serializes retries and protects their in-process identities.
	deleteMu        sync.Mutex
	deletedClusters map[string][]clusterDeleteIdentity
	// activeDrains holds the cache keys of the drains that are running, so that a node is drained
	// by one goroutine at a time.
	activeDrains sync.Map
	// staticFilesCopyDir is the temporary copy of the static files made by
	// copyStaticFiles. It is removed when the server stops.
	staticFilesCopyDir string
	impersonationOnce  sync.Once
	impersonationCfg   *impersonationConfig
	// tokenRefreshGroup coalesces concurrent latestOrRefreshedIDToken calls for the same stale
	// token into a single refresh-token exchange. Its zero value is ready to use.
	tokenRefreshGroup singleflight.Group
}

const DrainNodeCacheTTL = 20 // seconds

const isWindows = runtime.GOOS == "windows"

const ContextCacheTTL = 5 * time.Minute // minutes

const ContextUpdateCacheTTL = 20 * time.Second // seconds

const JWTExpirationTTL = 10 * time.Second // seconds

// OidcStateTTL is the maximum time an OIDC state token is kept in memory
// waiting for the callback. Entries that are never completed are evicted after
// this duration to prevent unbounded growth while still allowing slow/manual
// login flows enough time to complete.
const OidcStateTTL = 60 * time.Minute

const (
	// serverReadHeaderTimeout is the maximum time to read the request headers.
	serverReadHeaderTimeout = 10 * time.Second
	// serverIdleTimeout is the maximum time to wait for the next request on a keep-alive connection.
	serverIdleTimeout = 120 * time.Second
	// serviceAccountNamespacePath contains the namespace of an in-cluster pod.
	serviceAccountNamespacePath = "/var/run/secrets/kubernetes.io/serviceaccount/namespace"
)

// maxProxyResponseSize is the maximum size (in bytes) for proxied responses.
//
//nolint:gochecknoglobals // allow test override
var maxProxyResponseSize int64 = 100 * 1024 * 1024

// maxRequestBodySize bounds a JSON request body accepted by Headlamp's own API
// endpoints, so an oversized body is rejected instead of being read fully into
// memory. It does not apply to the cluster proxy, which forwards arbitrary
// Kubernetes payloads.
const maxRequestBodySize int64 = 1 * 1024 * 1024

// externalProxyTimeout is the maximum time to wait for a proxy response.
//
//nolint:gochecknoglobals // allow test override
var externalProxyTimeout = 30 * time.Second

// maxProxyRedirects is the maximum number of redirects the external proxy
// will follow, matching net/http's own default redirect limit.
const maxProxyRedirects = 10

// oidcRequestTimeout is the maximum time to wait for the identity provider on each request,
// such as discovery and the token exchange.
//
//nolint:gochecknoglobals // allow test override
var oidcRequestTimeout = 30 * time.Second

const kubeConfigSource = "kubeconfig" // source for kubeconfig contexts

const (
	// TokenCacheFileMode is the file mode for token cache files.
	TokenCacheFileMode = 0o600 // octal
	// TokenCacheFileName is the name of the token cache file.
	TokenCacheFileName = "headlamp-token-cache"
)

// Structured-log field names that recur across many log sites in the cmd package.
const (
	logFieldCluster    = "cluster"
	logFieldClusterID  = "clusterID"
	logFieldDurationMs = "duration_ms"
)

type clientConfig struct {
	ClusterSources            []clusterdiscovery.SourceView `json:"clusterSources"`
	Clusters                  []Cluster                     `json:"clusters"`
	IsDynamicClusterEnabled   bool                          `json:"isDynamicClusterEnabled"`
	NamespaceDiscoveryEnabled bool                          `json:"namespaceDiscoveryEnabled"`
	AllowKubeconfigChanges    bool                          `json:"allowKubeconfigChanges"`
	DefaultPodDebugImage      string                        `json:"defaultPodDebugImage"`
	DefaultNodeShellImage     string                        `json:"defaultNodeShellImage"`
	DefaultNodeShellNamespace string                        `json:"defaultNodeShellNamespace"`
	DefaultLightTheme         string                        `json:"defaultLightTheme,omitempty"`
	DefaultDarkTheme          string                        `json:"defaultDarkTheme,omitempty"`
	ForceTheme                string                        `json:"forceTheme,omitempty"`
	OidcAutoLogin             bool                          `json:"oidcAutoLogin"`
	BackstageOrigin           string                        `json:"backstageOrigin,omitempty"`
	AdminSettings             json.RawMessage               `json:"adminSettings,omitempty"`
}

type OauthConfig struct {
	Config       *oauth2.Config
	Verifier     *oidc.IDTokenVerifier
	Ctx          context.Context
	CodeVerifier string // PKCE code verifier
	Cluster      string // cluster context name this is associated with
	Popup        bool   // login was started from the OauthPopup window
	IssuerURL    string
	// PreviousOwnerID is the signed stateless owner present when login began.
	// The cross-site callback may omit its SameSite=Strict source cookie.
	PreviousOwnerID string
	// PreviousGeneration is the active browser generation paired with the
	// previous owner and is retained across a cookie-less OIDC callback.
	PreviousGeneration string
	createdAt          time.Time
}

// evictExpiredOidcStates removes entries from m whose createdAt timestamp is
// older than ttl. It is called by the background cleanup goroutine in
// createHeadlampHandler and is also used directly in tests so that both paths
// exercise the same production logic.
func evictExpiredOidcStates(m map[string]*OauthConfig, mu *sync.Mutex, ttl time.Duration) {
	cutoff := time.Now().Add(-ttl)

	mu.Lock()
	defer mu.Unlock()

	for state, entry := range m {
		if entry.createdAt.Before(cutoff) {
			delete(m, state)
		}
	}
}

// returns True if a regular (non-directory) file exists.
// Any error from os.Stat (not exist, permission denied, not a directory, ...)
// is treated as "does not exist", since info is nil in those cases.
func fileExists(filename string) bool {
	info, err := os.Stat(filename)
	if err != nil {
		return false
	}

	return !info.IsDir()
}

func mustReadFile(path string) []byte {
	data, err := os.ReadFile(path) //nolint:gosec // Path is validated/trusted configuration file path
	if err != nil {
		// Error Reading the file
		logger.Log(logger.LevelError, nil, err, "reading file")
		os.Exit(1)
	}

	return data
}

func mustWriteFile(path string, data []byte) {
	err := os.WriteFile(path, data, fs.FileMode(0o600))
	if err != nil {
		// Error writing the file
		logger.Log(logger.LevelError, nil, err, "writing file")
		os.Exit(1)
	}
}

func makeBaseURLReplacements(data []byte, baseURL string) []byte {
	replaceURL := baseURL
	if baseURL == "" {
		// We have to do the replace when baseURL == "" because of the case when
		//   someone first does a different baseURL. If we didn't it would stay stuck
		//   on that previous baseURL.
		replaceURL = "/"
	}

	// Replacement for headlampBaseUrl - matched from the known index.html content
	data = bytes.ReplaceAll(
		data,
		[]byte("headlampBaseUrl = __baseUrl__"),
		[]byte(fmt.Sprintf("headlampBaseUrl = '%s'", replaceURL)),
	)

	// Replace any resource that has "./" in it
	data = bytes.ReplaceAll(
		data,
		[]byte("./"),
		[]byte(fmt.Sprintf("%s/", baseURL)),
	)

	// Insert baseURL in css url() imports, they don't have "./" in them
	data = bytes.ReplaceAll(
		data,
		[]byte("url("),
		[]byte(fmt.Sprintf("url(%s/", baseURL)),
	)

	return data
}

// rewriteIndexHTML updates server-owned values in the index.html file.
func rewriteIndexHTML(staticDir string, baseURL string, productName string) error {
	indexBaseURL := path.Join(staticDir, "index.baseUrl.html")
	index := path.Join(staticDir, "index.html")

	// keep a copy of the untouched index.html file as the source for replacements
	if !fileExists(indexBaseURL) {
		d, err := os.ReadFile(index) //nolint:gosec // Path is inside the configured static dir
		if err != nil {
			return fmt.Errorf("reading index.html: %w", err)
		}

		//nolint:gosec // Path is inside the configured static dir
		if err := os.WriteFile(indexBaseURL, d, fs.FileMode(0o600)); err != nil {
			return fmt.Errorf("writing index.baseUrl.html: %w", err)
		}
	}

	// replace baseURL starting from the original copy, in case we run this multiple times
	data, err := os.ReadFile(indexBaseURL) //nolint:gosec // Path is inside the configured static dir
	if err != nil {
		return fmt.Errorf("reading index.baseUrl.html: %w", err)
	}

	output := makeBaseURLReplacements(data, baseURL)
	output = spa.ReplaceProductName(output, productName)

	//nolint:gosec // Path is inside the configured static dir
	if err := os.WriteFile(index, output, fs.FileMode(0o600)); err != nil {
		return fmt.Errorf("writing index.html: %w", err)
	}

	return nil
}

func getUrlScheme(r *http.Request) string {
	urlScheme := r.URL.Scheme
	if urlScheme == "" {
		// check proxy headers first
		fwdProto := auth.GetForwardedProto(r)

		switch {
		case fwdProto != "":
			urlScheme = fwdProto
		case strings.HasPrefix(r.Host, "localhost:") || r.TLS == nil:
			urlScheme = httpScheme
		default:
			urlScheme = httpsScheme
		}
	}

	return urlScheme
}

func getOidcCallbackURL(r *http.Request, config *HeadlampConfig) string {
	// If callback URL is configured, use it
	if config.OidcCallbackURL != "" {
		return config.OidcCallbackURL
	}

	// Otherwise, generate callback URL dynamically
	urlScheme := getUrlScheme(r)

	// Clean up + add the base URL to the redirect URL
	hostWithBaseURL := strings.Trim(r.Host, "/")
	baseURL := strings.Trim(config.BaseURL, "/")

	if baseURL != "" {
		hostWithBaseURL = hostWithBaseURL + "/" + baseURL
	}

	return fmt.Sprintf("%s://%s/oidc-callback", urlScheme, hostWithBaseURL)
}

func isCompactJWS(token string) bool {
	parts := strings.Split(token, ".")

	return len(parts) == 3 && parts[0] != "" && parts[1] != "" && parts[2] != ""
}

func sendOIDCLogoutRedirect(w http.ResponseWriter, r *http.Request, redirectURL string) {
	if r.Method == http.MethodPost {
		w.Header().Set("Content-Type", "application/json")

		if err := json.NewEncoder(w).Encode(map[string]string{"redirectURL": redirectURL}); err != nil {
			logger.Log(logger.LevelError, nil, err, "failed to encode OIDC logout redirect")
		}

		return
	}

	// redirectURL is either validated provider metadata or a server-generated same-origin URL.
	http.Redirect(w, r, redirectURL, http.StatusFound)
}

func getOIDCLogoutTransitionPath(baseURL, cluster string) string {
	return auth.GetOIDCLogoutCookiePath(baseURL, cluster) + "/redirect"
}

func createOIDCLogoutState(cluster, idToken string, now time.Time) string {
	expiresAt := strconv.FormatInt(now.Add(time.Minute).Unix(), 10)
	payload := expiresAt + ":" + uuid.NewString() + ":" + auth.EncodeClusterForURL(cluster)
	encodedPayload := base64.RawURLEncoding.EncodeToString([]byte(payload))
	mac := hmac.New(sha256.New, []byte(idToken))
	_, _ = mac.Write([]byte(encodedPayload))

	return encodedPayload + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func validateOIDCLogoutState(state, cluster, idToken string, now time.Time) bool {
	parts := strings.Split(state, ".")
	if len(parts) != 2 {
		return false
	}

	payload, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return false
	}

	payloadParts := strings.SplitN(string(payload), ":", 3)
	if len(payloadParts) != 3 || payloadParts[2] != auth.EncodeClusterForURL(cluster) {
		return false
	}

	expiresAt, err := strconv.ParseInt(payloadParts[0], 10, 64)
	if err != nil || now.Unix() > expiresAt || expiresAt > now.Add(time.Minute).Unix() {
		return false
	}

	signature, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return false
	}

	mac := hmac.New(sha256.New, []byte(idToken))
	_, _ = mac.Write([]byte(parts[0]))

	return hmac.Equal(signature, mac.Sum(nil))
}

func getOIDCPostLogoutRedirectURL(configuredCallbackURL, baseURL, cluster string) (string, bool) {
	callbackURL, err := url.Parse(configuredCallbackURL)
	if err != nil ||
		(callbackURL.Scheme != httpsScheme && callbackURL.Scheme != httpScheme) ||
		callbackURL.Hostname() == "" || callbackURL.User != nil {
		return "", false
	}

	baseURL = strings.TrimRight(baseURL, "/")
	callbackURL.Path = baseURL + "/encoded-clusters/" + auth.EncodeClusterForURL(cluster) + "/login"
	callbackURL.RawPath = ""
	callbackURL.RawQuery = ""
	callbackURL.Fragment = ""

	return callbackURL.String(), true
}

func parseOIDCEndSessionEndpoint(endpoint string) (*url.URL, error) {
	logoutURL, err := url.Parse(endpoint)
	if err != nil {
		return nil, fmt.Errorf("parse end_session_endpoint: %w", err)
	}

	if (logoutURL.Scheme != httpsScheme && logoutURL.Scheme != httpScheme) ||
		logoutURL.Hostname() == "" || logoutURL.User != nil {
		return nil, errors.New("end_session_endpoint must be an absolute HTTP(S) URL without userinfo")
	}

	if logoutURL.Scheme == httpScheme {
		hostname := strings.TrimSuffix(strings.ToLower(logoutURL.Hostname()), ".")

		ip := net.ParseIP(hostname)
		if hostname != "localhost" && (ip == nil || !ip.IsLoopback()) {
			return nil, errors.New("end_session_endpoint must use HTTPS unless it targets a loopback host")
		}
	}

	return logoutURL, nil
}

func redirectToOIDCProvider(w http.ResponseWriter, rawURL string) bool {
	redirectURL, err := url.Parse(rawURL)
	if err != nil || redirectURL.Host == "" ||
		(redirectURL.Scheme != "https" && redirectURL.Scheme != "http") ||
		redirectURL.User != nil {
		return false
	}

	w.Header().Set("Location", redirectURL.String())
	w.WriteHeader(http.StatusFound)

	return true
}

func getOIDCLogoutProvider(
	config *HeadlampConfig,
	r *http.Request,
	oidcAuthConfig *kubeconfig.OidcConfig,
) (*oidc.Provider, error) {
	ctx := r.Context()

	if config.Insecure {
		baseTransport, ok := http.DefaultTransport.(*http.Transport)
		if ok {
			tr := baseTransport.Clone()

			tlsCfg := &tls.Config{
				MinVersion:         tls.VersionTLS12,
				InsecureSkipVerify: true, //nolint:gosec // Insecure mode explicitly requested via config
			}
			if baseTransport.TLSClientConfig != nil {
				tlsCfg = baseTransport.TLSClientConfig.Clone()
				tlsCfg.InsecureSkipVerify = true
			}

			tr.TLSClientConfig = tlsCfg
			ctx = oidc.ClientContext(ctx, &http.Client{Transport: tr})
		}
	}

	ctx = auth.ConfigureTLSContext(ctx, oidcAuthConfig.SkipTLSVerify, oidcAuthConfig.CACert)
	if config.OidcValidatorIdpIssuerURL != "" {
		ctx = oidc.InsecureIssuerURLContext(ctx, config.OidcValidatorIdpIssuerURL)
	}

	ctx = auth.WithClientTimeout(ctx, oidcRequestTimeout)

	return oidc.NewProvider(ctx, oidcAuthConfig.IdpIssuerURL)
}

func getOIDCLogoutProviderURL(
	config *HeadlampConfig,
	r *http.Request,
	cluster string,
) (*url.URL, error) {
	kContext, err := config.KubeConfigStore.GetContext(cluster)
	if err != nil {
		return nil, fmt.Errorf("get context: %w", err)
	}

	oidcAuthConfig, err := kContext.OidcConfig()
	if err != nil {
		return nil, fmt.Errorf("get OIDC config: %w", err)
	}

	provider, err := getOIDCLogoutProvider(config, r, oidcAuthConfig)
	if err != nil {
		return nil, fmt.Errorf("get OIDC provider: %w", err)
	}

	var providerClaims struct {
		EndSessionEndpoint string `json:"end_session_endpoint"`
	}
	if err := provider.Claims(&providerClaims); err != nil {
		return nil, fmt.Errorf("get OIDC provider claims: %w", err)
	}

	if providerClaims.EndSessionEndpoint == "" {
		return nil, errors.New("OIDC provider does not advertise an end_session_endpoint")
	}

	logoutURL, err := parseOIDCEndSessionEndpoint(providerClaims.EndSessionEndpoint)
	if err != nil {
		return nil, err
	}

	query := logoutURL.Query()
	query.Set("client_id", oidcAuthConfig.ClientID)

	if postLogoutRedirectURL, ok := getOIDCPostLogoutRedirectURL(
		config.OidcCallbackURL, config.BaseURL, cluster,
	); ok {
		query.Set("post_logout_redirect_uri", postLogoutRedirectURL)
	}

	logoutURL.RawQuery = query.Encode()

	return logoutURL, nil
}

func serveWithNoCacheHeader(fs http.Handler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Add("Cache-Control", "no-cache")
		fs.ServeHTTP(w, r)
	}
}

// defaultHeadlampKubeConfigFile resolves kubeConfigDir without creating it and
// returns its managed config file path.
func watchManagedKubeconfig(
	ctx context.Context, config *HeadlampConfig, path string, skip func(kubeconfig.Context) bool,
) {
	policy, err := config.kubeConfigFilePolicy()
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "getting kubeconfig file policy")

		return
	}

	policy.LoadAndWatchFile(ctx, config.KubeConfigStore, path, kubeconfig.DynamicCluster, skip)
}

func defaultHeadlampKubeConfigFile(kubeConfigDir string) (string, error) {
	dir, err := cfg.KubeConfigsDir(kubeConfigDir)
	if err != nil {
		return "", err
	}

	return filepath.Join(dir, "config"), nil
}

// kubeConfigFilePolicy lazily constructs the process-wide policy from the
// configured persistence and administrator paths.
func (c *HeadlampConfig) kubeConfigFilePolicy() (*kubeconfig.FilePolicy, error) {
	c.filePolicyOnce.Do(func() {
		dir, err := cfg.KubeConfigsDir(c.KubeConfigDir)
		if err != nil {
			c.filePolicyErr = err

			return
		}

		c.kubeConfigPersistenceDir = dir
		// Keep callers that still derive a path from the embedded config on the
		// same selection, including startup loading.
		c.KubeConfigDir = dir

		c.filePolicy = kubeconfig.NewFilePolicy(filepath.Join(dir, "config"))
		if err := c.filePolicy.SetAdministratorPaths(c.KubeConfigPath); err != nil {
			c.filePolicyErr = err
			c.filePolicy = nil
		}
	})

	return c.filePolicy, c.filePolicyErr
}

func (c *HeadlampConfig) kubeConfigPersistenceFile() (string, error) {
	if _, err := c.kubeConfigFilePolicy(); err != nil {
		return "", err
	}

	return filepath.Join(c.kubeConfigPersistenceDir, "config"), nil
}

// addPluginRoutes adds plugin routes to a router.
// It serves plugin list base paths as json at "plugins".
// It serves plugin static files at "plugins/", "user-plugins/" and "static-plugins/".
// It disables caching and reloads plugin list base paths if not in-cluster.
func addPluginRoutes(config *HeadlampConfig, r *mux.Router) {
	// Delete plugin route.
	// This is only available when running locally.
	if !config.UseInCluster {
		addPluginDeleteRoute(config, r)
	}

	addPluginListRoute(config, r)

	// Plugin discovery, code, package metadata, and package assets are part of the
	// frontend bootstrap path. Browser development servers and desktop headless
	// browsers do not have Electron IPC credentials, and resource elements cannot
	// attach fetch headers. Keep these GET routes public; plugin mutation is gated
	// by the backend token in addPluginDeleteRoute.
	// Serve development plugins
	pluginHandler := http.StripPrefix(config.BaseURL+"/plugins/",
		spa.BrotliSidecars(config.PluginDir, http.FileServer(http.Dir(config.PluginDir))))
	// If we're running locally, then do not cache the plugins. This ensures that reloading them (development,
	// update) will actually get the new content.
	if !config.UseInCluster {
		pluginHandler = serveWithNoCacheHeader(pluginHandler)
	}

	r.PathPrefix("/plugins/").Handler(pluginHandler)

	// Serve user-installed plugins
	if config.UserPluginDir != "" {
		userPluginsHandler := http.StripPrefix(config.BaseURL+"/user-plugins/",
			spa.BrotliSidecars(config.UserPluginDir, http.FileServer(http.Dir(config.UserPluginDir))))
		if !config.UseInCluster {
			userPluginsHandler = serveWithNoCacheHeader(userPluginsHandler)
		}

		r.PathPrefix("/user-plugins/").Handler(userPluginsHandler)
	}

	// Serve shipped/static plugins
	if config.StaticPluginDir != "" {
		staticPluginsHandler := http.StripPrefix(config.BaseURL+"/static-plugins/",
			spa.BrotliSidecars(config.StaticPluginDir, http.FileServer(http.Dir(config.StaticPluginDir))))
		if !config.UseInCluster {
			staticPluginsHandler = serveWithNoCacheHeader(staticPluginsHandler)
		}

		r.PathPrefix("/static-plugins/").Handler(staticPluginsHandler)
	}
}

// addPluginDeleteRoute registers a DELETE endpoint handler at "/plugins/{name}" for plugin deletion.
// This endpoint is only available when running in local (non-cluster) mode.
func addPluginDeleteRoute(config *HeadlampConfig, r *mux.Router) {
	r.HandleFunc("/plugins/{name}", func(w http.ResponseWriter, r *http.Request) {
		ctx := r.Context()

		var span trace.Span

		pluginName := mux.Vars(r)["name"]

		// Get plugin type from query parameter (optional)
		pluginType := r.URL.Query().Get("type")

		// Start tracing for deletePlugin.
		if config.Telemetry != nil {
			_, span = telemetry.CreateSpan(ctx, r, "plugins", "deletePlugin",
				attribute.String("plugin.name", pluginName),
			)

			defer span.End()
		}

		// Increment deletion attempt metric
		if config.Telemetry != nil && config.Metrics != nil {
			config.Metrics.PluginDeleteCount.Add(ctx, 1)
		}

		logger.Log(logger.LevelInfo, nil, nil, "Received DELETE request for plugin: "+mux.Vars(r)["name"])

		if err := auth.CheckBackendToken(config.UseInCluster, w, r); err != nil {
			if config.TelemetryHandler != nil {
				config.TelemetryHandler.RecordError(span, err, "Invalid backend token")
			}

			logger.Log(logger.LevelWarn, nil, err, "Invalid backend token for DELETE /plugins/{name}")

			return
		}

		err := plugins.Delete(config.UserPluginDir, config.PluginDir, pluginName, pluginType)
		if err != nil {
			if config.TelemetryHandler != nil {
				config.TelemetryHandler.RecordError(span, err, "Failed to delete plugin")
			}

			logger.Log(logger.LevelError, nil, err, "Error deleting plugin: "+pluginName)

			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusInternalServerError)

			if err := json.NewEncoder(w).Encode(map[string]any{"success": false, "message": err.Error()}); err != nil {
				logger.Log(logger.LevelError, nil, err, "Error writing delete error response")
			}

			return
		}

		logger.Log(logger.LevelInfo, nil, nil, "Plugin deleted successfully: "+pluginName)

		w.Header().Set("Content-Type", "application/json")

		if err := json.NewEncoder(w).Encode(map[string]any{"success": true}); err != nil {
			logger.Log(logger.LevelError, nil, err, "Error writing delete response")
		}
	}).Methods("DELETE")
}

// addPluginListRoute registers a GET endpoint handler at "/plugins" that serves the list of available plugins.
// It handles Telemetry, metrics collection, and plugin list caching.
func addPluginListRoute(config *HeadlampConfig, r *mux.Router) {
	r.HandleFunc("/plugins", func(w http.ResponseWriter, r *http.Request) {
		ctx := r.Context()

		var span trace.Span

		// Start tracing for listPlugins.
		if config.Telemetry != nil {
			_, span = telemetry.CreateSpan(ctx, r, "plugins", "listPlugins")

			defer span.End()
		}

		// Increment metric for plugin loads
		if config.Telemetry != nil && config.Metrics != nil {
			config.Metrics.PluginLoadCount.Add(ctx, 1)
		}

		logger.Log(logger.LevelInfo, nil, nil, "Received GET request for plugin list")

		w.Header().Set("Content-Type", "application/json")

		pluginsList, err := config.Cache.Get(context.Background(), plugins.PluginListKey)
		if err != nil && errors.Is(err, cache.ErrNotFound) {
			pluginsList = []plugins.PluginMetadata{}

			if config.Telemetry != nil {
				span.SetAttributes(attribute.Int("plugins.count", 0))
			}
		} else if config.Telemetry != nil && pluginsList != nil {
			if list, ok := pluginsList.([]plugins.PluginMetadata); ok {
				span.SetAttributes(attribute.Int("plugins.count", len(list)))
			}
		}

		if err := json.NewEncoder(w).Encode(pluginsList); err != nil {
			logger.Log(logger.LevelError, nil, err, "encoding plugins base paths list")
		} else {
			// Notify that the client has requested the plugins list. So we can start sending
			// refresh requests.
			if err := config.Cache.Set(context.Background(), plugins.PluginCanSendRefreshKey, true); err != nil {
				config.TelemetryHandler.RecordError(span, err, "Failed to set plugin-can-send-refresh key")
				logger.Log(logger.LevelError, nil, err, "setting plugin-can-send-refresh key failed")
			} else if config.Telemetry != nil {
				span.SetStatus(codes.Ok, "Plugin list retrieved successfully")
			}
		}
	}).Methods("GET")
}

func readServiceAccountNamespace() (string, error) {
	data, err := os.ReadFile(serviceAccountNamespacePath)
	if err != nil {
		return "", fmt.Errorf("read service account namespace: %w", err)
	}

	return validateServiceAccountNamespace(data)
}

func validateServiceAccountNamespace(data []byte) (string, error) {
	namespace := strings.TrimSpace(string(data))
	if errs := validation.IsDNS1123Label(namespace); len(errs) > 0 {
		return "", fmt.Errorf("invalid service account namespace %q: %s", namespace, strings.Join(errs, "; "))
	}

	return namespace, nil
}

// startClusterDiscovery starts the enabled discovery sources. In-cluster, the pod's
// service account and namespace serve as the discovery root.
func startClusterDiscovery(ctx context.Context, config *HeadlampConfig) error {
	enabled := false
	for _, settings := range config.DiscoverySources {
		enabled = enabled || settings.Enabled
	}

	if !enabled {
		return nil
	}

	var (
		hubConfig    *rest.Config
		hubNamespace string
	)

	if config.UseInCluster {
		var err error

		hubConfig, err = rest.InClusterConfig()
		if err != nil {
			return fmt.Errorf("get in-cluster discovery config: %w", err)
		}

		hubNamespace, err = readServiceAccountNamespace()
		if err != nil {
			return fmt.Errorf("get discovery namespace: %w", err)
		}
	}

	return startDiscoverySources(ctx, config, clusterdiscovery.Options{HubConfig: hubConfig, HubNamespace: hubNamespace})
}

// globalOidcConfig assembles Headlamp's global OIDC settings for discovered clusters.
func globalOidcConfig(config *HeadlampConfig) *kubeconfig.OidcConfig {
	skipTLSVerify := config.OidcSkipTLSVerify

	var caCert *string

	if config.OidcCACert != "" {
		oidcCACert := config.OidcCACert
		caCert = &oidcCACert
	}

	return &kubeconfig.OidcConfig{
		ClientID:      config.OidcClientID,
		ClientSecret:  config.OidcClientSecret,
		IdpIssuerURL:  config.OidcIdpIssuerURL,
		Scopes:        config.OidcScopes,
		SkipTLSVerify: &skipTLSVerify,
		CACert:        caCert,
	}
}

// setupInClusterContext registers the pod's connection before loading mounted contexts.
func setupInClusterContext(config *HeadlampConfig) {
	config.discoveryHubClusterKey = ""
	if config.UnsafeUseServiceAccountToken {
		logger.Log(
			logger.LevelWarn,
			nil,
			nil,
			"UNSAFE: authenticating all users with the pod's service account token. "+
				"This disables per-user auth and is only safe behind an auth proxy.",
		)
	}

	inClusterContext, err := kubeconfig.GetInClusterContext(
		config.InClusterContextName,
		config.OidcIdpIssuerURL,
		config.OidcClientID, config.OidcClientSecret,
		strings.Join(config.OidcScopes, ","),
		config.OidcSkipTLSVerify,
		config.OidcCACert,
		config.OidcAPIProxy,
		config.OidcAPIProxyCACert,
		config.OidcAPIProxySkipTLSVerify,
		config.UnsafeUseServiceAccountToken,
		config.ServiceAccountTokenPath,
		config.OidcUseImpersonation,
	)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "Failed to get in-cluster context")

		return
	}

	registerInClusterContext(config, inClusterContext)
}

func registerInClusterContext(config *HeadlampConfig, inClusterContext *kubeconfig.Context) {
	if err := inClusterContext.SetupProxy(); err != nil {
		logger.Log(logger.LevelError, nil, err, "Failed to setup proxy for in-cluster context")

		return
	}

	if err := config.KubeConfigStore.AddContext(inClusterContext); err != nil {
		logger.Log(logger.LevelError, nil, err, "Failed to add in-cluster context")

		return
	}

	config.discoveryHubClusterKey = inClusterDiscoveryKey(inClusterContext)
}

// In-cluster discovery watches the pod's API server directly, even when the
// registered connection sends user requests through an OIDC API proxy.
func inClusterDiscoveryKey(hub *kubeconfig.Context) string {
	proxy, err := hub.APIProxy()
	if err != nil || proxy != nil {
		return ""
	}

	return clusterdiscovery.ManagementConnectionKey(hub)
}

// startupContextStore preserves administrator file-list precedence while keeping
// the first effective name in each file. Imports and mutations use the underlying store.
type startupContextStore struct{ kubeconfig.ContextStore }

func (s startupContextStore) AddContext(context *kubeconfig.Context) error {
	name, err := kubeconfig.EffectiveContextName(context)
	if err != nil {
		return err
	}

	if current, err := s.GetContext(name); err == nil &&
		((current.Source == kubeconfig.KubeConfig && current.KubeConfigPath != context.KubeConfigPath) ||
			(current.Source == kubeconfig.DynamicCluster && !current.Internal && current.KubeConfigPath != "")) {
		_, err = s.ReplaceContext(name, current, context)
		return err
	}

	return s.AddContextsIfAbsent([]*kubeconfig.Context{context})
}

func (s startupContextStore) AddContextsIfAbsent(contexts []*kubeconfig.Context) error {
	for _, context := range contexts {
		name, err := kubeconfig.EffectiveContextName(context)
		if err != nil {
			return err
		}

		if current, err := s.GetContext(name); err == nil && current.Source == kubeconfig.InCluster {
			if _, err := s.ReplaceContext(name, current, context); err != nil {
				return err
			}

			continue
		}

		if err := s.ContextStore.AddContextsIfAbsent([]*kubeconfig.Context{context}); err != nil &&
			!errors.Is(err, kubeconfig.ErrContextExists) {
			return err
		}
	}

	return nil
}

// administratorWatcherStore disables managed fallback in shared in-cluster mode.
type administratorWatcherStore struct{ kubeconfig.ContextStore }

func (administratorWatcherStore) ManagedFallbackEnabled() bool { return false }

func watcherContextStore(config *HeadlampConfig) kubeconfig.ContextStore {
	if config.UseInCluster {
		return administratorWatcherStore{config.KubeConfigStore}
	}

	return config.KubeConfigStore
}

// loadKubeConfigClusters loads clusters from the user-configured kubeconfig file.
// In-cluster Headlamp builds its context from the pod, so having no kubeconfig
// is expected behavior, not an error.
func loadKubeConfigClusters(config *HeadlampConfig, path string, skipFunc func(kubeconfig.Context) bool) {
	if path == "" {
		msg := "No kubeconfig set"
		if config.UseInCluster {
			msg = "No kubeconfig set, using only the in-cluster context"
		}

		logger.Log(logger.LevelInfo, nil, nil, msg)

		return
	}

	policy, err := config.kubeConfigFilePolicy()
	if err == nil {
		err = policy.CheckPaths(path, kubeconfig.KubeConfig)
	}

	if err == nil || errors.Is(err, kubeconfig.ErrPersistenceOverlap) {
		// Like kubectl, skip missing files in a path list. A path list without
		// any existing files is still reported below as not found. Overlap is
		// isolated per entry by the loader so unrelated administrator files load.
		if existing := kubeconfig.ExistingKubeConfigPaths(path); existing != "" {
			path = existing
		}

		loadErr := policy.LoadAndStoreKubeConfigs(
			startupContextStore{config.KubeConfigStore}, path, kubeconfig.KubeConfig, skipFunc,
		)
		if err != nil && !errors.Is(loadErr, kubeconfig.ErrPersistenceOverlap) {
			err = errors.Join(err, loadErr)
		} else {
			err = loadErr
		}
	}

	if err == nil {
		return
	}

	msg := "loading kubeconfig"

	if errors.Is(err, os.ErrNotExist) {
		msg = "kubeconfig not found, set -kubeconfig or the KUBECONFIG env var"
		if config.UseInCluster {
			msg = "kubeconfig not found, set -kubeconfig or HEADLAMP_CONFIG_KUBECONFIG and mount the file into the pod"
		}
	}

	logger.Log(logger.LevelError, map[string]string{"kubeconfig": path}, err, msg)
}

// loadDynamicClusters loads clusters that Headlamp itself persists when clusters are added at
// runtime. That file will only exist once such a cluster has been added, so a missing file is normal.
func loadDynamicClusters(config *HeadlampConfig, path string, skipFunc func(kubeconfig.Context) bool) {
	// Shared in-cluster deployments use stateless, caller-owned kubeconfigs.
	// Loading the desktop persistence file here would make its destinations
	// globally addressable and visible across users.
	if config.UseInCluster {
		if ignoredPath := ignoredDynamicKubeconfigPath(config.KubeConfigPath, path); ignoredPath != "" {
			logger.Log(logger.LevelWarn, map[string]string{"path": ignoredPath}, nil,
				"ignoring the dynamic cluster kubeconfig in in-cluster mode; "+
					"move it to a separate path and pass that path with -kubeconfig "+
					"to load it as a trusted kubeconfig")
		}

		return
	}

	if path == "" {
		return
	}

	if _, err := os.Stat(path); errors.Is(err, os.ErrNotExist) {
		logger.Log(logger.LevelInfo, map[string]string{"kubeconfig": path}, nil,
			"No kubeconfig for dynamically added clusters")

		return
	}

	policy, err := config.kubeConfigFilePolicy()
	if err == nil {
		err = policy.LoadAndStoreKubeConfig(
			startupContextStore{config.KubeConfigStore}, path, kubeconfig.DynamicCluster, skipFunc,
		)
	}

	if err != nil {
		logger.Log(logger.LevelError, map[string]string{"kubeconfig": path}, err,
			"loading the kubeconfig of dynamically added clusters")
	}
}

var legacyDynamicKubeconfigPath = "/home/headlamp/.config/Headlamp/kubeconfigs/config"

// ignoredDynamicKubeconfigPath returns an existing unconfigured dynamic
// kubeconfig path. It checks the historic in-cluster location too, because
// XDG_CONFIG_HOME can move the currently derived path.
func ignoredDynamicKubeconfigPath(kubeConfigPaths, dynamicPath string) string {
	for _, candidate := range []string{dynamicPath, legacyDynamicKubeconfigPath} {
		if candidate != "" && ignoredDynamicKubeconfig(kubeConfigPaths, candidate) {
			return candidate
		}
	}

	return ""
}

// ignoredDynamicKubeconfig reports whether the dynamic cluster kubeconfig
// exists but is not also one of the operator's -kubeconfig files.
func ignoredDynamicKubeconfig(kubeConfigPaths, dynamicPath string) bool {
	if dynamicPath == "" {
		return false
	}

	if _, err := os.Stat(dynamicPath); err != nil {
		return false
	}

	for _, configured := range filepath.SplitList(kubeConfigPaths) {
		if configured != "" && filepath.Clean(configured) == filepath.Clean(dynamicPath) {
			return false
		}
	}

	return true
}

// createHeadlampHandler builds the HTTP handler for config, registering all
// routes and middleware. With dynamic clusters enabled it also reports
// destination-policy denials through the metrics. ctx is the server lifetime
// and cancels background work.
//
//nolint:gocognit,funlen,gocyclo // Main router setup function wires all endpoints and middleware
func createHeadlampHandler(ctx context.Context, config *HeadlampConfig) http.Handler {
	if config.ClientsetCache == nil {
		config.ClientsetCache = k8cache.NewClientsetCache()
	}

	if config.EnableDynamicClusters {
		networkpolicy.SetDenialObserver(config.recordDynamicDestinationDenial)
	}

	kubeConfigPath := config.KubeConfigPath

	config.ServerCtx = ctx
	config.StaticPluginDir = os.Getenv("HEADLAMP_STATIC_PLUGINS_DIR")

	logger.Log(logger.LevelInfo, nil, nil, "Creating Headlamp handler")
	logger.Log(logger.LevelInfo, nil, nil, "Listen address: "+fmt.Sprintf("%s:%d", config.ListenAddr, config.Port))
	logger.Log(logger.LevelInfo, nil, nil, "Kubeconfig path: "+kubeConfigPath)
	logger.Log(logger.LevelInfo, nil, nil, "Static plugin dir: "+config.StaticPluginDir)
	logger.Log(logger.LevelInfo, nil, nil, "User plugins dir: "+config.UserPluginDir)
	logger.Log(logger.LevelInfo, nil, nil, "Plugins dir: "+config.PluginDir)
	logger.Log(logger.LevelInfo, nil, nil, "Dynamic clusters support: "+fmt.Sprint(config.EnableDynamicClusters))
	logger.Log(logger.LevelInfo, nil, nil, "Helm support: "+fmt.Sprint(config.EnableHelm))
	logger.Log(logger.LevelInfo, nil, nil, "Service proxy support: "+fmt.Sprint(config.serviceProxyEnabled()))
	logger.Log(logger.LevelInfo, nil, nil, "Proxy URLs: "+fmt.Sprint(config.ProxyURLs))
	logger.Log(logger.LevelInfo, nil, nil, "TLS certificate path: "+config.TLSCertPath)
	logger.Log(logger.LevelInfo, nil, nil, "TLS key path: "+config.TLSKeyPath)
	logger.Log(logger.LevelInfo, nil, nil, "me Username Paths: "+config.MeUsernamePaths)
	logger.Log(logger.LevelInfo, nil, nil, "me Email Paths: "+config.MeEmailPaths)
	logger.Log(logger.LevelInfo, nil, nil, "me Groups Paths: "+config.MeGroupsPaths)
	logger.Log(logger.LevelInfo, nil, nil, "me User Info URL: "+config.MeUserInfoURL)
	logger.Log(logger.LevelInfo, nil, nil, "Base URL: "+config.BaseURL)
	logger.Log(logger.LevelInfo, nil, nil, "Session TTL: "+fmt.Sprint(config.SessionTTL))
	logger.Log(logger.LevelInfo, nil, nil, "Use In Cluster: "+fmt.Sprint(config.UseInCluster))
	logger.Log(logger.LevelInfo, nil, nil, "Watch Plugins Changes: "+fmt.Sprint(config.WatchPluginsChanges))

	plugins.PopulatePluginsCache(config.StaticPluginDir, config.UserPluginDir, config.PluginDir, config.Cache)

	skipFunc := kubeconfig.SkipKubeContextInCommaSeparatedString(config.SkippedKubeContexts)

	if !config.UseInCluster || config.WatchPluginsChanges {
		// in-cluster mode is unlikely to want reloading plugins.
		pluginEventChan := make(chan string)
		go plugins.Watch(ctx, config.PluginDir, pluginEventChan)

		// Watch user-plugins directory for catalog-installed plugins
		if config.UserPluginDir != "" {
			userPluginEventChan := make(chan string)
			go plugins.Watch(ctx, config.UserPluginDir, userPluginEventChan)
			// Merge both event channels into one
			go func() {
				for event := range userPluginEventChan {
					pluginEventChan <- event
				}
			}()
		}

		go plugins.HandlePluginEvents(
			config.StaticPluginDir,
			config.UserPluginDir,
			config.PluginDir,
			pluginEventChan,
			config.Cache,
		)
	}

	// In-cluster
	if config.UseInCluster {
		setupInClusterContext(config)
	}

	if config.StaticDir != "" {
		if err := rewriteIndexHTML(config.StaticDir, config.BaseURL, config.AppName); err != nil {
			logger.Log(logger.LevelError, nil, err, "rewriting index.html")
			// os.Exit skips deferred cleanup, so remove the static files copy first.
			config.removeStaticFilesCopy()
			os.Exit(1)
		}
	}

	// For when using a base-url, like "/headlamp" with a reverse proxy.
	var r *mux.Router
	if config.BaseURL == "" {
		r = mux.NewRouter()
	} else {
		baseRoute := mux.NewRouter()
		r = baseRoute.PathPrefix(config.BaseURL).Subrouter()
	}

	if config.Telemetry != nil && config.Metrics != nil {
		r.Use(telemetry.TracingMiddleware("headlamp-server"))
		r.Use(config.Metrics.RequestCounterMiddleware)
	}

	logger.Log(logger.LevelInfo, nil, nil, "*** Headlamp Server ***")
	logger.Log(logger.LevelInfo, nil, nil, "  API Routers:")

	// load kubeConfig clusters
	loadKubeConfigClusters(config, kubeConfigPath, skipFunc)

	// Watch a configured kubeconfig and its credential files, including one
	// mounted in in-cluster mode. Missing paths remain configured watches so a
	// deletion is reconciled and a file that appears later is loaded.
	// It reloads once before returning, so dynamic clusters loaded below still
	// replace contexts of the same name.
	if !config.UseInCluster || kubeConfigPath != "" {
		policy, err := config.kubeConfigFilePolicy()
		if err != nil {
			logger.Log(logger.LevelError, nil, err, "getting kubeconfig file policy")
		} else {
			policy.LoadAndWatchFiles(
				ctx, watcherContextStore(config), kubeConfigPath, kubeconfig.KubeConfig, skipFunc,
			)
		}
	}

	// Prometheus metrics endpoint
	// to enable this endpoint, run command run-backend-with-metrics
	// or set the environment variable HEADLAMP_CONFIG_METRICS_ENABLED=true
	if config.Metrics != nil && config.TelemetryConfig.MetricsEnabled != nil && *config.TelemetryConfig.MetricsEnabled {
		r.Handle("/metrics", promhttp.Handler())
		logger.Log(logger.LevelInfo, nil, nil, "prometheus metrics endpoint: /metrics")
	}

	// load dynamic clusters
	kubeConfigPersistenceFile, err := defaultHeadlampKubeConfigFile(config.KubeConfigDir)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "getting default kubeconfig persistence file")
	} else {
		loadDynamicClusters(config, kubeConfigPersistenceFile, skipFunc)

		// Start even when persistence is absent so the first import and later credential rotations are observed.
		if !config.UseInCluster {
			watchManagedKubeconfig(ctx, config, kubeConfigPersistenceFile, skipFunc)
		}
	}

	addPluginRoutes(config, r)

	// Setup port forwarding handlers.
	r.Handle(
		"/clusters/{clusterName}/portforward",
		auth.NewBackendTokenMiddleware(config.UseInCluster)(http.HandlerFunc(config.portForwardRequestHandler)),
	).Methods("POST")

	r.Handle(
		"/clusters/{clusterName}/portforward",
		auth.NewBackendTokenMiddleware(config.UseInCluster)(http.HandlerFunc(config.portForwardRequestHandler)),
	).Methods("DELETE")

	r.Handle(
		"/clusters/{clusterName}/portforward/list",
		auth.NewBackendTokenMiddleware(config.UseInCluster)(http.HandlerFunc(config.portForwardRequestHandler)),
	).Methods("GET")
	r.Handle(
		"/clusters/{clusterName}/portforward",
		auth.NewBackendTokenMiddleware(config.UseInCluster)(http.HandlerFunc(config.portForwardRequestHandler)),
	).Methods("GET")

	// Expose user info so the frontend can show the current user in the top bar using the per-cluster auth cookie.
	r.Handle("/clusters/{clusterName}/me", config.authenticatedHandler(
		auth.HandleMe(auth.MeHandlerOptions{
			UsernamePaths:           config.MeUsernamePaths,
			EmailPaths:              config.MeEmailPaths,
			GroupsPaths:             config.MeGroupsPaths,
			UserInfoURL:             config.MeUserInfoURL,
			BaseURL:                 config.BaseURL,
			ProxyAuthEnabled:        config.ProxyAuthEnabled,
			ProxyAuthUsernameHeader: config.ProxyAuthUsernameHeader,
			ProxyAuthGroupHeader:    config.ProxyAuthGroupHeader,
			ProxyAuthEmailHeader:    config.ProxyAuthEmailHeader,
		}),
	)).Methods("GET")

	r.Handle("/encoded-clusters/{encodedClusterName}/oidc-logout",
		config.authenticatedHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
			if err != nil || mediaType != "application/json" {
				http.Error(w, "Content-Type must be application/json", http.StatusUnsupportedMediaType)
				return
			}

			cluster, err := auth.DecodeClusterFromURL(mux.Vars(r)["encodedClusterName"])
			if err != nil {
				http.Error(w, "Invalid cluster name", http.StatusBadRequest)
				return
			}

			_, err = config.KubeConfigStore.GetContext(cluster)
			if err != nil {
				logger.Log(logger.LevelError, map[string]string{logFieldCluster: cluster},
					err, "failed to get context for oidc logout")
				http.NotFound(w, r)

				return
			}

			if config.OidcSkipLogout {
				logger.Log(logger.LevelInfo, map[string]string{logFieldCluster: cluster},
					nil, "oidc-logout: disabled, clearing cookie and redirecting")
				auth.ClearTokenCookie(w, r, cluster, config.BaseURL)
				auth.ClearIDTokenCookie(w, r, cluster, config.BaseURL)
				baseURL := strings.TrimRight(config.BaseURL, "/")
				sendOIDCLogoutRedirect(w, r,
					fmt.Sprintf("%s/encoded-clusters/%s/login", baseURL, auth.EncodeClusterForURL(cluster)))

				return
			}

			idToken, idTokenErr := auth.GetIDTokenFromCookie(r, cluster)
			if idTokenErr != nil && !errors.Is(idTokenErr, http.ErrNoCookie) {
				logger.Log(logger.LevelError, map[string]string{logFieldCluster: cluster},
					idTokenErr, "failed to get ID token from cookie")
			}

			if idToken != "" {
				if err := auth.SetIDTokenCookie(w, r, cluster, idToken, config.BaseURL, 60); err != nil {
					logger.Log(logger.LevelError, map[string]string{logFieldCluster: cluster},
						err, "failed to shorten ID token cookie lifetime for logout")
				}
			}

			auth.ClearTokenCookie(w, r, cluster, config.BaseURL)

			if idToken == "" {
				logoutURL, err := getOIDCLogoutProviderURL(config, r, cluster)
				if err != nil {
					logger.Log(logger.LevelError, map[string]string{logFieldCluster: cluster},
						err, "failed to prepare OIDC provider logout redirect")
					sendOIDCLogoutRedirect(w, r, strings.TrimRight(config.BaseURL, "/")+"/")

					return
				}

				sendOIDCLogoutRedirect(w, r, logoutURL.String())

				return
			}

			state := createOIDCLogoutState(cluster, idToken, time.Now())
			redirectPath := getOIDCLogoutTransitionPath(config.BaseURL, cluster)
			redirectURL := fmt.Sprintf("%s?state=%s", redirectPath, url.QueryEscape(state))
			sendOIDCLogoutRedirect(w, r, redirectURL)
		}))).Methods(http.MethodPost)
	r.HandleFunc("/encoded-clusters/{encodedClusterName}/oidc-logout", func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
	})
	r.HandleFunc("/encoded-clusters/{encodedClusterName}/oidc-logout/redirect",
		func(w http.ResponseWriter, r *http.Request) {
			cluster, err := auth.DecodeClusterFromURL(mux.Vars(r)["encodedClusterName"])
			if err != nil {
				http.Error(w, "Invalid cluster name", http.StatusBadRequest)
				return
			}

			idToken, idTokenErr := auth.GetIDTokenFromCookie(r, cluster)
			if idTokenErr != nil || idToken == "" ||
				!validateOIDCLogoutState(r.URL.Query().Get("state"), cluster, idToken, time.Now()) {
				http.Error(w, "Invalid OIDC logout transition", http.StatusBadRequest)
				return
			}

			logoutURL, err := getOIDCLogoutProviderURL(config, r, cluster)
			if err != nil {
				logger.Log(logger.LevelError, map[string]string{logFieldCluster: cluster},
					err, "failed to prepare OIDC provider logout redirect")
				auth.ClearIDTokenCookie(w, r, cluster, config.BaseURL)
				http.Redirect(w, r, strings.TrimRight(config.BaseURL, "/")+"/", http.StatusFound)

				return
			}

			auth.ClearIDTokenCookie(w, r, cluster, config.BaseURL)

			query := logoutURL.Query()
			query.Set("id_token_hint", idToken)

			logoutURL.RawQuery = query.Encode()

			http.Redirect(w, r, logoutURL.String(), http.StatusFound)
		}).Methods(http.MethodGet)

	config.handleClusterRequests(r)

	externalProxyHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		proxyURL := r.Header.Get("proxy-to")
		if proxyURL == "" && r.Header.Get("Forward-to") != "" {
			proxyURL = r.Header.Get("Forward-to")
		}

		if proxyURL == "" {
			logger.Log(logger.LevelError, map[string]string{"proxyURL": proxyURL},
				errors.New("proxy URL is empty"), "proxy URL is empty")
			http.Error(w, "proxy URL is empty", http.StatusBadRequest)

			return
		}

		url, err := url.Parse(proxyURL)
		if err != nil {
			logger.Log(logger.LevelError, map[string]string{"proxyURL": proxyURL},
				err, "The provided proxy URL is invalid")
			http.Error(w, fmt.Sprintf("The provided proxy URL is invalid: %v", err), http.StatusBadRequest)

			return
		}

		isURLContainedInProxyURLs, err := config.proxyURLAllowed(url.String())
		if err != nil {
			logger.Log(logger.LevelError, map[string]string{"proxyURL": proxyURL}, err, "compiling proxy URL patterns")
			http.Error(w, "failed to compile proxy URL patterns", http.StatusInternalServerError)

			return
		}

		if !isURLContainedInProxyURLs {
			logger.Log(logger.LevelError, nil, err, "no allowed proxy url match, request denied")
			http.Error(w, "no allowed proxy url match, request denied ", http.StatusBadRequest)

			return
		}

		proxyCtx, cancel := context.WithTimeout(r.Context(), externalProxyTimeout)
		defer cancel()

		//nolint:gosec // Target URL is validated against allowed proxy URLs whitelist
		proxyReq, err := http.NewRequestWithContext(proxyCtx, r.Method, proxyURL, r.Body)
		if err != nil {
			logger.Log(logger.LevelError, nil, err, "creating request")
			http.Error(w, err.Error(), http.StatusInternalServerError)

			return
		}

		proxyReq.Header = make(http.Header)
		for h, val := range r.Header {
			proxyReq.Header[h] = val
		}

		// Don't leak the caller's credentials or Headlamp's own auth/routing
		// headers to the (external) proxy target. The target only needs the
		// proxied request, not the user's Kubernetes token or Headlamp's secrets.
		clearRequestAuthorization(proxyReq)
		clearConfiguredProxyTokenHeader(proxyReq, config.ProxyAuthTokenHeader)
		proxyReq.Header.Del("X-HEADLAMP_BACKEND-TOKEN")
		proxyReq.Header.Del("proxy-to")
		proxyReq.Header.Del("Forward-to")

		// Headlamp's own auth cookies must never reach this target: they are scoped to the
		// whole deployment (see auth.GetCookiePath), so a single request carries every
		// cluster's auth token, and this handler forwards to an operator-configured but
		// otherwise arbitrary external URL -- not one of our own cluster API servers. Only
		// those cookies are stripped; a caller's own cookies for that external destination are
		// still forwarded, since the caller put them there for a reason this handler does not
		// own.
		proxyReq.Header.Del("Cookie")

		for _, cookie := range auth.FilterAuthCookies(r) {
			proxyReq.AddCookie(cookie)
		}

		// Disable caching
		w.Header().Set("Cache-Control", "no-cache, private, max-age=0")
		w.Header().Set("Expires", time.Unix(0, 0).Format(http.TimeFormat))
		w.Header().Set("Pragma", "no-cache")
		w.Header().Set("X-Accel-Expires", "0")

		client := http.Client{
			// The initial proxyURL is checked against the allowed proxy URLs above, but the
			// default client follows redirects without re-checking them. Re-validate every
			// redirect target so a response can't send the proxy to a non-allowed URL.
			CheckRedirect: func(redirectReq *http.Request, via []*http.Request) error {
				if len(via) >= maxProxyRedirects {
					return fmt.Errorf("stopped after %d redirects", maxProxyRedirects)
				}

				redirectAllowed, err := config.proxyURLAllowed(redirectReq.URL.String())
				if err != nil {
					return fmt.Errorf("compiling proxy URL patterns: %w", err)
				}

				if !redirectAllowed {
					return fmt.Errorf("redirect target %q is not in the allowed proxy URLs", redirectReq.URL.String())
				}

				return nil
			},
		}

		//nolint:gosec // Target URL and any redirects are validated against the allowed proxy URLs whitelist
		resp, err := client.Do(proxyReq)
		if err != nil {
			logger.Log(logger.LevelError, nil, err, "making request")
			http.Error(w, err.Error(), http.StatusBadGateway)

			return
		}

		defer func() { _ = resp.Body.Close() }()

		// Check that the server actually sent compressed data
		var reader io.ReadCloser

		switch resp.Header.Get("Content-Encoding") {
		case "gzip":
			reader, err = gzip.NewReader(resp.Body)
			if err != nil {
				logger.Log(logger.LevelError, nil, err, "reading gzip response")
				http.Error(w, err.Error(), http.StatusInternalServerError)

				return
			}

			defer func() { _ = reader.Close() }()
		default:
			reader = resp.Body
		}

		// Read the first chunk before committing the response so early upstream
		// failures can still return a 502 instead of an empty success response.
		firstChunk := make([]byte, 32*1024)

		n, readErr := reader.Read(firstChunk)
		if readErr != nil && !errors.Is(readErr, io.EOF) && n == 0 {
			logger.Log(logger.LevelError, nil, readErr, "reading response")
			http.Error(w, readErr.Error(), http.StatusBadGateway)

			return
		}

		if contentType := resp.Header.Get("Content-Type"); contentType != "" {
			w.Header().Set("Content-Type", contentType)
		}

		// Reject early if Content-Length exceeds the maximum allowed size.
		if resp.ContentLength > maxProxyResponseSize {
			logger.Log(logger.LevelError, nil, nil, "proxy response exceeded maximum allowed size (Content-Length)")
			http.Error(w, "response too large", http.StatusBadGateway)

			return
		}

		w.WriteHeader(resp.StatusCode)

		// Stream the body, putting the already-read first chunk back in front of
		// the reader so a single size limit covers the whole response. The limit
		// prevents memory exhaustion and decompression bombs; if the length is
		// unknown and the limit is reached, the response is truncated.
		body := io.MultiReader(bytes.NewReader(firstChunk[:n]), reader)
		if _, err := io.Copy(w, io.LimitReader(body, maxProxyResponseSize)); err != nil {
			logger.Log(logger.LevelError, nil, err, "streaming response")

			return
		}
	})
	r.Handle("/externalproxy", config.authenticatedHandler(externalProxyHandler))

	// Configuration
	r.Handle("/config", config.authenticatedHandler(
		http.HandlerFunc(config.getConfig))).Methods("GET")

	// Auth token management
	r.Handle("/auth/set-token", config.authenticatedHandler(
		http.HandlerFunc(config.handleSetToken))).Methods("POST")

	// Websocket connections
	if config.Multiplexer != nil {
		r.Handle("/wsMultiplexer", config.authenticatedHandler(
			http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				processWebSocketProtocolHeader(r)
				config.normalizeMultiplexerHandshakeCredentials(r)
				resolver := config.multiplexerOwnerResolver(r)
				r = r.WithContext(context.WithValue(
					r.Context(),
					multiplexerOwnerResolverKey{},
					resolver,
				))
				config.Multiplexer.HandleClientWebSocket(w, r)
			}),
		))
	}

	config.addClusterSetupRoute(r)

	var (
		oauthRequestMap = make(map[string]*OauthConfig)
		oauthMu         sync.Mutex
	)

	// Evict OIDC state entries that were never completed (e.g. the user closed
	// the browser tab before finishing the auth flow). Without this, every
	// abandoned /oidc request would leak an OauthConfig in memory forever.
	go func() {
		ticker := time.NewTicker(OidcStateTTL / 2)
		defer ticker.Stop()

		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				evictExpiredOidcStates(oauthRequestMap, &oauthMu, OidcStateTTL)
			}
		}
	}()

	r.HandleFunc("/oidc", func(w http.ResponseWriter, r *http.Request) {
		ctx := context.Background()
		cluster := r.URL.Query().Get("cluster")

		if config.Insecure {
			baseTransport, ok := http.DefaultTransport.(*http.Transport)
			if !ok {
				err := errors.New("http.DefaultTransport is not an *http.Transport")
				logger.Log(logger.LevelError, map[string]string{logFieldCluster: cluster},
					err, "failed to configure insecure oidc client transport")
				http.Error(w, "Failed to configure oidc transport", http.StatusInternalServerError)

				return
			}

			tr := baseTransport.Clone()

			tlsCfg := &tls.Config{
				MinVersion:         tls.VersionTLS12,
				InsecureSkipVerify: true, //nolint:gosec // Insecure mode explicitly requested via config
			}
			if baseTransport.TLSClientConfig != nil {
				tlsCfg = baseTransport.TLSClientConfig.Clone()
				tlsCfg.InsecureSkipVerify = true
			}

			tr.TLSClientConfig = tlsCfg
			InsecureClient := &http.Client{Transport: tr}
			ctx = oidc.ClientContext(ctx, InsecureClient)
		}

		kContext, err := config.KubeConfigStore.GetContext(cluster)
		if err != nil {
			logger.Log(logger.LevelError, map[string]string{logFieldCluster: cluster},
				err, "failed to get context")

			http.NotFound(w, r)

			return
		}

		oidcAuthConfig, err := kContext.OidcConfig()
		if err != nil {
			// Avoid the noise in the pod log while accessing Headlamp using Service Token
			if config.OidcIdpIssuerURL != "" {
				logger.Log(logger.LevelError, map[string]string{logFieldCluster: cluster},
					err, "failed to get oidc config")
			}

			http.Error(w, err.Error(), http.StatusInternalServerError)

			return
		}

		ctx = auth.ConfigureTLSContext(ctx, oidcAuthConfig.SkipTLSVerify, oidcAuthConfig.CACert)

		if config.OidcValidatorIdpIssuerURL != "" {
			ctx = oidc.InsecureIssuerURLContext(ctx, config.OidcValidatorIdpIssuerURL)
		}

		// ctx is kept in the oauth config and reused by the callback, so the timeout goes on
		// its HTTP client and not on the context.
		ctx = auth.WithClientTimeout(ctx, oidcRequestTimeout)

		provider, err := oidc.NewProvider(ctx, oidcAuthConfig.IdpIssuerURL)
		if err != nil {
			logger.Log(logger.LevelError, map[string]string{"idpIssuerURL": oidcAuthConfig.IdpIssuerURL},
				err, "failed to get provider")

			http.Error(w, err.Error(), http.StatusInternalServerError)

			return
		}

		validatorClientID := oidcAuthConfig.ClientID
		if config.OidcValidatorClientID != "" {
			validatorClientID = config.OidcValidatorClientID
		}

		oidcConfig := &oidc.Config{
			ClientID: validatorClientID,
		}

		verifier := provider.Verifier(oidcConfig)
		oauthConfig := &oauth2.Config{
			ClientID:     oidcAuthConfig.ClientID,
			ClientSecret: oidcAuthConfig.ClientSecret,
			Endpoint:     provider.Endpoint(),
			RedirectURL:  getOidcCallbackURL(r, config),
			Scopes:       append([]string{oidc.ScopeOpenID}, oidcAuthConfig.Scopes...),
		}

		// state should be unique per request, cryptographically secure random, url safe
		stateReader := config.oidcStateReader
		if stateReader == nil {
			stateReader = rand.Reader
		}

		state, err := generateOidcState(stateReader)
		if err != nil {
			logger.Log(logger.LevelError, map[string]string{logFieldCluster: cluster}, err, "failed to generate OIDC state")
			http.Error(w, "failed to generate OIDC state", http.StatusInternalServerError)

			return
		}

		entry := &OauthConfig{
			Config:             oauthConfig,
			Verifier:           verifier,
			Ctx:                ctx,
			Cluster:            cluster,
			Popup:              r.URL.Query().Get("popup") == "true",
			IssuerURL:          oidcAuthConfig.IdpIssuerURL,
			PreviousOwnerID:    dynamicOwnerSessionID(r),
			PreviousGeneration: dynamicOwnerGeneration(r),
			createdAt:          time.Now(),
		}

		var authURL string

		if config.OidcUsePKCE {
			entry.CodeVerifier = oauth2.GenerateVerifier()
			authURL = oauthConfig.AuthCodeURL(state, oauth2.S256ChallengeOption(entry.CodeVerifier))
		} else {
			authURL = oauthConfig.AuthCodeURL(state)
		}

		// Store the request config keyed by state for callback handling
		oauthMu.Lock()
		oauthRequestMap[state] = entry
		oauthMu.Unlock()

		if !redirectToOIDCProvider(w, authURL) {
			http.Error(w, "Invalid OIDC authorization URL", http.StatusBadGateway)
		}
	}).Queries("cluster", "{cluster}")

	r.Handle("/drain-node",
		config.authenticatedHandler(http.HandlerFunc(config.handleNodeDrain))).Methods("POST")
	r.Handle("/drain-node-status",
		config.authenticatedHandler(http.HandlerFunc(
			config.handleNodeDrainStatus))).Methods("GET").Queries("cluster", "{cluster}", "nodeName", "{node}")

	r.HandleFunc("/oidc-callback", func(w http.ResponseWriter, r *http.Request) {
		// Shadow createHeadlampHandler's outer-scope err so any log call in
		// this handler is guaranteed to reference this closure's err and
		// never the startup kubeconfig-load error. See issue #4839.
		var err error

		state := r.URL.Query().Get("state")

		if state == "" {
			logger.Log(logger.LevelError, nil, nil, "invalid request state is empty")
			http.Error(w, "invalid request state is empty", http.StatusBadRequest)

			return
		}

		oauthMu.Lock()

		oauthConfig, ok := oauthRequestMap[state]
		if ok {
			// We have a copy of the oauthConfig, we can delete the map entry now
			delete(oauthRequestMap, state)
		}

		oauthMu.Unlock()

		if !ok {
			http.Error(w, "invalid request", http.StatusBadRequest)
			return
		}

		var oauth2Token *oauth2.Token

		// Exchange authorization code for token, with or without PKCE
		if config.OidcUsePKCE && oauthConfig.CodeVerifier != "" {
			// Use PKCE code verifier for token exchange
			oauth2Token, err = oauthConfig.Config.Exchange(
				oauthConfig.Ctx,
				r.URL.Query().Get("code"),
				oauth2.SetAuthURLParam("code_verifier", oauthConfig.CodeVerifier),
			)
		} else {
			// Standard token exchange without PKCE
			oauth2Token, err = oauthConfig.Config.Exchange(
				oauthConfig.Ctx,
				r.URL.Query().Get("code"),
			)
		}

		if err != nil {
			logger.Log(logger.LevelError, nil, err, "failed to exchange token")
			http.Error(w, "Failed to exchange token: "+err.Error(), http.StatusInternalServerError)

			return
		}

		rawIDToken, _ := oauth2Token.Extra("id_token").(string)

		rawUserToken := rawIDToken
		if config.OidcUseAccessToken {
			rawUserToken = oauth2Token.AccessToken
			if rawUserToken == "" {
				logger.Log(logger.LevelError, nil, err, "no access_token field in oauth2 token")
				http.Error(w, "No access_token field in oauth2 token.", http.StatusInternalServerError)

				return
			}
		}

		tokenToVerify := rawUserToken
		if !isCompactJWS(tokenToVerify) {
			tokenToVerify = rawIDToken
		}

		if tokenToVerify == "" {
			logger.Log(logger.LevelError, nil, err, "no id_token field in oauth2 token")
			http.Error(w, "No id_token field in oauth2 token.", http.StatusInternalServerError)

			return
		}

		idToken, err := oauthConfig.Verifier.Verify(oauthConfig.Ctx, tokenToVerify)
		if err != nil {
			logger.Log(logger.LevelError, nil, err, "failed to verify ID Token")
			http.Error(w, "Failed to verify ID Token: "+err.Error(), http.StatusInternalServerError)

			return
		}

		resp := struct {
			OAuth2Token   *oauth2.Token
			IDTokenClaims *json.RawMessage // ID Token payload is just JSON.
		}{oauth2Token, new(json.RawMessage)}

		if err := idToken.Claims(&resp.IDTokenClaims); err != nil {
			logger.Log(logger.LevelError, nil, err, "failed to get id token claims")
			http.Error(w, err.Error(), http.StatusInternalServerError)

			return
		}

		if err := config.Cache.Set(context.Background(),
			fmt.Sprintf("oidc-token-%s", rawUserToken), oauth2Token.RefreshToken); err != nil {
			logger.Log(logger.LevelError, nil, err, "failed to cache refresh token")
			http.Error(w, "Failed to cache refresh token: "+err.Error(), http.StatusInternalServerError)

			return
		}

		if err := auth.CacheOIDCRefreshOwner(
			context.Background(),
			config.Cache,
			rawUserToken,
			oauthConfig.Config.ClientID,
			oauthConfig.IssuerURL,
			time.Duration(config.SessionTTL)*time.Second,
		); err != nil {
			logger.Log(logger.LevelError, nil, err, "failed to bind refresh token")
			http.Error(w, "Failed to bind refresh token: "+err.Error(), http.StatusInternalServerError)

			return
		}

		if err := auth.CacheIDToken(
			context.Background(),
			config.Cache,
			rawUserToken,
			rawIDToken,
			time.Duration(config.SessionTTL)*time.Second,
		); err != nil {
			logger.Log(logger.LevelError, nil, err, "failed to cache ID token")
			http.Error(w, "Failed to cache ID token: "+err.Error(), http.StatusInternalServerError)

			return
		}

		var redirectURL string
		if config.DevMode {
			redirectURL = "http://localhost:3000/"
		} else {
			redirectURL = "/"
		}

		baseURL := strings.Trim(config.BaseURL, "/")
		if baseURL != "" {
			redirectURL += baseURL + "/"
		}

		// The cookie's path is only widened to the whole deployment when impersonation
		// applies to this cluster (see auth.GetCookiePath); an unknown context does not.
		callbackKContext, _ := config.KubeConfigStore.GetContext(oauthConfig.Cluster)
		useDeploymentCookieScope := config.shouldUseImpersonationForContext(callbackKContext)

		// Set auth cookie
		if err := auth.SetTokenCookie(w, r, oauthConfig.Cluster, rawUserToken, config.BaseURL,
			config.SessionTTL, useDeploymentCookieScope); err != nil {
			logger.Log(logger.LevelError, map[string]string{logFieldCluster: oauthConfig.Cluster},
				err, "failed to retain authentication token")
			http.Error(w, "Authentication token exceeds cookie storage limit", http.StatusRequestEntityTooLarge)

			return
		}

		// The login may belong to a different account. Expire the owner session
		// even when SameSite omitted it and fence every stale multiplexer
		// handshake before returning success.
		config.invalidateDynamicOwnerState(
			w, r, true, oauthConfig.PreviousOwnerID, oauthConfig.PreviousGeneration)

		if config.OidcUseTokenBroadcast {
			auth.BroadcastOIDCToken(auth.BroadcastOIDCTokenParams{
				Writer:               w,
				Request:              r,
				KubeConfigStore:      config.KubeConfigStore,
				SourceCluster:        oauthConfig.Cluster,
				Token:                rawUserToken,
				BaseURL:              config.BaseURL,
				SessionTTL:           config.SessionTTL,
				OidcUseImpersonation: config.OidcUseImpersonation,
			})
		}

		if err := auth.SetIDTokenCookie(
			w, r, oauthConfig.Cluster, rawIDToken, config.BaseURL, config.SessionTTL,
		); err != nil {
			logger.Log(logger.LevelWarn, map[string]string{logFieldCluster: oauthConfig.Cluster},
				err, "failed to retain ID token for provider logout")
		}

		redirectURL += "auth?cluster=" + url.QueryEscape(oauthConfig.Cluster)
		if oauthConfig.Popup {
			redirectURL += "&popup=true"
		}

		http.Redirect(w, r, redirectURL, http.StatusSeeOther)
	})

	// Serve the frontend if needed
	if spa.UseEmbeddedFiles {
		r.PathPrefix("/").Handler(spa.NewEmbeddedHandlerWithProductName(
			spa.StaticFilesEmbed,
			"index.html",
			config.BaseURL,
			config.AppName,
		))
	} else if config.StaticDir != "" {
		staticPath := config.StaticDir

		if isWindows {
			// We support unix paths on windows. So "frontend/static" works.
			if strings.Contains(config.StaticDir, "/") {
				staticPath = filepath.FromSlash(config.StaticDir)
			}
		}

		spa := spa.NewHandler(staticPath, "index.html", config.BaseURL)
		r.PathPrefix("/").Handler(spa)

		http.Handle("/", r)
	}

	var handler http.Handler = r

	// On dev mode we're loose about where connections come from
	if config.DevMode {
		headers := handlers.AllowedHeaders([]string{
			"X-HEADLAMP_BACKEND-TOKEN", "X-Requested-With", "Content-Type",
			"Authorization", "Forward-To",
			"KUBECONFIG", "X-HEADLAMP-USER-ID",
		})
		methods := handlers.AllowedMethods([]string{"GET", "POST", "PUT", "HEAD", "DELETE", "PATCH", "OPTIONS"})

		handler = handlers.CORS(
			headers,
			methods,
			handlers.ExposedHeaders([]string{
				"X-Headlamp-Multiplexer-Auth",
				"X-Headlamp-Multiplexer-Reconnect",
				"X-Headlamp-Dynamic-Owner-Retry",
				"X-Headlamp-Auth-Changed",
				"X-Headlamp-Identity-Unchanged",
				"X-Headlamp-Connection-Capability",
				dynamicOwnerSessionHeader,
				dynamicOwnerSessionExpiresHeader,
			}),
			handlers.AllowCredentials(),
			handlers.AllowedOriginValidator(func(s string) bool { return true }),
		)(r)
	}

	return securityHeadersMiddleware(handler)
}

// securityHeadersMiddleware sets security headers to prevent MIME-type sniffing attacks.
func securityHeadersMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		next.ServeHTTP(w, r)
	})
}

func clearRequestAuthorization(r *http.Request) {
	r.Header.Del("Authorization")
	r.Header.Del("Proxy-Authorization")
	r.Header.Del("Cookie")
}

func clearConfiguredProxyTokenHeader(r *http.Request, proxyAuthTokenHeader string) {
	proxyAuthTokenHeader = strings.TrimSpace(proxyAuthTokenHeader)
	if proxyAuthTokenHeader != "" && !strings.EqualFold(proxyAuthTokenHeader, "Authorization") {
		r.Header.Del(proxyAuthTokenHeader)
	}
}

// proxyAuthToken returns the token supplied by the trusted auth proxy header, if any.
func (c *HeadlampConfig) proxyAuthToken(r *http.Request) string {
	if !c.ProxyAuthEnabled || c.ProxyAuthTokenHeader == "" {
		return ""
	}

	return strings.TrimSpace(r.Header.Get(c.ProxyAuthTokenHeader))
}

func (c *HeadlampConfig) normalizeMultiplexerHandshakeCredentials(r *http.Request) {
	token := c.proxyAuthToken(r)
	if token == "" {
		return
	}

	r.Header.Set("Authorization", "Bearer "+auth.BearerTokenValue(token))
	clearConfiguredProxyTokenHeader(r, c.ProxyAuthTokenHeader)
}

// Keep the shared user-authentication gate without letting credential
// normalization hide empty or duplicate credentials from the verified-owner handler.
func (c *HeadlampConfig) authenticatePortForwardRequest(w http.ResponseWriter, r *http.Request, next http.Handler) {
	authorization, supplied := r.Header["Authorization"]
	authorization = append([]string(nil), authorization...)
	cookies := append([]string(nil), r.Header.Values("Cookie")...)
	request := r.Clone(r.Context())

	if len(authorization) == 1 {
		if token := auth.BearerTokenValue(authorization[0]); token != "" {
			request.Header.Set("Authorization", "Bearer "+token)
		}
	}

	c.requireUserAuthentication(http.HandlerFunc(func(w http.ResponseWriter, authenticated *http.Request) {
		authenticated = authenticated.Clone(authenticated.Context())

		stripCredentials := false
		if resolved, ok := authenticated.Context().Value(
			resolvedClusterContextKey{},
		).(resolvedClusterContext); ok {
			stripCredentials = c.UseInCluster && resolved.context != nil &&
				resolved.context.Source == kubeconfig.DynamicCluster &&
				resolved.context.SharedDynamicCluster &&
				!resolved.context.ForwardRequestCredentials
		}

		authenticated.Header.Del("Authorization")
		authenticated.Header.Del("Cookie")

		if stripCredentials {
			next.ServeHTTP(w, authenticated)
			return
		}

		if supplied {
			authenticated.Header["Authorization"] = authorization
		}

		if len(cookies) != 0 {
			authenticated.Header["Cookie"] = cookies
		}

		next.ServeHTTP(w, authenticated)
	})).ServeHTTP(w, request)
}

// portForwardRequestHandler starts, stops and lists port forwards. It moves a
// configured proxy authentication header into Authorization so one credential
// path is validated. In dynamic cluster mode a request kubeconfig is resolved
// for its validated owner and checked against the destination policy before
// use.
//
//nolint:funlen,nestif // Credential normalization and trusted-context resolution share one boundary.
func (c *HeadlampConfig) portForwardRequestHandler(w http.ResponseWriter, r *http.Request) {
	proxyHeader := strings.TrimSpace(c.ProxyAuthTokenHeader)
	if c.ProxyAuthEnabled && proxyHeader != "" && !strings.EqualFold(proxyHeader, "Authorization") {
		if values, supplied := r.Header[http.CanonicalHeaderKey(proxyHeader)]; supplied {
			r = r.Clone(r.Context())

			r.Header["Authorization"] = append([]string(nil), values...)
		}
	}

	if !strings.EqualFold(proxyHeader, "Authorization") {
		clearConfiguredProxyTokenHeader(r, proxyHeader)
	}

	if supplied := r.Header.Get("KUBECONFIG"); supplied != "" && c.EnableDynamicClusters {
		ownerID, err := c.statelessRequestOwner(r, supplied)
		if err != nil {
			c.writeDynamicOwnerError(w, r, err)

			return
		}

		key, kContext, err := resolveStatelessRequestContextForOwner(r, supplied, ownerID)
		if err != nil {
			logger.Log(logger.LevelWarn, nil, err, "resolving portforward request kubeconfig")
			http.Error(w, "invalid request kubeconfig", http.StatusBadRequest)

			return
		}

		allowances, err := c.dynamicClusterAllowances()
		if err != nil {
			http.Error(w, "invalid dynamic cluster destination policy", http.StatusInternalServerError)
			return
		}

		if c.UseInCluster {
			if err := kContext.ConfigureSharedDynamic(allowances); err != nil {
				logger.Log(logger.LevelWarn, nil, err, "validating portforward request kubeconfig")
				http.Error(w, "invalid request kubeconfig", http.StatusBadRequest)

				return
			}

			key = applySharedStatelessConnection(
				mux.Vars(r)["clusterName"], supplied, ownerID, kContext)
		}

		kContext.OwnerID = ownerID
		kContext.ForwardRequestCredentials = c.mayForwardRequestCredentials(
			ownerID, kContext, mux.Vars(r)["clusterName"])

		// Neither the list, by-ID, nor delete endpoints are identity-scoped (any caller for this
		// cluster can already reach them), so a verification failure on one of them is not
		// rejected -- impersonation just stays nil, exactly as if this request had not
		// re-verified an identity at all, same as GetPortForwards/GetPortForwardByID's own
		// handling of a nil value. Only the create (POST) endpoint is identity-scoped from the
		// start and rejects outright; see tolerantImpersonationForPortForward.
		impersonation, ok := c.tolerantImpersonationForPortForward(w, r, key, func() (*kubeconfig.Impersonation, error) {
			return c.impersonationForRequest(w, r, mux.Vars(r)["clusterName"], kContext)
		})
		if !ok {
			return
		}

		resolved := resolvedClusterContext{key: key, context: kContext}
		r = r.WithContext(context.WithValue(r.Context(), resolvedClusterContextKey{}, resolved))
		c.authenticatePortForwardRequest(w, r, http.HandlerFunc(func(w http.ResponseWriter, authenticated *http.Request) {
			selectedKey, selectedContext := key, kContext
			if current, ok := authenticated.Context().Value(
				resolvedClusterContextKey{},
			).(resolvedClusterContext); ok && current.context != nil {
				selectedKey, selectedContext = current.key, current.context
			}

			portforward.RequestHandlerWithContext(selectedContext, c.Cache,
				c.shouldUseUnsafeServiceAccountToken(), impersonation, !c.UseInCluster, selectedKey, w, authenticated)
		}))

		return
	}

	c.authenticatePortForwardRequest(w, r, http.HandlerFunc(func(w http.ResponseWriter, authenticated *http.Request) {
		resolved, ok := authenticated.Context().Value(
			resolvedClusterContextKey{},
		).(resolvedClusterContext)
		if !ok || resolved.context == nil {
			logger.Log(logger.LevelError, nil, cache.ErrNotFound, "getting portforward context")
			http.Error(w, "cluster not found", http.StatusNotFound)

			return
		}

		verifyImpersonation := func() (*kubeconfig.Impersonation, error) {
			return c.impersonationForRequest(w, authenticated, mux.Vars(r)["clusterName"], resolved.context)
		}

		impersonation, ok := c.tolerantImpersonationForPortForward(w, authenticated, resolved.key, verifyImpersonation)
		if !ok {
			return
		}

		portforward.RequestHandlerForStoredContext(resolved.context, c.Cache,
			c.shouldUseUnsafeServiceAccountToken(), impersonation, !c.UseInCluster, resolved.key, w, authenticated)
	}))
}

// tolerantImpersonationForPortForward runs verify and applies the port-forward endpoints'
// shared tolerance for a verification failure: strict (401, logged) on POST (starting a new
// port-forward is identity-scoped from the start), but tolerant everywhere else, since neither
// the list, by-ID, nor delete endpoints are identity-scoped (any caller for this cluster can
// already reach them) -- a failure there leaves impersonation nil, exactly as if this request
// had not re-verified an identity at all, same as GetPortForwards/GetPortForwardByID's own
// handling of a nil value. ok is false only when the caller must stop (the 401 was already
// written); otherwise the returned impersonation (possibly nil) is always usable.
func (c *HeadlampConfig) tolerantImpersonationForPortForward(
	w http.ResponseWriter, r *http.Request, logKey string, verify func() (*kubeconfig.Impersonation, error),
) (impersonation *kubeconfig.Impersonation, ok bool) {
	impersonation, err := verify()
	if err == nil {
		return impersonation, true
	}

	if r.Method == http.MethodPost {
		// The underlying verification error (e.g. a specific OIDC claim/issuer mismatch) is
		// logged, not sent to the client: it is diagnostic detail about the identity provider's
		// configuration, not something an unauthorized caller needs to see.
		logger.Log(logger.LevelError, map[string]string{logFieldCluster: logKey}, err,
			"failed to verify identity for impersonation")
		http.Error(w, "unauthorized", http.StatusUnauthorized)

		return nil, false
	}

	return nil, true
}

func (c *HeadlampConfig) shouldUseUnsafeServiceAccountToken() bool {
	return c != nil && c.UseInCluster && c.UnsafeUseServiceAccountToken
}

func (c *HeadlampConfig) shouldUseUnsafeServiceAccountTokenForContext(kContext *kubeconfig.Context) bool {
	return c.shouldUseUnsafeServiceAccountToken() && kContext.UsesInClusterServiceAccountToken()
}

// shouldUseImpersonation reports whether Headlamp should authenticate to the API server
// using its own in-cluster service account credential and impersonate the OIDC user,
// instead of forwarding the user's raw OIDC token as the Bearer credential. This is for API
// servers (e.g. most managed Kubernetes offerings) that do not trust Headlamp's OIDC issuer
// directly, and would otherwise reject the forwarded token with 401 Unauthorized.
func (c *HeadlampConfig) shouldUseImpersonation() bool {
	return c != nil && c.UseInCluster && c.OidcUseImpersonation
}

// shouldUseImpersonationForContext reports whether impersonation should be used for the
// given context: it requires --oidc-use-impersonation (see shouldUseImpersonation) and that
// the context itself authenticates upstream via the mounted in-cluster service account token
// (the credential that will actually be presented to the API server, with RBAC 'impersonate'
// permission expected to be granted to it).
func (c *HeadlampConfig) shouldUseImpersonationForContext(kContext *kubeconfig.Context) bool {
	return c.shouldUseImpersonation() && kContext.UsesInClusterServiceAccountToken()
}

// impersonationConfig holds what verifying a request's identity needs. It is built once
// because the verifier caches the provider's signing keys between requests.
type impersonationConfig struct {
	verifier      *auth.IDTokenVerifier
	usernamePaths auth.CompiledPaths
	groupsPaths   auth.CompiledPaths
}

func (c *HeadlampConfig) impersonationSettings() *impersonationConfig {
	c.impersonationOnce.Do(func() {
		clientID := c.OidcClientID
		if c.OidcValidatorClientID != "" {
			clientID = c.OidcValidatorClientID
		}

		// c.MeUsernamePaths is shared with the /me endpoint, whose default chain
		// (cfg.DefaultMeUsernamePath) ends in the display-oriented `name` claim -- harmless for
		// /me's purpose but not for impersonation, which grants the resolved username's actual
		// RBAC authority (see cfg.DefaultImpersonationUsernamePath). Only substitute the
		// impersonation-safe default when the operator left --me-username-path unconfigured;
		// an operator who explicitly set it, even to something unusual, has made an informed
		// choice that is honored as-is.
		usernamePaths := c.MeUsernamePaths
		if usernamePaths == "" || usernamePaths == cfg.DefaultMeUsernamePath {
			usernamePaths = cfg.DefaultImpersonationUsernamePath
		}

		c.impersonationCfg = &impersonationConfig{
			verifier: auth.NewIDTokenVerifier(
				c.OidcIdpIssuerURL, c.OidcValidatorIdpIssuerURL, clientID,
				c.OidcSkipTLSVerify, c.OidcCACert),
			usernamePaths: auth.CompileJMESPaths(usernamePaths),
			groupsPaths:   auth.CompileJMESPaths(c.MeGroupsPaths),
		}
	})

	return c.impersonationCfg
}

// idTokenSource identifies which part of the request requestIDToken found a token in, so a
// caller can tell a Headlamp-managed session cookie apart from a credential that merely passed
// through this one request.
type idTokenSource int

const (
	idTokenSourceNone idTokenSource = iota
	// idTokenSourceProxyAuthHeader is the trusted identity-aware-proxy header: per
	// docs/installation/in-cluster/identity-aware-proxy.md, "Backend does not maintain any
	// persistent session, it relies on the headers injected", so a token from here must never
	// be turned into a cookie.
	idTokenSourceProxyAuthHeader
	// idTokenSourceAuthorizationHeader is a raw bearer token a caller (pkg/serviceproxy,
	// applyRequestTokenToContext's Helm routes) forwarded for this one request; it is not a
	// Headlamp login either.
	idTokenSourceAuthorizationHeader
	// idTokenSourceCookie is a cookie this package itself issued, the only source a refreshed
	// or scope-migrated token may be written back to.
	idTokenSourceCookie
)

// refreshedIDTokenHeaderPrefix names a private header persistTokenOnRequest writes a refreshed
// token to, scoped to one cluster by name. A WebSocket multiplexer connection shares a single
// *http.Request across every cluster it multiplexes (see HandleClientWebSocket's loop, which
// calls processClientMessage with the one *http.Request captured at upgrade for every message
// regardless of msg.ClusterID); without this scoping, persisting a refreshed token under a
// cluster-agnostic name (the Authorization header) would make one cluster's just-refreshed
// token visible to -- and used to resolve the identity for -- a later message naming a
// completely different cluster on the same connection. This header is never read by anything
// but requestIDToken, and this inbound request is never itself proxied onward to a cluster API
// server, so it never leaks past this process.
const refreshedIDTokenHeaderPrefix = "X-Headlamp-Refreshed-Id-Token-" //nolint:gosec // Header name, not a credential

// encodeRefreshedIDToken and decodeRefreshedIDToken pack source alongside token: a cache hit
// must report the same idTokenSource the original lookup would have, since callers (e.g. the
// deployment-scoped-cookie reissue check) decide behavior based on it, and a JWT's base64url
// segments can never themselves contain ':', so it is an unambiguous separator.
func encodeRefreshedIDToken(source idTokenSource, token string) string {
	return strconv.Itoa(int(source)) + ":" + token
}

func decodeRefreshedIDToken(value string) (idTokenSource, string, bool) {
	before, after, found := strings.Cut(value, ":")
	if !found {
		return idTokenSourceNone, "", false
	}

	n, err := strconv.Atoi(before)
	if err != nil {
		return idTokenSourceNone, "", false
	}

	return idTokenSource(n), after, true
}

// requestIDToken returns the OIDC ID token the request was made with -- a token this package
// itself refreshed earlier for clusterName on this same request (see persistTokenOnRequest),
// otherwise the proxy-auth token header if configured, otherwise the Authorization bearer
// token, otherwise the cluster's auth cookie -- and which of those it came from. The bearer
// fallback matters because other paths that accept the user's token -- pkg/serviceproxy and
// applyRequestTokenToContext's Helm routes -- accept it bearer-only, with no cookie; without
// this, enabling impersonation would reject those same callers outright.
func (c *HeadlampConfig) requestIDToken(r *http.Request, clusterName string) (string, idTokenSource) {
	if refreshed := r.Header.Get(refreshedIDTokenHeaderPrefix + clusterName); refreshed != "" {
		if source, token, ok := decodeRefreshedIDToken(refreshed); ok {
			return token, source
		}
	}

	if c.ProxyAuthEnabled && c.ProxyAuthTokenHeader != "" {
		if token := strings.TrimSpace(r.Header.Get(c.ProxyAuthTokenHeader)); token != "" {
			return token, idTokenSourceProxyAuthHeader
		}
	}

	if token := auth.BearerTokenValue(r.Header.Get("Authorization")); token != "" {
		return token, idTokenSourceAuthorizationHeader
	}

	if token, _ := auth.GetTokenFromCookie(r, clusterName); token != "" {
		return token, idTokenSourceCookie
	}

	return "", idTokenSourceNone
}

// impersonationForRequest returns the verified identity the request must act as on kContext,
// or nil when impersonation does not apply to that context. A non-nil error means
// impersonation applies but the identity could not be verified, so the request must be rejected.
// w is the response to reissue a cookie on (see reissueDeploymentScopedCookie below); it is nil
// for the WebSocket multiplexer, which calls this once per client message with no per-message
// response of its own.
//
// A verification failure is retried once against a freshly refreshed token before giving up.
// This matters beyond an ordinary request, which NewOIDCTokenRefreshMiddleware already keeps
// fresh before it ever reaches here: the WebSocket multiplexer calls this once per client
// message, for the lifetime of a connection, against the single *http.Request captured at the
// initial upgrade -- its Cookie header can never change after that, no matter how many other
// requests refresh the browser's actual cookie in the meantime. Without this fallback, a
// long-lived multiplexer connection would reject every message from the moment its captured
// token expires, needing a full reconnect (and even then, only succeeding if some unrelated
// request happened to refresh the browser's cookie first) instead of healing itself in place.
func (c *HeadlampConfig) impersonationForRequest(
	w http.ResponseWriter,
	r *http.Request,
	clusterName string,
	kContext *kubeconfig.Context,
) (*kubeconfig.Impersonation, error) {
	if !c.shouldUseImpersonationForContext(kContext) {
		return nil, nil
	}

	settings := c.impersonationSettings()

	token, source := c.requestIDToken(r, clusterName)
	if token == "" {
		return nil, errors.New("no OIDC token to resolve an identity for impersonation")
	}

	verifiedToken := token

	claims, err := settings.verifier.Verify(r.Context(), token)
	if err != nil {
		refreshedToken, refreshErr := c.latestOrRefreshedIDToken(r.Context(), kContext, clusterName, token)
		if refreshErr != nil {
			return nil, err
		}

		claims, err = settings.verifier.Verify(r.Context(), refreshedToken)
		if err != nil {
			return nil, err
		}

		verifiedToken = refreshedToken
		persistTokenOnRequest(r, clusterName, source, refreshedToken)
	}

	// Only a token that came from Headlamp's own session cookie represents a session this
	// package is responsible for keeping alive. A proxy-auth or raw bearer token is someone
	// else's credential passing through for this one request: turning it into a persistent
	// Headlamp cookie would establish a session the trusted-header-only proxy-auth model (see
	// docs/installation/in-cluster/identity-aware-proxy.md -- "Backend does not maintain any
	// persistent session, it relies on the headers injected") rules out, letting a caller
	// authenticate from that cookie later even without the trusted header present at all.
	//
	// For a cookie-sourced token, this also migrates a session that logged in before
	// --oidc-use-impersonation was enabled on this deployment: its only cookie is scoped to
	// /clusters/<cluster>, which an ordinary cluster request still finds and verifies
	// successfully (hence reaching this line at all), so nothing else would ever prompt a
	// fresh login that would otherwise reissue it at the wider, deployment-scoped path the
	// WebSocket multiplexer and node-drain routes depend on. Without this, those routes would
	// silently never work for that session.
	//
	// The second condition (verifiedToken != token) covers an already deployment-scoped
	// session whose token this call just refreshed, above: without it, a route that skips the
	// proactive refresh middleware (for example /drain-node) would verify and use the
	// refreshed token for this one request but never write it back to the browser's cookie,
	// since the scope-migration check alone is already satisfied. The browser would keep
	// resending the now-stale token, and once the refreshed-token cache entry this call relied
	// on expires, a later request would fail outright with no cookie carrying a usable token.
	if source == idTokenSourceCookie && (!auth.IsDeploymentScopedTokenCookie(r, clusterName) || verifiedToken != token) {
		if err := c.reissueDeploymentScopedCookie(w, r, clusterName, verifiedToken); err != nil {
			return nil, fmt.Errorf("failed to reissue auth cookie at deployment scope: %w", err)
		}
	}

	identity, err := auth.IdentityFromClaims(claims, settings.usernamePaths, settings.groupsPaths)
	if err != nil {
		return nil, err
	}

	return &identity, nil
}

// persistTokenOnRequest makes a freshly refreshed token visible to the rest of THIS request's
// own handling, not just the response: requestIDToken checks this cache first, so without this
// a later call against the same *http.Request -- as the WebSocket multiplexer makes, once per
// client message, against the single request captured at the initial upgrade, which can never
// pick up a new Set-Cookie -- would read the same expired token again and repeat the refresh
// exchange with the refresh token this one just consumed. A provider that rotates refresh
// tokens would reject that second exchange outright, and once the old token's short-lived cache
// grace period (see CacheRefreshedToken) elapses, the lookup fails outright either way.
//
// source is the original idTokenSource the now-expired token came from (ProxyAuthHeader,
// AuthorizationHeader or Cookie): it is recorded alongside the refreshed token so a later
// requestIDToken call for the same cluster reports the same source a fresh lookup would have,
// since callers (e.g. the deployment-scoped-cookie reissue check above) decide behavior based on
// it.
func persistTokenOnRequest(r *http.Request, clusterName string, source idTokenSource, token string) {
	r.Header.Set(refreshedIDTokenHeaderPrefix+clusterName, encodeRefreshedIDToken(source, token))
}

// reissueDeploymentScopedCookie writes token to the browser's deployment-scoped auth cookie: once,
// to promote a legacy cluster-scoped session (the deployment scope in the chunk-count metadata
// then acts as a migration marker, so ordinary requests do not keep repeating that write), and
// again each time impersonationForRequest's caller has itself refreshed an already
// deployment-scoped session's token, so the browser's cookie does not keep carrying a stale value.
func (c *HeadlampConfig) reissueDeploymentScopedCookie(
	w http.ResponseWriter, r *http.Request, clusterName, token string,
) error {
	if w == nil {
		return nil
	}

	return auth.SetTokenCookie(w, r, clusterName, token, c.BaseURL, c.SessionTTL, true)
}

// latestOrRefreshedIDToken returns a fresh token for clusterName, preferring one already known
// to be fresh (auth.LatestIDTokenCacheKey, written by a proactive refresh or an earlier call
// here) over performing a new refresh-token exchange itself.
//
// This matters specifically when there is no response to write a fresh cookie to (w is nil --
// see impersonationForRequest's doc comment, and refreshedIDToken's for why that call alone
// cannot write one either): that caller's own exchange would consume, and for a provider that
// rotates refresh tokens permanently invalidate, the cached refresh token -- with no way to
// update the browser's own cookie to the new one it receives in exchange. A later, unrelated
// request presenting that same unrefreshed browser cookie (ordinary HTTP traffic, or this same
// connection reconnecting) would then find its refresh token already consumed, forcing a full
// re-login where a reissued cookie would otherwise have sufficed. Checking for an already-fresh
// token first means that case is only reached when nothing else has refreshed this cluster
// recently -- not on every single reactive refresh.
//
// The cache check above races harmlessly: concurrent callers for the same stale token may all
// miss it and all proceed to refreshedIDToken below. What must not run twice is the actual
// refresh-token exchange that follows, which refreshedIDToken (via auth.RefreshAndCacheNewToken)
// coalesces using c.tokenRefreshGroup -- the SAME singleflight.Group instance
// OIDCTokenRefreshMiddleware also uses for its own, independent proactive refresh, so the two
// code paths cannot race against each other either (see RefreshAndCacheNewToken's doc comment).
// This function must not also wrap itself in c.tokenRefreshGroup.Do: it would deadlock, since
// the leader's own call into refreshedIDToken would then try to re-enter a key the group
// already considers in-flight (its own).
func (c *HeadlampConfig) latestOrRefreshedIDToken(
	ctx context.Context, kContext *kubeconfig.Context, clusterName, staleToken string,
) (string, error) {
	// Keyed by staleToken itself, not clusterName: the cache entry only ever matches a caller
	// that presented this exact stale token, so this can never resolve a different user's
	// failed-verification request against this one's session (see LatestIDTokenCacheKey).
	if latest, err := c.Cache.Get(ctx, auth.LatestIDTokenCacheKey(staleToken)); err == nil {
		if latestToken, ok := latest.(string); ok && latestToken != "" && latestToken != staleToken {
			return latestToken, nil
		}
	}

	// context.WithoutCancel: if this call becomes the singleflight leader inside
	// refreshedIDToken, it runs once on behalf of every concurrent caller coalesced there,
	// including ones whose own request outlives or is cancelled before this returns, so the
	// exchange itself must not be tied to any single one of their lifetimes -- the same
	// reasoning go-oidc's own RemoteKeySet applies to its shared in-flight key fetch.
	refreshedToken, err := c.refreshedIDToken(context.WithoutCancel(ctx), kContext, staleToken)
	if err != nil {
		return "", err
	}

	if err := c.Cache.SetWithTTL(
		ctx, auth.LatestIDTokenCacheKey(staleToken), refreshedToken, auth.LatestIDTokenTTL,
	); err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldCluster: clusterName}, err,
			"failed to cache latest refreshed token")
	}

	return refreshedToken, nil
}

// refreshedIDToken exchanges token's cached refresh token for a fresh one, without writing any
// cookie: it is latestOrRefreshedIDToken's fallback for a token that failed verification only
// because it is stale, where there may be no response left to attach a Set-Cookie to (see
// impersonationForRequest's doc comment). It uses the same refresh-token exchange as
// auth.RefreshAndSetToken, which this deliberately does not call, since that also writes the
// cookie this cannot provide a writer for.
func (c *HeadlampConfig) refreshedIDToken(
	ctx context.Context, kContext *kubeconfig.Context, token string,
) (string, error) {
	oidcAuthConfig, err := kContext.OidcConfig()
	if err != nil {
		return "", err
	}

	tokenType := "id_token"
	if c.OidcUseAccessToken {
		tokenType = "access_token"
	}

	idpIssuerURL := c.OidcIdpIssuerURL
	if idpIssuerURL == "" {
		idpIssuerURL = oidcAuthConfig.IdpIssuerURL
	}

	newToken, err := auth.RefreshAndCacheNewToken(
		ctx, oidcAuthConfig, c.Cache, tokenType, token, idpIssuerURL, c.OidcValidatorIdpIssuerURL,
		time.Duration(c.SessionTTL)*time.Second, &c.tokenRefreshGroup,
	)
	if err != nil {
		return "", err
	}

	tokenField := "id_token"
	if c.OidcUseAccessToken {
		tokenField = "access_token"
	}

	newTokenString, ok := newToken.Extra(tokenField).(string)
	if !ok || newTokenString == "" {
		return "", errors.New("refreshed token missing expected field")
	}

	return newTokenString, nil
}

// stripImpersonationHeaders removes every Impersonate-* header a client sent. Headlamp sets
// those itself from verified claims, so a client-supplied value must never reach the API server.
func stripImpersonationHeaders(r *http.Request) {
	for name := range r.Header {
		if strings.HasPrefix(strings.ToLower(name), "impersonate-") {
			r.Header.Del(name)
		}
	}
}

// getContextWithWebSocketFallback returns the requested context, falling back to the cluster
// context when a WebSocket request references a missing user-specific context.
func (c *HeadlampConfig) getContextWithWebSocketFallback(
	r *http.Request,
	contextKey string,
) (string, *kubeconfig.Context, error) {
	if resolved, ok := r.Context().Value(resolvedClusterContextKey{}).(resolvedClusterContext); ok {
		return resolved.key, resolved.context, nil
	}

	kContext, err := c.KubeConfigStore.GetContext(contextKey)
	if err == nil {
		if c.UseInCluster && kContext.Source == kubeconfig.DynamicCluster && !kContext.Internal {
			return contextKey, nil, cache.ErrNotFound
		}

		return contextKey, kContext, nil
	}

	clusterName := mux.Vars(r)["clusterName"]
	if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") &&
		contextKey != clusterName &&
		errors.Is(err, cache.ErrNotFound) {
		if explicit, _ := r.Context().Value(
			explicitWebSocketRouteKey{},
		).(bool); explicit {
			return contextKey, nil, err
		}

		kContext, fallbackErr := c.KubeConfigStore.GetContext(clusterName)
		if fallbackErr == nil {
			if c.UseInCluster && kContext.Source == kubeconfig.DynamicCluster && !kContext.Internal {
				return contextKey, nil, cache.ErrNotFound
			}

			return clusterName, kContext, nil
		}
	}

	return contextKey, nil, err
}

func tokenFromCookie(r *http.Request, clusterName string) string {
	if cookieToken, err := auth.GetTokenFromCookie(r, clusterName); err == nil && cookieToken != "" {
		return cookieToken
	}

	return ""
}

// requestTokenForContext returns the user's bearer token to send to kContext
// for a request to clusterName, from the Authorization header or the cluster's
// login cookie. It returns "" for a shared dynamic context that has not been
// bound to the trusted cluster, and when the service account token will be
// used instead, so a login is never sent to a caller-chosen server.
func (c *HeadlampConfig) requestTokenForContext(
	r *http.Request,
	clusterName string,
	kContext *kubeconfig.Context,
) string {
	if c != nil && c.HeadlampConfig != nil && c.UseInCluster &&
		kContext != nil && kContext.Source == kubeconfig.DynamicCluster &&
		!kContext.ForwardRequestCredentials {
		return ""
	}

	if c.shouldUseUnsafeServiceAccountTokenForContext(kContext) {
		return ""
	}

	token := requestBearerToken(r)
	if token == "" {
		token = tokenFromCookie(r, clusterName)
	}

	if token == "" && kContext != nil && kContext.Name != clusterName {
		token = tokenFromCookie(r, kContext.Name)
	}

	return token
}

// OIDCTokenRefreshMiddleware is a thin wrapper around auth.NewOIDCTokenRefreshMiddleware.
// The middleware logic was relocated to the auth package to keep authentication
// concerns together.
func (c *HeadlampConfig) OIDCTokenRefreshMiddleware(next http.Handler) http.Handler {
	config := auth.OIDCTokenRefreshConfig{
		KubeConfigStore:              c.KubeConfigStore,
		Cache:                        c.Cache,
		Telemetry:                    c.Telemetry,
		TelemetryHandler:             c.TelemetryHandler,
		Metrics:                      c.Metrics,
		OidcUseAccessToken:           c.OidcUseAccessToken,
		OidcIdpIssuerURL:             c.OidcIdpIssuerURL,
		OidcValidatorIdpIssuerURL:    c.OidcValidatorIdpIssuerURL,
		BaseURL:                      c.BaseURL,
		SessionTTL:                   c.SessionTTL,
		UseInCluster:                 c.UseInCluster,
		UnsafeUseServiceAccountToken: c.UnsafeUseServiceAccountToken,
		ResolveContext: func(r *http.Request, cluster string) (*kubeconfig.Context, error) {
			if err := auth.VerifyBackendToken(c.UseInCluster, r); err != nil {
				return nil, err
			}

			request := r.Clone(r.Context())

			request.Header = r.Header.Clone()

			if mux.Vars(r)["clusterName"] == "" {
				request = mux.SetURLVars(request, map[string]string{"clusterName": cluster})
			}

			if isHelmRequestPath(c.BaseURL, r.URL.Path, cluster) {
				_, kContext, err := c.resolveHelmRequestContext(request, cluster)
				return kContext, err
			}

			// Shared stateless ownership is validated with the trusted hosting
			// connection. Resolve OIDC renewal from that same operator-owned
			// context before any SelfSubjectReview uses a potentially expired
			// caller cookie.
			if c.UseInCluster && request.Header.Get("KUBECONFIG") != "" {
				trusted, trustedErr := c.trustedAuthenticationContext(cluster)
				if trustedErr == nil {
					return trusted, nil
				}
			}

			contextKey, err := c.getContextKeyForRequest(request)
			if err != nil {
				return nil, err
			}

			_, kContext, err := c.getContextWithWebSocketFallback(request, contextKey)

			return kContext, err
		},
		OidcUseImpersonation: c.OidcUseImpersonation,
		// Shares c's own tokenRefreshGroup with this middleware's proactive refresh, so it
		// coalesces with the multiplexer's reactive refresh (latestOrRefreshedIDToken) for the
		// same stale token into one exchange instead of racing it (see
		// auth.RefreshAndCacheNewToken's doc comment).
		TokenRefreshGroup: &c.tokenRefreshGroup,
	}

	return auth.NewOIDCTokenRefreshMiddleware(config)(next)
}

// isLoopbackAddr reports whether the given listen address is a loopback address.
func isLoopbackAddr(addr string) bool {
	if strings.EqualFold(addr, "localhost") {
		return true
	}

	// Strip brackets from IPv6 addresses like "[::1]".
	ip := net.ParseIP(strings.Trim(addr, "[]"))

	return ip != nil && ip.IsLoopback()
}

func generateOidcState(reader io.Reader) (string, error) {
	b := make([]byte, 32)

	if _, err := io.ReadFull(reader, b); err != nil {
		return "", fmt.Errorf("generating OIDC state: %w", err)
	}

	return base64.RawURLEncoding.EncodeToString(b), nil
}

// allowedHosts returns the set of normalized host values that are considered
// valid for the given listen address and port. All entries are lowercased and
// host:port pairs are built with net.JoinHostPort so that IPv6 literals are
// always bracketed correctly.
func allowedHosts(listenAddr string, port uint) map[string]bool {
	portStr := fmt.Sprintf("%d", port)

	loopbackHosts := []string{"localhost", "127.0.0.1", "::1"}

	hosts := make(map[string]bool, len(loopbackHosts)*2+2)

	for _, h := range loopbackHosts {
		hosts[net.JoinHostPort(h, portStr)] = true
		hosts[h] = true
	}

	// If the server was told to listen on a specific address, accept that too.
	// Normalize via net.ParseIP so non-canonical IPv6 forms (e.g.
	// "0:0:0:0:0:0:0:1") are reduced to their canonical representation ("::1")
	// before being added to the set.
	rawAddr := strings.ToLower(strings.Trim(listenAddr, "[]"))
	normAddr := rawAddr

	if ip := net.ParseIP(rawAddr); ip != nil {
		normAddr = ip.String()
	}

	if normAddr != "" && !hosts[normAddr] {
		hosts[net.JoinHostPort(normAddr, portStr)] = true
		hosts[normAddr] = true
	}

	return hosts
}

// normalizeHost canonicalizes the Host header value. The host portion is
// lowercased and, if it is an IP address, reduced to its canonical string form
// so that e.g. "[0:0:0:0:0:0:0:1]" and "[::1]" are treated identically.
// When a port is present the result is re-joined with net.JoinHostPort.
func normalizeHost(raw string) string {
	if raw == "" {
		return ""
	}

	host, port, err := net.SplitHostPort(raw)
	if err != nil {
		// No port — strip brackets from IPv6 literals (e.g. "[::1]" → "::1"),
		// then normalize to canonical IP form if applicable.
		stripped := strings.ToLower(strings.Trim(raw, "[]"))
		if ip := net.ParseIP(stripped); ip != nil {
			return ip.String()
		}

		return stripped
	}

	// Normalize the host part: lowercase, then canonicalize if it's an IP.
	lower := strings.ToLower(host)
	if ip := net.ParseIP(lower); ip != nil {
		lower = ip.String()
	}

	return net.JoinHostPort(lower, port)
}

// hostValidationMiddleware rejects requests whose Host header is not in the
// allowlist derived from the configured port's loopback hostnames/IPs
// (localhost, 127.0.0.1, and ::1, with or without the port) and, when
// provided, the server's explicit listen address.
func hostValidationMiddleware(listenAddr string, port uint) func(http.Handler) http.Handler {
	allowed := allowedHosts(listenAddr, port)

	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			normalized := normalizeHost(r.Host)

			if !allowed[normalized] {
				logger.Log(logger.LevelWarn, map[string]string{"host": r.Host},
					nil, "Rejected request with unexpected Host header")
				http.Error(w, "invalid Host header", http.StatusForbidden)

				return
			}

			next.ServeHTTP(w, r)
		})
	}
}

func serverHandler(ctx context.Context, config *HeadlampConfig) (http.Handler, error) {
	handler := createHeadlampHandler(ctx, config)

	if err := startClusterDiscovery(ctx, config); err != nil {
		return nil, err
	}

	handler = config.OIDCTokenRefreshMiddleware(handler)
	handler = captureInvalidHelmAuthorization(config.BaseURL, handler)

	// Only validate the Host header when listening on a loopback address.
	// When bound to a non-loopback address (e.g. behind a reverse proxy),
	// arbitrary Host headers are expected and must be allowed through.
	if isLoopbackAddr(config.ListenAddr) {
		handler = hostValidationMiddleware(config.ListenAddr, config.Port)(handler)
	}

	return handler, nil
}

func StartHeadlampServer(config *HeadlampConfig) {
	tel, err := initTelemetry(config)
	if err != nil {
		os.Exit(1)
	}

	defer func() {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()

		if err := tel.Shutdown(shutdownCtx); err != nil {
			logger.Log(logger.LevelError, nil, err, "Failed to properly shutdown telemetry")
		}
	}()

	if config.StaticDir != "" {
		if err := copyStaticFiles(config); err != nil {
			return
		}

		defer config.removeStaticFilesCopy()
	}

	// Cancel watcher goroutines before joining them on every production return path.
	ctx, cancel := context.WithCancel(context.Background())
	defer func() {
		cancel()

		shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer shutdownCancel()

		if err := kubeconfig.WaitForKubeConfigWatchers(shutdownCtx); err != nil {
			logger.Log(logger.LevelError, nil, err, "Failed to stop kubeconfig watchers")
		}
	}()

	// Background Helm release operations don't start once the server shuts down.
	// The context isn't restored when this returns: Serve returns before
	// Shutdown has drained the handlers, which can still accept operations.
	helm.SetReleaseOperationContext(ctx)

	if config.ClientsetCache == nil {
		config.ClientsetCache = k8cache.NewClientsetCache()
	}

	config.ClientsetCache.Start(ctx)
	defer config.ClientsetCache.Stop()

	handler, err := serverHandler(ctx, config)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "starting cluster inventory discovery")
		return
	}

	runServer(config, cancel, handler)
}

// runServer creates the HTTP server, sets up graceful shutdown, starts
// listening (TLS or plain), and handles the server completion and errors.
func runServer(config *HeadlampConfig, cancel context.CancelFunc, handler http.Handler) {
	listenHost := strings.TrimPrefix(strings.TrimSuffix(config.ListenAddr, "]"), "[")
	addr := net.JoinHostPort(listenHost, fmt.Sprintf("%d", config.Port))

	server := &http.Server{
		Addr:              addr,
		Handler:           handler,
		ReadHeaderTimeout: serverReadHeaderTimeout,
		IdleTimeout:       serverIdleTimeout,
	}

	serverDone := make(chan struct{})
	setupGracefulShutdown(server, cancel, serverDone)

	listener, err := (&net.ListenConfig{}).Listen(context.Background(), "tcp", addr)
	if err != nil {
		close(serverDone)
		logger.Log(logger.LevelError, nil, err, "Failed to start server")
		// HandleServerStartError can exit the process, which skips deferred cleanup.
		config.removeStaticFilesCopy()
		HandleServerStartError(&err)

		return
	}
	defer func() {
		_ = listener.Close()
	}()

	if _, err = fmt.Fprintln(os.Stdout, internalBackendReadyMessage); err != nil {
		close(serverDone)
		logger.Log(logger.LevelError, nil, err, "Failed to report server readiness")

		return
	}

	if config.TLSCertPath != "" && config.TLSKeyPath != "" {
		err = server.ServeTLS(listener, config.TLSCertPath, config.TLSKeyPath)
	} else {
		err = server.Serve(listener)
	}

	close(serverDone)

	if err != nil && err != http.ErrServerClosed {
		logger.Log(logger.LevelError, nil, err, "Failed to start server")
		// HandleServerStartError can exit the process, which skips deferred cleanup.
		config.removeStaticFilesCopy()
		HandleServerStartError(&err)
	}
}

// initTelemetry initializes telemetry and metrics for the server.
func initTelemetry(config *HeadlampConfig) (*telemetry.Telemetry, error) {
	tel, err := telemetry.NewTelemetry(config.TelemetryConfig)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "Failed to initialize telemetry")

		return nil, err
	}

	metrics, err := telemetry.NewMetrics()
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "Failed to initialize metrics")
	}

	config.Telemetry = tel
	config.Metrics = metrics
	config.TelemetryHandler = telemetry.NewRequestHandler(tel, metrics)

	return tel, nil
}

// copyStaticFiles copies static files to a temporary directory.
// This is needed because squashFS is read-only (AppImage).
func copyStaticFiles(config *HeadlampConfig) error {
	dir, err := os.MkdirTemp(os.TempDir(), ".headlamp")
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "Failed to create static dir")

		return err
	}

	err = os.CopyFS(dir, os.DirFS(config.StaticDir))
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "Failed to copy files from static dir")

		if removeErr := os.RemoveAll(dir); removeErr != nil {
			logger.Log(logger.LevelError, nil, removeErr, "Failed to remove static files copy")
		}

		return err
	}

	config.StaticDir = dir
	config.staticFilesCopyDir = dir

	return nil
}

// removeStaticFilesCopy removes the temporary copy made by copyStaticFiles.
// Without this, every start leaves a full copy of the frontend in the
// temp dir. It does nothing if there is no copy or it was already removed.
func (c *HeadlampConfig) removeStaticFilesCopy() {
	if c.staticFilesCopyDir == "" {
		return
	}

	//nolint:gosec // Only removes the temp dir that copyStaticFiles made with os.MkdirTemp
	if err := os.RemoveAll(c.staticFilesCopyDir); err != nil {
		logger.Log(logger.LevelError, nil, err, "Failed to remove static files copy")

		return
	}

	c.staticFilesCopyDir = ""
}

// setupGracefulShutdown starts a goroutine that listens for OS signals
// (SIGINT, SIGTERM) and gracefully shuts down the server. It cancels
// the context to stop all watcher goroutines. The serverDone channel
// is used to stop this goroutine if the server exits for a non-signal reason.
func setupGracefulShutdown(server *http.Server, cancel context.CancelFunc, serverDone <-chan struct{}) {
	sigChan := make(chan os.Signal, 1)
	signal.Notify(sigChan, syscall.SIGINT, syscall.SIGTERM)

	go func() {
		defer signal.Stop(sigChan)

		select {
		case <-sigChan:
			logger.Log(logger.LevelInfo, nil, nil, "Received shutdown signal, stopping watchers...")

			cancel() // Cancel context to stop all watcher goroutines

			shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer shutdownCancel()

			if err := server.Shutdown(shutdownCtx); err != nil {
				logger.Log(logger.LevelError, nil, err, "Failed to gracefully shutdown server")
			}
		case <-serverDone:
			// Server exited on its own, clean up watchers and stop the signal goroutine
			cancel()
			return
		}
	}()
}

// internalBackendReadyMessage tells the Electron parent that this child owns its listening port.
const internalBackendReadyMessage = "HEADLAMP_BACKEND_READY"

// handleClusterServiceProxy registers a new route for the path serviceproxy/{namespace}/{name}
// to proxy requests to in-cluster services.
func handleClusterServiceProxy(c *HeadlampConfig, router *mux.Router) {
	router.Handle("/clusters/{clusterName}/serviceproxy/{namespace}/{name}",
		c.authenticatedHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var resolved *kubeconfig.Context
			if selected, ok := r.Context().Value(
				resolvedClusterContextKey{},
			).(resolvedClusterContext); ok {
				resolved = selected.context
			}

			clusterName := mux.Vars(r)["clusterName"]

			impersonation, err := c.impersonationForRequest(w, r, clusterName, resolved)
			if err != nil {
				// See the port-forward start handler's identical check for why the client
				// gets a generic message while the detailed verification error is logged.
				logger.Log(logger.LevelError, map[string]string{logFieldCluster: clusterName}, err,
					"failed to verify identity for impersonation")
				http.Error(w, "unauthorized", http.StatusUnauthorized)

				return
			}

			serviceproxy.RequestHandlerWithContext(
				c.KubeConfigStore, resolved, c.shouldUseUnsafeServiceAccountToken(), impersonation, w, r)
		}))).Queries("request", "{request}").
		Methods("GET")
}

func (c *HeadlampConfig) handleError(w http.ResponseWriter, ctx context.Context,
	span trace.Span, err error, msg string, status int,
) {
	// Guard against a nil error: some callers pass one on a failure path, and
	// err.Error() below would then panic and take down the request handler.
	// Fall back to msg so the client still gets a meaningful response.
	if err == nil {
		err = errors.New(msg)
	}

	logger.Log(logger.LevelError, nil, err, msg)
	c.TelemetryHandler.RecordError(span, err, msg)
	c.TelemetryHandler.RecordErrorCount(ctx, attribute.String("error.type", msg))
	http.Error(w, err.Error(), status)
}

func decodeRequestBody(w http.ResponseWriter, r *http.Request, dst any) error {
	r.Body = http.MaxBytesReader(w, r.Body, maxRequestBodySize)
	decoder := json.NewDecoder(r.Body)

	if err := decoder.Decode(dst); err != nil {
		return err
	}

	// Read through EOF so trailing whitespace cannot bypass the body limit.
	if err := decoder.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		if err != nil {
			return err
		}

		return errors.New("request body must contain a single JSON value")
	}

	return nil
}

// bodyDecodeStatus returns the HTTP status for a request-body decode error:
// 413 when the body exceeded maxRequestBodySize, 400 for any other decode
// failure such as malformed JSON.
func bodyDecodeStatus(err error) int {
	var maxBytesErr *http.MaxBytesError
	if errors.As(err, &maxBytesErr) {
		return http.StatusRequestEntityTooLarge
	}

	return http.StatusBadRequest
}

// writeDecodeError responds to a request-body decode failure: an oversized body
// gets 413 with the underlying "request body too large" message, any other
// decode error gets 400 with badRequestMsg.
func writeDecodeError(w http.ResponseWriter, err error, badRequestMsg string) {
	status := bodyDecodeStatus(err)

	msg := badRequestMsg
	if status == http.StatusRequestEntityTooLarge {
		msg = err.Error()
	}

	http.Error(w, msg, status)
}

// requestWithImpersonationDeadline attaches imp to r's context (see ContextWithImpersonation)
// and, when imp.Expiry is known, binds that context to a deadline at that time. The caller must
// defer the returned cancel to release the timer.
//
// For an ordinary request this RoundTrips once and returns well before Expiry, so the deadline
// never fires. It matters for a WebSocket-upgrading one (kubectl exec or attach):
// ReverseProxy.ServeHTTP hijacks the connection and pipes bytes for the life of the session with
// no further HTTP-level check, so without this an impersonated exec/attach session would keep
// running indefinitely past the point its verified identity expires -- the one place that gap
// existed, since every other long-lived impersonated session (multiplexer, port-forward, helm)
// already enforces it. net/http/httputil's own handleUpgradeResponse already closes the hijacked
// backend connection once the request's context is cancelled (see golang.org/issue/35559), so a
// deadline here is enough; no watchdog goroutine is needed.
func requestWithImpersonationDeadline(
	r *http.Request, imp kubeconfig.Impersonation,
) (*http.Request, context.CancelFunc) {
	ctx := kubeconfig.ContextWithImpersonation(r.Context(), imp)

	if imp.Expiry.IsZero() {
		return r.WithContext(ctx), func() {}
	}

	ctx, cancel := context.WithDeadline(ctx, imp.Expiry)

	return r.WithContext(ctx), cancel
}

// clusterRequestHandler proxies a request to the cluster named in the route.
// Errors resolving the context map to 401 (with the owner session header when
// a login is required), 429 for connection limits and 503 when logins cannot
// be validated.
//
//nolint:funlen // Handler orchestrates request forwarding, auth, and telemetry
func clusterRequestHandler(c *HeadlampConfig) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		ctx := r.Context()

		ctx, span := telemetry.CreateSpan(ctx, r, "cluster-api", "handleClusterAPI",
			attribute.String("cluster", mux.Vars(r)["clusterName"]),
		)
		defer span.End()

		c.TelemetryHandler.RecordRequestCount(ctx, r, attribute.String("cluster", mux.Vars(r)["clusterName"]))
		c.TelemetryHandler.RecordEvent(span, "Cluster API request started")

		// A deferred function to record duration metrics & log the request completion
		defer recordRequestCompletion(c, ctx, start, r)

		contextKey, err := c.getContextKeyForRequest(r)
		if err != nil {
			if errors.Is(err, errDynamicOwnerUnavailable) ||
				errors.Is(err, errDynamicOwnerTokenRequired) ||
				errors.Is(err, errDynamicOwnerAuthentication) {
				c.writeDynamicOwnerError(w, r, err)

				return
			}

			status := http.StatusBadRequest

			if errors.Is(err, errStatelessContextLimit) {
				status = http.StatusTooManyRequests
			}

			c.handleError(w, ctx, span, err, "failed to get context key", status)

			return
		}

		contextKey, kContext, err := c.getContextWithWebSocketFallback(r, contextKey)
		if err != nil {
			c.handleError(w, ctx, span, err, "failed to get context", http.StatusNotFound)
			return
		}

		if kContext.Error != "" {
			c.handleError(w, ctx, span, errors.New(kContext.Error), "context has error", http.StatusBadRequest)
			return
		}

		processWebSocketProtocolHeader(r)

		// When the context routes traffic through an external API proxy this
		// is the proxy URL, so Host/Scheme below address the proxy instead of
		// the kube-apiserver. The proxy URL's path prefix (if any) is appended
		// by the reverse-proxy Director; the user's bearer token from the
		// cookie authenticates against the proxy.
		clusterURL, err := kContext.UpstreamURL()
		if err != nil {
			c.handleError(w, ctx, span, err, "failed to parse cluster URL", http.StatusNotFound)
			return
		}

		// Record attributes about the proxy request
		span.SetAttributes(
			attribute.String("cluster.server", kContext.Cluster.Server),
			attribute.String("cluster.upstream", clusterURL.Host),
			attribute.String("cluster.api_path", mux.Vars(r)["api"]),
		)
		c.TelemetryHandler.RecordClusterProxyRequestsCount(ctx, attribute.String("cluster", contextKey),
			attribute.String("http.method", r.Method))

		r.Host = clusterURL.Host
		r.Header.Set("X-Forwarded-Host", r.Host)

		// Remove User-Agent for WebSocket connections to avoid potential issues with some K8s API servers
		// For regular HTTP requests, User-Agent is set by the transport layer (userAgentRoundTripper)
		if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
			r.Header.Del("User-Agent")
		}

		r.URL.Host = clusterURL.Host
		r.URL.Path = mux.Vars(r)["api"]
		r.URL.Scheme = clusterURL.Scheme

		// Process WebSocket protocol headers if present
		processWebSocketProtocolHeader(r)

		impersonation, err := c.impersonationForRequest(w, r, mux.Vars(r)["clusterName"], kContext)
		if err != nil {
			c.handleError(w, ctx, span, err, "failed to verify identity for impersonation", http.StatusUnauthorized)

			return
		}

		if impersonation != nil {
			// Any ordinary, authenticated cluster request re-verifies the same identity a
			// port-forward was started under, so it extends that port-forward's expiry too --
			// not only a request to the port-forward status/list routes specifically. Without
			// this, a user actively browsing the rest of the cluster's UI, with no port-forward
			// tab mounted at all, would still lose an otherwise-healthy port-forward to the
			// shorter lifetime of whichever single ID token happened to be live when it started.
			portforward.ExtendImpersonationExpiryForRequestClusterName(
				mux.Vars(r)["clusterName"], impersonation.Username, impersonation.Groups, impersonation.Expiry)
		}

		r, cancel := c.applyClusterRequestAuthorization(r, kContext, impersonation)
		defer cancel()

		// Stripped unconditionally, not just as a side effect of the two branches above that go
		// on to set their own Impersonate-* headers: impersonatingRoundTripper only overwrites
		// Impersonate-User/Impersonate-Group, and only when an impersonation value is attached
		// to the request's context at all -- it leaves Impersonate-Extra-*/Impersonate-Uid
		// untouched even then, and does nothing at all in the plain bearer/cookie-forwarding
		// case above, where the request is authorized upstream as the caller's own identity. A
		// client-supplied Impersonate-* header must never reach the API server from any of
		// these three paths. This runs after the switch (not before it), so the default case
		// above can still read a same-named ProxyAuthTokenHeader first.
		stripImpersonationHeaders(r)

		// The Cookie header itself must never reach the upstream API server, in any of the
		// three cases above. Cookies are scoped to the whole deployment (see
		// auth.GetCookiePath), not per cluster, so the browser attaches every cluster's auth
		// cookie to every cluster's request; left in place, the raw header would leak other
		// clusters' tokens to this one's API server. This is unconditional, outside the
		// switch, rather than relying on each case to remember it (clearRequestAuthorization
		// happens to delete Cookie too, but that is not obvious from its name, and a case that
		// forgot to call it -- or a future case added without it -- would silently reintroduce
		// the leak).
		r.Header.Del("Cookie")

		// KUBECONFIG is Headlamp's own header for a caller-supplied dynamic-cluster kubeconfig
		// (see getContextKeyForRequest/resolveStatelessRequestContext, which already consumed it
		// above to resolve kContext): an internal routing header, never one the upstream API
		// server itself should see.
		r.Header.Del("KUBECONFIG")

		clearConfiguredProxyTokenHeader(r, c.ProxyAuthTokenHeader)

		plugins.HandlePluginReload(c.Cache, w)

		if err = kContext.ProxyRequest(w, r); err != nil {
			c.TelemetryHandler.RecordErrorCount(ctx, attribute.String("error.type", "proxy_error"),
				attribute.String("cluster", contextKey))
			c.handleError(w, ctx, span, err, "failed to proxy request", http.StatusInternalServerError)

			return
		}

		if c.Telemetry != nil {
			span.SetStatus(codes.Ok, "")
			c.TelemetryHandler.RecordEvent(span, "Cluster API request completed")
		}
	})
}

// applyClusterRequestAuthorization sets the credential that authorizes r against the cluster --
// never the caller's trusted login for an untrusted shared dynamic destination, the service
// account's own, an impersonated identity, or otherwise the caller's bearer/cookie token, in
// that order of precedence -- and returns the (possibly replaced, for the impersonation case)
// request together with a cancel func the caller must always defer, even when it is a no-op.
func (c *HeadlampConfig) applyClusterRequestAuthorization(
	r *http.Request, kContext *kubeconfig.Context, impersonation *kubeconfig.Impersonation,
) (*http.Request, context.CancelFunc) {
	switch {
	case c.UseInCluster && kContext != nil && kContext.Source == kubeconfig.DynamicCluster &&
		kContext.SharedDynamicCluster && !kContext.ForwardRequestCredentials:
		// Dynamic destinations are selected by the caller (and, in shared mode, scoped by an
		// independently authenticated owner). Never attach the trusted Headlamp login
		// credential to that untrusted authority -- matching normalizeClusterCredentials' own
		// first case, which this handler's own credential selection does not otherwise share.
		clearRequestAuthorization(r)

		return r, func() {}
	case c.shouldUseUnsafeServiceAccountTokenForContext(kContext):
		// The service account credential is used, so a client must not add its own identity.
		clearRequestAuthorization(r)

		return r, func() {}
	case impersonation != nil:
		clearRequestAuthorization(r)

		r, cancel := requestWithImpersonationDeadline(r, *impersonation)

		return r, cancel
	default:
		resolveClusterRequestBearerToken(c, r)

		return r, func() {}
	}
}

// resolveClusterRequestBearerToken sets r's Authorization header from the freshest bearer token
// available, in priority order: a configured trusted-proxy header, then a token already on the
// request, then the cluster's auth cookie.
func resolveClusterRequestBearerToken(c *HeadlampConfig, r *http.Request) {
	var token string

	// Read before stripImpersonationHeaders below: a deployment can configure
	// ProxyAuthTokenHeader to any trusted-header name its identity-aware proxy uses, including
	// one that happens to start with "Impersonate-" (nothing requires otherwise), and that
	// value must still be read as this request's bearer token.
	if c.ProxyAuthEnabled && c.ProxyAuthTokenHeader != "" {
		token = strings.TrimSpace(r.Header.Get(c.ProxyAuthTokenHeader))
	}

	// A bearer token already on the request (for example one the OIDC refresh middleware just
	// wrote back) is the freshest credential available; only fall back to the cookie when
	// there isn't one, so this never resurrects a stale pre-refresh token the browser's cookie
	// still carries.
	if token == "" && requestBearerToken(r) == "" {
		token, _ = auth.GetTokenFromCookie(r, mux.Vars(r)["clusterName"])
	}

	if token != "" {
		r.Header.Set("Authorization", fmt.Sprintf("Bearer %s", token))
	}
}

// handleClusterAPI handles cluster API requests. It is responsible for
// all the requests made to /clusters/{clusterName}/{api:.*} endpoint.
// It parses the request and creates a proxy request to the cluster.
// That proxy is saved in the cache with the context key.
func handleClusterAPI(c *HeadlampConfig, router *mux.Router) {
	router.Handle("/clusters/{clusterName}/drain-node",
		c.authenticatedHandler(http.HandlerFunc(c.handleNodeDrain))).Methods("POST")
	router.Handle("/clusters/{clusterName}/drain-node-status",
		c.authenticatedHandler(http.HandlerFunc(c.handleNodeDrainStatus))).Methods("GET")
	router.Handle("/clusters/{clusterName}/multiplexer-auth",
		c.authenticatedHandler(http.HandlerFunc(c.handleMultiplexerAuth))).Methods("POST")

	if c.EnableDynamicClusters && c.UseInCluster {
		router.Handle("/clusters/{clusterName}/dynamic-owner-session",
			c.authenticatedHandler(http.HandlerFunc(c.handleDynamicOwnerSession))).Methods("POST")
	}

	router.Handle("/encoded-clusters/{encodedClusterName}/clear-token",
		c.authenticatedHandler(http.HandlerFunc(c.handleClearToken))).Methods("POST")
	router.Handle("/clusters/{clusterName}/set-token",
		c.authenticatedHandler(http.HandlerFunc(c.handleSetToken))).Methods("POST")
	router.Handle("/clusters/{clusterName}/accessible-namespaces",
		c.authenticatedHandler(http.HandlerFunc(c.handleAccessibleNamespaces))).Methods("GET")

	handler := clusterRequestHandler(c)
	if c.CacheEnabled {
		handler = CacheMiddleWare(c)(handler)
	}

	router.PathPrefix("/clusters/{clusterName}/{api:.*}").Handler(c.authenticatedHandler(handler))
}

// handleClearToken clears the login cookie for the cluster in the route. It
// requires a JSON content type, so a cross-site form cannot log the user out.
func (c *HeadlampConfig) handleClearToken(w http.ResponseWriter, r *http.Request) {
	mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "application/json" {
		http.Error(w, "Content-Type must be application/json", http.StatusUnsupportedMediaType)
		return
	}

	cluster, err := auth.DecodeClusterFromURL(mux.Vars(r)["encodedClusterName"])
	if err != nil {
		http.Error(w, "Invalid cluster name", http.StatusBadRequest)
		return
	}

	auth.ClearTokenCookieBounded(w, r, cluster, c.BaseURL)
	// A logout must also end the owner session derived from that login and
	// prevent active stateless WebSockets from retaining its identity.
	c.invalidateDynamicOwnerState(w, r, false, dynamicOwnerSessionID(r), "")
	w.WriteHeader(http.StatusOK)
}

func recordRequestCompletion(c *HeadlampConfig, ctx context.Context,
	start time.Time, r *http.Request,
) {
	duration := time.Since(start).Seconds() * 1000 // duration in ms
	c.TelemetryHandler.RecordDuration(ctx, start,
		attribute.String("http.method", r.Method),
		attribute.String("http.path", r.URL.Path),
		attribute.String("cluster", mux.Vars(r)["clusterName"]))
	logger.Log(logger.LevelInfo,
		map[string]string{logFieldDurationMs: fmt.Sprintf("%.2f", duration)},
		nil, "Request completed successfully")
}

// Handle WebSocket connections that include token in Sec-WebSocket-Protocol
// Some cluster setups don't support tokens via Sec-Websocket-Protocol value
// Authorization header is more commonly supported and it also used by kubectl.
func processWebSocketProtocolHeader(r *http.Request) {
	secWebSocketProtocol := r.Header.Get("Sec-Websocket-Protocol")
	if secWebSocketProtocol == "" {
		return
	}

	// Split by comma and trim spaces to get all protocols
	protocols := strings.Split(secWebSocketProtocol, ",")

	var validProtocols []string

	// This prefix is used to identify bearer tokens in the WebSocket protocol
	const bearerTokenPrefix = "base64url.bearer.authorization.k8s.io." // #nosec G101

	for _, protocol := range protocols {
		protocol = strings.TrimSpace(protocol)

		// Process protocols that contain tokens
		if strings.HasPrefix(protocol, bearerTokenPrefix) {
			processTokenProtocol(r, protocol, bearerTokenPrefix)
		} else {
			// Keep non-token protocols
			validProtocols = append(validProtocols, protocol)
		}
	}

	// Update the header with remaining valid protocols or remove it entirely
	if len(validProtocols) > 0 {
		r.Header.Set("Sec-WebSocket-Protocol", strings.Join(validProtocols, ", "))
	} else {
		r.Header.Del("Sec-WebSocket-Protocol")
	}
}

// processTokenProtocol extracts a bearer token from a WebSocket protocol string
// and sets it as an Authorization header if one doesn't already exist.
func processTokenProtocol(r *http.Request, protocol, tokenPrefix string) {
	// Only process if Authorization header is empty
	if r.Header.Get("Authorization") != "" {
		return
	}

	token := strings.TrimPrefix(protocol, tokenPrefix)
	if token == "" {
		return
	}

	// Try to decode token from base64
	decodedBytes, err := base64.URLEncoding.DecodeString(token)
	if err == nil {
		token = string(decodedBytes)
	} else {
		// Account for the possibility of tokens without base64 padding
		decodedBytes, err := base64.RawStdEncoding.DecodeString(token)
		if err == nil {
			token = string(decodedBytes)
		}
	}

	r.Header.Set("Authorization", "Bearer "+token)
}

func (c *HeadlampConfig) serviceProxyEnabled() bool {
	if c.EnableServiceProxy != nil {
		return *c.EnableServiceProxy
	}

	return c.EnableHelm
}

func (c *HeadlampConfig) handleClusterRequests(router *mux.Router) {
	if c.EnableHelm {
		handleClusterHelm(c, router)
	}

	if c.serviceProxyEnabled() {
		handleClusterServiceProxy(c, router)
	} else {
		// Keep disabled service proxy requests out of the catch-all Kubernetes API route.
		const path = "/clusters/{clusterName}/serviceproxy"

		router.Handle(path, http.NotFoundHandler())
		router.PathPrefix(path + "/").Handler(http.NotFoundHandler())
	}

	handleClusterAPI(c, router)
}

// getClusters returns the clusters visible without an owner, which excludes
// all shared dynamic clusters. See getClustersForOwner.
func (c *HeadlampConfig) getClusters() []Cluster {
	return c.getClustersForOwner("")
}

// getClustersForOwner returns the clusters to list for ownerID. Desktop mode
// lists every non-internal cluster. Shared deployments list dynamic clusters
// only when they are internal and owned by ownerID, so an empty ownerID sees
// none.
func (c *HeadlampConfig) getClustersForOwner(ownerID string) []Cluster {
	clusters := []Cluster{}

	contexts, err := c.KubeConfigStore.GetContexts()
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "failed to get contexts")

		return clusters
	}

	managementClusters := discoveryManagementClusters(contexts)
	for _, context := range contexts {
		if c.UseInCluster && context.Source == kubeconfig.DynamicCluster {
			if !context.Internal || ownerID == "" || context.OwnerID != ownerID {
				continue
			}
		}

		if context.Error != "" {
			clusters = append(clusters, Cluster{
				Name:  publicStatelessClusterName(context),
				Error: context.Error,
			})

			continue
		}

		// Internal stateless clusters are visible only through the authenticated
		// owner branch above.
		if context.Internal && !c.UseInCluster {
			continue
		}

		// This should not happen, but it's a defensive check.
		if context.KubeContext == nil {
			logger.Log(logger.LevelError, map[string]string{"context": context.Name},
				errors.New("context.KubeContext is nil"), "error adding context")

			continue
		}

		metadata := clusterMetadata(context, managementClusters)
		if c.UseInCluster && context.Internal &&
			context.Source == kubeconfig.DynamicCluster {
			metadata["isStateless"] = true
		}

		clusters = append(clusters, Cluster{
			Name:                    publicStatelessClusterName(context),
			Server:                  context.Cluster.Server,
			AuthType:                context.AuthType(),
			Metadata:                metadata,
			UsesServiceAccountToken: c.shouldUseUnsafeServiceAccountTokenForContext(context),
		})
	}

	return clusters
}

// parseCustomNameClusters parses the custom name clusters from the kubeconfig.
func parseCustomNameClusters(contexts []kubeconfig.Context) ([]Cluster, []error) {
	clusters := []Cluster{}

	var setupErrors []error

	for _, context := range contexts {
		info := context.KubeContext.Extensions["headlamp_info"]
		if info != nil {
			// Convert the runtime.Unknown object to a byte slice
			unknownBytes, err := json.Marshal(info)
			if err != nil {
				logger.Log(logger.LevelError, map[string]string{logFieldCluster: context.Name},
					err, "unmarshaling context data")

				setupErrors = append(setupErrors, err)

				continue
			}

			// Now, decode the byte slice into CustomObject
			var customObj kubeconfig.CustomObject

			err = json.Unmarshal(unknownBytes, &customObj)
			if err != nil {
				logger.Log(logger.LevelError, map[string]string{logFieldCluster: context.Name},
					err, "unmarshaling into CustomObject")

				setupErrors = append(setupErrors, err)

				continue
			}

			// Check if the CustomName field is present
			if customObj.CustomName != "" {
				context.Name = customObj.CustomName
			}
		}

		clusters = append(clusters, Cluster{
			Name:     context.Name,
			Server:   context.Cluster.Server,
			AuthType: context.AuthType(),
			Metadata: map[string]interface{}{
				"source":     "dynamic_cluster",
				"extensions": context.KubeContext.Extensions,
			},
		})
	}

	return clusters, setupErrors
}

// parseClusterFromKubeConfig parses the kubeconfig and returns a list of contexts and errors.
func parseClusterFromKubeConfig(kubeConfigs []string) ([]Cluster, []error) {
	var clusters []Cluster

	var setupErrors []error

	for _, kubeConfig := range kubeConfigs {
		contexts, contextLoadErrors, err := kubeconfig.LoadContextsFromBase64String(kubeConfig, kubeconfig.DynamicCluster)
		if err != nil {
			setupErrors = append(setupErrors, err)
			continue
		}

		if len(contextLoadErrors) > 0 {
			for _, contextError := range contextLoadErrors {
				setupErrors = append(setupErrors, contextError.Error)
			}
		}

		parsedClusters, parseErrs := parseCustomNameClusters(contexts)
		if len(parseErrs) > 0 {
			setupErrors = append(setupErrors, parseErrs...)
		}

		clusters = append(clusters, parsedClusters...)
	}

	if len(setupErrors) > 0 {
		if len(clusters) == 0 {
			logger.Log(logger.LevelError, nil, setupErrors, "setting up contexts from kubeconfig")
		} else {
			logger.Log(logger.LevelWarn, nil, setupErrors, "setting up contexts from kubeconfig")
		}
	}

	return clusters, setupErrors
}

// getConfig writes the client configuration. Shared dynamic clusters are
// listed only for the owner identified by a validated login or owner session;
// unauthenticated callers still receive the rest of the configuration.
func (c *HeadlampConfig) getConfig(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	ownerID := ""
	if c.EnableDynamicClusters {
		ownerID = c.dynamicOwnerIDBestEffort(r)
	}

	cc := clientConfig{
		ClusterSources:            clusterdiscovery.ClientSourceViews(clusterdiscovery.BuiltinSources(), c.DiscoverySources),
		Clusters:                  c.getClustersForOwner(ownerID),
		IsDynamicClusterEnabled:   c.EnableDynamicClusters,
		NamespaceDiscoveryEnabled: c.EnableNamespaceDiscovery,
		AllowKubeconfigChanges:    c.AllowKubeconfigChanges && !c.UseInCluster,
		DefaultPodDebugImage:      c.PodDebugImage,
		DefaultNodeShellImage:     c.NodeShellImage,
		DefaultNodeShellNamespace: c.NodeShellNamespace,
		DefaultLightTheme:         c.DefaultLightTheme,
		DefaultDarkTheme:          c.DefaultDarkTheme,
		ForceTheme:                c.ForceTheme,
		OidcAutoLogin:             c.OidcAutoLogin,
		BackstageOrigin:           c.BackstageOrigin,
	}

	if c.AdminSettings != nil {
		cc.AdminSettings = c.AdminSettings
	}

	if err := json.NewEncoder(w).Encode(&cc); err != nil {
		logger.Log(logger.LevelError, nil, err, "encoding config")
	}
}

// addCluster adds cluster to store and updates the kubeconfig file.
//
//nolint:funlen // Handler validates cluster configs, updates store, and manages kubeconfig
func (c *HeadlampConfig) addCluster(w http.ResponseWriter, r *http.Request) {
	if c.rejectInClusterDynamicMutation(w) {
		return
	}

	ctx := r.Context()
	start := time.Now()

	_, span := telemetry.CreateSpan(ctx, r, "cluster-management", "addCluster")

	c.TelemetryHandler.RecordEvent(span, "Add cluster request started")
	defer span.End()
	// Defer recording the duration and logging when the request is complete.
	defer recordRequestCompletion(c, ctx, start, r)

	c.TelemetryHandler.RecordRequestCount(ctx, r)

	if err := auth.CheckBackendToken(c.UseInCluster, w, r); err != nil {
		c.TelemetryHandler.RecordError(span, err, "invalid backend token")
		c.TelemetryHandler.RecordErrorCount(ctx, attribute.String("error.type", "invalid token"))
		logger.Log(logger.LevelError, nil, err, "invalid token")

		return
	}

	clusterReq, err := decodeClusterRequest(w, r)
	if err != nil {
		c.TelemetryHandler.RecordError(span, err, "failed to decode cluster request")
		c.TelemetryHandler.RecordErrorCount(ctx, attribute.String("error.type", "decode error"))
		http.Error(w, err.Error(), bodyDecodeStatus(err))

		return
	}

	if c.Telemetry != nil {
		if clusterReq.Name != nil {
			span.SetAttributes(attribute.String("clusterName", *clusterReq.Name))
		}

		if clusterReq.Server != nil {
			span.SetAttributes(attribute.String("clusterServer", *clusterReq.Server))
		}

		span.SetAttributes(attribute.Bool("clusterIsKubeConfig", clusterReq.KubeConfig != nil))
	}

	contexts, setupErrors := c.processClusterRequest(clusterReq)
	if len(contexts) == 0 {
		c.TelemetryHandler.RecordError(span, errors.New("no contexts found in kubeconfig"), "no contexts found in kubeconfig")
		c.TelemetryHandler.RecordErrorCount(ctx, attribute.String("error.type", "no_contexts_found"))
		http.Error(w, "getting contexts from kubeconfig", http.StatusBadRequest)
		logger.Log(logger.LevelError, nil, errors.New("no contexts found in kubeconfig"), "getting contexts from kubeconfig")

		return
	}

	if err := c.handleSetupErrors(setupErrors, ctx, w, span); err != nil {
		return
	}

	if clusterReq.KubeConfig != nil &&
		c.handleImportedClusterPersistence(w, span, *clusterReq.KubeConfig, contexts) {
		return
	}

	if clusterReq.KubeConfig == nil {
		setupErrors = c.addContextsToStore(contexts, nil)
		if err := c.handleSetupErrors(setupErrors, ctx, w, span); err != nil {
			return
		}
	}

	if c.Telemetry != nil {
		accepted := 0

		for _, context := range contexts {
			if clusterReq.KubeConfig == nil || !c.skipImportedContext(context) {
				accepted++
			}
		}

		span.SetAttributes(attribute.Int("contexts.added", accepted))
		span.SetStatus(codes.Ok, "Cluster added successfully")
	}

	// Headers set after WriteHeader are dropped, so set the type getConfig writes first.
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusCreated)
	c.getConfig(w, r)
}

// handleImportedClusterPersistence persists an imported kubeconfig, publishes
// its contexts to the store, and returns true after writing an error response.
func (c *HeadlampConfig) handleImportedClusterPersistence(
	w http.ResponseWriter,
	span trace.Span,
	encoded string,
	contexts []kubeconfig.Context,
) bool {
	if err := c.preflightImportedContexts(contexts); err != nil {
		c.TelemetryHandler.RecordError(span, err, "persisting dynamic kubeconfig")

		return c.handleKubeconfigPersistenceError(w, err)
	}

	if !c.hasAcceptedImportedContext(contexts) {
		http.Error(w, "no kubeconfig contexts were accepted by the skip filter", http.StatusBadRequest)

		return true
	}

	_, err := c.writeKubeConfigAndPublish(
		encoded,
		func(committed *api.Config) error {
			return c.publishImportedContexts(committed, contexts)
		},
	)
	if err == nil {
		return false
	}

	c.TelemetryHandler.RecordError(span, err, "persisting dynamic kubeconfig")

	return c.handleKubeconfigPersistenceError(w, err)
}

var errInvalidImportedCustomName = errors.New("invalid imported customName")

func (c *HeadlampConfig) skipImportedContext(context kubeconfig.Context) bool {
	return c.SkippedKubeContexts != "" &&
		kubeconfig.SkipKubeContextInCommaSeparatedString(c.SkippedKubeContexts)(context)
}

func (c *HeadlampConfig) hasAcceptedImportedContext(contexts []kubeconfig.Context) bool {
	for _, context := range contexts {
		if !c.skipImportedContext(context) {
			return true
		}
	}

	return false
}

// preflightImportedContexts rejects known collisions before installing a file.
// The store's atomic batch check remains authoritative for concurrent requests.
func (c *HeadlampConfig) preflightImportedContexts(contexts []kubeconfig.Context) error {
	seen := make(map[string]bool, len(contexts))

	seenRaw := make(map[string]bool, len(contexts))
	for _, context := range contexts {
		if c.skipImportedContext(context) {
			continue
		}

		name := context.Name

		rawName := context.KubeConfigContextName
		if rawName == "" {
			rawName = name
		}

		if seenRaw[rawName] {
			return fmt.Errorf("%w: context %q", kubeconfig.ErrContextExists, rawName)
		}

		seenRaw[rawName] = true

		if context.KubeContext != nil && context.KubeContext.Extensions["headlamp_info"] != nil {
			custom, err := importedCustomName(context)
			if err != nil {
				return err
			}

			if custom != "" {
				name = custom
			}
		}

		if seen[name] {
			return fmt.Errorf("%w: %s", kubeconfig.ErrContextExists, name)
		}

		seen[name] = true
	}

	for name := range seen {
		_, err := c.KubeConfigStore.GetContext(name)
		switch {
		case err == nil:
			return fmt.Errorf("%w: %s", kubeconfig.ErrContextExists, name)
		case !errors.Is(err, cache.ErrNotFound):
			return err
		}
	}

	return nil
}

func importedCustomName(context kubeconfig.Context) (string, error) {
	info := context.KubeContext.Extensions["headlamp_info"]

	data, err := json.Marshal(info)
	if err != nil {
		return "", fmt.Errorf("%w: context %q: %w", errInvalidImportedCustomName, context.KubeConfigContextName, err)
	}

	var fields map[string]json.RawMessage
	if err := json.Unmarshal(data, &fields); err != nil {
		return "", fmt.Errorf("%w: context %q: %w", errInvalidImportedCustomName, context.KubeConfigContextName, err)
	}

	if raw, exists := fields["customName"]; exists && string(raw) == "null" {
		return "", fmt.Errorf("%w: context %q: customName is null",
			errInvalidImportedCustomName, context.KubeConfigContextName)
	}

	custom, err := MarshalCustomObject(info, context.KubeConfigContextName)
	if err != nil {
		return "", fmt.Errorf("%w: context %q: %w", errInvalidImportedCustomName, context.KubeConfigContextName, err)
	}

	if custom.CustomName != "" && strings.TrimSpace(custom.CustomName) == "" {
		return "", fmt.Errorf("%w: context %q: customName is blank",
			errInvalidImportedCustomName, context.KubeConfigContextName)
	}

	return custom.CustomName, nil
}

// publishImportedContexts reloads only the requested context identities from
// the committed file, including namespaced cluster/user references and stable IDs.
func (c *HeadlampConfig) publishImportedContexts(committed *api.Config, requested []kubeconfig.Context) error {
	path, err := c.kubeConfigPersistenceFile()
	if err != nil {
		return err
	}

	wanted := make(map[string]bool, len(requested))
	for _, context := range requested {
		if c.skipImportedContext(context) {
			continue
		}

		name := context.KubeConfigContextName
		if name == "" {
			name = context.Name
		}

		if committed.Contexts[name] == nil {
			return fmt.Errorf("imported context %q not found in committed kubeconfig", name)
		}

		wanted[name] = true
	}

	if len(wanted) == 0 {
		return nil
	}

	loaded, contextErrors, err := kubeconfig.LoadContextsFromCommittedConfig(
		committedContextSubset(committed, wanted), path, kubeconfig.DynamicCluster,
	)
	if err != nil {
		return err
	}

	var imported []kubeconfig.Context

	for _, context := range loaded {
		if wanted[context.KubeConfigContextName] {
			imported = append(imported, context)
			delete(wanted, context.KubeConfigContextName)
		}
	}

	for _, contextError := range contextErrors {
		name := contextError.ContextName
		if contextError.Context != nil && contextError.Context.KubeConfigContextName != "" {
			name = contextError.Context.KubeConfigContextName
		}

		if wanted[name] {
			return contextError.Error
		}
	}

	for name := range wanted {
		return fmt.Errorf("imported context %q could not be loaded from committed kubeconfig", name)
	}

	return errors.Join(c.addContextsToStore(imported, nil)...)
}

// committedContextSubset retains exactly the requested contexts and their
// references. Loading unrelated broken definitions must not affect an import.
func committedContextSubset(committed *api.Config, wanted map[string]bool) *api.Config {
	subset := *committed
	subset.Contexts = make(map[string]*api.Context, len(wanted))
	subset.Clusters = make(map[string]*api.Cluster)
	subset.AuthInfos = make(map[string]*api.AuthInfo)

	subset.Extensions = nil
	if !wanted[subset.CurrentContext] {
		subset.CurrentContext = ""
	}

	for name := range wanted {
		context := committed.Contexts[name]
		if context == nil {
			continue
		}

		subset.Contexts[name] = context
		if cluster := committed.Clusters[context.Cluster]; cluster != nil {
			subset.Clusters[context.Cluster] = cluster
		}

		if authInfo := committed.AuthInfos[context.AuthInfo]; authInfo != nil {
			subset.AuthInfos[context.AuthInfo] = authInfo
		}
	}

	return &subset
}

// handleKubeconfigPersistenceError writes the appropriate import response and
// returns true when err must stop request processing. A committed durability
// failure is logged and treated as success so completed imports are not retried.
func (c *HeadlampConfig) handleKubeconfigPersistenceError(w http.ResponseWriter, err error) bool {
	if errors.Is(err, kubeconfig.ErrKubeconfigRollbackFailed) {
		logger.Log(logger.LevelError, nil, err, "kubeconfig import rollback failed; disk state unresolved")
		http.Error(w, "setting up contexts from kubeconfig: rollback failed; disk state unresolved",
			http.StatusInternalServerError)

		return true
	}

	if isCommittedKubeconfigDurabilityError(err) {
		logger.Log(logger.LevelError, nil, err, "kubeconfig import committed before durability failure")

		return false
	}

	status := http.StatusInternalServerError

	switch {
	case errors.Is(err, errInvalidImportedCustomName):
		status = http.StatusBadRequest
	case errors.Is(err, kubeconfig.ErrKubeconfigEntryExists), errors.Is(err, kubeconfig.ErrContextExists):
		status = http.StatusConflict
	}

	http.Error(w, "setting up contexts from kubeconfig", status)

	return true
}

// isCommittedKubeconfigDurabilityError reports whether the file committed but
// only durability failed, rather than file or store publication failing.
func isCommittedKubeconfigDurabilityError(err error) bool {
	return errors.Is(err, kubeconfig.ErrKubeconfigCommitted) &&
		!errors.Is(err, kubeconfig.ErrKubeconfigPublicationFailed) &&
		!errors.Is(err, kubeconfig.ErrKubeconfigRollbackFailed)
}

// suppressCommittedKubeconfigDurabilityError logs (and optionally records on span)
// committed-only durability errors and converts them to nil so diagnostics remain
// visible while completed mutations are not retried.
func (c *HeadlampConfig) suppressCommittedKubeconfigDurabilityError(
	span trace.Span, clusterName, operation string, err error,
) error {
	if isCommittedKubeconfigDurabilityError(err) {
		msg := fmt.Sprintf("kubeconfig %s committed before durability failure", operation)

		if span != nil && c != nil && c.TelemetryHandler != nil {
			c.TelemetryHandler.RecordError(span, err, msg)
		}

		logger.Log(logger.LevelError, map[string]string{logFieldCluster: clusterName}, err, msg)

		return nil
	}

	return err
}

// decodeClusterRequest decodes the cluster request from the request body.
func decodeClusterRequest(w http.ResponseWriter, r *http.Request) (ClusterReq, error) {
	var clusterReq ClusterReq
	if err := decodeRequestBody(w, r, &clusterReq); err != nil {
		logger.Log(logger.LevelError, nil, err, "decoding cluster info")
		return ClusterReq{}, fmt.Errorf("decoding cluster info: %w", err)
	}

	if (clusterReq.KubeConfig == nil) && (clusterReq.Name == nil || clusterReq.Server == nil) {
		return ClusterReq{}, errors.New("please provide a 'name' and 'server' fields at least")
	}

	// A blank name would add a cluster that cannot be opened or deleted by name.
	if clusterReq.KubeConfig == nil &&
		(strings.TrimSpace(*clusterReq.Name) == "" || strings.TrimSpace(*clusterReq.Server) == "") {
		return ClusterReq{}, errors.New("'name' and 'server' must not be blank")
	}

	return clusterReq, nil
}

// handleSetupErrors logs setupErrors, records them on span and writes a 400
// response, or 409 when a context already exists. It returns setupErrors, so a
// non-nil result means the response has been written.
func (c *HeadlampConfig) handleSetupErrors(setupErrors []error,
	ctx context.Context, w http.ResponseWriter, span trace.Span,
) []error {
	if len(setupErrors) > 0 {
		logger.Log(logger.LevelError, nil, setupErrors, "setting up contexts from kubeconfig")

		if c.Telemetry != nil {
			span.SetStatus(codes.Error, "Failed to setup contexts from kubeconfig")

			errMsg := fmt.Sprintf("%v", setupErrors)
			span.SetAttributes(attribute.String("error.message", errMsg))

			for _, setupErr := range setupErrors {
				c.TelemetryHandler.RecordError(span, setupErr, "setup error")
			}
		}

		c.TelemetryHandler.RecordErrorCount(ctx, attribute.String("error.type", "setup_context_error"))

		status := http.StatusBadRequest

		for _, setupErr := range setupErrors {
			if errors.Is(setupErr, kubeconfig.ErrContextExists) {
				status = http.StatusConflict
				break
			}
		}

		http.Error(w, "setting up contexts from kubeconfig", status)

		return setupErrors
	}

	return nil
}

// processClusterRequest processes the cluster request.
func (c *HeadlampConfig) processClusterRequest(clusterReq ClusterReq) ([]kubeconfig.Context, []error) {
	if clusterReq.KubeConfig != nil {
		return c.processKubeConfig(clusterReq)
	}

	return c.processManualConfig(clusterReq)
}

// processKubeConfig processes the kubeconfig request.
func (c *HeadlampConfig) processKubeConfig(clusterReq ClusterReq) ([]kubeconfig.Context, []error) {
	contexts, contextLoadErrors, err := kubeconfig.LoadContextsFromBase64String(
		*clusterReq.KubeConfig,
		kubeconfig.DynamicCluster,
	)

	var acceptedErrors []kubeconfig.ContextLoadError

	for _, contextError := range contextLoadErrors {
		context := kubeconfig.Context{Name: contextError.ContextName}
		if contextError.Context != nil {
			context = *contextError.Context
		}

		if !c.skipImportedContext(context) {
			acceptedErrors = append(acceptedErrors, contextError)
		}
	}

	setupErrors := c.handleLoadErrors(err, acceptedErrors)

	if len(acceptedErrors) == 0 && err == nil {
		path, err := c.kubeConfigPersistenceFile()
		if err != nil {
			setupErrors = append(setupErrors, err)
		} else {
			for i := range contexts {
				contexts[i].KubeConfigPath = path
			}
		}
	}

	return contexts, setupErrors
}

// processManualConfig processes the manual config request.
func (c *HeadlampConfig) processManualConfig(clusterReq ClusterReq) ([]kubeconfig.Context, []error) {
	conf := &api.Config{
		Clusters: map[string]*api.Cluster{
			*clusterReq.Name: {
				Server:                   *clusterReq.Server,
				InsecureSkipTLSVerify:    clusterReq.InsecureSkipTLSVerify,
				CertificateAuthorityData: clusterReq.CertificateAuthorityData,
			},
		},
		Contexts: map[string]*api.Context{
			*clusterReq.Name: {
				Cluster: *clusterReq.Name,
			},
		},
	}

	contexts, setupErrors := kubeconfig.LoadContextsFromAPIConfig(conf, true)
	validated := contexts[:0]

	for index := range contexts {
		if err := contexts[index].ValidateTransport(); err != nil {
			setupErrors = append(setupErrors, err)
			continue
		}

		validated = append(validated, contexts[index])
	}

	return validated, setupErrors
}

// handleLoadErrors handles the load errors.
func (c *HeadlampConfig) handleLoadErrors(err error, contextLoadErrors []kubeconfig.ContextLoadError) []error {
	var setupErrors []error

	if err != nil {
		setupErrors = append(setupErrors, err)
	}

	for _, contextError := range contextLoadErrors {
		setupErrors = append(setupErrors, contextError.Error)
	}

	return setupErrors
}

// writeKubeConfig persists the kubeconfig and returns its server-selected file path.
func (c *HeadlampConfig) writeKubeConfig(kubeConfigBase64 string) (string, error) {
	return c.writeKubeConfigAndPublish(kubeConfigBase64, nil)
}

func (c *HeadlampConfig) filterSkippedImport(config *api.Config) {
	if c.SkippedKubeContexts == "" {
		return
	}

	skippedClusters, skippedUsers := map[string]bool{}, map[string]bool{}

	for name, context := range config.Contexts {
		if c.skipImportedContext(kubeconfig.Context{Name: kubeconfig.MakeDNSFriendly(name), KubeConfigContextName: name}) {
			delete(config.Contexts, name)

			if context != nil {
				skippedClusters[context.Cluster] = true
				skippedUsers[context.AuthInfo] = true

				if config.CurrentContext == name {
					config.CurrentContext = ""
				}
			}
		}
	}

	clusters, users := map[string]bool{}, map[string]bool{}

	for _, context := range config.Contexts {
		if context != nil {
			clusters[context.Cluster] = true
			users[context.AuthInfo] = true
		}
	}

	for name := range skippedClusters {
		if !clusters[name] {
			delete(config.Clusters, name)
		}
	}

	for name := range skippedUsers {
		if !users[name] {
			delete(config.AuthInfos, name)
		}
	}
}

func setImportedReferenceOrigin(config *api.Config) error {
	cwd, err := os.Getwd()
	if err != nil {
		return err
	}

	origin := filepath.Join(cwd, "kubeconfig")

	for _, cluster := range config.Clusters {
		if cluster != nil {
			cluster.LocationOfOrigin = origin
		}
	}

	for _, authInfo := range config.AuthInfos {
		if authInfo != nil {
			authInfo.LocationOfOrigin = origin
		}
	}

	return nil
}

// writeKubeConfigAndPublish decodes and validates kubeConfigBase64, creates the
// persistence directory after policy approval, and returns its persisted path.
// publish runs after the file replacement has committed.
func (c *HeadlampConfig) writeKubeConfigAndPublish(
	kubeConfigBase64 string,
	publish func(*api.Config) error,
) (string, error) {
	kubeConfigByte, err := base64.StdEncoding.DecodeString(kubeConfigBase64)
	if err != nil {
		return "", fmt.Errorf("decoding kubeconfig: %w", err)
	}

	config, err := clientcmd.Load(kubeConfigByte)
	if err != nil {
		return "", fmt.Errorf("loading kubeconfig: %w", err)
	}

	c.filterSkippedImport(config)

	if err := setImportedReferenceOrigin(config); err != nil {
		return "", err
	}

	policy, err := c.kubeConfigFilePolicy()
	if err != nil {
		return "", err
	}

	kubeConfigPersistenceFile := filepath.Join(c.kubeConfigPersistenceDir, "config")
	if err := policy.CheckPath(kubeConfigPersistenceFile, kubeconfig.DynamicCluster); err != nil {
		return "", err
	}

	kubeConfigPersistenceDir, err := cfg.MakeKubeConfigsDir(c.kubeConfigPersistenceDir)
	if err != nil {
		return "", fmt.Errorf("creating kubeconfig persistence dir: %w", err)
	}

	if err := policy.WriteToFileIfAbsentAndPublish(
		*config,
		kubeConfigPersistenceDir,
		kubeconfig.DynamicCluster,
		publish,
	); err != nil {
		return "", err
	}

	return kubeConfigPersistenceFile, nil
}

// addContextsToStore adds the contexts to the store.
func (c *HeadlampConfig) addContextsToStore(contexts []kubeconfig.Context, setupErrors []error) []error {
	contextPointers := make([]*kubeconfig.Context, len(contexts))

	for i := range contexts {
		contexts[i].Source = kubeconfig.DynamicCluster
		contextPointers[i] = &contexts[i]
	}

	if err := c.KubeConfigStore.AddContextsIfAbsent(contextPointers); err != nil {
		setupErrors = append(setupErrors, err)
	}

	return setupErrors
}

// deleteCluster deletes the cluster from the store and updates the kubeconfig file.
func (c *HeadlampConfig) deleteCluster(w http.ResponseWriter, r *http.Request) {
	if c.rejectInClusterDynamicMutation(w) {
		return
	}

	ctx := r.Context()
	start := time.Now()

	_, span := telemetry.CreateSpan(ctx, r, "cluster-management", "deleteCluster")
	defer span.End()

	c.TelemetryHandler.RecordRequestCount(ctx, r)

	defer func() {
		duration := time.Since(start).Milliseconds()

		c.TelemetryHandler.RecordDuration(ctx, start, attribute.String("api.route", "/cluster/delete"))
		logger.Log(logger.LevelInfo, map[string]string{
			logFieldDurationMs: fmt.Sprintf("%d", duration),
			"api.route":        "/cluster/delete",
		}, nil, "Completed deleteCluster request")
	}()

	name := mux.Vars(r)["name"]

	if err := auth.CheckBackendToken(c.UseInCluster, w, r); err != nil {
		c.TelemetryHandler.RecordError(span, err, "invalid backend token")
		c.TelemetryHandler.RecordErrorCount(ctx, attribute.String("error.type", "invalid_token"))
		logger.Log(logger.LevelError, nil, err, "invalid token")

		return
	}

	removeKubeConfig := r.URL.Query().Get("removeKubeConfig") == "true"

	c.deleteMu.Lock()
	if !c.deleteSelectedCluster(w, r, span, name, removeKubeConfig) {
		c.deleteMu.Unlock()

		return
	}
	c.deleteMu.Unlock()

	logger.Log(logger.LevelInfo, map[string]string{logFieldCluster: name, "proxy": name},
		nil, "removed cluster successfully")

	c.getConfig(w, r)
}

type clusterDeleteIdentity struct {
	ClusterID    string `json:"clusterID,omitempty"`
	ConfigPath   string `json:"configPath,omitempty"`
	OriginalName string `json:"originalName,omitempty"`
	Source       int    `json:"source"`
}

func clusterDeleteOrigin(context *kubeconfig.Context) clusterDeleteIdentity {
	if context == nil {
		return clusterDeleteIdentity{}
	}

	original := context.KubeConfigContextName
	if original == "" {
		original = context.Name
	}

	id := context.ClusterID
	if id == "" && context.KubeConfigPath != "" && original != "" {
		id = context.KubeConfigPath + "+" + kubeconfig.MakeDNSFriendly(original)
	}

	return clusterDeleteIdentity{
		ClusterID: id, ConfigPath: context.KubeConfigPath, OriginalName: original, Source: context.Source,
	}
}

func (target clusterDeleteIdentity) provided() bool {
	return target.ClusterID != "" || target.ConfigPath != "" || target.OriginalName != ""
}

func (target clusterDeleteIdentity) matches(origin clusterDeleteIdentity) bool {
	return (!target.provided() || origin != (clusterDeleteIdentity{})) &&
		(target.ClusterID == "" || target.ClusterID == origin.ClusterID) &&
		(target.ConfigPath == "" || target.ConfigPath == origin.ConfigPath) &&
		(target.OriginalName == "" || target.OriginalName == origin.OriginalName)
}

func (target clusterDeleteIdentity) matchesAny(origins []clusterDeleteIdentity) bool {
	for _, origin := range origins {
		if target.matches(origin) {
			return true
		}
	}

	return false
}

//nolint:funlen // Selection validation, publication and retry persistence share one transaction.
func (c *HeadlampConfig) deleteSelectedCluster(
	w http.ResponseWriter, r *http.Request, span trace.Span, name string, removeKubeConfig bool,
) bool {
	ctx := r.Context()
	query := r.URL.Query()
	target := clusterDeleteIdentity{
		ClusterID: query.Get("clusterID"), ConfigPath: query.Get("configPath"), OriginalName: query.Get("originalName"),
	}

	stored, getErr := c.KubeConfigStore.GetContext(name)
	managed := getErr == nil && managedClusterContext(stored)

	statePath, err := c.clusterDeleteTombstonePath(stored)
	if err != nil {
		c.handleError(w, ctx, span, err, "getting cluster deletion state", http.StatusInternalServerError)

		return false
	}

	if err := c.loadClusterDeleteTombstones(statePath); err != nil {
		c.handleError(w, ctx, span, err, "reading cluster deletion state", http.StatusInternalServerError)

		return false
	}

	deleted := c.deletedClusters[name]
	switch {
	case target.provided():
		if (getErr == nil && !target.matches(clusterDeleteOrigin(stored))) || getErr != nil {
			if target.matchesAny(deleted) {
				return true
			}

			return c.rejectDeleteTarget(w, ctx, span, target, removeKubeConfig, managed)
		}
	case len(deleted) != 0:
		// A legacy retry cannot select a newly exposed connection under the same
		// name. An explicit target can still select and delete that connection.
		return true
	case getErr != nil:
		if removeKubeConfig && !c.AllowKubeconfigChanges {
			c.handleError(w, ctx, span, errors.New("kubeconfig changes are disabled"),
				"removing cluster from kubeconfig is forbidden", http.StatusForbidden)

			return false
		}

		c.handleError(w, ctx, span, getErr, "failed to find cluster", http.StatusNotFound)

		return false
	}

	if managed {
		// The UI deletes imported clusters without the administrator-file flag.
		// Persist that deletion so the managed watcher cannot resurrect them.
		removeKubeConfig = true
	}

	if removeKubeConfig {
		if !c.handleRemoveKubeConfig(w, ctx, span, name, managed, stored) {
			return false
		}
	} else if getErr == nil {
		replaced, err := c.KubeConfigStore.ReplaceContext(name, stored, nil)
		if err != nil {
			c.handleError(w, ctx, span, err, "failed to delete cluster", http.StatusInternalServerError)

			return false
		}

		if !replaced {
			c.handleError(w, ctx, span, kubeconfig.ErrContextExists,
				"cluster changed during deletion", http.StatusConflict)

			return false
		}
	}

	if getErr == nil {
		origin := clusterDeleteOrigin(stored)
		c.rememberClusterDelete(name, origin)

		if managed && statePath != "" {
			if err := c.writeClusterDeleteTombstones(statePath); err != nil {
				c.handleError(w, ctx, span, err, "recording cluster deletion", http.StatusInternalServerError)

				return false
			}
		}
	}

	return true
}

func (c *HeadlampConfig) rememberClusterDelete(name string, origin clusterDeleteIdentity) {
	if !slices.Contains(c.deletedClusters[name], origin) {
		c.deletedClusters[name] = append(c.deletedClusters[name], origin)
	}
}

func (c *HeadlampConfig) rejectDeleteTarget(
	w http.ResponseWriter, ctx context.Context, span trace.Span,
	target clusterDeleteIdentity, removeKubeConfig, managed bool,
) bool {
	// The current source never authorizes a different explicit administrator target.
	if !c.AllowKubeconfigChanges && (removeKubeConfig || managed || c.administratorDeleteTarget(target)) {
		c.handleError(w, ctx, span, errors.New("kubeconfig changes are disabled"),
			"removing cluster from kubeconfig is forbidden", http.StatusForbidden)

		return false
	}

	c.handleError(w, ctx, span, errors.New("cluster target not found"), "failed to find cluster", http.StatusNotFound)

	return false
}

func (c *HeadlampConfig) administratorDeleteTarget(target clusterDeleteIdentity) bool {
	for _, path := range filepath.SplitList(c.KubeConfigPath) {
		if path != "" && (target.ConfigPath == path || (target.ClusterID != "" &&
			strings.HasPrefix(target.ClusterID, path+"+"))) {
			return true
		}
	}

	return false
}

// clusterDeleteTombstonePath keeps retry state alongside only the managed file.
// Administrator deletions never write to this directory.
func (c *HeadlampConfig) clusterDeleteTombstonePath(stored *kubeconfig.Context) (string, error) {
	if !managedClusterContext(stored) && (stored != nil || c.KubeConfigDir == "") {
		return "", nil
	}

	path, err := c.kubeConfigPersistenceFile()
	if err != nil || (stored != nil && filepath.Clean(path) != filepath.Clean(stored.KubeConfigPath)) {
		return "", err
	}

	return filepath.Join(filepath.Dir(path), "deleted-clusters.json"), nil
}

func (c *HeadlampConfig) loadClusterDeleteTombstones(path string) error {
	if c.deletedClusters == nil {
		c.deletedClusters = make(map[string][]clusterDeleteIdentity)
	}

	if path == "" {
		return nil
	}

	if info, err := os.Lstat(path); err == nil && !info.Mode().IsRegular() {
		return errors.New("cluster deletion state is not a regular file")
	} else if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}

	data, err := kubeconfig.ReadBoundedRegularFile(path, 1024*1024, "cluster deletion state")
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}

	if err != nil {
		return err
	}

	var persisted map[string][]clusterDeleteIdentity
	if err := json.Unmarshal(data, &persisted); err != nil {
		return err
	}

	for name, origins := range persisted {
		for _, origin := range origins {
			if !slices.Contains(c.deletedClusters[name], origin) {
				c.deletedClusters[name] = append(c.deletedClusters[name], origin)
			}
		}
	}

	return nil
}

func (c *HeadlampConfig) writeClusterDeleteTombstones(path string) error {
	persisted := make(map[string][]clusterDeleteIdentity)

	for name, origins := range c.deletedClusters {
		for _, origin := range origins {
			if origin.Source == kubeconfig.DynamicCluster {
				persisted[name] = append(persisted[name], origin)
			}
		}
	}

	data, err := json.Marshal(persisted)
	if err != nil {
		return err
	}

	file, err := os.CreateTemp(filepath.Dir(path), ".deleted-clusters-*")
	if err != nil {
		return err
	}
	defer func() { _ = os.Remove(file.Name()) }()

	if _, err := file.Write(data); err != nil {
		_ = file.Close()

		return err
	}

	if err := file.Sync(); err != nil {
		_ = file.Close()

		return err
	}

	if err := file.Close(); err != nil {
		return err
	}

	return os.Rename(file.Name(), path)
}

func managedClusterContext(context *kubeconfig.Context) bool {
	return context != nil && context.Source == kubeconfig.DynamicCluster && !context.Internal &&
		context.KubeConfigPath != "" && context.KubeConfigContextName != ""
}

func sameClusterDeleteSnapshot(first, current *kubeconfig.Context) bool {
	return first == current || (first != nil && current != nil &&
		clusterDeleteOrigin(first) == clusterDeleteOrigin(current) &&
		reflect.DeepEqual(first.Cluster, current.Cluster) &&
		reflect.DeepEqual(first.AuthInfo, current.AuthInfo) &&
		sameDeleteKubeContext(first.KubeContext, current.KubeContext) &&
		first.Internal == current.Internal && first.Error == current.Error)
}

func sameDeleteKubeContext(first, current *api.Context) bool {
	if first == nil || current == nil {
		return first == current
	}

	return first.Cluster == current.Cluster && first.AuthInfo == current.AuthInfo && first.Namespace == current.Namespace
}

// handleRemoveKubeConfig removes the cluster from the kubeconfig file.
//
//nolint:funlen // Authorization, transaction, and rollback status are handled together.
func (c *HeadlampConfig) handleRemoveKubeConfig(
	w http.ResponseWriter,
	ctx context.Context,
	span trace.Span,
	name string,
	managed bool,
	snapshot ...*kubeconfig.Context,
) bool {
	if !c.AllowKubeconfigChanges && !managed {
		c.handleError(w, ctx, span, errors.New("kubeconfig changes are disabled"),
			"removing cluster from kubeconfig is forbidden", http.StatusForbidden)

		return false
	}

	clusterContext, err := c.KubeConfigStore.GetContext(name)
	if err != nil {
		c.handleError(w, ctx, span, err, "failed to find cluster", http.StatusNotFound)

		return false
	}

	if managed && !managedClusterContext(clusterContext) {
		if !c.AllowKubeconfigChanges {
			c.handleError(w, ctx, span, errors.New("kubeconfig changes are disabled"),
				"removing cluster from kubeconfig is forbidden", http.StatusForbidden)
		} else {
			c.handleError(w, ctx, span, kubeconfig.ErrContextExists,
				"cluster changed during deletion", http.StatusConflict)
		}

		return false
	}

	if !managed && len(snapshot) > 0 && snapshot[0] != nil &&
		clusterDeleteOrigin(snapshot[0]) != clusterDeleteOrigin(clusterContext) {
		status := http.StatusNotFound
		if !c.AllowKubeconfigChanges {
			status = http.StatusForbidden
		}

		c.handleError(w, ctx, span, errors.New("cluster target changed during deletion"),
			"failed to find cluster", status)

		return false
	}

	if managed && len(snapshot) > 0 && snapshot[0] != nil &&
		!sameClusterDeleteSnapshot(snapshot[0], clusterContext) {
		c.handleError(w, ctx, span, kubeconfig.ErrContextExists,
			"cluster changed during deletion", http.StatusConflict)

		return false
	}

	if clusterContext.KubeConfigPath == "" || clusterContext.KubeConfigContextName == "" {
		c.handleError(w, ctx, span, errors.New("cluster has no persistent kubeconfig origin"),
			"failed to determine cluster kubeconfig", http.StatusBadRequest)

		return false
	}

	policy, err := c.kubeConfigFilePolicy()
	if err != nil {
		c.handleError(w, ctx, span, err, "getting kubeconfig file policy", http.StatusInternalServerError)

		return false
	}

	// Keep the import lock identity: both operations use the server-recorded origin.
	err = c.removePersistentContextAndReconcile(
		name, clusterContext,
		func(publish func() error) error {
			if managed {
				return policy.RemoveContextFromFileIfCurrentAndPublish(
					clusterContext.KubeConfigContextName, clusterContext.KubeConfigPath, clusterContext.Source,
					clusterContext, publish,
				)
			}

			return policy.RemoveContextFromFileAndPublish(
				clusterContext.KubeConfigContextName,
				clusterContext.KubeConfigPath,
				clusterContext.Source,
				publish,
			)
		},
	)
	if isCommittedKubeconfigDurabilityError(err) {
		c.TelemetryHandler.RecordError(span, err, "persisted kubeconfig deletion before durability failure")
		logger.Log(logger.LevelError, nil, err, "kubeconfig deletion committed before directory sync")
	}

	if err != nil && !isCommittedKubeconfigDurabilityError(err) {
		c.handleError(w, ctx, span, err, "failed to remove cluster from kubeconfig", kubeconfigDeleteStatus(err))

		return false
	}

	return true
}

func kubeconfigDeleteStatus(err error) int {
	if errors.Is(err, kubeconfig.ErrKubeconfigRollbackFailed) {
		return http.StatusInternalServerError
	}

	if errors.Is(err, kubeconfig.ErrContextExists) {
		return http.StatusConflict
	}

	return http.StatusInternalServerError
}

// removePersistentContextAndReconcile runs removeFile, using publish to remove
// the corresponding store entry only after the persisted replacement commits.
// It marks committed writes without store publication as publication failures.
func (c *HeadlampConfig) removePersistentContextAndReconcile(
	name string, expected *kubeconfig.Context, removeFile func(publish func() error) error,
) error {
	published := false

	err := removeFile(func() error {
		current := expected
		for attempt := 0; attempt < 5; attempt++ {
			replaced, err := c.KubeConfigStore.ReplaceContext(name, current, nil)
			if err != nil {
				return err
			}

			if replaced {
				published = true

				return nil
			}

			current, err = c.KubeConfigStore.GetContext(name)
			if err != nil || !sameClusterDeleteSnapshot(expected, current) {
				return fmt.Errorf("%w: cluster %q changed during deletion", kubeconfig.ErrContextExists, name)
			}
		}

		return fmt.Errorf("%w: cluster %q changed during deletion", kubeconfig.ErrContextExists, name)
	})
	if errors.Is(err, kubeconfig.ErrKubeconfigCommitted) && !published {
		return errors.Join(
			err,
			kubeconfig.ErrKubeconfigPublicationFailed,
		)
	}

	return err
}

// Get path of kubeconfig we load headlamp with from source.
func (c *HeadlampConfig) getKubeConfigPath(source string) (string, error) {
	if source == kubeConfigSource {
		return c.KubeConfigPath, nil
	}

	return c.kubeConfigPersistenceFile()
}

// Handler for renaming a stateless cluster.
func (c *HeadlampConfig) handleStatelessClusterRename(w http.ResponseWriter, r *http.Request, clusterName string) {
	ctx := r.Context()
	start := time.Now()

	c.TelemetryHandler.RecordRequestCount(ctx, r, attribute.String("cluster", clusterName))
	_, span := telemetry.CreateSpan(ctx, r, "cluster-rename", "handleStatelessClusterRename",
		attribute.String("cluster", clusterName),
	)
	c.TelemetryHandler.RecordEvent(span, "Stateless cluster rename request started")

	defer span.End()

	userID := r.Header.Get("X-HEADLAMP-USER-ID")
	if userID == "" {
		c.handleError(w, ctx, span, errors.New("user ID is required for stateless cluster rename"),
			"missing stateless user ID", http.StatusBadRequest)

		return
	}

	contextKey := statelessContextKey(clusterName, userID)
	if err := c.KubeConfigStore.RemoveContext(contextKey); err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldCluster: clusterName},
			err, "removing stateless cluster context")
		c.TelemetryHandler.RecordError(span, err, "removing stateless cluster context")
		c.TelemetryHandler.RecordErrorCount(ctx, attribute.String("error.type", "remove_context_failure"))
		http.Error(w, err.Error(), http.StatusBadRequest)

		return
	}

	// Headers set after WriteHeader are dropped, so set the type getConfig writes first.
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusCreated)
	c.getConfig(w, r)

	duration := time.Since(start).Milliseconds()
	c.TelemetryHandler.RecordDuration(ctx, start, attribute.String("api.route", "handleStatelessClusterRename"))
	logger.Log(logger.LevelInfo, map[string]string{
		logFieldDurationMs: fmt.Sprintf("%d", duration),
		"api.route":        "handleStatelessClusterRename",
	}, nil, "Completed stateless cluster rename")
}

// customNameToExtensions writes the custom name to the Extensions map in the kubeconfig.
func customNameToExtensions(config *api.Config, contextName, newClusterName, path string) error {
	return kubeconfig.ModifyConfigFile(path, func(current *api.Config) error {
		contextConfig, ok := current.Contexts[contextName]
		if !ok {
			return fmt.Errorf("context %q not found in kubeconfig", contextName)
		}

		return updateHeadlampInfo(contextConfig, map[string]interface{}{"customName": newClusterName})
	}, func(current *api.Config) error {
		*config = *current
		return nil
	})
}

// updateCustomContextToCache updates the custom context to the cache.
func (c *HeadlampConfig) updateCustomContextToCache(
	config *api.Config, clusterName, contextName string, expected *kubeconfig.Context,
) []error {
	context, ok := config.Contexts[contextName]
	if !ok {
		return []error{fmt.Errorf("context %q not found in kubeconfig", contextName)}
	}

	if expected == nil {
		return []error{errors.New("expected registered context is required")}
	}

	// Renaming must not discard the source, kubeconfig identity, or other contexts.
	updated := expected.Copy()
	updated.Name = kubeconfig.MakeDNSFriendly(contextName)
	updated.KubeContext = context.DeepCopy()
	updated.KubeConfigContextName = contextName

	if err := c.KubeConfigStore.MoveContextIfCurrent(
		clusterName, expected, updated,
	); err != nil {
		return []error{err}
	}

	return nil
}

// Handler for renaming a cluster.
func (c *HeadlampConfig) renameCluster(w http.ResponseWriter, r *http.Request) {
	if c.rejectInClusterDynamicMutation(w) {
		return
	}

	ctx := r.Context()
	start := time.Now()
	clusterName := mux.Vars(r)["name"]

	// Setup telemetry
	_, span := telemetry.CreateSpan(ctx, r, "cluster-rename", "renameCluster",
		attribute.String("cluster", clusterName),
	)
	defer span.End()

	c.TelemetryHandler.RecordEvent(span, "Rename cluster request started")
	c.TelemetryHandler.RecordRequestCount(ctx, r, attribute.String("cluster", clusterName))

	// Parse request and validate
	var reqBody RenameClusterRequest
	if err := decodeRequestBody(w, r, &reqBody); err != nil {
		c.handleError(w, ctx, span, err, "failed to decode request body", bodyDecodeStatus(err))
		return
	}

	// Handle stateless clusters separately
	if reqBody.Stateless {
		c.TelemetryHandler.RecordEvent(span, "Delegating to handleStatelessClusterRename")
		c.handleStatelessClusterRename(w, r, clusterName)

		return
	}

	if err := c.handleClusterRename(w, r, clusterName, reqBody, ctx, span); err != nil {
		return // Error already handled inside handleClusterRename
	}

	// Record success metrics and logging
	c.TelemetryHandler.RecordDuration(ctx, start, attribute.String("api.route", "renameCluster"))
	logger.Log(logger.LevelInfo, map[string]string{
		logFieldDurationMs: fmt.Sprintf("%d", time.Since(start).Milliseconds()),
		"api.route":        "renameCluster",
	}, nil, "Completed renameCluster request")
}

// handleClusterRename renames the stored kubeconfig context for clusterName as
// requested in reqBody, setting the Headlamp custom name in the file that
// defines it. On success it writes 201 with the updated client configuration.
// Otherwise it writes the error response itself and returns the error: 400 for
// a name already used in the file and 409 when the new name collides with a
// loaded context.
//
//nolint:funlen // Validation, publication and rollback precedence stay together.
func (c *HeadlampConfig) handleClusterRename(w http.ResponseWriter, r *http.Request,
	clusterName string, reqBody RenameClusterRequest, ctx context.Context, span trace.Span,
) error {
	stored, err := c.clusterRenameOrigin(w, ctx, span, clusterName)
	if err != nil {
		return err
	}

	path := stored.KubeConfigPath
	contextName := stored.KubeConfigContextName

	duplicateName := errors.New("cluster name already in use")

	policy, err := c.kubeConfigFilePolicy()
	if err != nil {
		c.handleError(w, ctx, span, err, "getting kubeconfig file policy", http.StatusInternalServerError)

		return err
	}

	err = policy.ModifyConfigFile(path, stored.Source, func(config *api.Config, _ int) error {
		if !CheckUniqueName(config.Contexts, clusterName, reqBody.NewClusterName, contextName) {
			return duplicateName
		}

		contextConfig, ok := config.Contexts[contextName]
		if !ok {
			return fmt.Errorf("context %q not found in kubeconfig", contextName)
		}

		newClusterName := reqBody.NewClusterName
		if newClusterName == contextName || newClusterName == kubeconfig.MakeDNSFriendly(contextName) {
			newClusterName = ""
		}

		return updateHeadlampInfo(contextConfig, map[string]interface{}{"customName": newClusterName})
	}, func(config *api.Config, _ int) error {
		return errors.Join(c.updateCustomContextToCache(config, clusterName, contextName, stored)...)
	})

	err = c.suppressCommittedKubeconfigDurabilityError(span, clusterName, "rename", err)
	if err != nil {
		status := http.StatusInternalServerError

		switch {
		case errors.Is(err, kubeconfig.ErrKubeconfigRollbackFailed):
			status = http.StatusInternalServerError
		case errors.Is(err, duplicateName):
			status = http.StatusBadRequest
		case errors.Is(err, kubeconfig.ErrContextExists):
			status = http.StatusConflict
		}

		c.handleError(w, ctx, span, err, "failed to rename kubeconfig context", status)

		return err
	}

	// Headers set after WriteHeader are dropped, so set the type getConfig writes first.
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusCreated)
	c.getConfig(w, r)

	return nil
}

// clusterRenameOrigin returns the stored context to rename for clusterName. It
// writes 403 when kubeconfig changes are disabled and 404 when the cluster is
// unknown, returning the corresponding error.
func (c *HeadlampConfig) clusterRenameOrigin(
	w http.ResponseWriter, ctx context.Context, span trace.Span, clusterName string,
) (*kubeconfig.Context, error) {
	if !c.AllowKubeconfigChanges {
		renameErr := errors.New("kubeconfig changes are disabled")
		c.handleError(w, ctx, span, renameErr,
			"renaming cluster in kubeconfig is forbidden", http.StatusForbidden)

		return nil, renameErr
	}

	stored, err := c.KubeConfigStore.GetContext(clusterName)
	if err != nil {
		c.handleError(w, ctx, span, err, "failed to find cluster", http.StatusNotFound)

		return nil, err
	}

	if !stored.CanRename() {
		renameErr := errors.New("cluster has no persistent kubeconfig origin")
		c.handleError(w, ctx, span, renameErr, "cluster name is managed by its source", http.StatusBadRequest)

		return nil, renameErr
	}

	return stored, nil
}

// findMatchingContextName checks all contexts, returning the key for whichever
// has a matching customObj.CustomName, if any. It also handles the case where
// the clusterName is a DNS-friendly version of the original context key
// (e.g. slashes replaced with double dashes by MakeDNSFriendly).
//
// Resolution order:
//  1. Custom name match (headlamp_info extension) — highest priority, returns immediately.
//  2. Exact key match — avoids DNS-friendly ambiguity when the name already exists verbatim.
//  3. DNS-friendly match — collects all candidates; warns and picks the
//     lexicographically first one when multiple keys map to the same form.
func findMatchingContextName(config *api.Config, clusterName string) string {
	// 1. Custom name takes priority: return the real context key immediately.
	for k, v := range config.Contexts {
		if v == nil {
			continue
		}

		info := v.Extensions["headlamp_info"]
		if info == nil {
			continue
		}

		customObj, err := MarshalCustomObject(info, k)
		if err != nil {
			logger.Log(logger.LevelError, map[string]string{logFieldCluster: k},
				err, "marshaling custom object")

			continue
		}

		if customObj.CustomName != "" && customObj.CustomName == clusterName {
			return k
		}
	}

	// 2. Exact key match: clusterName is already a verbatim context key.
	if _, ok := config.Contexts[clusterName]; ok {
		return clusterName
	}

	// 3. DNS-friendly match: collect all keys whose DNS-friendly form matches.
	// Sorting makes the selection deterministic when multiple keys collide.
	var matches []string

	for k := range config.Contexts {
		if kubeconfig.MakeDNSFriendly(k) == clusterName {
			matches = append(matches, k)
		}
	}

	switch len(matches) {
	case 1:
		return matches[0]
	case 0:
		return clusterName
	default:
		sort.Strings(matches)
		logger.Log(logger.LevelWarn,
			map[string]string{"clusterName": clusterName},
			nil,
			fmt.Sprintf("ambiguous DNS-friendly cluster name %q matches multiple context keys %v; using %q",
				clusterName, matches, matches[0]),
		)

		return matches[0]
	}
}

// CheckUniqueName returns false if 'newName' is already used by a context other
// than the one being renamed, either as its context name or as its custom name.
// It is used for checking context names.
//
// The context being renamed is left out of the check, so a cluster can be
// renamed back to its original name, or to the name it already has.
//
// Parameters:
//   - contexts: The Kubernetes API configuration containing contexts.
//   - currentName: The name of the context being renamed (its custom name or its context name).
//   - newName: The new name to check for uniqueness.
func CheckUniqueName(contexts map[string]*api.Context, currentName string, newName string, own ...string) bool {
	ownKey := findMatchingContextName(&api.Config{Contexts: contexts}, currentName)
	if len(own) > 0 && own[0] != "" {
		ownKey = own[0]
	}

	for name, y := range contexts {
		if name == ownKey || y == nil {
			continue
		}

		logger.Log(logger.LevelInfo, map[string]string{"context added": name},
			nil, "context name")

		if name == newName {
			return false
		}

		info := y.Extensions["headlamp_info"]
		if info == nil {
			if kubeconfig.MakeDNSFriendly(name) == newName {
				return false
			}

			continue
		}

		customObj, err := MarshalCustomObject(info, name)
		if err != nil {
			logger.Log(logger.LevelError, map[string]string{"context": name},
				err, "marshaling custom object")

			continue
		}

		// compare with the custom name if it is not empty
		if customObj.CustomName != "" && customObj.CustomName == newName {
			return false
		}

		if customObj.CustomName == "" && kubeconfig.MakeDNSFriendly(name) == newName {
			return false
		}
	}

	return true
}

// addClusterSetupRoute registers the dynamic cluster routes on r when dynamic
// clusters are enabled: kubeconfig parsing, adding, deleting and renaming
// clusters.
func (c *HeadlampConfig) addClusterSetupRoute(r *mux.Router) {
	// Do not add the route if dynamic clusters are disabled
	if !c.EnableDynamicClusters {
		return
	}

	// Get stateless cluster
	r.Handle("/parseKubeConfig", c.authenticatedHandler(
		http.HandlerFunc(c.parseKubeConfig))).Methods("POST")

	// POST a cluster
	r.HandleFunc("/cluster", c.addCluster).Methods("POST")

	// Delete a cluster
	r.HandleFunc("/cluster/{name:.+}", c.deleteCluster).Methods("DELETE")

	// Rename a cluster
	r.Handle("/cluster/{name}",
		c.authenticatedHandler(http.HandlerFunc(c.renameCluster))).Methods("PUT")

	r.Handle("/cluster/{name}/tags",
		c.authenticatedHandler(http.HandlerFunc(c.updateClusterTags))).Methods("PUT")
}

// rejectInClusterDynamicMutation limits global dynamic-cluster management to
// the single-user desktop deployment. In-cluster callers should use the
// per-request stateless kubeconfig flow instead.
func (c *HeadlampConfig) rejectInClusterDynamicMutation(w http.ResponseWriter) bool {
	if !c.UseInCluster {
		return false
	}

	http.Error(w, "global dynamic cluster mutations are disabled in-cluster",
		http.StatusForbidden)

	return true
}

func (c *HeadlampConfig) drainContextKey(r *http.Request, cluster string) (string, error) {
	routeCluster := mux.Vars(r)["clusterName"]
	if routeCluster == "" {
		if err := validatePublicClusterName(cluster); err != nil {
			return "", err
		}

		return cluster, nil
	}

	if cluster != "" && routeCluster != cluster {
		return "", errors.New("cluster does not match request path")
	}

	return c.getContextKeyForRequest(r)
}

// resolveDrainContext returns the revalidated cluster context already attached
// by authentication middleware when available, and otherwise fetches and
// revalidates it from KubeConfigStore.
func (c *HeadlampConfig) resolveDrainContext(
	r *http.Request, contextKey, clusterName string,
) (*kubeconfig.Context, error) {
	if resolved, ok := r.Context().Value(
		resolvedClusterContextKey{},
	).(resolvedClusterContext); ok && resolved.key == contextKey && resolved.context != nil {
		return resolved.context, nil
	}

	kContext, err := c.KubeConfigStore.GetContext(contextKey)
	if err != nil {
		return nil, err
	}

	if c.UseInCluster && kContext.Source == kubeconfig.DynamicCluster && !kContext.Internal {
		return nil, cache.ErrNotFound
	}

	return c.revalidateDynamicCredentialBinding(kContext, clusterName), nil
}

// handleNodeDrain submits a drain using the caller's cluster credentials.
//
//nolint:funlen // Handler validates request, resolves client config, and initiates node drain
func (c *HeadlampConfig) handleNodeDrain(w http.ResponseWriter, r *http.Request) {
	if mux.Vars(r)["clusterName"] != "" {
		mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if err != nil || mediaType != "application/json" {
			http.Error(w, "Content-Type must be application/json", http.StatusUnsupportedMediaType)
			return
		}
	}

	ctx := r.Context()
	_, span := telemetry.CreateSpan(ctx, r, "node-management", "handleNodeDrain")
	c.TelemetryHandler.RecordRequestCount(ctx, r)
	c.TelemetryHandler.RecordEvent(span, "node drain request started")

	defer span.End()

	var drainPayload struct {
		Cluster  string `json:"cluster"`
		NodeName string `json:"nodeName"`
	}

	if err := decodeRequestBody(w, r, &drainPayload); err != nil {
		c.handleError(w, ctx, span, err, "decoding payload", bodyDecodeStatus(err))

		return
	}

	if drainPayload.NodeName == "" {
		c.handleError(w, ctx, span, errors.New("nodeName not found"), "missing nodeName", http.StatusBadRequest)
		return
	}

	if drainPayload.Cluster == "" {
		c.handleError(w, ctx, span, errors.New("clusterName not found"), "missing clusterName", http.StatusBadRequest)

		return
	}

	contextKey, err := c.drainContextKey(r, drainPayload.Cluster)
	if err != nil {
		c.handleError(w, ctx, span, err, "resolving drain context", http.StatusBadRequest)
		return
	}

	ctxtProxy, err := c.resolveDrainContext(r, contextKey, drainPayload.Cluster)
	if err != nil {
		c.handleError(w, ctx, span, err, "Cluster not found", http.StatusNotFound)

		return
	}

	impersonation, err := c.impersonationForRequest(w, r, drainPayload.Cluster, ctxtProxy)
	if err != nil {
		c.handleError(w, ctx, span, err, "failed to verify identity for impersonation", http.StatusUnauthorized)

		return
	}

	kContext := ctxtProxy
	token := ""

	if impersonation != nil {
		// The drain acts as the verified user, on Headlamp's service account credential.
		kContext = ctxtProxy.WithImpersonation(*impersonation)
	} else {
		token = c.requestTokenForContext(r, drainPayload.Cluster, ctxtProxy)

		if token == "" && (ctxtProxy.RequiresUserAuthentication() ||
			(c.UseInCluster && ctxtProxy.Source == kubeconfig.InCluster &&
				!c.shouldUseUnsafeServiceAccountTokenForContext(ctxtProxy))) {
			c.handleError(w, ctx, span, errors.New("user authentication is required"),
				"missing drain credentials", http.StatusUnauthorized)

			return
		}
	}

	clientset, err := kContext.ClientSetWithToken(token)
	if err != nil {
		c.handleError(w, ctx, span, err, "getting client", http.StatusInternalServerError)

		return
	}

	var responsePayload struct {
		Message string `json:"message"`
		Cluster string `json:"cluster"`
	}

	responsePayload.Cluster = drainPayload.Cluster
	responsePayload.Message = "Drain node request submitted successfully"

	serverCtx := c.ServerCtx
	if serverCtx == nil {
		serverCtx = context.Background()
	}

	var impersonationExpiry time.Time
	if impersonation != nil {
		impersonationExpiry = impersonation.Expiry
	}

	// The drain can take minutes and runs in the background. drainNode publishes its status before it
	// returns, so the client's first poll finds one instead of a 404. Starting it before the response is
	// written also means a request that joins a running drain does not touch that drain's status.
	c.drainNode(serverCtx, clientset, drainPayload.NodeName, contextKey, impersonationExpiry)

	if err = json.NewEncoder(w).Encode(responsePayload); err != nil {
		c.handleError(w, ctx, span, err, "writing response", http.StatusInternalServerError)

		return
	}
}

// drainCacheKey is the cache key under which the status of draining a node is kept.
func drainCacheKey(nodeName, contextKey string) string {
	return uuid.NewSHA1(uuid.Nil, []byte(nodeName+"\x00"+contextKey)).String()
}

// setDrainStatus stores the status of a drain. Until the drain finishes, the status is
// drainStatusInProgress, which clients treat as "keep polling".
func (c *HeadlampConfig) setDrainStatus(ctx context.Context, cacheKey, status string) {
	_ = c.Cache.SetWithTTL(ctx, cacheKey, status, DrainNodeCacheTTL*time.Second)
}

// cordonNode marks nodeName unschedulable, returning whichever of the Get or Update calls
// failed.
func cordonNode(ctx context.Context, clientset kubernetes.Interface, nodeName string) error {
	nodeClient := clientset.CoreV1().Nodes()

	node, err := nodeClient.Get(ctx, nodeName, v1.GetOptions{})
	if err != nil {
		return err
	}

	node.Spec.Unschedulable = true

	_, err = nodeClient.Update(ctx, node, v1.UpdateOptions{})

	return err
}

// drainNode cordons nodeName and evicts its pods in a background goroutine, publishing status
// under a cache key a second, concurrent drain of the same node joins instead of duplicating.
// impersonationExpiry, when non-zero, bounds how long that background work may run (see
// cordonAndEvictNode).
func (c *HeadlampConfig) drainNode(
	ctx context.Context,
	clientset kubernetes.Interface,
	nodeName string,
	contextKey string,
	impersonationExpiry time.Time,
) {
	cacheKey := drainCacheKey(nodeName, contextKey)

	// ctx is already past its deadline or cancelled before the drain ever started (for example
	// an impersonated identity whose token had already expired). Without recording a status
	// here too, handleNodeDrainStatus would report 404 forever for a drain that never ran, the
	// same gap cordonAndEvictNode's mid-drain exits close. The write uses
	// context.WithoutCancel(ctx), not ctx, since ctx's own expiry is what is being reported and
	// must not also fail the write that reports it.
	if err := ctx.Err(); err != nil {
		c.setDrainStatus(context.WithoutCancel(ctx), cacheKey, drainErrorStatus(err))
		return
	}

	// A drain of this node is already running. It keeps the status up to date, and a second one would
	// renew it independently and could overwrite or publish a result while the first is still going.
	// The value is closed once the initial in-progress status is published. A request that joins a
	// running drain waits for it, so that its caller never polls before there is a status of this
	// drain, which could be missing or still the result of an earlier one.
	published := make(chan struct{})

	if running, joined := c.activeDrains.LoadOrStore(cacheKey, published); joined {
		if ready, ok := running.(chan struct{}); ok {
			select {
			case <-ready:
			case <-ctx.Done():
			}
		}

		return
	}

	// Replaces the result of an earlier drain of the same node, which would otherwise be reported.
	c.setDrainStatus(ctx, cacheKey, drainStatusInProgress)
	close(published)

	// The in-progress status expires after DrainNodeCacheTTL, but the API calls below can take longer,
	// so it is renewed on its own timer until the final status is stored by finish.
	finish := c.renewDrainStatus(ctx, cacheKey)

	go func() {
		defer c.activeDrains.Delete(cacheKey)

		c.cordonAndEvictNode(ctx, clientset, nodeName, impersonationExpiry, finish)
	}()
}

// cordonAndEvictNode cordons nodeName and evicts its pods, reporting the outcome through finish.
// impersonationExpiry, when non-zero, is the verified identity's token expiry that authorized
// this drain (see kubeconfig.Impersonation.Expiry): the drain runs on Headlamp's own service
// account credential, which Kubernetes has no token to re-verify or expire on its own, so
// without this the drain would keep cordoning and evicting under that identity for as long as it
// takes to finish -- cordoning the node and deleting every non-DaemonSet pod on it, independent
// of the user's own session -- even once the session that authorized it has ended. Binding ctx to
// that deadline reuses every cancellation check already in this function and drainNodePods
// (ctx.Err() and errors.Is(err, context.DeadlineExceeded)), which already treat an expired
// context as reason to stop rather than record an error.
func (c *HeadlampConfig) cordonAndEvictNode(
	ctx context.Context,
	clientset kubernetes.Interface,
	nodeName string,
	impersonationExpiry time.Time,
	finish func(status string),
) {
	if !impersonationExpiry.IsZero() {
		var cancel context.CancelFunc

		ctx, cancel = context.WithDeadline(ctx, impersonationExpiry)
		defer cancel()
	}

	if ctx.Err() != nil {
		finish(drainErrorStatus(ctx.Err()))

		return
	}

	if err := cordonNode(ctx, clientset, nodeName); err != nil {
		finish(drainErrorStatus(err))

		return
	}

	pods, err := clientset.CoreV1().Pods("").List(ctx,
		v1.ListOptions{FieldSelector: "spec.nodeName=" + nodeName})
	if err != nil {
		finish(drainErrorStatus(err))

		return
	}

	c.drainNodePods(ctx, clientset, pods.Items, finish)
}

// drainErrorStatus is the final status for a drain that stopped because of err. Without a
// distinct status for cancellation/expiry, every such exit would leave the status untouched:
// handleNodeDrainStatus would keep reporting whatever was last renewed (or 404, if that renewal
// never ran) forever, and the node could be left cordoned with only some pods evicted with no
// indication why.
func drainErrorStatus(err error) string {
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return "error: authorization expired before node drain finished; node may be partially drained"
	case errors.Is(err, context.Canceled):
		return "error: node drain was canceled; node may be partially drained"
	default:
		return "error: " + err.Error()
	}
}

// renewDrainStatus keeps the in-progress status of a drain alive until the returned finish function
// is called. finish stops the renewal, waits for it, and then stores the final status, so that a late
// renewal can never overwrite it. An empty status stores nothing. Only the first call has an effect.
func (c *HeadlampConfig) renewDrainStatus(ctx context.Context, cacheKey string) func(status string) {
	var once sync.Once

	stop := make(chan struct{})
	done := make(chan struct{})

	go func() {
		defer close(done)

		ticker := time.NewTicker(drainStatusRenewInterval)
		defer ticker.Stop()

		for {
			select {
			case <-stop:
				return
			case <-ctx.Done():
				return
			case <-ticker.C:
				c.setDrainStatus(ctx, cacheKey, drainStatusInProgress)
			}
		}
	}()

	return func(status string) {
		once.Do(func() {
			close(stop)
			<-done

			if status != "" {
				c.setDrainStatus(ctx, cacheKey, status)
			}
		})
	}
}

// drainStatusInProgress is the status of a drain that has not finished yet.
const drainStatusInProgress = "draining"

// Variables so that tests can shorten them.
var (
	// drainEvictRetryInterval is how long to wait before retrying pods whose eviction was refused,
	// for example because it would violate a PodDisruptionBudget.
	drainEvictRetryInterval = 5 * time.Second
	// drainEvictTimeout is how long the drain keeps retrying refused evictions.
	drainEvictTimeout = 5 * time.Minute
	// drainTerminationPollInterval is how often the drain checks whether evicted pods are gone.
	drainTerminationPollInterval = 2 * time.Second
	// drainTerminationTimeout is how long the drain waits for evicted pods to terminate.
	drainTerminationTimeout = 5 * time.Minute
	// drainStatusRenewInterval is how often the in-progress status is renewed, well within its TTL.
	drainStatusRenewInterval = DrainNodeCacheTTL * time.Second / 4
)

// evictPod asks the API server to evict the pod through the Eviction API. This is what
// `kubectl drain` does: it honours PodDisruptionBudgets, runs eviction admission webhooks and uses
// the pod's own termination grace period. The pod's UID is a precondition, so that a retry never
// evicts a different pod that was recreated under the same name. It returns true if the pod is
// already gone, or was replaced, and so needs no further waiting.
func evictPod(ctx context.Context, clientset kubernetes.Interface, pod *corev1.Pod) (bool, error) {
	eviction := &policyv1.Eviction{
		ObjectMeta: v1.ObjectMeta{Name: pod.Name, Namespace: pod.Namespace},
	}
	if pod.UID != "" {
		eviction.DeleteOptions = &v1.DeleteOptions{Preconditions: &v1.Preconditions{UID: &pod.UID}}
	}

	err := clientset.CoreV1().Pods(pod.Namespace).EvictV1(ctx, eviction)

	switch {
	case err == nil:
		return false, nil
	case apierrors.IsNotFound(err):
		return true, nil
	case apierrors.IsConflict(err):
		// Either the UID precondition failed because the pod was replaced, or something else conflicted.
		gone, getErr := podGone(ctx, clientset, pod)
		if getErr == nil && gone {
			return true, nil
		}

		return false, err
	}

	return false, err
}

// podGone reports whether the pod no longer exists, or exists only as a different pod with the same name.
func podGone(ctx context.Context, clientset kubernetes.Interface, pod *corev1.Pod) (bool, error) {
	current, err := clientset.CoreV1().Pods(pod.Namespace).Get(ctx, pod.Name, v1.GetOptions{})
	if apierrors.IsNotFound(err) {
		return true, nil
	}

	if err != nil {
		return false, err
	}

	return current.UID != pod.UID, nil
}

func (c *HeadlampConfig) drainNodePods(
	ctx context.Context,
	clientset kubernetes.Interface,
	pods []corev1.Pod,
	finish func(status string),
) {
	pending, safetyErrors := filterDrainPods(pods)

	if err := ctx.Err(); err != nil {
		finish(drainErrorStatus(err))
		return
	}

	if len(safetyErrors) > 0 {
		logger.Log(logger.LevelError, nil, nil,
			fmt.Sprintf("node drain: refused to evict %d pod(s): %s",
				len(safetyErrors), strings.Join(safetyErrors, "; ")))

		finish(fmt.Sprintf("error: failed to evict %d pod(s): %s",
			len(safetyErrors), strings.Join(safetyErrors, "; ")))

		return
	}

	accepted, evictErrors, done := evictPending(ctx, clientset, pending)
	if !done {
		finish(drainErrorStatus(ctx.Err()))

		return
	}

	// An accepted eviction only starts graceful termination, so wait for the pods to be gone before
	// reporting success, which lets the node be shut down.
	stuck, done := waitForPodsGone(ctx, clientset, accepted)
	if !done {
		finish("")

		return
	}

	evictErrors = append(evictErrors, stuck...)

	if len(evictErrors) > 0 {
		logger.Log(logger.LevelError, nil, nil,
			fmt.Sprintf("node drain: failed to evict %d pod(s): %s",
				len(evictErrors), strings.Join(evictErrors, "; ")))

		finish(fmt.Sprintf("error: failed to evict %d pod(s)", len(evictErrors)))
	} else {
		finish("success")
	}
}

func filterDrainPods(pods []corev1.Pod) ([]*corev1.Pod, []string) {
	var (
		pending      = make([]*corev1.Pod, 0, len(pods))
		safetyErrors []string
	)

	for i := range pods {
		pod := &pods[i]

		// DaemonSet and mirror pods are not evicted during a drain.
		if isDaemonSetPod(pod) || isMirrorPod(pod) {
			continue
		}

		// A terminal pod has already finished, so removing it is safe regardless of the
		// checks below (it has no live workload to disrupt or data to lose). kubectl drain
		// also allows terminal pods through its local-storage and unmanaged-pod filters.
		if isTerminalPod(pod) {
			pending = append(pending, pod)
			continue
		}

		// Match kubectl's filter order: a pod with local storage is rejected for that reason
		// before the unmanaged-pod check is considered.
		if hasEmptyDirVolume(pod) {
			safetyErrors = append(safetyErrors,
				fmt.Sprintf("cannot delete Pods with local storage: %s/%s",
					pod.Namespace, pod.Name))

			continue
		}

		// An unmanaged pod has no controller to recreate it, so evicting it destroys the only
		// copy of that workload. kubectl drain refuses such pods unless --force is given;
		// Headlamp intentionally exposes no force option, so the drain fails and names the pod.
		if isUnmanagedPod(pod) {
			safetyErrors = append(safetyErrors,
				fmt.Sprintf("cannot delete Pods that declare no controller: %s/%s",
					pod.Namespace, pod.Name))

			continue
		}

		pending = append(pending, pod)
	}

	return pending, safetyErrors
}

// evictPending evicts the given pods, retrying those refused by a PodDisruptionBudget until
// drainEvictTimeout. The timeout is a deadline on the requests too, not just between passes. It
// returns the pods whose eviction was accepted and are still terminating, the errors for the pods
// that could not be evicted, and false if ctx ended before it finished.
func evictPending(
	ctx context.Context,
	clientset kubernetes.Interface,
	pending []*corev1.Pod,
) ([]*corev1.Pod, []string, bool) {
	evictCtx, cancel := context.WithTimeout(ctx, drainEvictTimeout)
	defer cancel()

	var (
		accepted    []*corev1.Pod
		evictErrors []string
	)

	lastRefusal := map[*corev1.Pod]error{}

	for len(pending) > 0 && evictCtx.Err() == nil {
		var retry []*corev1.Pod

		for i, pod := range pending {
			if evictCtx.Err() != nil {
				retry = append(retry, pending[i:]...)
				break
			}

			gone, err := evictPod(evictCtx, clientset, pod)

			if ctx.Err() != nil {
				return nil, nil, false
			}

			switch {
			case err == nil && gone:
			case err == nil:
				accepted = append(accepted, pod)
			case evictCtx.Err() != nil || apierrors.IsTooManyRequests(err):
				// Refused, typically by a PodDisruptionBudget, or cut short by the drain's deadline.
				// The API server checks the PodDisruptionBudget before the UID precondition, so a pod
				// that was replaced by one that is still blocked is refused here too. The pod this
				// drain was evicting is gone then, and there is nothing left to wait for.
				if evictCtx.Err() == nil {
					if replaced, getErr := podGone(evictCtx, clientset, pod); getErr == nil && replaced {
						continue
					}
				}

				retry = append(retry, pod)
				lastRefusal[pod] = err
			default:
				evictErrors = append(evictErrors, fmt.Sprintf("%s/%s: %v", pod.Namespace, pod.Name, err))
			}
		}

		pending = retry
		if len(pending) == 0 {
			break
		}

		sleepCtx(evictCtx, drainEvictRetryInterval)
	}

	if ctx.Err() != nil {
		return nil, nil, false
	}

	// Pods that are still refused when the timeout is reached also fail the drain.
	return accepted, append(evictErrors, unevictedErrors(pending, lastRefusal)...), true
}

// sleepCtx waits for d, or until ctx ends.
func sleepCtx(ctx context.Context, d time.Duration) {
	timer := time.NewTimer(d)
	defer timer.Stop()

	select {
	case <-ctx.Done():
	case <-timer.C:
	}
}

// unevictedErrors describes why each of the pods could not be evicted before the deadline.
func unevictedErrors(pods []*corev1.Pod, lastRefusal map[*corev1.Pod]error) []string {
	errs := make([]string, 0, len(pods))

	for _, pod := range pods {
		reason := lastRefusal[pod]
		if reason == nil {
			reason = errors.New("timed out before the eviction was attempted")
		}

		errs = append(errs, fmt.Sprintf("%s/%s: %v", pod.Namespace, pod.Name, reason))
	}

	return errs
}

// waitForPodsGone waits, up to drainTerminationTimeout, until each pod is gone or has been replaced
// by a pod with a different UID. It returns an error for each pod that is still there, including the
// last error from checking it, and false if ctx ended before it finished.
func waitForPodsGone(
	ctx context.Context,
	clientset kubernetes.Interface,
	pods []*corev1.Pod,
) ([]string, bool) {
	waitCtx, cancel := context.WithTimeout(ctx, drainTerminationTimeout)
	defer cancel()

	lastReadErr := map[*corev1.Pod]error{}

	for len(pods) > 0 && waitCtx.Err() == nil {
		var remaining []*corev1.Pod

		for _, pod := range pods {
			gone, err := podGone(waitCtx, clientset, pod)
			if !gone {
				remaining = append(remaining, pod)
				lastReadErr[pod] = err
			}
		}

		pods = remaining
		if len(pods) == 0 {
			break
		}

		sleepCtx(waitCtx, drainTerminationPollInterval)
	}

	if ctx.Err() != nil {
		return nil, false
	}

	var stuck []string

	for _, pod := range pods {
		msg := fmt.Sprintf("%s/%s: still terminating after %s", pod.Namespace, pod.Name, drainTerminationTimeout)
		if err := lastReadErr[pod]; err != nil {
			msg = fmt.Sprintf("%s/%s: could not confirm termination after %s: %v",
				pod.Namespace, pod.Name, drainTerminationTimeout, err)
		}

		stuck = append(stuck, msg)
	}

	return stuck, true
}

func isDaemonSetPod(pod *corev1.Pod) bool {
	controllerRef := v1.GetControllerOf(pod)
	if controllerRef == nil {
		return false
	}

	return controllerRef.Kind == "DaemonSet"
}

// isMirrorPod reports whether the pod is a mirror pod managed directly by the kubelet.
func isMirrorPod(pod *corev1.Pod) bool {
	_, ok := pod.Annotations["kubernetes.io/config.mirror"]

	return ok
}

// isUnmanagedPod reports whether the pod has no controller owner reference. Such a "bare" pod
// is not backed by a ReplicaSet, StatefulSet, Job or similar, so nothing recreates it once it
// is gone. Callers handle mirror and terminal pods before this check.
func isUnmanagedPod(pod *corev1.Pod) bool {
	return v1.GetControllerOf(pod) == nil
}

// hasEmptyDirVolume reports whether any pod volume uses emptyDir storage.
func hasEmptyDirVolume(pod *corev1.Pod) bool {
	for _, volume := range pod.Spec.Volumes {
		if volume.EmptyDir != nil {
			return true
		}
	}

	return false
}

func isTerminalPod(pod *corev1.Pod) bool {
	return pod.Status.Phase == corev1.PodSucceeded || pod.Status.Phase == corev1.PodFailed
}

/*
* Handle node drain status
Since node drain is an async operation, we need to poll for the status of the drain operation
This endpoint returns the status of the drain operation.
*/
//nolint:funlen // Handler validates request, queries drain status, and formats response
func (c *HeadlampConfig) handleNodeDrainStatus(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	ctx := r.Context()

	_, span := telemetry.CreateSpan(ctx, r, "node-management", "handleNodeDrainStatus",
		attribute.String("cluster", r.URL.Query().Get("cluster")),
		attribute.String("nodeName", r.URL.Query().Get("nodeName")),
	)
	c.TelemetryHandler.RecordEvent(span, "handleNodeDrainStatus request started")
	c.TelemetryHandler.RecordRequestCount(ctx, r)

	defer span.End()

	// Parse query parameters
	drainPayload := struct {
		Cluster  string `json:"cluster"`
		NodeName string `json:"nodeName"`
	}{
		Cluster:  r.URL.Query().Get("cluster"),
		NodeName: r.URL.Query().Get("nodeName"),
	}

	contextKey, err := c.drainContextKey(r, drainPayload.Cluster)
	if err != nil {
		c.handleError(w, ctx, span, err, "resolving drain status context", http.StatusBadRequest)
		return
	}

	if routeCluster := mux.Vars(r)["clusterName"]; routeCluster != "" {
		drainPayload.Cluster = routeCluster
	}

	if drainPayload.NodeName == "" {
		c.handleError(w, ctx, span, errors.New("nodeName is required"), "nodeName is missing", http.StatusBadRequest)
		return
	}

	if drainPayload.Cluster == "" {
		c.handleError(w, ctx, span, errors.New("clusterName is required"), "clusterName is missing", http.StatusBadRequest)

		return
	}

	cacheKey := drainCacheKey(drainPayload.NodeName, contextKey)

	cacheItem, err := c.Cache.Get(ctx, cacheKey)
	if err != nil {
		c.handleError(w, ctx, span, err, "failed to get cache item", http.StatusNotFound)

		return
	}
	// The cache is shared and typed as interface{}, so guard the assertion
	// instead of letting a non-string value panic the handler.
	id, ok := cacheItem.(string)
	if !ok {
		c.handleError(w, ctx, span, fmt.Errorf("unexpected cache value type %T", cacheItem),
			"invalid drain status", http.StatusInternalServerError)

		return
	}

	// Prepare successful response
	responsePayload := struct {
		ID      string `json:"id"`
		Cluster string `json:"cluster"`
	}{
		ID:      id,
		Cluster: drainPayload.Cluster,
	}

	c.TelemetryHandler.RecordEvent(span, "Drain status found", attribute.String("cache.key", cacheKey))

	if err = json.NewEncoder(w).Encode(responsePayload); err != nil {
		c.handleError(w, ctx, span, err, "failed to encode response", http.StatusInternalServerError)

		return
	}

	c.TelemetryHandler.RecordDuration(ctx, start, attribute.String("api.route", "handleNodeDrainStatus"))
	logger.Log(logger.LevelInfo,
		map[string]string{logFieldDurationMs: fmt.Sprintf("%d", time.Since(start).Milliseconds())},
		nil, "handleNodeDrainStatus completed")
}

// handleMultiplexerAuth tells the client how its multiplexer WebSocket for the
// route's cluster will be authenticated. X-Headlamp-Multiplexer-Auth is
// "backend" when the backend holds the credential, or "cookie" when a shared
// stateless connection must be bound with the owner cookie. A stale owner
// cookie is cleared and X-Headlamp-Multiplexer-Reconnect asks the client to
// reconnect. It writes 401 when the cluster needs a user credential and none
// was sent.
//
//nolint:funlen // Authentication transport selection and cookie issuance form one boundary.
func (c *HeadlampConfig) handleMultiplexerAuth(w http.ResponseWriter, r *http.Request) {
	cluster := mux.Vars(r)["clusterName"]
	_, token := auth.ParseClusterAndTokenWithBaseURL(r, c.BaseURL)

	if cluster == "" {
		http.Error(w, "Authentication token is required", http.StatusUnauthorized)
		return
	}

	staleOwnerCookie, _ := r.Context().Value(
		staleStatelessOwnerCookieKey{},
	).(bool)
	if staleOwnerCookie {
		w.Header().Set("X-Headlamp-Multiplexer-Reconnect", "true")
		auth.ClearMultiplexerReconnectCookie(w, r, cluster, c.BaseURL)
	}

	if requestRequiresStatelessOwnerCookie(r) {
		sessionOwnerID := dynamicOwnerSessionID(r)

		resolved, _ := r.Context().Value(
			resolvedClusterContextKey{},
		).(resolvedClusterContext)
		if sessionOwnerID == "" ||
			(resolved.context != nil && resolved.context.OwnerID != sessionOwnerID) {
			w.Header().Set(dynamicOwnerSessionHeader, "required")
			http.Error(w, "authentication required", http.StatusUnauthorized)

			return
		}
	}

	if token != "" && !isBrowserCookieCredential(r) {
		multiplexerAuth := "backend"
		if requestRequiresStatelessOwnerCookie(r) {
			multiplexerAuth = "cookie"
		}

		w.Header().Set("X-Headlamp-Multiplexer-Auth", multiplexerAuth)
		w.WriteHeader(http.StatusNoContent)

		return
	}

	if token == "" {
		contextKey, err := c.getContextKeyForRequest(r)
		if err != nil {
			http.Error(w, "Authentication token is required", http.StatusUnauthorized)
			return
		}

		_, kContext, err := c.getContextWithWebSocketFallback(r, contextKey)
		if err != nil || kContext == nil || kContext.RequiresUserAuthentication() {
			http.Error(w, "Authentication token is required", http.StatusUnauthorized)
			return
		}

		multiplexerAuth := "backend"
		if requestRequiresStatelessOwnerCookie(r) {
			multiplexerAuth = "cookie"
		}

		w.Header().Set("X-Headlamp-Multiplexer-Auth", multiplexerAuth)
		w.WriteHeader(http.StatusNoContent)

		return
	}

	if err := auth.SetMultiplexerTokenCookie(w, r, cluster, token, c.BaseURL, c.SessionTTL); err != nil {
		if errors.Is(err, auth.ErrAuthenticationSessionExpired) {
			http.Error(w, "Authentication session has expired", http.StatusUnauthorized)

			return
		}

		if errors.Is(err, auth.ErrAuthenticationSessionExpiryMissing) {
			http.Error(w, "Authentication session must be renewed", http.StatusUnauthorized)

			return
		}

		http.Error(w, "Authentication token exceeds cookie storage limit", http.StatusRequestEntityTooLarge)

		return
	}

	w.Header().Set("X-Headlamp-Multiplexer-Auth", "cookie")
	w.WriteHeader(http.StatusNoContent)
}

// handleSetToken sets the authentication token in a cookie.
// If the token is an empty string, the cookie is cleared.
func (c *HeadlampConfig) handleSetToken(w http.ResponseWriter, r *http.Request) {
	cluster := mux.Vars(r)["clusterName"]

	var req struct {
		Token string `json:"token"`
	}

	if err := decodeRequestBody(w, r, &req); err != nil {
		writeDecodeError(w, err, "Invalid JSON")
		return
	}

	// Validate cluster name is provided
	if cluster == "" {
		http.Error(w, "Cluster name is required", http.StatusBadRequest)
		return
	}

	previousToken, previousTokenErr := auth.GetTokenFromCookie(r, cluster)
	if req.Token != "" && previousTokenErr == nil &&
		subtle.ConstantTimeCompare([]byte(previousToken), []byte(req.Token)) == 1 {
		// The cookie's path is only widened to the whole deployment when impersonation
		// applies to this cluster (see auth.GetCookiePath); an unknown context does not.
		kContext, _ := c.KubeConfigStore.GetContext(cluster)
		useDeploymentCookieScope := c.shouldUseImpersonationForContext(kContext)

		if err := auth.SetTokenCookie(w, r, cluster, req.Token, c.BaseURL, c.SessionTTL,
			useDeploymentCookieScope); err != nil {
			http.Error(w, "Authentication token exceeds cookie storage limit", http.StatusRequestEntityTooLarge)
			return
		}

		w.Header().Set("X-Headlamp-Identity-Unchanged", "1")
		w.WriteHeader(http.StatusOK)

		return
	}

	if req.Token == "" {
		auth.ClearTokenCookie(w, r, cluster, c.BaseURL)
	} else {
		// The cookie's path is only widened to the whole deployment when impersonation
		// applies to this cluster (see auth.GetCookiePath); an unknown context does not.
		kContext, _ := c.KubeConfigStore.GetContext(cluster)
		useDeploymentCookieScope := c.shouldUseImpersonationForContext(kContext)

		if err := auth.SetTokenCookie(w, r, cluster, req.Token, c.BaseURL, c.SessionTTL,
			useDeploymentCookieScope); err != nil {
			logger.Log(logger.LevelError, map[string]string{logFieldCluster: cluster}, err, "failed to set auth cookie")
			http.Error(w, "Authentication token exceeds cookie storage limit", http.StatusRequestEntityTooLarge)

			return
		}
	}

	// A changed login must not keep the owner session or active stateless
	// WebSockets of the previous one.
	c.invalidateDynamicOwnerState(w, r, false, dynamicOwnerSessionID(r), "")
	w.WriteHeader(http.StatusOK)
}

// invalidateDynamicOwnerState removes the application owner session and fences
// active or in-flight per-client stateless multiplexer state. expireOmitted is
// true for an OIDC callback because SameSite may hide the existing cookie.
func (c *HeadlampConfig) invalidateDynamicOwnerState(
	w http.ResponseWriter, r *http.Request, expireOmitted bool,
	previousOwnerID, previousGeneration string,
) {
	if previousGeneration == "" {
		previousGeneration = dynamicOwnerGeneration(r)
	}

	if previousGeneration != "" {
		activeDynamicOwnerGenerations.remove(previousGeneration)
	}

	generation := newDynamicOwnerGeneration()
	auth.SetDynamicOwnerGenerationCookie(
		w, r, generation, c.BaseURL, c.SessionTTL)

	if expireOmitted {
		auth.ExpireDynamicOwnerCookie(w, r, c.BaseURL)
	} else {
		auth.ClearDynamicOwnerCookie(w, r, c.BaseURL)
	}

	c.invalidateDynamicOwnerConnections(previousOwnerID)
}

func (c *HeadlampConfig) invalidateDynamicOwnerConnections(ownerID string) {
	if invalidator, ok := c.Multiplexer.(interface {
		InvalidateStatelessConnections(string)
	}); ok {
		invalidator.InvalidateStatelessConnections(ownerID)
	}
}

// discoveryManagementClusters resolves watched connection keys against the same store
// snapshot used for /config, including origins published before a connection changed.
func discoveryManagementClusters(contexts []*kubeconfig.Context) map[string]string {
	if !slices.ContainsFunc(contexts, func(c *kubeconfig.Context) bool {
		return c.Discovery != nil && c.Discovery.ClusterKey != ""
	}) {
		return nil
	}

	names := make(map[string]string)

	for _, c := range contexts {
		if key := clusterdiscovery.ManagementConnectionKey(c); key != "" {
			names[key] = c.Name
		}
	}

	return names
}

// clusterMetadata returns the public metadata of a context that clients receive with the
// cluster: its source, origin, discovery metadata and presentation.
func clusterMetadata(context *kubeconfig.Context, managementClusters map[string]string) map[string]interface{} {
	metadata := map[string]interface{}{
		"source":     context.SourceStr(),
		"canRename":  context.CanRename(),
		"namespace":  context.KubeContext.Namespace,
		"extensions": context.KubeContext.Extensions,
		"origin": map[string]interface{}{
			"kubeconfig": context.KubeConfigPath,
		},
		"originalName":    clusterDeleteOrigin(context).OriginalName,
		logFieldClusterID: context.ClusterID,
	}

	if context.Discovery != nil {
		metadata["sourceLabel"] = context.Discovery.DisplayName
	}

	for key, value := range context.DiscoveryMetadata {
		metadata[key] = value
	}

	// Set after the source's metadata so a source cannot replace the engine's value.
	if origin := context.Discovery; origin != nil {
		metadata["discoveryOrigin"] = map[string]interface{}{
			"cluster":  managementClusters[origin.ClusterKey],
			"entryKey": origin.Entry,
			"resource": map[string]string{
				"apiVersion": origin.ResourceAPIVersion,
				"plural":     origin.ResourcePlural,
				"namespace":  origin.Namespace,
				"name":       origin.Name,
				"uid":        origin.ResourceUID,
			},
		}
	}

	if context.Source == kubeconfig.ClusterInventory && context.ClusterInventory != nil {
		metadata["clusterInventory"] = context.ClusterInventory
	}

	metadata["presentation"] = context.PublicPresentation()

	return metadata
}

// startDiscoverySources starts a runner for every enabled built-in source. Outside a
// cluster, the contexts in the store serve as discovery roots.
func startDiscoverySources(ctx context.Context, config *HeadlampConfig, defaults clusterdiscovery.Options) error {
	for _, source := range clusterdiscovery.BuiltinSources().Sources() {
		entry := config.DiscoverySources[source.Descriptor().ID]
		if !entry.Enabled {
			continue
		}

		options := clusterdiscovery.Options{
			Namespaces: entry.Namespaces, LabelSelector: entry.LabelSelector,
			RootReconcileInterval: entry.RootReconcileInterval, NoCRDCacheTTL: entry.NoCRDCacheTTL,
		}
		options.Store = config.KubeConfigStore
		options.OIDC = globalOidcConfig(config)
		options.HubConfig = defaults.HubConfig
		options.HubNamespace = defaults.HubNamespace
		options.HubClusterKey = config.discoveryHubClusterKey
		options.DiscoverFromStore = !config.UseInCluster

		runner, err := clusterdiscovery.NewRunner(options, source)
		if err != nil {
			return err
		}

		go runner.Run(ctx)
	}

	return nil
}
