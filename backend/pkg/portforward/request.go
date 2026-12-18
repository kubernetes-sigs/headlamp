package portforward

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/auth"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	authenticationv1 "k8s.io/api/authentication/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd/api"
)

// errMultiplePortForwardCredentials reports a port-forward request with more
// than one Authorization header, which would make the authenticated principal
// ambiguous.
var errMultiplePortForwardCredentials = errors.New(
	"exactly one authorization credential is required")

func portForwardOwnerKey(contextKey string, cluster *api.Cluster, user authenticationv1.UserInfo) string {
	authority := fmt.Sprintf("%q:%q:%t:%q:%q:%q", cluster.Server, cluster.TLSServerName,
		cluster.InsecureSkipTLSVerify, cluster.CertificateAuthority, cluster.CertificateAuthorityData, cluster.ProxyURL)
	identity := fmt.Sprintf("%q:%q:%q:%q", contextKey, authority, user.Username, user.UID)

	return fmt.Sprintf("portforward-owner:%x", sha256.Sum256([]byte(identity)))
}

// requestToken returns the bearer token authenticating r: its single
// Authorization header, or else the login cookie for the route's cluster. It
// returns errMultiplePortForwardCredentials for repeated headers and an error
// for an empty one. It returns "" and no error when there is no credential.
func requestToken(r *http.Request) (string, error) {
	if headers, supplied := r.Header["Authorization"]; supplied {
		if len(headers) != 1 {
			return "", errMultiplePortForwardCredentials
		}

		token := auth.BearerTokenValue(headers[0])
		if token == "" {
			return "", errors.New("supplied authorization credential is empty")
		}

		return token, nil
	}

	clusterName := mux.Vars(r)["clusterName"]
	if auth.SanitizeClusterName(clusterName) == "" {
		return "", nil
	}

	return auth.GetTokenFromCookie(r, clusterName)
}

// RequestHandler authenticates all port-forward operations and isolates their
// cached sessions by the Kubernetes-verified principal, not a client routing ID.
// Stored credentials without server-managed provenance require explicit desktop/development trust.
func RequestHandler(store kubeconfig.ContextStore, sessions cache.Cache[interface{}],
	unsafeUseServiceAccountToken bool, impersonation *kubeconfig.Impersonation,
	allowUploadedCredentials bool, contextKey string, w http.ResponseWriter, r *http.Request,
) {
	kContext, err := store.GetContext(contextKey)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "getting portforward context")
		http.Error(w, "cluster not found", http.StatusNotFound)

		return
	}

	RequestHandlerForStoredContext(kContext, sessions, unsafeUseServiceAccountToken,
		impersonation, allowUploadedCredentials, contextKey, w, r)
}

// RequestHandlerForStoredContext authenticates and dispatches a port-forward
// request using a stored context already resolved for the request, preserving
// the same credential-provenance trust rules as RequestHandler.
func RequestHandlerForStoredContext(kContext *kubeconfig.Context, sessions cache.Cache[interface{}],
	unsafeUseServiceAccountToken bool, impersonation *kubeconfig.Impersonation,
	allowUploadedCredentials bool, contextKey string, w http.ResponseWriter, r *http.Request,
) {
	if kContext == nil {
		logger.Log(logger.LevelError, nil, nil, "getting portforward context")
		http.Error(w, "cluster not found", http.StatusNotFound)

		return
	}

	trustedSource := allowUploadedCredentials

	switch kContext.Source {
	case kubeconfig.KubeConfig, kubeconfig.InCluster, kubeconfig.ClusterInventory, kubeconfig.DiscoveredCluster:
		trustedSource = true
	}

	trustedContext := !kContext.Internal && trustedSource
	handleRequestContext(kContext, sessions, unsafeUseServiceAccountToken, impersonation, contextKey,
		trustedContext, trustedContext, w, r)
}

// RequestHandlerWithContext uses a context freshly resolved from this request's
// kubeconfig, never credentials inherited from a cached stateless routing key.
// Local credentials are allowed only for trusted desktop/development requests
// after the backend-token middleware.
func RequestHandlerWithContext(kContext *kubeconfig.Context, sessions cache.Cache[interface{}],
	unsafeUseServiceAccountToken bool, impersonation *kubeconfig.Impersonation,
	allowLocalCredentials bool, contextKey string, w http.ResponseWriter, r *http.Request,
) {
	handleRequestContext(kContext, sessions, unsafeUseServiceAccountToken, impersonation, contextKey,
		true, allowLocalCredentials, w, r)
}

func requestContextUsesLocalCredentials(info *api.AuthInfo) bool {
	return info != nil && (info.TokenFile != "" || info.ClientCertificate != "" || info.ClientKey != "" ||
		info.Exec != nil || info.AuthProvider != nil)
}

