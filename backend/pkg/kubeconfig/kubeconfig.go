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

package kubeconfig

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"

	"gopkg.in/yaml.v2"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	k8sruntime "k8s.io/apimachinery/pkg/runtime"
	_ "k8s.io/client-go/plugin/pkg/client/auth/oidc"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"

	inventorymetadata "github.com/kubernetes-sigs/headlamp/backend/pkg/clusterinventory/metadata"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/exec"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/networkpolicy"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/pkg/apis/clientauthentication"
	rest "k8s.io/client-go/rest"
	"k8s.io/client-go/transport"
)

var (
	Version = "unknown"
	AppName = "Headlamp"
)

// userAgentRoundTripper wraps an http.RoundTripper and adds a Headlamp User-Agent header.
type userAgentRoundTripper struct {
	base      http.RoundTripper
	userAgent string
}

func (rt *userAgentRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	newReq := req.Clone(req.Context())

	newReq.Header.Set("User-Agent", rt.userAgent)

	return rt.base.RoundTrip(newReq)
}

// execCredentialRetryRoundTripper retries safe requests once after client-go
// refreshes an exec credential in response to a 401. client-go refreshes the
// credential before returning the 401, but only uses it on the next request.
type execCredentialRetryRoundTripper struct {
	base http.RoundTripper
}

func (rt *execCredentialRetryRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.Header.Get("Authorization") != "" || !isSafeRetryRequest(req) {
		return rt.base.RoundTrip(req)
	}

	firstReq := req.Clone(req.Context())

	resp, err := rt.base.RoundTrip(firstReq)
	if err != nil || resp.StatusCode != http.StatusUnauthorized {
		return resp, err
	}

	if resp.Body != nil {
		_, _ = io.Copy(io.Discard, resp.Body)
		_ = resp.Body.Close()
	}

	retryReq := req.Clone(req.Context())
	// The exec transport adds Authorization to the original request. Remove it
	// so the retry uses the credential client-go refreshed after the first 401.
	retryReq.Header.Del("Authorization")

	return rt.base.RoundTrip(retryReq)
}

func isSafeRetryRequest(req *http.Request) bool {
	if req.Body != nil && req.Body != http.NoBody {
		return false
	}

	switch req.Method {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
		return true
	default:
		return false
	}
}

// impersonationContextKey is unexported so it cannot collide with context keys from other packages.
type impersonationContextKey struct{}

// ContextWithImpersonation returns a copy of ctx carrying imp for impersonatingRoundTripper to
// apply at RoundTrip time. The identity travels through the request's context rather than as an
// HTTP header set on the inbound request: httputil.ReverseProxy removes any header a client names
// in its own Connection header before the Transport is ever invoked, so a header set earlier (for
// example directly on the request handed to ProxyRequest) could be stripped by a client sending
// Connection: Impersonate-User, Impersonate-Group -- silently reverting the proxied call to
// Headlamp's own service account identity instead of the verified user's.
func ContextWithImpersonation(ctx context.Context, imp Impersonation) context.Context {
	return context.WithValue(ctx, impersonationContextKey{}, imp)
}

// ImpersonationFromContext returns the identity ContextWithImpersonation attached to ctx, if
// any. It is exported so a package that starts a long-lived background job for a request --
// one that will keep running after the request itself returns, such as pkg/helm's install,
// upgrade, uninstall and rollback actions -- can read the expiry out synchronously, before
// starting that job, without needing req.Context() to still be live for the job's own lifetime
// (it is not: net/http cancels a request's context once its handler returns).
func ImpersonationFromContext(ctx context.Context) (Impersonation, bool) {
	imp, ok := ctx.Value(impersonationContextKey{}).(Impersonation)
	return imp, ok
}

// impersonatingRoundTripper sets Impersonate-User/Impersonate-Group from the identity carried on
// each request's context. It must wrap as close to the wire as possible: httputil.ReverseProxy
// strips headers a client names in its own Connection header before calling Transport.RoundTrip,
// so setting these headers here -- after that has already happened -- is what keeps a client from
// being able to strip them by naming them as hop-by-hop.
type impersonatingRoundTripper struct {
	base http.RoundTripper
}

func (rt *impersonatingRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	imp, ok := ImpersonationFromContext(req.Context())
	if !ok {
		return rt.base.RoundTrip(req)
	}

	newReq := req.Clone(req.Context())
	newReq.Header.Del("Impersonate-User")
	newReq.Header.Del("Impersonate-Group")
	newReq.Header.Set("Impersonate-User", imp.Username)

	for _, group := range imp.Groups {
		newReq.Header.Add("Impersonate-Group", group)
	}

	return rt.base.RoundTrip(newReq)
}

// buildUserAgent creates a User-Agent string for Headlamp.
func buildUserAgent() string {
	return fmt.Sprintf("%s %s (%s/%s)", AppName, Version, runtime.GOOS, runtime.GOARCH)
}

// DefaultInClusterContextName is the default name used for the in-cluster context.
const DefaultInClusterContextName = "main"

// logFieldContext is the structured-log field name for context names.
const logFieldContext = "context"

const (
	KubeConfig = 1 << iota
	DynamicCluster
	InCluster
	ClusterInventory
	DiscoveredCluster
)

// DiscoveryOrigin identifies a generated connection without imposing source-specific types.
type DiscoveryOrigin struct {
	Source      string
	DisplayName string
	Root        string
	Namespace   string
	Name        string
	Entry       string
	// ClusterKey identifies the management connection as it was when this watch started.
	ClusterKey         string
	ResourceAPIVersion string
	ResourcePlural     string
	ResourceUID        string
}

// proxyMu guards the lazily set up proxy field of every Context. It is package-level rather than a
// field because Context is copied by value in many places, which would copy a lock (go vet copylocks).
var proxyMu sync.RWMutex

// Context contains all information related to a kubernetes context.
type Context struct {
	Discovery         *DiscoveryOrigin           `json:"-"`
	DiscoveryMetadata map[string]json.RawMessage `json:"-"`
	Presentation      *ConnectionPresentation    `json:"-"`
	Name              string                     `json:"name"`
	KubeContext       *api.Context               `json:"kubeContext"`
	Cluster           *api.Cluster               `json:"cluster"`
	AuthInfo          *api.AuthInfo              `json:"authInfo"`
	Source            int                        `json:"source"`
	OidcConf          *OidcConfig                `json:"oidcConfig"`
	proxy             *httputil.ReverseProxy     `json:"-"`
	Internal          bool                       `json:"internal"`
	Error             string                     `json:"error"`
	// KubeConfigPath is the file path for the kubeconfig file.
	KubeConfigPath string `json:"kubeConfigPath"`
	// KubeConfigContextName is the original on-disk context key, before display-name changes.
	KubeConfigContextName string `json:"-"`
	// ClusterID is the unique identifier for the cluster, consisting of the filepath and context name.
	ClusterID string `json:"clusterID"`
	// ClusterInventory stores metadata copied from a Cluster Inventory ClusterProfile.
	ClusterInventory *inventorymetadata.Metadata `json:"clusterInventory,omitempty"`
	// DynamicClusterAllowances is server configuration, never wire input.
	DynamicClusterAllowances networkpolicy.Allowances `json:"-"`
	// TrustedDynamicAPIProxy carries a server-matched proxy identity without
	// reintroducing the caller's auth provider.
	TrustedDynamicAPIProxy *APIProxySettings `json:"-"`
	// CallerDynamicCluster preserves caller TLS settings before a trusted
	// destination supplies its CA and server name for request forwarding.
	CallerDynamicCluster *api.Cluster `json:"-"`
	// SharedDynamicCluster marks a caller-supplied context in a multi-user
	// deployment. Desktop persisted dynamic contexts retain local compatibility.
	SharedDynamicCluster bool `json:"-"`
	// OwnerID scopes stateless dynamic state to a server-validated user.
	OwnerID string `json:"-"`
	// ConnectionID binds an owned stateless route to the complete supplied
	// kubeconfig, preventing one owner's parallel capabilities from colliding.
	ConnectionID string `json:"-"`
	// ForwardRequestCredentials is set only when an authenticated owner's
	// dynamic destination matches a stable trusted connection identity.
	ForwardRequestCredentials bool `json:"-"`
}

// ConnectionKey identifies the settings that a store key routes requests through.
func (c *Context) ConnectionKey(contextKey string) (string, error) {
	if contextKey == "" || c == nil {
		return "", fmt.Errorf("context key and context are required for caching")
	}

	var cluster api.Cluster
	if c.Cluster != nil {
		cluster = *c.Cluster
	}

	var authInfo api.AuthInfo

	var execDetails struct {
		Config                  k8sruntime.Object
		StdinUnavailable        bool
		StdinUnavailableMessage string
		PluginPolicy            api.PluginPolicy
	}

	if c.AuthInfo != nil {
		authInfo = *c.AuthInfo
		if authInfo.Exec != nil {
			execDetails.Config = authInfo.Exec.Config
			execDetails.StdinUnavailable = authInfo.Exec.StdinUnavailable
			execDetails.StdinUnavailableMessage = authInfo.Exec.StdinUnavailableMessage
			execDetails.PluginPolicy = authInfo.Exec.PluginPolicy
		}
	}

	namespace := ""
	if c.KubeContext != nil {
		namespace = c.KubeContext.Namespace
	}

	proxy, err := c.APIProxy()
	if err != nil {
		return "", errors.New("could not identify the connection's API proxy")
	}

	connection, err := json.Marshal(struct {
		Cluster   api.Cluster
		AuthInfo  api.AuthInfo
		Source    int
		Namespace string
		// These exec settings are excluded from AuthInfo's JSON.
		ExecDetails any
		APIProxy    *APIProxySettings `json:",omitempty"`
	}{cluster, authInfo, c.Source, namespace, execDetails, proxy})
	if err != nil {
		// Serialization errors may contain credential values supplied by an exec plugin.
		return "", fmt.Errorf("could not identify connection settings for caching")
	}

	return fmt.Sprintf("%s\x00%x", contextKey, sha256.Sum256(connection)), nil
}

// Copy creates a deep copy of the Context, excluding the proxy field which is created on demand.
func (c *Context) Copy() *Context {
	var kubeContext *api.Context
	if c.KubeContext != nil {
		kubeContext = c.KubeContext.DeepCopy()
	}

	var cluster *api.Cluster
	if c.Cluster != nil {
		cluster = c.Cluster.DeepCopy()
	}

	var authInfo *api.AuthInfo
	if c.AuthInfo != nil {
		authInfo = c.AuthInfo.DeepCopy()
	}

	var origin *DiscoveryOrigin

	if c.Discovery != nil {
		copied := *c.Discovery
		origin = &copied
	}

	var metadata map[string]json.RawMessage
	if c.DiscoveryMetadata != nil {
		metadata = make(map[string]json.RawMessage, len(c.DiscoveryMetadata))
	}

	for key, value := range c.DiscoveryMetadata {
		metadata[key] = append(json.RawMessage(nil), value...)
	}

	return &Context{
		Discovery:                 origin,
		DiscoveryMetadata:         metadata,
		Presentation:              c.Presentation.Copy(),
		Name:                      c.Name,
		KubeContext:               kubeContext,
		Cluster:                   cluster,
		AuthInfo:                  authInfo,
		Source:                    c.Source,
		OidcConf:                  c.OidcConf.Copy(),
		Internal:                  c.Internal,
		Error:                     c.Error,
		KubeConfigPath:            c.KubeConfigPath,
		KubeConfigContextName:     c.KubeConfigContextName,
		ClusterID:                 c.ClusterID,
		ClusterInventory:          c.ClusterInventory.DeepCopy(),
		DynamicClusterAllowances:  c.DynamicClusterAllowances.Copy(),
		TrustedDynamicAPIProxy:    c.TrustedDynamicAPIProxy.Copy(),
		CallerDynamicCluster:      deepCopyCluster(c.CallerDynamicCluster),
		SharedDynamicCluster:      c.SharedDynamicCluster,
		OwnerID:                   c.OwnerID,
		ConnectionID:              c.ConnectionID,
		ForwardRequestCredentials: c.ForwardRequestCredentials,
	}
}