// pinPortForwardAuthority returns the cluster connection settings a port
// forward for kContext must use. With an API proxy, kContext is pinned to a
// private copy of the proxy settings and the returned copy targets the proxy
// URL with the proxy's TLS settings, so the owner key and the dial agree on
// the authority actually contacted.
func pinPortForwardAuthority(kContext *kubeconfig.Context) (*api.Cluster, error) {
	apiProxy, err := kContext.APIProxy()
	if err != nil {
		return nil, err
	}

	if apiProxy == nil {
		return kContext.Cluster, nil
	}

	pinnedProxy := *apiProxy

	if kContext.TrustedDynamicAPIProxy != nil {
		kContext.TrustedDynamicAPIProxy = &pinnedProxy
	} else {
		if kContext.OidcConf == nil {
			kContext.OidcConf = &kubeconfig.OidcConfig{}
		}

		kContext.OidcConf.APIProxy = &pinnedProxy
	}

	authority := kContext.Cluster.DeepCopy()
	authority.Server = pinnedProxy.URL
	authority.TLSServerName = ""
	authority.InsecureSkipTLSVerify = pinnedProxy.SkipTLSVerify
	authority.CertificateAuthority = ""

	authority.CertificateAuthorityData = nil
	if !pinnedProxy.SkipTLSVerify {
		authority.CertificateAuthorityData = []byte(pinnedProxy.CACert)
	}

	// The gateway replaces the API server's CA; do not read an unused local file.
	kContext.Cluster.CertificateAuthority = ""
	kContext.Cluster.CertificateAuthorityData = nil

	return authority, nil
}

// preparePortForwardTrust pins the effective gateway and CA before credentials
// are replaced. Failure writes an HTTP error and prevents authentication.
func preparePortForwardTrust(kContext *kubeconfig.Context, token string, allowFileCA bool,
	w http.ResponseWriter,
) (*api.Cluster, bool) {
	authority, err := pinPortForwardAuthority(kContext)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "resolving portforward API proxy")
		http.Error(w, "could not authenticate portforward request", http.StatusServiceUnavailable)

		return nil, false
	}

	if token != "" {
		for _, endpoint := range []string{kContext.Cluster.Server, authority.Server} {
			serverURL, _, err := rest.DefaultServerURL(endpoint, "", schema.GroupVersion{}, false)
			if err != nil || serverURL.User != nil {
				logger.Log(logger.LevelWarn, nil, nil, "rejecting invalid or credentialed portforward endpoint")
				http.Error(w, "cluster URL must not contain credentials when using a request token", http.StatusBadRequest)

				return nil, false
			}
		}
	}

	if !allowFileCA && authority.CertificateAuthority != "" && len(authority.CertificateAuthorityData) == 0 {
		logger.Log(logger.LevelWarn, nil, nil, "request portforward context requires embedded certificate authority")
		http.Error(w, "request kubeconfig CA files require embedded certificate authority data", http.StatusBadRequest)

		return nil, false
	}

	tlsConfig := &rest.Config{TLSClientConfig: rest.TLSClientConfig{
		CAFile: authority.CertificateAuthority, CAData: authority.CertificateAuthorityData,
	}}

	err = rest.LoadTLSFiles(tlsConfig)
	if err == nil && authority.CertificateAuthority != "" && len(tlsConfig.CAData) == 0 {
		err = errors.New("configured certificate authority is empty")
	}

	if err != nil {
		logger.Log(logger.LevelError, nil, err, "pinning portforward certificate authority")
		http.Error(w, "could not authenticate portforward request", http.StatusServiceUnavailable)

		return nil, false
	}

	authority.CertificateAuthorityData = tlsConfig.CAData
	authority.CertificateAuthority = ""

	if kContext.TrustedDynamicAPIProxy != nil {
		kContext.TrustedDynamicAPIProxy.CACert = string(tlsConfig.CAData)
	} else if kContext.OidcConf != nil && kContext.OidcConf.APIProxy != nil {
		kContext.OidcConf.APIProxy.CACert = string(tlsConfig.CAData)
	}

	return authority, true
}

// handleRequestContext authenticates a port-forward request for kContext and
// then starts, stops or lists the caller's sessions, which are keyed by the
// reviewed principal and contextKey. allowContextCredentials lets a request
// without a token use the context's own credentials; allowLocalCredentials
// additionally lets them be host-backed files or plugins.
// unsafeUseServiceAccountToken permits the in-cluster service account token.
// Malformed or repeated credentials are rejected before any session operation.
//
//nolint:funlen // Authentication must complete before dispatching any local session operation.
func handleRequestContext(kContext *kubeconfig.Context, sessions cache.Cache[interface{}],
	unsafeUseServiceAccountToken bool, impersonation *kubeconfig.Impersonation,
	contextKey string, allowContextCredentials, allowLocalCredentials bool,
	w http.ResponseWriter, r *http.Request,
) {
	kContext = kContext.Copy()

	var token string

	if impersonation != nil {
		// The identity was already verified from the caller's OIDC ID token before this request
		// reached here (see HeadlampConfig.impersonationForRequest); kContext now authenticates
		// to the API server with Headlamp's own in-cluster service account credential while
		// impersonating that identity, never with a token read from this request. token stays
		// "" for the rest of this function, so none of the ordinary token-credential checks
		// below -- meant for a token forwarded straight from the request -- apply, and the
		// SelfSubjectReview below reports the impersonated identity for cache-key isolation.
		kContext = kContext.WithImpersonation(*impersonation)
	} else {
		var ok bool

		token, ok = resolvePortForwardRequestToken(w, r, kContext, allowContextCredentials, allowLocalCredentials)
		if !ok {
			return
		}
	}

	authority, ok := preparePortForwardTrust(kContext, token, allowLocalCredentials, w)
	if !ok {
		return
	}

	useServiceAccount := unsafeUseServiceAccountToken && kContext.UsesInClusterServiceAccountToken()
	if useServiceAccount {
		token = ""
	} else if impersonation == nil && token == "" && kContext.UsesInClusterServiceAccountToken() {
		logger.Log(logger.LevelWarn, nil, nil, "portforward requires user credentials")
		http.Error(w, "authentication required", http.StatusUnauthorized)

		return
	}

	if token != "" {
		// A user token must never authenticate through a stored certificate or token file instead.
		kContext.AuthInfo = &api.AuthInfo{Token: token}
	}

	client, err := kContext.ClientSetWithToken(token)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "creating portforward authentication client")
		http.Error(w, "could not authenticate portforward request", http.StatusServiceUnavailable)

		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()

	review, err := client.AuthenticationV1().SelfSubjectReviews().Create(ctx,
		&authenticationv1.SelfSubjectReview{}, metav1.CreateOptions{})
	if err != nil {
		status := http.StatusServiceUnavailable
		if apierrors.IsUnauthorized(err) {
			status = http.StatusUnauthorized
		} else if apierrors.IsForbidden(err) {
			status = http.StatusForbidden
		}

		logger.Log(logger.LevelWarn, nil, err, "authenticating portforward request")
		http.Error(w, "could not authenticate portforward request", status)

		return
	}

	user := review.Status.UserInfo
	if user.Username == "" || user.Username == "system:anonymous" {
		logger.Log(logger.LevelWarn, nil, nil, "rejecting anonymous portforward request")
		http.Error(w, "authentication required", http.StatusUnauthorized)

		return
	}

	cacheKey := portForwardOwnerKey(contextKey, authority, user)

	switch r.Method {
	case http.MethodPost:
		startPortForwardForOwner(kContext, sessions, unsafeUseServiceAccountToken, impersonation, contextKey, cacheKey, w, r)
	case http.MethodDelete:
		StopOrDeletePortForward(sessions, cacheKey, w, r)
	case http.MethodGet:
		if strings.HasSuffix(r.URL.Path, "/portforward/list") {
			GetPortForwards(sessions, cacheKey, impersonation, w, r)
		} else {
			GetPortForwardByID(sessions, cacheKey, impersonation, w, r)
		}
	default:
		w.Header().Set("Allow", "GET, POST, DELETE")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

// resolvePortForwardRequestToken resolves the caller's own bearer/cookie token for a
// port-forward request that is not impersonating (handleRequestContext skips this entirely when
// it is). It writes the response and returns ok=false on any rejection.
func resolvePortForwardRequestToken(
	w http.ResponseWriter, r *http.Request, kContext *kubeconfig.Context,
	allowContextCredentials, allowLocalCredentials bool,
) (string, bool) {
	token, err := requestToken(r)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "reading portforward credentials")

		status := http.StatusUnauthorized
		if errors.Is(err, errMultiplePortForwardCredentials) {
			status = http.StatusBadRequest
		}

		http.Error(w, "invalid credentials", status)

		return "", false
	}

	// Dynamic destinations are selected by the caller (and, in shared mode, scoped by an
	// independently authenticated owner). Never attach the trusted Headlamp login credential
	// requestToken just read -- from this request's own Authorization header or its
	// browser-wide cluster cookie -- to that untrusted authority: matching
	// normalizeClusterCredentials' first case for the cluster API proxy, which this package's
	// own credential resolution does not otherwise share. Treating it the same as no token
	// presented lets the checks below apply their usual requirements.
	if kContext.Source == kubeconfig.DynamicCluster && kContext.SharedDynamicCluster &&
		!kContext.ForwardRequestCredentials {
		token = ""
	}

	if token == "" && (!allowContextCredentials || kContext.RequiresUserAuthentication()) {
		logger.Log(logger.LevelWarn, nil, nil, "portforward context requires request credentials")
		http.Error(w, "authentication required", http.StatusUnauthorized)

		return "", false
	}

	if !allowLocalCredentials && token == "" && requestContextUsesLocalCredentials(kContext.AuthInfo) {
		logger.Log(logger.LevelWarn, nil, nil, "stateless portforward requires embedded or independent credentials")
		http.Error(w, "request kubeconfig credential files and providers require an independent request token",
			http.StatusBadRequest)

		return "", false
	}

	return token, true
}