func deepCopyCluster(cluster *api.Cluster) *api.Cluster {
	if cluster == nil {
		return nil
	}

	return cluster.DeepCopy()
}

// UsesInClusterServiceAccountToken reports whether this context should authenticate
// to Kubernetes with the mounted in-cluster service account token.
func (c *Context) UsesInClusterServiceAccountToken() bool {
	return c != nil &&
		c.Source == InCluster &&
		c.AuthInfo != nil &&
		c.AuthInfo.TokenFile != ""
}

// CanRename reports whether this context has a kubeconfig origin to persist a name change.
func (c *Context) CanRename() bool {
	return c != nil && c.KubeConfigPath != "" && c.KubeConfigContextName != ""
}

// RequiresUserAuthentication identifies OIDC connections without stored cluster credentials.
func (c *Context) RequiresUserAuthentication() bool {
	if c == nil {
		return false
	}

	a := c.AuthInfo
	if c.OidcConf == nil && (a == nil || a.AuthProvider == nil || a.AuthProvider.Name != "oidc") {
		return false
	}

	if a == nil {
		return true
	}

	if a.Token != "" || a.TokenFile != "" || a.Username != "" || a.ClientCertificate != "" ||
		len(a.ClientCertificateData) > 0 || a.Exec != nil {
		return false
	}

	return a.AuthProvider == nil ||
		(a.AuthProvider.Config["id-token"] == "" && a.AuthProvider.Config["refresh-token"] == "")
}

// Impersonation is the identity a request acts as, sent as Impersonate-User and
// Impersonate-Group. It must only be built from verified OIDC claims.
type Impersonation struct {
	Username string
	Groups   []string
	// Expiry is the verified ID token's expiry, when known. A connection must not be reused
	// past this time by an automatic reconnect, since that reuses this stored identity without
	// re-verifying a token for it.
	Expiry time.Time
}

// Expired reports whether imp's verified token has expired. A zero Expiry means it is unknown --
// which should not happen for a token the verifier accepted -- and is treated as not expired
// rather than refusing silently.
func (imp Impersonation) Expired() bool {
	return !imp.Expiry.IsZero() && time.Now().After(imp.Expiry)
}

// SameGroupSet reports whether a and b contain the same group membership, ignoring order and
// duplicates: group membership is a set, not a sequence, and a refreshed token's claims are not
// guaranteed to repeat the same order (or dedupe identically) as the token it replaces, even for
// the identical identity. Comparing them as ordered slices would otherwise reject a refreshed
// token's connection as "a different identity" purely because of reordering, or treat a
// duplicate entry (for example a refresh that changes ["dev", "dev"] to ["dev"]) as a change in
// authorization when it carries the same semantics either way.
func SameGroupSet(a, b []string) bool {
	sortedA := slices.Clone(a)
	sortedB := slices.Clone(b)

	slices.Sort(sortedA)
	slices.Sort(sortedB)

	return slices.Equal(slices.Compact(sortedA), slices.Compact(sortedB))
}

// WithImpersonation returns a copy of the context whose client configs act as imp.
func (c *Context) WithImpersonation(imp Impersonation) *Context {
	copied := c.Copy()
	if copied.AuthInfo == nil {
		copied.AuthInfo = &api.AuthInfo{}
	}

	copied.AuthInfo.Impersonate = imp.Username
	copied.AuthInfo.ImpersonateGroups = imp.Groups

	return copied
}

type OidcConfig struct {
	// OIDC client ID.
	ClientID string
	// OIDC client secret. It is server-side only and must never be serialized.
	ClientSecret string `json:"-"`
	// OIDC issuer URL.
	IdpIssuerURL string
	// OIDC scopes.
	Scopes []string
	// Skip TLS verification.
	SkipTLSVerify *bool
	// OIDC CA certificate.
	CACert *string
	// APIProxy is an optional external Kubernetes API proxy that all cluster
	// traffic of the context is routed through instead of the kube-apiserver.
	APIProxy *APIProxySettings
}

// APIProxySettings describes an external Kubernetes API proxy (an OIDC-aware
// gateway in front of the kube-apiserver). When a context has one, every
// client built from the context (reverse proxy, WebSocket watches, Helm,
// port-forward, cache) talks to the proxy instead of the kube-apiserver and
// authenticates with the user's bearer token only.
type APIProxySettings struct {
	// URL is the absolute http(s) URL of the proxy, optionally with a path prefix.
	URL string
	// CACert is a PEM bundle used to verify the proxy certificate. Empty
	// means the system roots are used.
	CACert string
	// SkipTLSVerify disables verification of the proxy certificate. Testing only.
	SkipTLSVerify bool
}

// Copy creates a deep copy of APIProxySettings.
func (p *APIProxySettings) Copy() *APIProxySettings {
	if p == nil {
		return nil
	}

	copy := *p

	return &copy
}

// Copy creates a deep copy of the OidcConfig.
func (o *OidcConfig) Copy() *OidcConfig {
	if o == nil {
		return nil
	}

	oidcConf := *o
	oidcConf.Scopes = append([]string{}, o.Scopes...)

	// Deep copy pointer fields
	if o.SkipTLSVerify != nil {
		skipTLSVerify := *o.SkipTLSVerify
		oidcConf.SkipTLSVerify = &skipTLSVerify
	}

	if o.CACert != nil {
		caCert := *o.CACert
		oidcConf.CACert = &caCert
	}

	if o.APIProxy != nil {
		apiProxy := *o.APIProxy
		oidcConf.APIProxy = &apiProxy
	}

	return &oidcConf
}

// CustomObject represents the custom object that holds the HeadlampInfo regarding custom name.
type CustomObject struct {
	metav1.TypeMeta
	metav1.ObjectMeta
	CustomName string `json:"customName"`
}

// DeepCopyObject returns a copy of the CustomObject.
func (o *CustomObject) DeepCopyObject() k8sruntime.Object {
	return o.DeepCopy()
}

// DeepCopy creates a deep copy of the CustomObject.
func (o *CustomObject) DeepCopy() *CustomObject {
	if o == nil {
		return nil
	}

	copied := &CustomObject{}
	o.DeepCopyInto(&copied.ObjectMeta)
	copied.TypeMeta = o.TypeMeta
	copied.CustomName = o.CustomName

	return copied
}

// ContextError is an error that occurs in a context.
type ContextError struct {
	ContextName string
	Reason      string
}

// Error returns a string representation of the error.
func (e ContextError) Error() string {
	return fmt.Sprintf("Error in context '%s': %s", e.ContextName, e.Reason)
}

// ClusterError is an error that occurs in a cluster.
type ClusterError struct {
	ClusterName string
	Reason      string
}

// Error returns a string representation of the error.
func (e ClusterError) Error() string {
	return fmt.Sprintf("Error in cluster '%s': %s", e.ClusterName, e.Reason)
}

// UserError is an error that occurs in a user.
type UserError struct {
	UserName string
	Reason   string
}

// Error returns a string representation of the error.
func (e UserError) Error() string {
	return fmt.Sprintf("Error in user '%s': %s", e.UserName, e.Reason)
}

// DataError is an error that occurs in data.
type DataError struct {
	Field  string
	Reason string
}

// Error returns a string representation of the error.
func (e DataError) Error() string {
	return fmt.Sprintf("Error in field '%s': %s", e.Field, e.Reason)
}

// Base64Error is an error that occurs when decoding base64 data.
type Base64Error struct {
	ContextName string
	ClusterName string
	UserName    string
	Errors      []error
}

// Error returns a string representation of the error.
func (e Base64Error) Error() string {
	var messages []string //nolint:prealloc // Small slice allocated only on error formatting

	for _, err := range e.Errors {
		messages = append(messages, err.Error())
	}

	return fmt.Sprintf("Base64 decoding errors in context '%s', cluster '%s', user '%s':\n%s",
		e.ContextName, e.ClusterName, e.UserName, strings.Join(messages, "\n"))
}

// ClientConfig returns a clientcmd.ClientConfig for the context.
func (c *Context) ClientConfig() clientcmd.ClientConfig {
	// If the context is empty, return nil.
	if c.Name == "" && c.KubeContext == nil && c.Cluster == nil && c.AuthInfo == nil {
		return nil
	}

	if c.KubeContext == nil {
		c.KubeContext = &api.Context{}
	}

	if c.Cluster == nil {
		c.Cluster = &api.Cluster{}
	}

	if c.AuthInfo == nil {
		c.AuthInfo = &api.AuthInfo{}
	}

	conf := api.Config{
		CurrentContext: c.Name,
		Clusters: map[string]*api.Cluster{
			c.KubeContext.Cluster: c.Cluster,
		},
		AuthInfos: map[string]*api.AuthInfo{
			c.KubeContext.AuthInfo: c.AuthInfo,
		},
		Contexts: map[string]*api.Context{
			c.Name: c.KubeContext,
		},
	}

	return &apiProxyClientConfig{
		base:    clientcmd.NewNonInteractiveClientConfig(conf, c.Name, nil, nil),
		context: c,
	}
}

// apiProxyClientConfig is a clientcmd.ClientConfig whose rest.Config is
// redirected to the context's API proxy when one is configured, so that every
// client built from the context (Helm, port-forward, cache, multiplexer, ...)
// shares the same effective gateway settings.
type apiProxyClientConfig struct {
	base    clientcmd.ClientConfig
	context *Context
}

// sharedCredentialSources are the credential settings of a caller-supplied
// kubeconfig that name a file or program on the Headlamp host, or delegate
// token acquisition to it. Shared deployments accept only inline credentials.
type sharedCredentialSources struct {
	// caFile is the cluster's certificate-authority file path.
	caFile string
	// tokenFile is the user's bearer token file path.
	tokenFile string
	// certFile is the user's client certificate file path.
	certFile string
	// keyFile is the user's client key file path.
	keyFile string
	// exec reports an exec credential plugin.
	exec bool
	// authProvider reports an auth-provider, such as the legacy OIDC provider.
	authProvider bool
	// serverOIDC reports Headlamp OIDC settings attached to the context.
	serverOIDC bool
	// persister reports a client-go auth config persister, which writes
	// refreshed credentials on the host.
	persister bool
}

// sharedCredentialRules pairs each forbidden credential source with the name
// reported when a shared dynamic kubeconfig uses it.
var sharedCredentialRules = []struct {
	violated func(sharedCredentialSources) bool
	source   string
}{
	{func(s sharedCredentialSources) bool { return s.caFile != "" }, "certificate-authority files"},
	{func(s sharedCredentialSources) bool { return s.tokenFile != "" }, "token files"},
	{func(s sharedCredentialSources) bool { return s.certFile != "" }, "client-certificate files"},
	{func(s sharedCredentialSources) bool { return s.keyFile != "" }, "client-key files"},
	{func(s sharedCredentialSources) bool { return s.exec }, "exec authentication"},
	{func(s sharedCredentialSources) bool { return s.authProvider }, "auth-provider or OIDC authentication"},
	{func(s sharedCredentialSources) bool { return s.serverOIDC }, "server OIDC configuration"},
	{func(s sharedCredentialSources) bool { return s.persister }, "persisted authentication"},
}

// validate returns an error naming the first forbidden credential source set
// in s, or nil when s uses only inline credentials.
func (s sharedCredentialSources) validate() error {
	for _, rule := range sharedCredentialRules {
		if rule.violated(s) {
			return fmt.Errorf("dynamic kubeconfig cannot use %s", rule.source)
		}
	}

	return nil
}

// kubeconfigCredentialSources collects the host-backed credential sources
// named by cluster and authInfo. Either may be nil.
func kubeconfigCredentialSources(cluster *api.Cluster, authInfo *api.AuthInfo) sharedCredentialSources {
	var sources sharedCredentialSources

	if cluster != nil {
		sources.caFile = cluster.CertificateAuthority
	}

	if authInfo != nil {
		sources.tokenFile = authInfo.TokenFile
		sources.certFile = authInfo.ClientCertificate
		sources.keyFile = authInfo.ClientKey
		sources.exec = authInfo.Exec != nil
		sources.authProvider = authInfo.AuthProvider != nil
	}

	return sources
}

// validateDynamicCredentials rejects host-backed credential sources on a
// shared dynamic context. Other contexts, including desktop dynamic clusters,
// may use them and always pass.
func (c *Context) validateDynamicCredentials() error {
	if c == nil || c.Source != DynamicCluster || !c.SharedDynamicCluster {
		return nil
	}

	sources := kubeconfigCredentialSources(c.Cluster, c.AuthInfo)
	sources.serverOIDC = c.OidcConf != nil

	return sources.validate()
}

// ConfigureSharedDynamic restricts a caller-supplied context at the shared
// deployment boundary and validates all credential sources before it is cached.
func (c *Context) ConfigureSharedDynamic(allowances networkpolicy.Allowances) error {
	c.SharedDynamicCluster = true

	c.DynamicClusterAllowances = allowances.Copy()

	return c.validateDynamicCredentials()
}

// validateSharedDynamicKubeconfig checks every cluster and user entry in
// config, including unreferenced ones, against the shared credential rules. A
// nil config passes.
func validateSharedDynamicKubeconfig(config *api.Config) error {
	if config == nil {
		return nil
	}

	for _, cluster := range config.Clusters {
		if err := kubeconfigCredentialSources(cluster, nil).validate(); err != nil {
			return err
		}
	}

	for _, authInfo := range config.AuthInfos {
		if err := kubeconfigCredentialSources(nil, authInfo).validate(); err != nil {
			return err
		}
	}

	return nil
}

// ValidateSharedDynamicKubeconfig validates every cluster and auth entry of a
// browser-delivered kubeconfig against the shared deployment rules, including
// entries no context references.
func ValidateSharedDynamicKubeconfig(encoded string) error {
	data, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return fmt.Errorf("error decoding base64 kubeconfig: %w", err)
	}

	config, err := clientcmd.Load(data)
	if err != nil {
		return fmt.Errorf("error loading kubeconfig: %w", err)
	}

	return validateSharedDynamicKubeconfig(config)
}

// validateDynamicRESTConfig applies the shared credential rules to the final
// rest.Config of a shared dynamic context, catching sources added after
// kubeconfig validation. It does nothing when shared is false.
func validateDynamicRESTConfig(shared bool, config *rest.Config) error {
	if !shared || config == nil {
		return nil
	}

	return sharedCredentialSources{
		caFile:       config.CAFile,
		tokenFile:    config.BearerTokenFile,
		certFile:     config.CertFile,
		keyFile:      config.KeyFile,
		exec:         config.ExecProvider != nil,
		authProvider: config.AuthProvider != nil,
		persister:    config.AuthConfigPersister != nil,
	}.validate()
}

// RawConfig returns the base raw kubeconfig after rejecting forbidden
// credential sources on a shared dynamic context.
func (a *apiProxyClientConfig) RawConfig() (api.Config, error) {
	if err := a.context.validateDynamicCredentials(); err != nil {
		return api.Config{}, err
	}

	return a.base.RawConfig()
}

func (a *apiProxyClientConfig) Namespace() (string, bool, error) { return a.base.Namespace() }

func (a *apiProxyClientConfig) ConfigAccess() clientcmd.ConfigAccess { return a.base.ConfigAccess() }

// ClientConfig returns the rest.Config for the context, redirected to its API
// proxy when one is configured. For shared dynamic contexts it rejects
// host-backed credentials and installs the destination dial policy.
func (a *apiProxyClientConfig) ClientConfig() (*rest.Config, error) {
	if err := a.context.validateDynamicCredentials(); err != nil {
		return nil, err
	}

	conf, err := a.base.ClientConfig()
	if err != nil {
		return nil, err
	}

	conf, err = a.context.applyAPIProxy(conf)
	if err != nil {
		return nil, err
	}

	if err := validateDynamicRESTConfig(a.context.SharedDynamicCluster, conf); err != nil {
		return nil, err
	}

	applyDynamicTransportPolicy(a.context, conf)

	return conf, nil
}

// applyAPIProxy redirects conf to the context's API proxy when one is
// configured, mirroring Kiali's api_proxy handling: Host becomes the proxy URL
// and the TLS settings are replaced by the proxy's own, so neither the
// kube-apiserver CA nor client certificates are used towards the proxy.
// HTTP/1.1 is forced because external proxies frequently send GOAWAY frames
// mid-request, which the Go HTTP/2 client cannot retry once the request body
// has been written; HTTP/1.1 retries transparently.
func (c *Context) applyAPIProxy(conf *rest.Config) (*rest.Config, error) {
	apiProxy, err := c.APIProxy()
	if err != nil {
		return nil, err
	}

	if apiProxy == nil {
		return conf, nil
	}

	// Resolve the auth provider before Host is swapped, see
	// bindAuthProvider.
	if err := c.bindAuthProvider(conf); err != nil {
		return nil, err
	}

	tlsConf := rest.TLSClientConfig{NextProtos: []string{"http/1.1"}}

	switch {
	case apiProxy.SkipTLSVerify:
		tlsConf.Insecure = true
	case apiProxy.CACert != "":
		tlsConf.CAData = []byte(apiProxy.CACert)
	}

	conf.Host = apiProxy.URL
	conf.TLSClientConfig = tlsConf

	proxyURL, err := url.Parse(apiProxy.URL)
	if err != nil {
		return nil, err
	}

	// Client-go suppresses bearer tokens when the original cluster URL is
	// plain HTTP. Once an HTTPS API proxy replaces that transport, it is safe
	// and necessary to restore the request-scoped bearer credential.
	if proxyURL.Scheme == "https" &&
		c.AuthInfo != nil &&
		c.AuthInfo.Token != "" &&
		c.AuthInfo.TokenFile == "" &&
		c.AuthInfo.ClientCertificate == "" &&
		len(c.AuthInfo.ClientCertificateData) == 0 &&
		c.AuthInfo.ClientKey == "" &&
		len(c.AuthInfo.ClientKeyData) == 0 &&
		c.AuthInfo.Username == "" &&
		c.AuthInfo.Password == "" &&
		c.AuthInfo.AuthProvider == nil &&
		c.AuthInfo.Exec == nil {
		conf.BearerToken = c.AuthInfo.Token
		conf.BearerTokenFile = ""
	}

	return conf, nil
}

// bindAuthProvider resolves the auth provider of conf (the kubeconfig
// auth-provider, e.g. oidc) under a key tied to the credentials of this
// context, and installs it as a transport wrapper in place of
// conf.AuthProvider.
//
// client-go caches auth providers by the cluster address (rest.Config.Host)
// together with the issuer and client ID. With an API proxy, Host is the
// proxy URL, so every context that shares the proxy, issuer and client ID
// would share one cached provider. Requests without their own bearer token
// (background watches, discovery, kubeconfig-only credentials) would then
// carry the id-token of whichever context created the provider first and
// run with that context's permissions.
func (c *Context) bindAuthProvider(conf *rest.Config) error {
	if conf.AuthProvider == nil {
		return nil
	}

	// Mirror client-go, which refuses this combination when it builds the
	// transport; we clear AuthProvider below, so it would not see it.
	if conf.ExecProvider != nil {
		return errors.New("execProvider and authProvider cannot be used in combination")
	}

	provider, err := rest.GetAuthProvider(c.authProviderCacheKey(conf.AuthProvider.Config), conf.AuthProvider,
		conf.AuthConfigPersister)
	if err != nil {
		return fmt.Errorf("setting up auth provider for api-proxy: %w", err)
	}

	conf.Wrap(provider.WrapTransport)
	conf.AuthProvider = nil

	return nil
}

// authProviderCacheKey returns the cluster address under which client-go
// caches this context's auth provider, given the provider's config.
//
// Contexts holding the same refresh token are one login and must share a
// provider: it serializes refreshes and keeps the current refresh token in
// memory, so an issuer that rotates refresh tokens does not reject the second
// context with invalid_grant. Contexts with different credentials never share
// one, and neither do contexts with different client secrets, so a stale
// secret cannot fail the refreshes of a context holding the current one. Only
// a digest is used, to keep the secrets out of the key.
func (c *Context) authProviderCacheKey(authConfig map[string]string) string {
	for _, field := range []string{"refresh-token", "id-token"} {
		if value := authConfig[field]; value != "" {
			digest := sha256.Sum256([]byte(authConfig["client-secret"] + "\x00" + value))
			return "api-proxy#" + field + "=" + hex.EncodeToString(digest[:])
		}
	}

	return "api-proxy#context=" + url.QueryEscape(c.Name)
}

// UpstreamURL returns the URL cluster requests are sent to: the API proxy
// when one is configured, the cluster server otherwise.
func (c *Context) UpstreamURL() (*url.URL, error) {
	apiProxy, err := c.APIProxy()
	if err != nil {
		return nil, err
	}

	if apiProxy != nil {
		return url.Parse(apiProxy.URL)
	}

	return url.Parse(c.Cluster.Server)
}

// APIProxy returns the API proxy settings of the context, or nil when cluster
// traffic goes straight to the kube-apiserver. In-cluster contexts get the
// settings from the --oidc-api-proxy flags, kubeconfig contexts from the
// api-proxy keys of their oidc auth-provider config.
func (c *Context) APIProxy() (*APIProxySettings, error) {
	if c.TrustedDynamicAPIProxy != nil {
		return c.TrustedDynamicAPIProxy, nil
	}

	if c.OidcConf != nil {
		return c.OidcConf.APIProxy, nil
	}

	if c.AuthInfo == nil || c.AuthInfo.AuthProvider == nil {
		return nil, nil //nolint:nilnil // nil settings mean "no proxy"
	}

	return parseAPIProxyConfig(c.AuthInfo.AuthProvider.Config)
}

// RESTConfig returns a rest.Config for the context.
func (c *Context) RESTConfig() (*rest.Config, error) {
	if err := c.validateDynamicCredentials(); err != nil {
		return nil, err
	}

	clientConfig := c.ClientConfig()
	if clientConfig == nil {
		return nil, errors.New("clientConfig is nil")
	}

	config, err := clientConfig.ClientConfig()
	if err != nil {
		return nil, err
	}

	if err := validateDynamicRESTConfig(c.SharedDynamicCluster, config); err != nil {
		return nil, err
	}

	applyDynamicTransportPolicy(c, config)

	return config, nil
}

// applyDynamicTransportPolicy makes config dial only destinations allowed by
// context's dynamic cluster allowances, and disables proxies so the policy
// cannot be bypassed. It does nothing unless context is a shared dynamic
// cluster.
func applyDynamicTransportPolicy(context *Context, config *rest.Config) {
	if context == nil || config == nil || !context.SharedDynamicCluster {
		return
	}

	config.Dial = networkpolicy.Policy{
		Allowed: context.DynamicClusterAllowances.Networks,
		Ports:   context.DynamicClusterAllowances.Ports,
	}.DialContext
	// A forward proxy resolves the request target on Headlamp's behalf, so
	// Dial cannot validate the eventual dynamic destination. Direct dialing
	// also avoids ambient HTTP(S)_PROXY settings creating a policy bypass.
	config.Proxy = func(*http.Request) (*url.URL, error) { return nil, nil }
}

// useOwnTransport gives the proxy of a KubeConfig context a transport of its
// own when its client certificate and key are files. The watcher sets that
// proxy up again whenever it reloads the context, but client-go shares one
// transport, with its open connections, between configs that name the same
// certificate files, so the reloaded proxy would keep presenting the old
// certificate. client-go does not share the transport of a config with a
// Proxy function, and ProxyFromEnvironment is the one it uses by default.
// The transport still loads the files itself, so a rotation the watcher does
// not reload, for example when it failed to start, is picked up as before.
func useOwnTransport(conf *rest.Config) {
	if conf.CertFile != "" && conf.KeyFile != "" && conf.Proxy == nil {
		conf.Proxy = http.ProxyFromEnvironment
	}
}

// retainLastClientCertificate keeps the last usable file-backed pair while a
// rotation has temporarily left the files missing or mismatched. client-go
// continues reloading the files, so a completed rotation is still picked up
// independently and existing connections continue to rotate normally.
func retainLastClientCertificate(conf *rest.Config) {
	if conf.CertFile == "" || conf.KeyFile == "" {
		return
	}

	conf.Wrap(func(rt http.RoundTripper) http.RoundTripper {
		base := rt
		for {
			t, ok := base.(*http.Transport)
			if ok {
				retainLastClientCertificateForTransport(t, conf.CertFile, conf.KeyFile)

				return rt
			}

			wrapper, ok := base.(interface {
				WrappedRoundTripper() http.RoundTripper
			})
			if !ok {
				return rt
			}

			base = wrapper.WrappedRoundTripper()
		}
	})
}

func retainLastClientCertificateForTransport(t *http.Transport, certFile, keyFile string) {
	if t.TLSClientConfig == nil || t.TLSClientConfig.GetClientCertificate == nil {
		return
	}

	t.TLSClientConfig = t.TLSClientConfig.Clone()

	var (
		mu   sync.Mutex
		last *tls.Certificate
	)

	// Seed this transport before any request. Load the files directly rather
	// than through client-go's rotating callback, whose background reload can
	// later fail without retaining its previous pair.
	if cert, err := tls.LoadX509KeyPair(certFile, keyFile); err == nil {
		last = &cert
	}

	t.TLSClientConfig.GetClientCertificate = func(*tls.CertificateRequestInfo) (*tls.Certificate, error) {
		cert, err := tls.LoadX509KeyPair(certFile, keyFile)

		mu.Lock()
		defer mu.Unlock()

		if err == nil {
			last = &cert

			return last, nil
		}

		if last != nil {
			return last, nil
		}

		return nil, err
	}
}

// makeTransportFor creates an HTTP transport configuration with special handling for
// Windows systems to prevent terminal window flashing during exec-based authentication.
func makeTransportFor(conf *rest.Config) (http.RoundTripper, error) {
	if conf == nil {
		return nil, fmt.Errorf("configuration cannot be nil")
	}

	// Use standard transport for non-Windows systems or when ExecProvider is not configured
	if conf.ExecProvider == nil || runtime.GOOS != "windows" {
		return rest.TransportFor(conf)
	}

	confNoExec := *conf
	confNoExec.ExecProvider = nil
	// Get the Transport Config but without the ExecProvider because we will set
	// it up with our version.
	cfg, err := confNoExec.TransportConfig()
	if err != nil {
		return nil, fmt.Errorf("failed to get transport config: %w", err)
	}

	var cluster *clientauthentication.Cluster

	if conf.ExecProvider.ProvideClusterInfo {
		var err error

		cluster, err = rest.ConfigToExecCluster(conf)
		if err != nil {
			return nil, fmt.Errorf("failed to get cluster info: %w", err)
		}
	}

	// Configure authentication provider using custom authenticator
	provider, err := exec.GetAuthenticator(conf.ExecProvider, cluster)
	if err != nil {
		return nil, fmt.Errorf("failed to get authenticator: %w", err)
	}

	if err := provider.UpdateTransportConfig(cfg); err != nil {
		return nil, fmt.Errorf("failed to update transport config: %w", err)
	}

	return transport.New(cfg)
}

// maxOIDCCertificateAuthorityFileSize bounds the OIDC CA file named by a
// kubeconfig's idp-certificate-authority setting.
const maxOIDCCertificateAuthorityFileSize int64 = 1 << 20

// readOIDCCertificateAuthorityFile bounds an OIDC CA to a regular file so
// malformed or special files cannot block or consume unbounded memory.
func readOIDCCertificateAuthorityFile(path string) ([]byte, error) {
	return ReadBoundedRegularFile(path, maxOIDCCertificateAuthorityFileSize, "OIDC CA")
}

// OidcConfig returns the oidc config for the context.
func (c *Context) OidcConfig() (*OidcConfig, error) {
	if err := c.validateDynamicCredentials(); err != nil {
		return nil, err
	}

	if c.OidcConf != nil {
		return c.OidcConf, nil
	}

	if c.AuthInfo == nil || c.AuthInfo.AuthProvider == nil {
		return nil, errors.New("authProvider is nil")
	}

	var caCert *string

	// if custom CA is configured in the kubeconfig auth provider use it.
	// The arg idp-certificate-authority is the path to the CA certificate file.
	// Refer: https://kubernetes.io/docs/reference/access-authn-authz/authentication/#using-kubectl.
	caFilePath, ok := c.AuthInfo.AuthProvider.Config["idp-certificate-authority"]
	if ok {
		caFileContents, err := readOIDCCertificateAuthorityFile(caFilePath)
		if err != nil {
			return nil, fmt.Errorf("error reading ca file: %w", err)
		}

		caCertFileContentString := string(caFileContents)
		caCert = &caCertFileContentString
	}

	caFileData, ok := c.AuthInfo.AuthProvider.Config["idp-certificate-authority-data"]
	if ok {
		// Decode base64-encoded certificate data
		decodedData, err := base64.StdEncoding.DecodeString(caFileData)
		if err != nil {
			return nil, fmt.Errorf("error decoding base64 ca data: %w", err)
		}

		caCertString := string(decodedData)
		caCert = &caCertString
	}

	apiProxy, err := parseAPIProxyConfig(c.AuthInfo.AuthProvider.Config)
	if err != nil {
		return nil, err
	}

	return &OidcConfig{
		ClientID:     c.AuthInfo.AuthProvider.Config["client-id"],
		ClientSecret: c.AuthInfo.AuthProvider.Config["client-secret"],
		Scopes:       strings.Split(c.AuthInfo.AuthProvider.Config["scope"], ","),
		IdpIssuerURL: c.AuthInfo.AuthProvider.Config["idp-issuer-url"],
		CACert:       caCert,
		APIProxy:     apiProxy,
	}, nil
}

// parseAPIProxyConfig extracts the optional api-proxy fields from an
// auth-provider config map:
//
//	api-proxy                 : URL of the external Kubernetes API proxy
//	api-proxy-ca-data         : base64-encoded PEM CA bundle for the proxy
//	api-proxy-skip-tls-verify : "true"/"false" — disable TLS verification
//
// It returns nil when api-proxy is not set.
func parseAPIProxyConfig(cfg map[string]string) (*APIProxySettings, error) {
	apiProxy := strings.TrimSpace(cfg["api-proxy"])
	if apiProxy == "" {
		return nil, nil //nolint:nilnil // nil settings mean "no proxy"
	}

	proxyURL, err := url.Parse(apiProxy)
	if err != nil || proxyURL.Host == "" || (proxyURL.Scheme != "http" && proxyURL.Scheme != "https") {
		return nil, fmt.Errorf("api-proxy %q is not a valid http(s) URL", apiProxy)
	}

	settings := &APIProxySettings{
		URL:           apiProxy,
		SkipTLSVerify: strings.EqualFold(cfg["api-proxy-skip-tls-verify"], "true"),
	}

	if data := cfg["api-proxy-ca-data"]; data != "" {
		decoded, err := base64.StdEncoding.DecodeString(data)
		if err != nil {
			return nil, fmt.Errorf("error decoding base64 api-proxy-ca-data: %w", err)
		}

		if !x509.NewCertPool().AppendCertsFromPEM(decoded) {
			return nil, errors.New("api-proxy-ca-data does not contain a PEM encoded certificate")
		}

		settings.CACert = string(decoded)
	}

	return settings, nil
}

// ProxyRequest proxies the given request to the cluster.
func (c *Context) ProxyRequest(writer http.ResponseWriter, request *http.Request) error {
	proxyMu.RLock()

	proxy := c.proxy

	proxyMu.RUnlock()

	if proxy == nil {
		// Build the proxy before taking the lock, as it reads token and cert files and the lock is
		// shared by every context.
		built, err := c.buildProxy()
		if err != nil {
			return err
		}

		proxyMu.Lock()

		// Another request may have set the proxy up meanwhile. If so, drop the one built here.
		if c.proxy == nil {
			c.proxy = built
		}

		proxy = c.proxy

		proxyMu.Unlock()
	}

	// Clear any pre-set X-Content-Type-Options so ReverseProxy's copyHeader does
	// not duplicate the nosniff value enforced by ModifyResponse and ErrorHandler.
	writer.Header().Del("X-Content-Type-Options")

	proxy.ServeHTTP(writer, request)

	return nil
}

// ClientSetWithToken returns a kubernetes clientset for the context.
func (c *Context) ClientSetWithToken(token string) (*kubernetes.Clientset, error) {
	return c.clientSetWithToken(token, false)
}

// ClientSetWithOwnTransport is ClientSetWithToken for a clientset kept per
// context, such as the response cache's authorization clientsets, which are
// created again for a reloaded context. Like the proxy, see useOwnTransport,
// the clientset of a KubeConfig context gets a transport of its own, so after
// a rotation the new one does not present the old client certificate.
func (c *Context) ClientSetWithOwnTransport(token string) (*kubernetes.Clientset, error) {
	return c.clientSetWithToken(token, c.usesPersistedFileTransport())
}

// usesPersistedFileTransport reports whether c's credentials come from a
// kubeconfig file the watcher reloads: an operator kubeconfig context, or a
// desktop dynamic cluster saved to disk.
func (c *Context) usesPersistedFileTransport() bool {
	return c != nil &&
		(c.Source == KubeConfig ||
			(c.Source == DynamicCluster && !c.Internal && c.KubeConfigPath != ""))
}

func (c *Context) clientSetWithToken(token string, ownTransport bool) (*kubernetes.Clientset, error) {
	restConf, err := c.RESTConfig()
	if err != nil {
		return nil, err
	}

	if token != "" {
		restConf.BearerToken = token
		restConf.BearerTokenFile = ""
	}

	if ownTransport {
		useOwnTransport(restConf)
		retainLastClientCertificate(restConf)
	}

	return kubernetes.NewForConfig(restConf)
}

// IsDiscovered reports whether a discovery source generated the connection.
func (c *Context) IsDiscovered() bool {
	return c != nil && (c.Discovery != nil || c.Source == ClusterInventory || c.Source == DiscoveredCluster)
}

// IsDiscoveryRoot reports whether discovery can watch this store context as a management cluster.
func (c *Context) IsDiscoveryRoot() bool {
	return c != nil && !c.Internal && !c.IsDiscovered()
}

// SourceStr returns the source from which the context was loaded.
func (c *Context) SourceStr() string {
	if c.Discovery != nil {
		return c.Discovery.Source
	}

	switch c.Source {
	case KubeConfig:
		return "kubeconfig"
	case DynamicCluster:
		return "dynamic_cluster"
	case InCluster:
		return "incluster"
	case ClusterInventory:
		return "cluster_inventory"
	default:
		return "unknown"
	}
}

// setupProxyTransport configures the reverse proxy transport. The REST config
// already points at the API proxy when one is configured, so the same
// transport serves both cases.
func (c *Context) setupProxyTransport(proxy *httputil.ReverseProxy) error {
	// For OIDC clusters, log a hint upon receiving a 401 from the API server (StatusUnauthorized),
	// as it can indicate the API server does not trust the same OIDC provider as Headlamp. This
	// does not apply to an impersonated request: its actual credential is the service account
	// token, not the user's OIDC bearer token, so a 401 there means something else entirely (for
	// example a missing RBAC grant for impersonation), and the hint would be actively misleading.
	//
	// Kubeconfig-native impersonation (c.AuthInfo.Impersonate) is static per context, so it could
	// be checked once here. --oidc-use-impersonation's identity is not: it travels on each
	// request's own context (see ContextWithImpersonation), set by the caller per request, not
	// by this Context. So both are checked together inside ModifyResponse, per response, rather
	// than only once when the proxy is set up.
	if c.AuthType() == "oidc" {
		// Log at most once per proxy to avoid flooding the logs on repeated 401s.
		var warnOnce sync.Once

		proxy.ModifyResponse = func(resp *http.Response) error {
			if isImpersonatedRequest(c, resp.Request) {
				return nil
			}

			authHeader := ""
			if resp.Request != nil {
				authHeader = resp.Request.Header.Get("Authorization")
			}

			if resp.StatusCode == http.StatusUnauthorized && strings.HasPrefix(authHeader, "Bearer ") {
				warnOnce.Do(func() {
					logger.Log(logger.LevelWarn, map[string]string{logFieldContext: c.Name}, nil,
						"API server rejected the forwarded bearer token (401); the token may be "+
							"expired/invalid, or the API server may not trust the same OIDC issuer "+
							"and client-id as Headlamp")
				})
			}

			return nil
		}
	}

	restConf, err := c.RESTConfig()
	if err != nil {
		return fmt.Errorf("build proxy configuration: %w", err)
	}

	if c.usesPersistedFileTransport() {
		useOwnTransport(restConf)
		retainLastClientCertificate(restConf)
	}

	roundTripper, err := makeTransportFor(restConf)
	if err != nil {
		return fmt.Errorf("build proxy transport: %w", err)
	}

	// Static bearer/basic auth takes precedence over exec in client-go.
	if restConf.ExecProvider != nil &&
		restConf.BearerToken == "" && restConf.BearerTokenFile == "" && restConf.Username == "" {
		roundTripper = &execCredentialRetryRoundTripper{base: roundTripper}
	}

	// impersonatingRoundTripper must wrap closest to the underlying transport: see its
	// doc comment for why that is what keeps a client from stripping its own headers.
	// Wrap the round tripper to add Headlamp User-Agent
	proxy.Transport = &userAgentRoundTripper{
		base:      &impersonatingRoundTripper{base: roundTripper},
		userAgent: buildUserAgent(),
	}

	return nil
}

// sandboxProxyResponses isolates every response the cluster proxy forwards from
// Headlamp's authenticated origin, as /serviceproxy already does. Service, pod,
// and node proxy subresources return documents from workloads, which must not
// inherit Headlamp's origin or mutate its cookies or site data; fetch and XHR
// clients are unaffected. Headers are enforced on the upstream response rather
// than the ResponseWriter so they still hold after ReverseProxy clears
// ResponseWriter headers following a 1xx response.
func sandboxProxyResponses(proxy *httputil.ReverseProxy) {
	modifyResponse := proxy.ModifyResponse

	proxy.ModifyResponse = func(resp *http.Response) error {
		if modifyResponse != nil {
			if err := modifyResponse(resp); err != nil {
				return err
			}
		}

		resp.Header.Set("Content-Security-Policy", "sandbox")
		resp.Header.Del("Content-Security-Policy-Report-Only")
		resp.Header.Set("X-Content-Type-Options", "nosniff")
		resp.Header.Del("Set-Cookie")
		resp.Header.Del("Clear-Site-Data")

		return nil
	}
}

// SetupProxy sets up a reverse proxy for the context.
//
// When the context has an API proxy configured, the reverse proxy targets the
// proxy URL instead of the kube-apiserver from the cluster definition. The
// user's bearer token is forwarded as-is in the Authorization header by the
// request handler.
func (c *Context) SetupProxy() error {
	proxy, err := c.buildProxy()

	proxyMu.Lock()
	defer proxyMu.Unlock()

	// A failed setup leaves no proxy behind, so a stale one is never used.
	c.proxy = proxy

	return err
}

// ValidateTransport builds the connection transport without caching a proxy.
// Manual dynamic additions use this to reject malformed TLS configuration
// while leaving the validated proxy to be rebuilt after assigning provenance.
func (c *Context) ValidateTransport() error {
	config, err := c.RESTConfig()
	if err != nil {
		return err
	}

	_, err = makeTransportFor(config)

	return err
}

// buildProxy builds the reverse proxy without storing it, so it can run without holding proxyMu.
// It returns a nil proxy on error.
func (c *Context) buildProxy() (*httputil.ReverseProxy, error) {
	URL, err := c.UpstreamURL()
	if err != nil {
		return nil, err
	}

	proxy := httputil.NewSingleHostReverseProxy(URL)

	if err := c.setupProxyTransport(proxy); err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldContext: c.Name}, err, "Failed to set up proxy transport")

		return nil, err
	}

	sandboxProxyResponses(proxy)

	if c.SharedDynamicCluster {
		proxy.ErrorHandler = sharedDynamicProxyErrorHandler(c.Name)
	} else {
		proxy.ErrorHandler = proxyErrorHandler(c.Name)
	}

	return proxy, nil
}

// proxyErrorHandler returns a reverse-proxy error handler that restores the
// proxy response security headers on 502 errors, including after a 1xx
// response clears the ResponseWriter headers.
func proxyErrorHandler(contextName string) func(http.ResponseWriter, *http.Request, error) {
	return func(w http.ResponseWriter, _ *http.Request, err error) {
		w.Header().Set("Content-Security-Policy", "sandbox")
		w.Header().Set("X-Content-Type-Options", "nosniff")

		if !errors.Is(err, context.Canceled) {
			logger.Log(logger.LevelError, map[string]string{logFieldContext: contextName}, err,
				"proxying cluster request")
		}

		w.WriteHeader(http.StatusBadGateway)
	}
}

// sharedDynamicProxyErrorHandler returns a reverse-proxy error handler for a
// shared dynamic context. A destination-policy denial is reported as 403 with
// an explanation rather than as an unreachable upstream; any other proxy
// error keeps the default 502 response. contextName labels the logged error.
func sharedDynamicProxyErrorHandler(contextName string) func(http.ResponseWriter, *http.Request, error) {
	return func(w http.ResponseWriter, _ *http.Request, err error) {
		w.Header().Set("Content-Security-Policy", "sandbox")
		w.Header().Set("X-Content-Type-Options", "nosniff")

		if errors.Is(err, networkpolicy.ErrDestinationDenied) {
			http.Error(w, "dynamic cluster destination is not allowed", http.StatusForbidden)

			return
		}

		logger.Log(logger.LevelError, map[string]string{logFieldContext: contextName}, err,
			"proxying dynamic cluster request")
		w.WriteHeader(http.StatusBadGateway)
	}
}

// isImpersonatedRequest reports whether req is proxied under an impersonated identity for c,
// checking both kubeconfig-native impersonation (c.AuthInfo.Impersonate, static per context) and
// --oidc-use-impersonation's (carried on req's own context -- see ContextWithImpersonation --
// since that identity is set by the caller per request, not by c).
func isImpersonatedRequest(c *Context, req *http.Request) bool {
	if c.AuthInfo != nil && c.AuthInfo.Impersonate != "" {
		return true
	}

	if req == nil {
		return false
	}

	_, ok := ImpersonationFromContext(req.Context())

	return ok
}

// AuthType returns the authentication type for the context.
func (c *Context) AuthType() string {
	if (c.OidcConf != nil) || (c.AuthInfo != nil && c.AuthInfo.AuthProvider != nil) {
		return "oidc"
	}

	return ""
}

// ContextLoadError represents an error associated with a specific context.
type ContextLoadError struct {
	ContextName string
	Error       error
	Context     *Context
}

// LoadContextsFromFile loads contexts from a kubeconfig file.
// It reads the kubeconfig file from the given path and loads the contexts from the file.
// It returns an error if the file cannot be read.
// It will return valid (contexts, ContextLoadErrors,nil) and errors if there are any errors in the file.
func LoadContextsFromFile(kubeConfigPath string, source int) ([]Context, []ContextLoadError, error) {
	data, err := os.ReadFile(kubeConfigPath) //nolint:gosec // Kubeconfig file path is provided via configuration
	if err != nil {
		return nil, nil, fmt.Errorf("error reading kubeconfig file: %w", err)
	}

	return loadContextsFromFileData(data, kubeConfigPath, source)
}

// LoadContextsFromCommittedConfig parses the exact committed config snapshot
// and assigns the same origin and stable IDs as loading from path.
func LoadContextsFromCommittedConfig(
	config *api.Config, path string, source int,
) ([]Context, []ContextLoadError, error) {
	data, err := clientcmd.Write(*config)
	if err != nil {
		return nil, nil, err
	}

	return loadContextsFromFileData(data, path, source)
}

// loadContextsFromFileData loads the contexts of the kubeconfig file at
// kubeConfigPath from its contents, data, as LoadContextsFromFile does.
func loadContextsFromFileData(data []byte, kubeConfigPath string, source int) ([]Context, []ContextLoadError, error) {
	skipProxySetup := source != KubeConfig

	contexts, contextErrors, err := loadContextsFromData(data, source, skipProxySetup, kubeConfigPath)
	if err != nil {
		return nil, nil, fmt.Errorf("error loading contexts from file: %w", err)
	}

	// add the KubeConfigPath to each context
	for i := range contexts {
		contexts[i].KubeConfigPath = kubeConfigPath
		// create the clusterID from the path and context name
		contexts[i].ClusterID = fmt.Sprintf("%s+%s", kubeConfigPath, contexts[i].Name)
	}

	return contexts, contextErrors, nil
}

// LoadContextsFromBase64String loads contexts from a base64 encoded kubeconfig string.
// It decodes the base64 encoded kubeconfig string and loads the contexts from the decoded string.
// It returns an error if the base64 decoding fails.
// It will return valid contexts, ContextLoadError and errors if there are any errors in the file.
func LoadContextsFromBase64String(kubeConfig string, source int) ([]Context, []ContextLoadError, error) {
	kubeConfigByte, err := base64.StdEncoding.DecodeString(kubeConfig)
	if err != nil {
		return nil, nil, fmt.Errorf("error decoding base64 kubeconfig: %w", err)
	}

	skipProxySetup := source != KubeConfig

	// Base64 kubeconfigs have no filesystem origin, so relative certificate
	// and key paths cannot be resolved against a parent directory.
	return loadContextsFromData(kubeConfigByte, source, skipProxySetup, "")
}

// LoadContextsFromMultipleFiles loads contexts from kubeconfig files.
// Use FilePolicy.LoadContextsFromMultipleFiles to reject administrator paths
// that overlap Headlamp-managed persistence.
func LoadContextsFromMultipleFiles(
	kubeConfigs string, source int,
) ([]Context, []ContextLoadError, error) {
	return NewFilePolicy().LoadContextsFromMultipleFiles(kubeConfigs, source)
}

// LoadContextsFromMultipleFiles reads each configured path through p and
// returns valid contexts plus per-path overlap/load errors. Fatal read or parse
// errors stop loading and are returned separately.
func (p *FilePolicy) LoadContextsFromMultipleFiles(
	kubeConfigs string, source int,
) ([]Context, []ContextLoadError, error) {
	return p.loadContextsFromPaths(splitKubeConfigPath(kubeConfigs), source)
}

// LoadContextsFromFile loads one literal path through p, without path-list parsing.
func (p *FilePolicy) LoadContextsFromFile(path string, source int) ([]Context, []ContextLoadError, error) {
	return p.loadContextsFromPaths([]string{path}, source)
}

func (p *FilePolicy) loadContextsFromPaths(
	paths []string, source int,
) ([]Context, []ContextLoadError, error) {
	var contexts []Context

	var contextErrors []ContextLoadError

	for _, kubeConfigPath := range paths {
		data, fileSource, err := p.ReadFile(kubeConfigPath, source)
		if err != nil {
			if errors.Is(err, ErrPersistenceOverlap) {
				contextErrors = append(contextErrors, ContextLoadError{
					ContextName: kubeConfigPath,
					Error:       err,
				})

				continue
			}

			return nil, nil, err
		}

		kubeConfigContexts, errs, err := loadContextsFromFileData(data, kubeConfigPath, fileSource)
		if err != nil {
			return nil, nil, err
		}

		contexts = append(contexts, kubeConfigContexts...)
		contextErrors = append(contextErrors, errs...)
	}

	return contexts, contextErrors, nil
}

// loadContextsFromData loads contexts from a kubeconfig data.
// It unmarshals the kubeconfig data, extracts the contexts, and processes each context.
// kubeConfigPath is the filesystem path of the source kubeconfig when known; an empty
// string means the data has no filesystem origin (for example base64 payloads).
// It returns valid contexts, contextLoadErrors and any errors that occurred during the process.
func loadContextsFromData(
	data []byte,
	source int,
	skipProxySetup bool,
	kubeConfigPath string,
) ([]Context, []ContextLoadError, error) {
	var contexts []Context

	var contextErrors []ContextLoadError

	// Unmarshal the kubeconfig data
	kubeconfig, err := UnmarshalKubeconfig(data)
	if err != nil {
		return nil, nil, err
	}

	// Get the contexts from the kubeconfig
	rawContexts, err := GetContextsFromKubeconfig(kubeconfig)
	if err != nil {
		return nil, nil, err
	}

	// Process each context
	for _, rawContext := range rawContexts {
		context, err := processContext(rawContext, kubeconfig, source, skipProxySetup, kubeConfigPath)
		if err != nil {
			failedContext := context.Copy()
			contextErrors = append(contextErrors, ContextLoadError{
				ContextName: context.Name,
				Error:       err,
				Context:     failedContext,
			})

			// Do not include any contexts with errors, else they may be
			// processed as valid and make things fail.
			continue
		}

		contexts = append(contexts, context)
	}

	return contexts, contextErrors, nil
}

// UnmarshalKubeconfig unmarshals the kubeconfig data.
func UnmarshalKubeconfig(data []byte) (map[string]interface{}, error) {
	var kubeconfig map[string]interface{}

	err := yaml.Unmarshal(data, &kubeconfig)
	if err != nil {
		return nil, DataError{Field: "kubeconfig", Reason: fmt.Sprintf("error unmarshaling YAML: %v", err)}
	}

	return kubeconfig, nil
}

// GetContextsFromKubeconfig gets the contexts from the kubeconfig.
func GetContextsFromKubeconfig(kubeconfig map[string]interface{}) ([]interface{}, error) {
	value, present := kubeconfig["contexts"]
	// client-go writes an empty context list as null, for example after the last context is
	// deleted or pruned; that file has no contexts rather than invalid ones.
	if present && value == nil {
		return []interface{}{}, nil
	}

	rawContexts, ok := value.([]interface{})
	if !ok {
		return nil, DataError{Field: "contexts", Reason: "invalid or missing contexts in kubeconfig"}
	}

	return rawContexts, nil
}

// ProcessContext processes a context from the kubeconfig.
// It returns errors for invalid contexts, but will return all contexts.
// rawContext can be a single context or a list of contexts.
// kubeconfig is the kubeconfig data.
// source is the source of the kubeconfig, i.e where the kubeconfig came from.
// It can be KubeConfig, DynamicCluster, or InCluster.
// skipProxySetup is a flag to skip proxy setup.
// Relative certificate and key paths are left unresolved because no filesystem
// origin is available through this entry point.
func ProcessContext(
	rawContext interface{},
	kubeconfig map[string]interface{},
	source int,
	skipProxySetup bool,
) (Context, error) {
	return processContext(rawContext, kubeconfig, source, skipProxySetup, "")
}

// processContext processes a context from the kubeconfig.
// kubeConfigPath is the source kubeconfig file path when known. Relative PKI
// paths (certificate-authority, client-certificate, client-key, tokenFile, and
// path-based exec commands) are resolved against that file's directory, matching
// kubectl / client-go LoadFromFile behavior. See issue #2413.
func processContext(
	rawContext interface{},
	kubeconfig map[string]interface{},
	source int,
	skipProxySetup bool,
	kubeConfigPath string,
) (Context, error) {
	var errs []error

	var context Context
	// Extract context information
	contextMap, contextName, err := extractContextInfo(rawContext)
	if err != nil {
		errs = append(errs, err)
	}

	// Preserve naming metadata before validation, because client-go rejects
	// invalid encoded credentials before it can produce an api.Context.
	context = rawContextDefinition(contextName, contextMap, source, kubeConfigPath)

	// Extract cluster and user names
	clusterName, userName, err := extractClusterAndUserNames(contextMap, contextName)
	if err != nil {
		errs = append(errs, err)
	}

	// Get the cluster and user details
	cluster, user, err := getClusterAndUser(kubeconfig, clusterName, userName)
	if err != nil {
		errs = append(errs, err)
	}

	// Create and validate the config
	singleConfig, err := createAndValidateConfig(contextName, contextMap, cluster, user, kubeconfig)
	if err != nil {
		errs = append(errs, err)
		context.Error = err.Error()

		return context, errors.Join(errs...)
	}

	if err := resolveKubeconfigPaths(singleConfig, kubeConfigPath); err != nil {
		errs = append(errs, ContextError{
			ContextName: contextName,
			Reason:      err.Error(),
		})
		context.Error = err.Error()

		return context, errors.Join(errs...)
	}

	// Convert the config to a context
	context, err = convertToContext(contextName, singleConfig, source, skipProxySetup)
	if err != nil {
		errs = append(errs, err)
		context = failedContextDefinition(contextName, singleConfig, source, kubeConfigPath)
	} else if kubeConfigPath != "" {
		context.KubeConfigPath = kubeConfigPath
	}

	return context, errors.Join(errs...)
}

func rawContextDefinition(contextName string, raw map[interface{}]interface{}, source int, path string) Context {
	context := Context{
		Name:                  MakeDNSFriendly(contextName),
		KubeConfigPath:        path,
		KubeConfigContextName: contextName,
		Source:                source,
	}

	rawData, ok := raw["context"]
	if !ok {
		return context
	}

	contextData, ok := rawData.(map[interface{}]interface{})
	if !ok {
		return context
	}

	kubeContext := &api.Context{}
	if extensions, ok := contextData["extensions"].([]interface{}); ok {
		kubeContext.Extensions = make(map[string]k8sruntime.Object, len(extensions))
		for _, item := range extensions {
			extension, ok := item.(map[interface{}]interface{})
			if !ok {
				continue
			}

			name, _ := extension["name"].(string)

			value, ok := extension["extension"]
			if name == "" || !ok {
				continue
			}

			encoded, err := json.Marshal(yamlValueToJSON(value))
			if err == nil {
				kubeContext.Extensions[name] = &k8sruntime.Unknown{Raw: encoded}
			}
		}
	}

	context.KubeContext = kubeContext

	return context
}

func yamlValueToJSON(value interface{}) interface{} {
	switch typed := value.(type) {
	case map[interface{}]interface{}:
		result := make(map[string]interface{}, len(typed))
		for key, child := range typed {
			result[fmt.Sprint(key)] = yamlValueToJSON(child)
		}

		return result
	case []interface{}:
		result := make([]interface{}, len(typed))
		for i, child := range typed {
			result[i] = yamlValueToJSON(child)
		}

		return result
	default:
		return typed
	}
}

// failedContextDefinition preserves the raw definition, especially extensions
// that determine its store name, so reconciliation counts failed contexts.
func failedContextDefinition(contextName string, config *api.Config, source int, path string) Context {
	context := Context{
		Name:                  MakeDNSFriendly(contextName),
		KubeConfigPath:        path,
		KubeConfigContextName: contextName,
		Source:                source,
	}
	if raw := config.Contexts[contextName]; raw != nil {
		context.KubeContext = raw.DeepCopy()
	}

	return context
}

// resolveKubeconfigPaths makes relative certificate and key paths absolute using
// the directory of the source kubeconfig file, matching client-go's
// LoadFromFile + ResolveLocalPaths behavior. kubeConfigPath may be empty when
// the config has no filesystem origin (for example base64 payloads); in that
// case paths are left unchanged.
func resolveKubeconfigPaths(config *api.Config, kubeConfigPath string) error {
	if config == nil || kubeConfigPath == "" {
		return nil
	}

	absPath, err := absolutePathWithoutCleaning(kubeConfigPath)
	if err != nil {
		return fmt.Errorf("could not determine absolute path of kubeconfig %q: %w", kubeConfigPath, err)
	}

	parent, base := splitParentPathWithoutCleaning(absPath)
	if parent, err = resolvedKubeconfigParent(parent); err != nil {
		return fmt.Errorf("could not resolve directory of kubeconfig %q: %w", kubeConfigPath, err)
	}

	// ResolveLocalPaths cleans LocationOfOrigin's directory. Give it the
	// resolved parent, but restore the raw absolute origin after resolving paths.
	origin := joinPathWithoutCleaning(parent, base)
	for _, cluster := range config.Clusters {
		cluster.LocationOfOrigin = origin
		if err := resolveSymlinkParentReference(parent, &cluster.CertificateAuthority); err != nil {
			return err
		}
	}

	for _, authInfo := range config.AuthInfos {
		authInfo.LocationOfOrigin = origin
		for _, path := range clientcmd.GetAuthInfoFileReferences(authInfo) {
			if err := resolveSymlinkParentReference(parent, path); err != nil {
				return err
			}
		}
	}

	for _, ctx := range config.Contexts {
		ctx.LocationOfOrigin = origin
	}

	if err := clientcmd.ResolveLocalPaths(config); err != nil {
		return fmt.Errorf("resolving relative paths in kubeconfig %q: %w", absPath, err)
	}

	for _, cluster := range config.Clusters {
		cluster.LocationOfOrigin = absPath
	}

	for _, authInfo := range config.AuthInfos {
		authInfo.LocationOfOrigin = absPath
	}

	for _, ctx := range config.Contexts {
		ctx.LocationOfOrigin = absPath
	}

	return nil
}

// resolvedKubeconfigParent resolves symlinked parents without canonicalizing
// ordinary paths, whose original spelling is part of the configured origin.
func resolvedKubeconfigParent(parent string) (string, error) {
	if hasSymlinkParentTraversal(parent) || hasSymlinkComponent(parent) {
		return resolveExistingAncestor(parent)
	}

	return filepath.Clean(parent), nil
}

// resolveSymlinkParentReference avoids cleaning symlink-sensitive components
// in a relative reference before client-go resolves the remaining paths.
func resolveSymlinkParentReference(parent string, path *string) error {
	if *path == "" || filepath.IsAbs(*path) {
		return nil
	}

	raw := joinPathWithoutCleaning(parent, *path)
	if !hasSymlinkParentTraversal(raw) {
		return nil
	}

	referenceParent, base := splitParentPathWithoutCleaning(raw)
	if resolved, err := resolveExistingAncestor(referenceParent); err != nil {
		return fmt.Errorf("resolving relative kubeconfig reference %q: %w", *path, err)
	} else {
		*path = joinPathWithoutCleaning(resolved, base)
	}

	return nil
}

// extractContextInfo extracts the context information from the raw context.
func extractContextInfo(rawContext interface{}) (map[interface{}]interface{}, string, error) {
	contextMap, ok := rawContext.(map[interface{}]interface{})
	if !ok {
		return nil, "", DataError{Field: "context", Reason: fmt.Sprintf("invalid context format: %v", rawContext)}
	}

	contextName, ok := contextMap["name"].(string)
	if !ok {
		return nil, "", DataError{
			Field:  "context.name",
			Reason: fmt.Sprintf("missing or invalid context name: %v", contextMap["name"]),
		}
	}

	return contextMap, contextName, nil
}

// extractClusterAndUserNames extracts the cluster and user names from the context.
func extractClusterAndUserNames(contextMap map[interface{}]interface{}, contextName string) (string, string, error) {
	contextData, ok := contextMap["context"].(map[interface{}]interface{})
	if !ok {
		return "", "", ContextError{
			ContextName: contextName,
			Reason:      fmt.Sprintf("invalid context data: %v", contextMap["context"]),
		}
	}

	clusterName, ok := contextData["cluster"].(string)
	if !ok {
		return "", "", ContextError{
			ContextName: contextName,
			Reason:      fmt.Sprintf("missing or invalid cluster name: %v", contextData["cluster"]),
		}
	}

	// The user is optional, like in kubectl: a context can point at a cluster that needs no
	// credentials, for example one behind `kubectl proxy`.
	var userName string
	if rawUser := contextData["user"]; rawUser != nil {
		userName, ok = rawUser.(string)
		if !ok {
			return "", "", ContextError{
				ContextName: contextName,
				Reason:      fmt.Sprintf("invalid user name: %v", rawUser),
			}
		}
	}

	return clusterName, userName, nil
}

// getClusterAndUser gets the cluster and user details from the kubeconfig.
func getClusterAndUser(
	kubeconfig map[string]interface{},
	clusterName,
	userName string,
) (map[interface{}]interface{}, map[interface{}]interface{}, error) {
	var errs []error

	cluster, err := getCluster(kubeconfig, clusterName)
	if err != nil {
		errs = append(errs, err)
	}

	// A context without a user has no credentials to look up.
	var user map[interface{}]interface{}

	if userName != "" {
		user, err = getUser(kubeconfig, userName)
		if err != nil {
			errs = append(errs, err)
		}
	}

	return cluster, user, errors.Join(errs...)
}

// createAndValidateConfig creates and validates the config.
func createAndValidateConfig(
	contextName string,
	contextMap,
	cluster,
	user map[interface{}]interface{},
	kubeconfig map[string]interface{},
) (*api.Config, error) {
	singleConfig := createKubeConfig(contextName,
		toStringKeyMap(contextMap),
		toStringKeyMap(cluster),
		toStringKeyMap(user))

	yamlData, err := yaml.Marshal(singleConfig)
	if err != nil {
		return nil, ContextError{
			ContextName: contextName,
			Reason:      fmt.Sprintf("error marshaling to YAML: %v", err),
		}
	}

	clientConfig, err := clientcmd.Load(yamlData)
	if err != nil {
		clusterName := getNameOrUnknown(cluster, "name")
		userName := getNameOrUnknown(user, "name")

		return nil, HandleConfigLoadError(err, contextName, clusterName, userName, kubeconfig)
	}

	return clientConfig, nil
}

// getNameOrUnknown returns the name of the cluster or user if it exists, otherwise it returns "unknown".
func getNameOrUnknown(data map[interface{}]interface{}, key string) string {
	if nameInterface, ok := data[key]; ok {
		if nameString, ok := nameInterface.(string); ok {
			return nameString
		}
	}

	return "unknown"
}

// HandleConfigLoadError handles the error when loading the config.
func HandleConfigLoadError(
	err error,
	contextName,
	clusterName,
	userName string,
	kubeconfig map[string]interface{},
) error {
	switch {
	case strings.Contains(err.Error(), "illegal base64"):
		return checkBase64Errors(kubeconfig, contextName, clusterName, userName)
	case strings.Contains(err.Error(), "no server found"):
		return ClusterError{
			ClusterName: clusterName,
			Reason:      "No server URL specified. Please check the cluster configuration.",
		}
	case strings.Contains(err.Error(), "unable to read client-cert"):
		return UserError{
			UserName: userName,
			Reason:   "Unable to read client certificate. Please ensure the certificate file exists and is readable.",
		}
	case strings.Contains(err.Error(), "unable to read client-key"):
		return UserError{
			UserName: userName,
			Reason:   "Unable to read client key. Please ensure the key file exists and is readable.",
		}
	case strings.Contains(err.Error(), "unable to read certificate-authority"):
		return ClusterError{
			ClusterName: clusterName,
			Reason:      "Unable to read certificate authority. Please ensure the CA file exists and is readable.",
		}
	case strings.Contains(err.Error(), "unable to read token"):
		return UserError{
			UserName: userName,
			Reason:   "Unable to read token. Please ensure the token file exists and is readable.",
		}
	default:
		return ContextError{ContextName: contextName, Reason: fmt.Sprintf("Error loading config: %v", err)}
	}
}

// checkBase64Errors checks the base64 errors in the kubeconfig.
func checkBase64Errors(kubeconfig map[string]interface{}, contextName, clusterName, userName string) error {
	var errs []error

	// Check user data
	userDetails, _ := getUser(kubeconfig, userName)
	if userMap, ok := userDetails["user"].(map[interface{}]interface{}); ok {
		errs = append(errs, checkUserBase64Fields(userMap, userName)...)
	}

	// Check cluster data
	clusterDetails, _ := getCluster(kubeconfig, clusterName)
	if clusterMap, ok := clusterDetails["cluster"].(map[interface{}]interface{}); ok {
		errs = append(errs, checkClusterBase64Fields(clusterMap, clusterName)...)
	}

	if len(errs) > 0 {
		return Base64Error{ContextName: contextName, ClusterName: clusterName, UserName: userName, Errors: errs}
	}

	return nil
}

// checkUserBase64Fields checks the base64 errors in the user data.
func checkUserBase64Fields(userMap map[interface{}]interface{}, userName string) []error {
	var errs []error

	base64Fields := []string{"client-certificate-data", "client-key-data"}

	for _, field := range base64Fields {
		if value, ok := userMap[field].(string); ok {
			if _, err := base64.StdEncoding.DecodeString(value); err != nil {
				errs = append(errs, UserError{
					UserName: userName,
					Reason:   fmt.Sprintf("Invalid base64 encoding in %s. Please ensure it's correctly encoded.", field),
				})
			}
		}
	}

	return errs
}

// checkClusterBase64Fields checks the base64 errors in the cluster data.
func checkClusterBase64Fields(clusterMap map[interface{}]interface{}, clusterName string) []error {
	var errs []error

	if value, ok := clusterMap["certificate-authority-data"].(string); ok {
		if _, err := base64.StdEncoding.DecodeString(value); err != nil {
			errs = append(errs, ClusterError{
				ClusterName: clusterName,
				Reason:      "Invalid base64 encoding in certificate-authority-data. Please ensure it's correctly encoded.",
			})
		}
	}

	return errs
}

// toStringKeyMap converts the map with interface keys to a map with string keys.
// A nil map stays nil so callers can tell an absent entry from an empty one.
func toStringKeyMap(m map[interface{}]interface{}) map[interface{}]interface{} {
	if m == nil {
		return nil
	}

	result := make(map[interface{}]interface{})

	for k, v := range m {
		switch key := k.(type) {
		case string:
			result[key] = v
		default:
			result[fmt.Sprintf("%v", k)] = v
		}
	}

	return result
}

// getCluster gets the cluster details from the kubeconfig.
func getCluster(kubeconfig map[string]interface{}, clusterName string) (map[interface{}]interface{}, error) {
	clusters, ok := kubeconfig["clusters"].([]interface{})
	if !ok {
		return nil, fmt.Errorf("invalid or missing clusters in kubeconfig")
	}

	for _, cluster := range clusters {
		clusterMap, ok := cluster.(map[interface{}]interface{})
		if !ok {
			continue
		}

		if clusterMap["name"] == clusterName {
			return clusterMap, nil
		}
	}

	return nil, fmt.Errorf("cluster %s not found", clusterName)
}

// getUser gets the user details from the kubeconfig.
func getUser(kubeconfig map[string]interface{}, userName string) (map[interface{}]interface{}, error) {
	users, ok := kubeconfig["users"].([]interface{})
	if !ok {
		return nil, fmt.Errorf("invalid or missing users in kubeconfig")
	}

	for _, user := range users {
		userMap, ok := user.(map[interface{}]interface{})
		if !ok {
			continue
		}

		if userMap["name"] == userName {
			return userMap, nil
		}
	}

	return nil, fmt.Errorf("user %s not found", userName)
}

// createKubeConfig creates a kubeconfig from the given context, cluster, and user.
func createKubeConfig(
	contextName string,
	context,
	cluster,
	user map[interface{}]interface{},
) map[string]interface{} {
	kubeconfig := make(map[string]interface{})
	kubeconfig["contexts"] = []interface{}{context}
	kubeconfig["clusters"] = []interface{}{cluster}

	if user != nil {
		kubeconfig["users"] = []interface{}{user}
	}

	kubeconfig["apiVersion"] = "v1"
	kubeconfig["kind"] = "Config"
	kubeconfig["current-context"] = contextName

	return kubeconfig
}

// convertToContext converts the config to a context.
// contextName is the name of the context.
// clientConfig is the client config.
// source is the source of the kubeconfig, i.e where the kubeconfig came from.
// It can be KubeConfig, DynamicCluster, or InCluster.
// skipProxySetup is a flag to skip proxy setup.
func convertToContext(contextName string, clientConfig *api.Config, source int, skipProxySetup bool) (Context, error) {
	context, exists := clientConfig.Contexts[contextName]
	if !exists || context == nil {
		return Context{}, ContextError{
			ContextName: contextName,
			Reason:      "context not found in loaded config",
		}
	}

	cluster, exists := clientConfig.Clusters[context.Cluster]
	if !exists || cluster == nil {
		return Context{}, ClusterError{
			ClusterName: context.Cluster,
			Reason:      "cluster not found in loaded config",
		}
	}

	authInfo := clientConfig.AuthInfos[context.AuthInfo]

	newContext := Context{
		Name:                  MakeDNSFriendly(contextName),
		KubeConfigPath:        context.LocationOfOrigin,
		KubeConfigContextName: contextName,
		KubeContext:           context,
		Cluster:               cluster,
		AuthInfo:              authInfo,
		Source:                source,
	}

	if err := newContext.validateDynamicCredentials(); err != nil {
		return newContext, err
	}

	if _, err := newContext.APIProxy(); err != nil {
		return Context{}, ContextError{ContextName: contextName, Reason: fmt.Sprintf("invalid api-proxy config: %v", err)}
	}

	if !skipProxySetup {
		err := newContext.SetupProxy()
		if err != nil {
			return Context{}, ContextError{ContextName: newContext.Name, Reason: fmt.Sprintf("couldn't setup proxy: %v", err)}
		}
	}

	return newContext, nil
}

// LoadContextsFromAPIConfig loads contexts from the given api.Config.
func LoadContextsFromAPIConfig(config *api.Config, skipProxySetup bool) ([]Context, []error) {
	contexts := []Context{}
	errors := []error{}

	for contextName := range config.Contexts {
		context, err := convertToContext(contextName, config, 0, skipProxySetup)
		if err != nil {
			errors = append(errors, err)
			continue
		}

		contexts = append(contexts, context)
	}

	return contexts, errors
}

// splitKubeConfigPath splits a platform path list, respecting Windows quotes.
func splitKubeConfigPath(path string) []string {
	entries := kubeConfigPathEntries(path)
	paths := make([]string, len(entries))

	for index, entry := range entries {
		paths[index] = entry.path
	}

	return paths
}

func resolveServiceAccountTokenPath(clusterConfig *rest.Config, serviceAccountTokenPath string) string {
	if serviceAccountTokenPath != "" {
		return serviceAccountTokenPath
	}

	if clusterConfig.BearerTokenFile != "" {
		return clusterConfig.BearerTokenFile
	}

	return "/var/run/secrets/kubernetes.io/serviceaccount/token" // #nosec G101
}

// deriveInClusterNameTimeout bounds the kubeadm-config lookup so it cannot block startup indefinitely.
const deriveInClusterNameTimeout = 2 * time.Second

// deriveInClusterName reads the cluster name from the kube-system/kubeadm-config
// ConfigMap, which kubeadm and KiND populate at creation time. It returns an error
// when the ConfigMap, the ClusterConfiguration key, or the clusterName field is missing
// (or when clusterName is kubeadm's default "kubernetes").
func deriveInClusterName(ctx context.Context, clientset kubernetes.Interface) (string, error) {
	cm, err := clientset.CoreV1().ConfigMaps("kube-system").Get(ctx, "kubeadm-config", metav1.GetOptions{})
	if err != nil {
		return "", err
	}

	clusterConfiguration, ok := cm.Data["ClusterConfiguration"]
	if !ok {
		return "", errors.New("kubeadm-config ConfigMap has no ClusterConfiguration entry")
	}

	var parsed struct {
		ClusterName string `yaml:"clusterName"`
	}

	if err := yaml.Unmarshal([]byte(clusterConfiguration), &parsed); err != nil {
		return "", fmt.Errorf("parsing kubeadm ClusterConfiguration: %w", err)
	}

	name := strings.TrimSpace(parsed.ClusterName)
	if name == "" || strings.EqualFold(name, "kubernetes") {
		return "", errors.New("kubeadm ClusterConfiguration clusterName is empty or default (kubernetes)")
	}

	return name, nil
}

func deriveInClusterContextName(clusterConfig *rest.Config) string {
	clientset, err := kubernetes.NewForConfig(clusterConfig)
	if err != nil {
		logger.Log(logger.LevelInfo, nil, err, "deriving in-cluster context name: creating clientset")

		return ""
	}

	ctx, cancel := context.WithTimeout(context.Background(), deriveInClusterNameTimeout)
	defer cancel()

	name, err := deriveInClusterName(ctx, clientset)
	if err != nil {
		logger.Log(logger.LevelInfo, nil, err, "deriving in-cluster context name from kubeadm-config")

		return ""
	}

	return name
}

// GetInClusterContext returns the in-cluster context.
func GetInClusterContext(
	contextName string,
	oidcIssuerURL string,
	oidcClientID string, oidcClientSecret string,
	oidcScopes string,
	oidcSkipTLSVerify bool,
	oidcCACert string,
	oidcAPIProxy string,
	oidcAPIProxyCACert string,
	oidcAPIProxySkipTLSVerify bool,
	unsafeUseServiceAccountToken bool,
	serviceAccountTokenPath string,
	oidcUseImpersonation bool,
) (*Context, error) {
	clusterConfig, err := rest.InClusterConfig()
	if err != nil {
		return nil, err
	}

	if strings.TrimSpace(contextName) == "" {
		contextName = deriveInClusterContextName(clusterConfig)
	}

	return newInClusterContextFromConfig(
		clusterConfig,
		contextName,
		oidcIssuerURL,
		oidcClientID,
		oidcClientSecret,
		oidcScopes,
		oidcSkipTLSVerify,
		oidcCACert,
		oidcAPIProxy,
		oidcAPIProxyCACert,
		oidcAPIProxySkipTLSVerify,
		unsafeUseServiceAccountToken,
		serviceAccountTokenPath,
		oidcUseImpersonation,
	), nil
}

// newInClusterAuthInfo returns the AuthInfo for an in-cluster context, loading Headlamp's own
// service account token file when either mode needs it: unsafe mode uses it to authenticate
// every user's request directly, and impersonation mode uses it as the trusted credential it
// impersonates OIDC users through (see UsesInClusterServiceAccountToken and
// shouldUseImpersonationForContext).
func newInClusterAuthInfo(
	clusterConfig *rest.Config,
	unsafeUseServiceAccountToken, oidcUseImpersonation bool,
	serviceAccountTokenPath string,
) *api.AuthInfo {
	authInfo := &api.AuthInfo{}

	if unsafeUseServiceAccountToken || oidcUseImpersonation {
		authInfo.TokenFile = resolveServiceAccountTokenPath(clusterConfig, serviceAccountTokenPath)
	}

	return authInfo
}

func newInClusterContextFromConfig(
	clusterConfig *rest.Config,
	contextName string,
	oidcIssuerURL string,
	oidcClientID string,
	oidcClientSecret string,
	oidcScopes string,
	oidcSkipTLSVerify bool,
	oidcCACert string,
	oidcAPIProxy string,
	oidcAPIProxyCACert string,
	oidcAPIProxySkipTLSVerify bool,
	unsafeUseServiceAccountToken bool,
	serviceAccountTokenPath string,
	oidcUseImpersonation bool,
) *Context {
	cluster := &api.Cluster{
		Server:                   clusterConfig.Host,
		CertificateAuthority:     clusterConfig.CAFile,
		CertificateAuthorityData: clusterConfig.CAData,
	}

	if strings.TrimSpace(contextName) == "" {
		contextName = DefaultInClusterContextName
	}

	inClusterContext := &api.Context{
		Cluster:  contextName,
		AuthInfo: contextName,
	}
	contextName = MakeDNSFriendly(contextName)

	inClusterAuthInfo := newInClusterAuthInfo(
		clusterConfig, unsafeUseServiceAccountToken, oidcUseImpersonation, serviceAccountTokenPath,
	)

	var oidcConf *OidcConfig

	if oidcClientID != "" && oidcIssuerURL != "" && oidcScopes != "" {
		oidcConf = newInClusterOidcConfig(
			oidcClientID,
			oidcClientSecret,
			oidcIssuerURL,
			oidcScopes,
			oidcSkipTLSVerify,
			oidcCACert,
			oidcAPIProxy,
			oidcAPIProxyCACert,
			oidcAPIProxySkipTLSVerify,
		)
	}

	return &Context{
		Name:        contextName,
		KubeContext: inClusterContext,
		Cluster:     cluster,
		AuthInfo:    inClusterAuthInfo,
		Source:      InCluster,
		OidcConf:    oidcConf,
	}
}

// newInClusterOidcConfig builds the OidcConfig for the in-cluster context.
// Empty CA bundles are stored as nil so that no TLS pool is built for them.
func newInClusterOidcConfig(
	oidcClientID string,
	oidcClientSecret string,
	oidcIssuerURL string,
	oidcScopes string,
	oidcSkipTLSVerify bool,
	oidcCACert string,
	oidcAPIProxy string,
	oidcAPIProxyCACert string,
	oidcAPIProxySkipTLSVerify bool,
) *OidcConfig {
	var caCert *string
	if oidcCACert != "" {
		caCert = &oidcCACert
	}

	var apiProxy *APIProxySettings
	if oidcAPIProxy != "" {
		apiProxy = &APIProxySettings{
			URL:           oidcAPIProxy,
			CACert:        oidcAPIProxyCACert,
			SkipTLSVerify: oidcAPIProxySkipTLSVerify,
		}
	}

	// client secret is optional for in-cluster OIDC configuration
	return &OidcConfig{
		ClientID:      oidcClientID,
		ClientSecret:  oidcClientSecret,
		IdpIssuerURL:  oidcIssuerURL,
		Scopes:        strings.Split(oidcScopes, ","),
		SkipTLSVerify: &oidcSkipTLSVerify,
		CACert:        caCert,
		APIProxy:      apiProxy,
	}
}

// Func type for context filter, if the func return true,
// the context will be skipped otherwise the context will be used.
type shouldBeSkippedFunc = func(kubeContext Context) bool

// AllowAllKubeContext will keep all contexts.
func AllowAllKubeContext(_ Context) bool {
	return false
}

// SkipKubeContextInCommaSeparatedString will skip the contexts
// whose names are in the given comma-separated string.
// For example, if pass the "a,b" for blackKubeContextNameStr,
// the contexts named "a" and "b" will be skipped.
// A context matches by its name in the kubeconfig or by its DNS-friendly name.
func SkipKubeContextInCommaSeparatedString(blackKubeContextNameStr string) shouldBeSkippedFunc {
	blackKubeContextNameList := strings.Split(blackKubeContextNameStr, ",")
	blackKubeContextNameMap := map[string]bool{}

	for _, blackKubeContextName := range blackKubeContextNameList {
		name := strings.TrimSpace(blackKubeContextName)
		if name != "" {
			blackKubeContextNameMap[name] = true
		}
	}

	return func(kubeContext Context) bool {
		return blackKubeContextNameMap[kubeContext.Name] ||
			blackKubeContextNameMap[kubeContext.KubeConfigContextName]
	}
}

// LoadAndStoreKubeConfigs loads contexts from kubeconfig files and stores
// the valid contexts, returning any errors encountered.
// Use FilePolicy.LoadAndStoreKubeConfigs to reject administrator paths
// overlapping Headlamp-managed persistence.
// Note: No need to remove contexts from the store, since
// adding a context with the same name will overwrite the old one.
func LoadAndStoreKubeConfigs(kubeConfigStore ContextStore, kubeConfigs string, source int,
	ignoreFunc shouldBeSkippedFunc,
) error {
	return NewFilePolicy().LoadAndStoreKubeConfigs(kubeConfigStore, kubeConfigs, source, ignoreFunc)
}

// LoadAndStoreKubeConfig loads and stores one literal kubeconfig path.
func LoadAndStoreKubeConfig(
	kubeConfigStore ContextStore, path string, source int, ignoreFunc shouldBeSkippedFunc,
) error {
	return NewFilePolicy().LoadAndStoreKubeConfig(kubeConfigStore, path, source, ignoreFunc)
}

// LoadAndStoreKubeConfigs loads kubeconfigs through this policy under the
// shared locks and stores valid, non-ignored contexts. It returns joined load,
// parse, and store errors.
func (p *FilePolicy) LoadAndStoreKubeConfigs(
	kubeConfigStore ContextStore, kubeConfigs string, source int, ignoreFunc shouldBeSkippedFunc,
) error {
	return withKubeConfigLocks(kubeConfigs, func() error {
		return withManagedKubeConfigReadLocks(kubeConfigs, source, func() error {
			return p.loadAndStoreKubeConfigs(kubeConfigStore, kubeConfigs, source, ignoreFunc)
		})
	})
}

// LoadAndStoreKubeConfig loads one literal path through p and stores its
// contexts. It does not interpret path-list delimiters or quotes.
func (p *FilePolicy) LoadAndStoreKubeConfig(
	kubeConfigStore ContextStore, path string, source int, ignoreFunc shouldBeSkippedFunc,
) error {
	return withKubeConfigPaths([]string{path}, func() error {
		return withManagedKubeConfigPathReadLocks([]string{path}, source, func() error {
			return p.loadAndStoreKubeConfigPaths(kubeConfigStore, []string{path}, source, ignoreFunc)
		})
	})
}

// loadAndStoreKubeConfigs implements policy-aware loading after locks are held.
func (p *FilePolicy) loadAndStoreKubeConfigs(
	kubeConfigStore ContextStore, kubeConfigs string, source int,
	ignoreFunc shouldBeSkippedFunc,
) error {
	return p.loadAndStoreKubeConfigPaths(kubeConfigStore, splitKubeConfigPath(kubeConfigs), source, ignoreFunc)
}

func (p *FilePolicy) loadAndStoreKubeConfigPaths(
	kubeConfigStore ContextStore, paths []string, source int, ignoreFunc shouldBeSkippedFunc,
) error {
	var errs []error

	kubeConfigContexts, contextErrors, err := p.loadContextsFromPaths(paths, source)
	if err != nil {
		return fmt.Errorf("error loading kubeconfig files: %w", err)
	}

	// if pass the shouldBeSkippedFunc=nil, it works like before
	_ignoreFunc := ignoreFunc
	if _ignoreFunc == nil {
		_ignoreFunc = AllowAllKubeContext
	}

	dynamicContexts := []*Context{}

	for _, kubeConfigContext := range kubeConfigContexts {
		if _ignoreFunc(kubeConfigContext) {
			continue
		}

		kubeConfigContext := kubeConfigContext

		if source == DynamicCluster {
			dynamicContexts = append(dynamicContexts, &kubeConfigContext)
			continue
		}

		err := kubeConfigStore.AddContext(&kubeConfigContext)
		if err != nil {
			errs = append(errs, err)
		}
	}

	if source == DynamicCluster {
		for _, dynamicContext := range dynamicContexts {
			if err := kubeConfigStore.AddContextsIfAbsent(
				[]*Context{dynamicContext},
			); err != nil {
				errs = append(errs, err)
			}
		}
	}

	for _, contextError := range contextErrors {
		errs = append(errs, fmt.Errorf("error in context %s: %w", contextError.ContextName, contextError.Error))
	}

	return errors.Join(errs...)
}

// MakeDNSFriendly converts a string to a DNS-friendly format.
func MakeDNSFriendly(name string) string {
	name = strings.ReplaceAll(name, "/", "--")
	name = strings.ReplaceAll(name, " ", "__")

	return name
}

// SetDiscoveryMetadata copies public source metadata and retains the legacy Inventory view.
func (c *Context) SetDiscoveryMetadata(metadata map[string]json.RawMessage) error {
	c.DiscoveryMetadata = make(map[string]json.RawMessage, len(metadata))
	for key, value := range metadata {
		c.DiscoveryMetadata[key] = append(json.RawMessage(nil), value...)
	}

	if inventory, ok := metadata["clusterInventory"]; ok {
		value := &inventorymetadata.Metadata{}
		if err := json.Unmarshal(inventory, value); err != nil {
			return fmt.Errorf("invalid Inventory metadata: %w", err)
		}

		c.ClusterInventory = value
	}

	return nil
}
