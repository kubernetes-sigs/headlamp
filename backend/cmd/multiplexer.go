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
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/auth"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	"k8s.io/client-go/rest"
)

const (
	// StateConnecting is the state when the connection is being established.
	StateConnecting ConnectionState = "connecting"
	// StateConnected is the state when the connection is established.
	StateConnected ConnectionState = "connected"
	// StateError is the state when the connection has an error.
	StateError ConnectionState = "error"
	// StateClosed is the state when the connection is closed.
	StateClosed ConnectionState = "closed"
)

// HeartbeatInterval is the interval at which the multiplexer sends heartbeat messages to the
// client, and how often monitorConnection re-checks an impersonated connection's expiry. It is a
// var, not a const, so tests can shorten it rather than waiting out a real-sized interval.
var HeartbeatInterval = 30 * time.Second

const (
	// MaxReconnectBackoff caps the delay between failed reconnect attempts.
	MaxReconnectBackoff = 10 * time.Minute
	// HandshakeTimeout is the timeout for the handshake with the client.
	HandshakeTimeout = 45 * time.Second
	// CleanupRoutineInterval is the interval at which the multiplexer cleans up unused connections.
	CleanupRoutineInterval = 5 * time.Minute
	// SecureWebSocketScheme is the secure WebSocket scheme.
	SecureWebSocketScheme = "wss"
	// MultiplexerProtocol is the public subprotocol selected for client connections.
	MultiplexerProtocol = "headlamp.multiplexer.k8s.io"
	// MultiplexerWatchProtocol negotiates acknowledged list-watch flow control.
	MultiplexerWatchProtocol = "headlamp.multiplexer.v2.k8s.io"
)

var (
	errSubscriptionInactive = errors.New("subscription is no longer active")
	errReconnectInProgress  = errors.New("subscription is already reconnecting; retry after reconnection")
	// errWatchExpired reports that the cluster no longer has the watch's resource version,
	// so the watch cannot resume and the client has to list again.
	errWatchExpired = errors.New("watch resource version expired")
	// errConnectionSuperseded reports that a reconnect took over the connection's stream.
	errConnectionSuperseded = errors.New("connection superseded by a reconnect")
	// errMultiplexerIdentityChanged rejects work submitted on a socket whose
	// stateless owner was invalidated by an account change.
	errMultiplexerIdentityChanged = errors.New("multiplexer identity changed; reconnect required")
	// errImpersonationExpired reports that a reconnect was refused because the connection's
	// impersonated identity has expired. Unlike a dial failure, retrying later never helps --
	// expiry is monotonic -- so this must not feed the same backoff-and-retry path as an
	// ordinary reconnect error.
	errImpersonationExpired = errors.New("impersonated identity has expired")
)

// watchExpiredEvent is the watch event the cluster sends when a resource version expires.
// It is sent to the client when the expiry is reported by the reconnect handshake instead.
const watchExpiredEvent = `{"type":"ERROR","object":{"kind":"Status","apiVersion":"v1","metadata":{},` +
	`"status":"Failure","message":"resource version expired","reason":"Expired","code":410}}`

// ConnectionState represents the current state of a connection.
type ConnectionState string

type ConnectionStatus struct {
	// State is the current state of the connection.
	State ConnectionState `json:"state"`
	// Error is the error message of the connection.
	Error string `json:"error,omitempty"`
	// LastMsg is the last message time of the connection.
	LastMsg time.Time `json:"lastMsg"`
}

// Connection represents a WebSocket connection to a Kubernetes cluster.
type Connection struct {
	// ClusterID is the ID of the cluster.
	ClusterID string
	// UserID is the ID of the user.
	UserID string
	// OwnerID is the server-authorized owner key, if the connection is scoped.
	OwnerID string
	// watchContextKey pins upstream watch reconnects to the initially selected store entry.
	watchContextKey string
	// Path is the path of the connection.
	Path string
	// Query is the query of the connection.
	Query string
	// WSConn is the WebSocket connection to the cluster.
	WSConn *websocket.Conn
	// Status is the status of the connection.
	Status ConnectionStatus
	// Client is the WebSocket connection to the client.
	Client *WSConnLock
	// Done is a channel to signal when the connection is done.
	Done chan struct{}
	// mu is a mutex to synchronize access to the connection.
	mu sync.RWMutex
	// writeMu is a mutex to synchronize access to the write operations.
	writeMu sync.Mutex
	// forwardMu serializes forwarding cluster messages to the client with a reconnect taking
	// over the stream, so the resume cursor only covers messages the client received.
	forwardMu sync.Mutex
	// resourceVersion is the last resource version forwarded to the client; a reconnect
	// resumes the watch from it. Guarded by forwardMu.
	resourceVersion string
	// superseded is set once a reconnect takes over the stream; this connection then stops
	// forwarding, so a message it already read cannot reach the client after newer ones.
	// Guarded by forwardMu.
	superseded bool
	// upstreamMu serializes payload writes with replacement reservations.
	// Acquire it before lifecycle locks; never hold lifecycle locks during I/O.
	upstreamMu sync.Mutex
	// closed is a flag to indicate if the connection is closed.
	closed bool
	// usesServiceAccountToken is true when Token was loaded from the
	// in-cluster service account token file.
	usesServiceAccountToken bool
	// impersonation is the verified identity the connection acts as, or nil when it
	// authenticates with the caller's token.
	impersonation *kubeconfig.Impersonation
	// Authentication token.
	Token *string
	// RequestToken is the caller credential selected before connection-bound
	// kubeconfig credentials replace it for an untrusted dynamic upstream.
	RequestToken *string
	// closeOnce is used to ensure the connection is closed only once.
	closeOnce sync.Once
	// reconnecting and dialCancel are guarded by mu.
	reconnecting bool
	dialCancel   context.CancelFunc
}

// Message represents a WebSocket message structure.
type Message struct {
	// ClusterID is the ID of the cluster.
	ClusterID string `json:"clusterId"`
	// Path is the path of the connection.
	Path string `json:"path"`
	// Query is the query of the connection.
	Query string `json:"query"`
	// UserID is the ID of the user.
	UserID string `json:"userId"`
	// ServerContext selects the registered context without a browser user ID.
	ServerContext bool `json:"serverContext,omitempty"`
	// Data contains the message payload.
	Data string `json:"data,omitempty"`
	// Binary is a flag to indicate if the message is binary.
	Binary bool `json:"binary,omitempty"`
	// Type is the type of the message.
	Type string `json:"type"`
	// Reopen explicitly replaces a watch transport with this request's query.
	Reopen bool `json:"reopen,omitempty"`
	// RequestID opts into processing acknowledgements for client backpressure.
	RequestID string `json:"requestId,omitempty"`
}

// connectionKey identifies an upstream connection within one client WebSocket.
type connectionKey struct {
	client    *WSConnLock
	clusterID string
	path      string
	userID    string
	query     string
}

// multiplexerOwnerResolverKey stores the request's multiplexerOwnerResolver in
// its context.
type multiplexerOwnerResolverKey struct{}

// multiplexerOwnerSessionKey carries the owner-session decision made while
// the WebSocket resolver is created so registration can fence a race with
// logout or expiry.
type multiplexerOwnerSessionKey struct{}

// multiplexerOwnerSession is the validated identity captured before the
// WebSocket upgrade and checked again before any subscription can register.
type multiplexerOwnerSession struct {
	ownerID    string
	generation string
	expires    time.Time
	valid      bool
}

// multiplexerOwnerSessionAt captures the owner identity and generation that a
// request may use, including an invalid snapshot for trusted-only recovery.
func multiplexerOwnerSessionAt(r *http.Request, now time.Time) multiplexerOwnerSession {
	ownerID, expires, valid := dynamicOwnerSessionAt(r, now)

	return multiplexerOwnerSession{
		ownerID:    ownerID,
		generation: dynamicOwnerGeneration(r),
		expires:    expires,
		valid:      valid,
	}
}

// multiplexerOwnerResolver maps a subscription's cluster ID and
// client-supplied user ID to the owner key of the stateless connection it may
// use, or "" for the cluster's global context. It returns an error when the
// caller may not use the requested connection.
type multiplexerOwnerResolver func(string, string) (string, error)

// webSocketOwnerID returns the owner key for a subscription to clusterID using
// the resolver installed on r. Without a resolver, as in desktop mode and
// package tests, it returns clientUserID.
func (m *Multiplexer) webSocketOwnerID(
	r *http.Request, clusterID, clientUserID string,
) (string, error) {
	if resolve, ok := r.Context().Value(
		multiplexerOwnerResolverKey{},
	).(multiplexerOwnerResolver); ok {
		return resolve(clusterID, clientUserID)
	}

	// Direct package tests and desktop mode retain the legacy caller routing ID.
	return clientUserID, nil
}

type completedSubscription struct {
	conn     *Connection
	closedAt time.Time
}

// Multiplexer manages multiple WebSocket connections.
type Multiplexer struct {
	// Entries own subscriptions independently of the current transport's lifetime.
	connections map[connectionKey]*Connection
	// completed indexes only unreserved completed subscriptions, bounded per client.
	completed map[*WSConnLock]map[connectionKey]completedSubscription
	// invalidatedClients fences stale WebSockets after their stateless owner is
	// invalidated, including a dial that was still in progress.
	invalidatedClients map[*WSConnLock]struct{}
	// handshakeOwners binds each authenticated client WebSocket to the owner
	// session presented at upgrade, even while it has no subscriptions.
	handshakeOwners map[*WSConnLock]string
	// handshakeExpiryTimers closes each authenticated socket when the owner
	// session that authorized its handshake expires.
	handshakeExpiryTimers map[*WSConnLock]*time.Timer
	// mutex is a mutex to synchronize access to the connections.
	mutex sync.RWMutex
	// inFlight tracks the upstream dials in progress, indexed like connections, so concurrent
	// requests for the same key share one dial. It is guarded by mutex.
	inFlight map[connectionKey]*inFlightDial
	// upgrader is the WebSocket upgrader.
	upgrader websocket.Upgrader
	// kubeConfigStore is the kubeconfig store.
	kubeConfigStore kubeconfig.ContextStore
	// unsafeUseServiceAccountToken forces in-cluster contexts to use their token file.
	unsafeUseServiceAccountToken bool
	// resolveImpersonation returns the verified identity a client request acts as on a context,
	// or nil when impersonation does not apply. It is nil when impersonation is not configured.
	resolveImpersonation func(
		r *http.Request, clusterName string, kContext *kubeconfig.Context,
	) (*kubeconfig.Impersonation, error)
	// saTokenCache caches service account tokens keyed by file path; refreshed when mtime changes.
	saTokenCache map[string]saTokenCacheEntry
	// saTokenMu guards saTokenCache.
	saTokenMu sync.RWMutex
	// heartbeatInterval is HeartbeatInterval; tests shorten it.
	heartbeatInterval time.Duration
	// oidcUseImpersonationEnabled mirrors config.Config.OidcUseImpersonation. It is set once at
	// startup (createHeadlampConfig), after this Multiplexer is constructed, so checkOrigin
	// reads it through the struct rather than through a constructor argument.
	oidcUseImpersonationEnabled bool
}

// errDialIncomplete is what waiters get if the dial they wait on never finished, e.g. it panicked.
var errDialIncomplete = errors.New("connection dial did not complete")

// inFlightDial is an upstream dial that concurrent callers for the same key wait on.
type inFlightDial struct {
	// done is closed once conn and err are set.
	done chan struct{}
	conn *Connection
	err  error
	// waiters counts callers blocked on done. It is guarded by Multiplexer.mutex.
	waiters int
}

func (call *inFlightDial) wait(ctx context.Context) (*Connection, error) {
	select {
	case <-ctx.Done():
		return nil, errSubscriptionInactive
	case <-call.done:
		return call.conn, call.err
	}
}

// saTokenCacheEntry caches a service account token alongside the source file's mtime.
type saTokenCacheEntry struct {
	token   string
	modTime time.Time
}

// WSConnLock provides a thread-safe wrapper around a WebSocket connection.
// It ensures that write operations are synchronized using a mutex to prevent
// concurrent writes which could corrupt the WebSocket stream.
type WSConnLock struct {
	// conn is the underlying WebSocket connection
	conn *websocket.Conn
	// writeMu is a mutex to synchronize access to write operations.
	// This prevents concurrent writes to the WebSocket connection.
	writeMu sync.Mutex
}

// NewWSConnLock creates a new WSConnLock instance that wraps the provided
// WebSocket connection with thread-safe write operations.
func NewWSConnLock(conn *websocket.Conn) *WSConnLock {
	return &WSConnLock{
		conn:    conn,
		writeMu: sync.Mutex{},
	}
}

// WriteJSON writes the JSON encoding of v as a message to the WebSocket connection.
// It ensures thread-safety by using a mutex lock during the write operation.
func (conn *WSConnLock) WriteJSON(v interface{}) error {
	conn.writeMu.Lock()
	defer conn.writeMu.Unlock()

	return conn.conn.WriteJSON(v)
}

// ReadJSON reads the next JSON-encoded message from the WebSocket connection
// and stores it in the value pointed to by v.
// Note: Reading is already thread-safe in gorilla/websocket, so no mutex is needed.
func (conn *WSConnLock) ReadJSON(v interface{}) error {
	return conn.conn.ReadJSON(v)
}

// ReadMessage reads the next message from the WebSocket connection.
// It returns the message type and payload.
// Note: Reading is already thread-safe in gorilla/websocket, so no mutex is needed.
func (conn *WSConnLock) ReadMessage() (messageType int, p []byte, err error) {
	return conn.conn.ReadMessage()
}

// WriteMessage writes a message to the WebSocket connection with the given type and payload.
// It ensures thread-safety by using a mutex lock during the write operation.
func (conn *WSConnLock) WriteMessage(messageType int, data []byte) error {
	conn.writeMu.Lock()
	defer conn.writeMu.Unlock()

	return conn.conn.WriteMessage(messageType, data)
}

// Close may run concurrently with writes, as supported by gorilla/websocket.
// In particular, it must unblock a stalled writer rather than wait for it.
func (conn *WSConnLock) Close() error {
	return conn.conn.Close()
}

// NewMultiplexer creates a new Multiplexer instance.
func NewMultiplexer(kubeConfigStore kubeconfig.ContextStore, unsafeUseServiceAccountToken bool) *Multiplexer {
	m := &Multiplexer{
		connections:                  make(map[connectionKey]*Connection),
		completed:                    make(map[*WSConnLock]map[connectionKey]completedSubscription),
		invalidatedClients:           make(map[*WSConnLock]struct{}),
		handshakeOwners:              make(map[*WSConnLock]string),
		handshakeExpiryTimers:        make(map[*WSConnLock]*time.Timer),
		inFlight:                     make(map[connectionKey]*inFlightDial),
		kubeConfigStore:              kubeConfigStore,
		unsafeUseServiceAccountToken: unsafeUseServiceAccountToken,
		saTokenCache:                 make(map[string]saTokenCacheEntry),
		heartbeatInterval:            HeartbeatInterval,
	}

	m.upgrader = websocket.Upgrader{
		Subprotocols: []string{MultiplexerWatchProtocol, MultiplexerProtocol},
		CheckOrigin: func(r *http.Request) bool {
			return checkWebSocketOrigin(r) && m.checkOrigin(r)
		},
	}

	return m
}

// checkOrigin adds no further restriction unless OIDC impersonation is enabled: the upgrader's
// CheckOrigin ANDs this with checkWebSocketOrigin, above, which already enforces the baseline
// same-scheme/same-host policy (with its own native-client bypass) regardless of impersonation.
// Once impersonation is enabled, this socket is additionally authenticated by the
// deployment-scoped auth cookie reissueDeploymentScopedCookie installs (Path=/, so it reaches
// /wsMultiplexer): that cookie is SameSite=Strict, which blocks a genuinely cross-site page, but
// not a same-site sibling subdomain -- a page on such a subdomain could still open this socket
// and have the browser attach the cookie, reading watch data as the impersonated user.
// Requiring the handshake's Origin, when a browser sends one, to match the request's own Host
// closes that gap. A request with no Origin header was not sent by a browser page making a
// cross-origin request in the first place, so it is let through unconditionally here, exactly
// as before this check existed (checkWebSocketOrigin's own, separate check of the same request
// still applies).
func (m *Multiplexer) checkOrigin(r *http.Request) bool {
	if !m.oidcUseImpersonationEnabled {
		return true
	}

	origin := r.Header.Get("Origin")
	if origin == "" {
		return true
	}

	originURL, err := url.Parse(origin)

	return err == nil && originURL.Host == r.Host
}

func checkWebSocketOrigin(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		return true
	}

	if auth.IsBackendTokenProtocolAuthenticated(r) {
		// Native clients carry desktop credentials in a private subprotocol.
		// The middleware has verified and removed it before the upgrader runs.
		return true
	}

	originURL, err := url.Parse(origin)
	if err != nil {
		return false
	}

	expectedScheme := "http"
	if r.TLS != nil || auth.GetForwardedProto(r) == "https" {
		expectedScheme = "https"
	}

	return strings.EqualFold(originURL.Scheme, expectedScheme) &&
		strings.EqualFold(originURL.Host, r.Host)
}

// readServiceAccountToken reads the service account token from path, caching the value
// per path and refreshing it when the file's mtime changes (e.g. kubelet token rotation).
func (m *Multiplexer) readServiceAccountToken(path string) (string, error) {
	// #nosec G703 -- path is a configured in-cluster TokenFile, never a client subscription path.
	stat, err := os.Stat(path)
	if err != nil {
		return "", fmt.Errorf("stat service account token file: %w", err)
	}

	m.saTokenMu.RLock()
	entry, ok := m.saTokenCache[path]
	m.saTokenMu.RUnlock()

	if ok && entry.modTime.Equal(stat.ModTime()) {
		return entry.token, nil
	}

	tokenBytes, err := os.ReadFile(path) //nolint:gosec // Service account token file path from cluster config
	if err != nil {
		return "", fmt.Errorf("reading service account token file: %w", err)
	}

	token := strings.TrimSpace(string(tokenBytes))
	if token == "" {
		return "", fmt.Errorf("service account token file is empty")
	}

	m.saTokenMu.Lock()
	m.saTokenCache[path] = saTokenCacheEntry{token: token, modTime: stat.ModTime()}
	m.saTokenMu.Unlock()

	return token, nil
}

// IsClosed returns whether the connection is closed.
func (c *Connection) IsClosed() bool {
	c.mu.RLock()
	defer c.mu.RUnlock()

	return c.closed
}

// updateStatus updates the status of a connection and notifies the client.
func (c *Connection) updateStatus(state ConnectionState, err error) {
	c.updateStatusContext(context.Background(), state, err)
}

func (c *Connection) updateStatusContext(ctx context.Context, state ConnectionState, err error) {
	if state == StateClosed {
		c.safeClose()

		return
	}

	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()

		return
	}

	c.Status.State = state
	c.Status.LastMsg = time.Now()
	c.Status.Error = ""

	if err != nil {
		c.Status.Error = err.Error()
	}

	c.mu.Unlock()

	writeErr := c.writeStatusContext(ctx)
	if writeErr != nil {
		if !websocket.IsCloseError(writeErr, websocket.CloseNormalClosure, websocket.CloseGoingAway) {
			logger.Log(logger.LevelError,
				map[string]string{logFieldClusterID: c.ClusterID},
				writeErr,
				"writing status message to client")
		}
	}
}

func (c *Connection) writeStatus() error {
	return c.writeStatusContext(context.Background())
}

func (c *Connection) writeStatusContext(ctx context.Context) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()

	c.mu.RLock()
	client := c.Client
	c.mu.RUnlock()

	if client == nil {
		return nil
	}

	client.writeMu.Lock()
	defer client.writeMu.Unlock()

	// Snapshot after obtaining the writer: installation can detach a retiring
	// transport while its status is waiting, avoiding stale closed notifications.
	c.mu.RLock()

	if c.Client != client || ctx.Err() != nil {
		c.mu.RUnlock()

		return nil
	}

	statusData := struct {
		State string `json:"state"`
		Error string `json:"error"`
	}{
		State: string(c.Status.State),
		Error: c.Status.Error,
	}
	c.mu.RUnlock()

	jsonData, jsonErr := json.Marshal(statusData)
	if jsonErr != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldClusterID: c.ClusterID}, jsonErr, "marshaling status message")

		return jsonErr
	}

	statusMsg := Message{
		ClusterID: c.ClusterID,
		Path:      c.Path,
		Query:     c.Query,
		UserID:    c.UserID,
		Data:      string(jsonData),
		Type:      "STATUS",
	}

	return client.conn.WriteJSON(statusMsg)
}

// safeClose safely closes the connection and its resources.
func (c *Connection) safeClose() {
	if c.closeTransport() {
		_ = c.writeStatus()
	}
}

func (c *Connection) detachAndClose() {
	c.mu.Lock()
	c.Client = nil
	c.mu.Unlock()
	c.safeClose()
}

// closeTransport completes lifecycle cleanup before any client notification.
func (c *Connection) closeTransport() bool {
	var notify bool

	c.closeOnce.Do(func() {
		c.mu.Lock()
		if !c.closed {
			notify = c.Status.State != StateClosed && c.Client != nil
			c.Status.State = StateClosed
			c.Status.LastMsg = time.Now()
			c.Status.Error = ""

			c.closed = true
		}
		c.mu.Unlock()

		if c.Done != nil {
			select {
			case <-c.Done:
				// Already closed
			default:
				close(c.Done)
			}
		}

		if c.WSConn != nil {
			_ = c.WSConn.Close()
		}
	})

	return notify
}

// establishClusterConnectionContext dials the subscription using the validated
// owner for context selection and the client routing ID for message delivery.
//
//nolint:funlen // Context revalidation and transport setup share one dial boundary.
func (m *Multiplexer) establishClusterConnectionContext(
	ctx context.Context,
	key connectionKey,
	ownerID, query, dialQuery, watchContextKey string,
	token *string,
	impersonation *kubeconfig.Impersonation,
) (*Connection, error) {
	if impersonation != nil && impersonation.Expired() {
		// Reached by monitorConnection's automatic reconnect, which reuses the identity
		// stored on the old connection with no client message to re-verify a fresh one
		// against. Refusing here means the API server never authorizes a Kubernetes
		// connection under a user whose verified token has since expired.
		return nil, fmt.Errorf("impersonated identity for %q has expired; reconnect requires a fresh verified token: %w",
			impersonation.Username, errImpersonationExpired)
	}

	clusterContext, err := m.resolveSubscriptionContext(key.clusterID, ownerID, watchContextKey)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldClusterID: key.clusterID}, err, "getting cluster config")
		return nil, err
	}

	selectedContextKey := clusterContext.Name
	clusterContext = revalidateMultiplexerDynamicBinding(
		m.kubeConfigStore, clusterContext, key.clusterID)

	config, err := clusterContext.RESTConfig()
	if err != nil {
		return nil, fmt.Errorf("getting REST config: %w", err)
	}

	authToken, err := m.resolveClusterConnectionAuthToken(ctx, clusterContext, config, token, impersonation)
	if err != nil {
		return nil, err
	}

	connection := m.createConnection(key.clusterID, key.userID, key.path, query, key.client, authToken)
	connection.OwnerID = ownerID
	connection.RequestToken = token
	connection.impersonation = impersonation

	if isWatchQuery(query) {
		connection.watchContextKey = selectedContextKey
	}

	if impersonation != nil || (m.unsafeUseServiceAccountToken && clusterContext.UsesInClusterServiceAccountToken()) {
		connection.usesServiceAccountToken = true
	}

	wsURL := createWebSocketURL(config.Host, key.path, dialQuery)

	tlsConfig, err := rest.TLSConfigFor(config)
	if err != nil {
		connection.updateStatusContext(ctx, StateError, err)

		return nil, fmt.Errorf("failed to get TLS config: %w", err)
	}

	conn, err := m.dialWebSocketContextWithDial(
		ctx, wsURL, tlsConfig, config.Host, authToken, impersonation, config.Dial)
	if err != nil {
		if ctx.Err() == nil {
			connection.updateStatusContext(ctx, StateError, err)
		}

		return nil, err
	}

	connection.WSConn = conn
	connection.Status.State = StateConnected

	return connection, nil
}

// revalidateMultiplexerDynamicBinding re-checks a shared dynamic context in
// store before a multiplexer dial, like
// HeadlampConfig.revalidateDynamicCredentialBinding. It returns context
// unchanged when its credential forwarding and trusted TLS binding still hold,
// or an updated copy otherwise.
func revalidateMultiplexerDynamicBinding(
	store kubeconfig.ContextStore,
	context *kubeconfig.Context,
	clusterID string,
) *kubeconfig.Context {
	if context == nil || !context.SharedDynamicCluster {
		return context
	}

	binding, forwardRequestCredentials := currentDynamicCredentialBinding(
		store, context.OwnerID, context, clusterID)
	if (forwardRequestCredentials == context.ForwardRequestCredentials) &&
		(binding == nil || sameTrustedBinding(context, binding)) {
		return context
	}

	resolved := binding
	if resolved == nil {
		resolved = context.Copy()
	}

	resolved.ForwardRequestCredentials = forwardRequestCredentials

	return resolved
}

// resolveClusterConnectionAuthToken returns the token to dial the cluster's WebSocket with,
// falling back to the REST config's own ambient credential (service account, client cert, etc.)
// when clusterConnectionToken finds no caller-presented or impersonated one to use instead.
func (m *Multiplexer) resolveClusterConnectionAuthToken(
	ctx context.Context, clusterContext *kubeconfig.Context, config *rest.Config,
	token *string, impersonation *kubeconfig.Impersonation,
) (*string, error) {
	authToken, err := m.clusterConnectionToken(clusterContext, token, impersonation)
	if err != nil {
		return nil, err
	}

	if authToken != nil {
		return authToken, nil
	}

	return restConfigBearerToken(ctx, config)
}

type credentialCaptureTransport struct {
	authorization string
}

func (transport *credentialCaptureTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	transport.authorization = request.Header.Get("Authorization")

	return &http.Response{
		StatusCode: http.StatusOK,
		Header:     make(http.Header),
		Body:       http.NoBody,
		Request:    request,
	}, nil
}

func restConfigBearerToken(ctx context.Context, config *rest.Config) (*string, error) {
	transportConfig, err := config.TransportConfig()
	if err != nil {
		return nil, fmt.Errorf("building credential transport: %w", err)
	}

	if transportConfig.BearerToken != "" {
		return &transportConfig.BearerToken, nil
	}

	capture := &credentialCaptureTransport{}

	roundTripper := http.RoundTripper(capture)
	if transportConfig.WrapTransport != nil {
		roundTripper = transportConfig.WrapTransport(roundTripper)
	}
	// #nosec G704 -- config.Host is the administrator-configured Kubernetes API endpoint.
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, config.Host, nil)
	if err != nil {
		return nil, fmt.Errorf("creating credential probe: %w", err)
	}

	response, err := roundTripper.RoundTrip(request)
	if err != nil {
		return nil, fmt.Errorf("resolving kubeconfig credentials: %w", err)
	}

	_ = response.Body.Close()

	token := auth.BearerTokenValue(capture.authorization)

	return &token, nil
}

// startConnectionContext installs a dialed connection only if its reservation
// remains active and still owns the subscription.
func (m *Multiplexer) startConnectionContext(
	ctx context.Context, key connectionKey, conn, previous *Connection,
) error {
	m.mutex.Lock()
	if ctx.Err() != nil || m.connections[key] != previous {
		m.mutex.Unlock()

		_ = conn.WSConn.Close()

		return fmt.Errorf("subscription changed while connecting: %w", errSubscriptionInactive)
	}

	m.connections[key] = conn
	m.forgetCompletedConnectionLocked(key)
	m.mutex.Unlock()

	if previous != nil {
		previous.mu.Lock()
		previous.Client = nil
		previous.mu.Unlock()
		previous.safeClose()
	}

	conn.updateStatus(StateConnected, nil)
	go m.monitorConnection(conn)
	go m.handleClusterMessages(conn, key.client)

	return nil
}

// getClusterConfigWithFallback attempts to get the cluster config,
// falling back to a combined key for stateless clusters.
func (m *Multiplexer) getClusterConfigWithFallback(clusterID, userID string) (*rest.Config, error) {
	clusterContext, err := m.resolveSubscriptionContext(clusterID, userID, "")
	if err != nil {
		return nil, err
	}

	config, err := clusterContext.RESTConfig()
	if err != nil {
		return nil, fmt.Errorf("getting REST config: %w", err)
	}

	return config, nil
}

// resolveSubscriptionContext keeps a watch on its originally selected store
// entry. For new subscriptions, an expired stateless connection capability
// cannot fall back to another context.
func (m *Multiplexer) resolveSubscriptionContext(
	clusterID, ownerID, watchContextKey string,
) (*kubeconfig.Context, error) {
	if watchContextKey != "" {
		return m.getClusterContext(watchContextKey)
	}

	if ownerID != "" {
		key := statelessContextKey(clusterID, ownerID)

		clusterContext, err := m.getClusterContext(key)
		if err == nil {
			return clusterContext, nil
		}

		if isStatelessConnectionCapability(ownerID) {
			return nil, fmt.Errorf("getting scoped cluster context: %w", err)
		}
	}

	clusterContext, err := m.getClusterContext(clusterID)
	if err != nil {
		return nil, fmt.Errorf("getting cluster config: %w", err)
	}

	return clusterContext, nil
}

// clusterConnectionToken returns the token to dial clusterContext with. A
// shared dynamic context not bound to the trusted cluster never receives
// requestToken. It returns errUserAuthRequired when the context needs a user
// token and none is available, and the service account token when unsafe
// service account use applies.
func (m *Multiplexer) clusterConnectionToken(
	clusterContext *kubeconfig.Context,
	requestToken *string,
	impersonation *kubeconfig.Impersonation,
) (*string, error) {
	if clusterContext.SharedDynamicCluster && !clusterContext.ForwardRequestCredentials {
		requestToken = nil
	}

	switch {
	case impersonation != nil:
		// Impersonation authenticates Headlamp's own service account, never the caller's token.
		if !clusterContext.UsesInClusterServiceAccountToken() {
			return nil, errors.New("impersonation requires the in-cluster service account token")
		}
	case clusterContext.RequiresUserAuthentication() &&
		(requestToken == nil || strings.TrimSpace(*requestToken) == ""):
		return nil, errUserAuthRequired
	case !m.unsafeUseServiceAccountToken || !clusterContext.UsesInClusterServiceAccountToken():
		return requestToken, nil
	}

	token, err := m.readServiceAccountToken(clusterContext.AuthInfo.TokenFile)
	if err != nil {
		return nil, err
	}

	return &token, nil
}

// createConnection creates a new Connection instance.
func (m *Multiplexer) createConnection(
	clusterID,
	userID,
	path,
	query string,
	clientConn *WSConnLock,
	token *string,
) *Connection {
	return &Connection{
		ClusterID: clusterID,
		UserID:    userID,
		OwnerID:   userID,
		Path:      path,
		Query:     query,
		Client:    clientConn,
		Done:      make(chan struct{}),
		Status: ConnectionStatus{
			State:   StateConnecting,
			LastMsg: time.Now(),
		},
		Token:        token,
		RequestToken: token,
	}
}

// dialWebSocket establishes a WebSocket connection.
func (m *Multiplexer) dialWebSocket(
	wsURL string,
	tlsConfig *tls.Config,
	host string,
	token *string,
	impersonation *kubeconfig.Impersonation,
) (*websocket.Conn, error) {
	return m.dialWebSocketContext(context.Background(), wsURL, tlsConfig, host, token, impersonation)
}

// cancellableWebSocketDialerWithDial returns a WebSocket dialer whose
// connections are closed when ctx is cancelled during the handshake, and a
// function that stops watching ctx. dial opens the underlying connection; nil
// uses a plain net.Dialer.
func cancellableWebSocketDialerWithDial(
	ctx context.Context,
	tlsConfig *tls.Config,
	dial func(context.Context, string, string) (net.Conn, error),
) (websocket.Dialer, func()) {
	dialer := websocket.Dialer{
		TLSClientConfig:  tlsConfig,
		HandshakeTimeout: HandshakeTimeout,
	}

	var stopCancel func() bool

	dialTarget := dial

	dialer.NetDialContext = func(dialCtx context.Context, network, address string) (net.Conn, error) {
		target := dialTarget
		if target == nil {
			var netDialer net.Dialer

			target = netDialer.DialContext
		}

		conn, err := target(dialCtx, network, address)
		if err == nil {
			// DialContext alone does not interrupt a pending HTTP upgrade read.
			stopCancel = context.AfterFunc(ctx, func() { _ = conn.Close() })
		}

		return conn, err
	}

	return dialer, func() {
		if stopCancel != nil {
			stopCancel()
		}
	}
}

// dialWebSocketContext dials wsURL with the default network dialer. See
// dialWebSocketContextWithDial.
func (m *Multiplexer) dialWebSocketContext(
	ctx context.Context, wsURL string, tlsConfig *tls.Config, host string, token *string,
	impersonation *kubeconfig.Impersonation,
) (*websocket.Conn, error) {
	return m.dialWebSocketContextWithDial(ctx, wsURL, tlsConfig, host, token, impersonation, nil)
}

// dialWebSocketContextWithDial opens a WebSocket to wsURL with tlsConfig,
// sending host as the Origin and token, when non-nil, as a bearer credential,
// and impersonation, when non-nil, as Impersonate-User/Impersonate-Group headers.
// dial opens the underlying connection, for example through the destination
// policy; nil uses a plain net.Dialer. The handshake is abandoned when ctx is
// cancelled.
func (m *Multiplexer) dialWebSocketContextWithDial(
	ctx context.Context,
	wsURL string,
	tlsConfig *tls.Config,
	host string,
	token *string,
	impersonation *kubeconfig.Impersonation,
	dial func(context.Context, string, string) (net.Conn, error),
) (*websocket.Conn, error) {
	dialer, stopCancel := cancellableWebSocketDialerWithDial(ctx, tlsConfig, dial)
	defer stopCancel()

	headers := http.Header{
		"Origin": {host},
	}

	if token != nil {
		headers.Set("Authorization", "Bearer "+*token)
	}

	if impersonation != nil {
		headers.Set("Impersonate-User", impersonation.Username)

		for _, group := range impersonation.Groups {
			headers.Add("Impersonate-Group", group)
		}
	}

	conn, resp, err := dialer.DialContext(
		ctx,
		wsURL,
		headers,
	)
	if err == nil {
		return conn, nil
	}

	if ctx.Err() != nil {
		if resp != nil {
			_ = resp.Body.Close()
		}

		return nil, fmt.Errorf("subscription changed while connecting: %w", errSubscriptionInactive)
	}

	logger.Log(logger.LevelError, nil, err, "dialing WebSocket")

	return nil, webSocketDialError(resp, err)
}

// webSocketDialError classifies a failed WebSocket handshake's response, if any, into the error
// dialWebSocketContext returns. resp is nil for a connection that failed before a response was
// ever received (for example a network error), in which case dialErr alone is reported.
func webSocketDialError(resp *http.Response, dialErr error) error {
	if resp == nil {
		return fmt.Errorf("dialing WebSocket: %w", dialErr)
	}

	// Log only serializable fields from the response to avoid JSON marshaling errors.
	logger.Log(
		logger.LevelError,
		map[string]string{
			"status":     resp.Status,
			"statusCode": fmt.Sprintf("%d", resp.StatusCode),
		},
		nil,
		"WebSocket response",
	)

	defer func() { _ = resp.Body.Close() }()

	switch resp.StatusCode {
	case http.StatusGone:
		return fmt.Errorf("dialing WebSocket: %w: %w", errWatchExpired, dialErr)
	case http.StatusUnauthorized, http.StatusForbidden:
		return fmt.Errorf(
			"dialing WebSocket: HTTP %d %s: %w",
			resp.StatusCode,
			http.StatusText(resp.StatusCode),
			dialErr,
		)
	default:
		return fmt.Errorf("dialing WebSocket: %w", dialErr)
	}
}

// calculateBackoffInterval returns the delay before the next reconnect attempt: the base
// interval, doubled for each consecutive failure and capped at maxInterval.
func calculateBackoffInterval(consecutiveFailures int, baseInterval, maxInterval time.Duration) time.Duration {
	return min(baseInterval<<min(consecutiveFailures, 20), maxInterval)
}

// monitorConnection monitors the health of a connection and attempts to reconnect if necessary.
func (m *Multiplexer) monitorConnection(conn *Connection) {
	ticker := time.NewTicker(m.heartbeatInterval)
	defer ticker.Stop()

	m.monitorConnectionTicks(conn, ticker.C, ticker)
}

func (m *Multiplexer) monitorConnectionWithHeartbeat(conn *Connection, heartbeat <-chan time.Time) {
	m.monitorConnectionTicks(conn, heartbeat, nil)
}

func (m *Multiplexer) monitorConnectionTicks(conn *Connection, heartbeat <-chan time.Time, ticker *time.Ticker) {
	consecutiveFailures := 0

	for {
		select {
		case <-conn.Done:
			conn.updateStatus(StateClosed, nil)

			return
		case <-heartbeat:
			if conn.IsClosed() {
				return
			}
			// A reconnected connection runs its own monitor.
			if newConn, stop := m.handleHeartbeatTick(conn, &consecutiveFailures, ticker); stop || newConn != nil {
				return
			}
		}
	}
}

// resumeWatchQuery returns the query a reconnecting watch dials with, so it resumes from the
// last resource version forwarded to the client. Explicitly empty cursors advance after
// the first event; watches that omit resourceVersion retain their original semantics.
func resumeWatchQuery(query, resourceVersion string) string {
	if resourceVersion == "" {
		return query
	}

	values, err := url.ParseQuery(query)
	if err != nil || values.Get("watch") == "" || !values.Has("resourceVersion") {
		return query
	}

	values.Set("resourceVersion", resourceVersion)

	return values.Encode()
}

func isWatchQuery(query string) bool {
	values, err := url.ParseQuery(query)
	if err != nil {
		return false
	}

	watch, err := strconv.ParseBool(values.Get("watch"))

	return err == nil && watch
}

// handleHeartbeatTick processes a single heartbeat tick and reconnects if disconnected.
// Returns the newly reconnected Connection (if any) and a boolean indicating if the monitorConnection loop should stop.
func (m *Multiplexer) handleHeartbeatTick(
	conn *Connection,
	consecutiveFailures *int,
	ticker *time.Ticker,
) (*Connection, bool) {
	conn.mu.RLock()
	closed := conn.closed || conn.Status.State == StateClosed
	isConnected := !closed && conn.Status.State == StateConnected && conn.WSConn != nil
	reconnecting := conn.reconnecting
	conn.mu.RUnlock()

	if closed {
		return nil, true
	}

	if reconnecting {
		return nil, false
	}

	// A healthy upstream watch (pings succeeding, no client message to re-verify against) has
	// nothing else that ever stops it once its impersonated identity's verified token expires:
	// handleClusterMessages only forwards upstream events and never checks expiry. Treating this
	// the same as an expired watch -- telling the client to relist via endExpiredWatch, instead
	// of just closing the connection -- is what lets its next subscription re-verify credentials
	// and establish a fresh connection, rather than leaving the stale one registered with nothing
	// to prompt the frontend to replace it.
	if conn.impersonationExpired() {
		m.endExpiredWatch(conn)

		return nil, true
	}

	if isConnected {
		err := conn.WSConn.WriteControl(websocket.PingMessage, nil, time.Now().Add(m.heartbeatInterval))
		if err == nil {
			return nil, false
		}

		if errors.Is(err, websocket.ErrCloseSent) {
			// The close handler has replied, but the reader still classifies the
			// close. Its result decides watch resumption versus finite completion.
			return nil, false
		}
	}

	if !isWatchQuery(conn.Query) {
		// Redialing an exec/log transport can repeat the operation before any
		// payload is sent. Only an explicit REQUEST may reopen finite streams.
		m.finishClusterReader(conn)
		return nil, true
	}

	return m.reconnectAfterHeartbeatFailure(conn, consecutiveFailures, ticker)
}

// reconnectAfterHeartbeatFailure is handleHeartbeatTick's fallback once a ping fails or the
// connection is not live: it attempts the reconnect and classifies the result into the same
// (newly reconnected Connection, should monitorConnection stop) contract handleHeartbeatTick
// itself returns.
func (m *Multiplexer) reconnectAfterHeartbeatFailure(
	conn *Connection, consecutiveFailures *int, ticker *time.Ticker,
) (*Connection, bool) {
	newConn, err := m.reconnect(conn, conn.Query, errors.New("upstream heartbeat or watch failed"))
	if errors.Is(err, errWatchExpired) {
		m.endExpiredWatch(conn)

		return nil, true
	}

	if errors.Is(err, errReconnectInProgress) {
		return nil, false
	}

	if errors.Is(err, errSubscriptionInactive) ||
		(err != nil && conn.IsClosed()) {
		// The connection was closed or replaced while reconnecting.
		return nil, true
	}

	if err != nil {
		m.backoffReconnect(conn, consecutiveFailures, ticker, err)

		return nil, false
	}

	return newConn, false
}

func (m *Multiplexer) backoffReconnect(conn *Connection, failures *int, ticker *time.Ticker, err error) {
	*failures++

	delay := calculateBackoffInterval(*failures, m.heartbeatInterval, MaxReconnectBackoff)
	if ticker != nil {
		ticker.Reset(delay)
	}

	logger.Log(logger.LevelError, map[string]string{
		logFieldClusterID: conn.ClusterID,
		"failures":        fmt.Sprintf("%d", *failures),
		"nextRetryIn":     delay.String(),
	}, err, "reconnecting to cluster")
}

// impersonationExpired reports whether c's impersonated identity has expired. It is read under
// c.mu since the message-processing goroutine concurrently writes it (checkConnectionIdentity,
// refreshConnectionToken), the same reasoning reconnect's own doc comment gives for its
// Token/impersonation snapshot above. A connection that does not impersonate (nil) never expires
// here: its caller-presented token, not this field, governs its own lifetime.
func (c *Connection) impersonationExpired() bool {
	c.mu.RLock()
	imp := c.impersonation
	c.mu.RUnlock()

	return imp != nil && imp.Expired()
}

// reconnect replaces the upstream transport for a subscription. A heartbeat can
// reserve a replacement only while the reader is still active.
func (m *Multiplexer) reconnect(conn *Connection, query string, heartbeatErr error) (*Connection, error) {
	return m.reconnectContext(context.Background(), conn, query, heartbeatErr)
}

// reconnectContext replaces conn's upstream connection, resuming a watch from
// its last resource version with the same owner and token. query must equal
// conn's query for a watch reopen. heartbeatErr, when non-nil, is the failure
// that triggered the reconnect and is reported as the old connection's status.
// It returns the new connection.
func (m *Multiplexer) reconnectContext(
	ctx context.Context, conn *Connection, query string, heartbeatErr error,
) (*Connection, error) {
	watch := isWatchQuery(conn.Query)
	if heartbeatErr == nil && watch && query != conn.Query {
		return nil, fmt.Errorf("a watch reopen must preserve its subscription query")
	}

	ctx, key, err := m.reserveReconnect(ctx, conn, heartbeatErr)
	if err != nil {
		return nil, err
	}

	defer m.releaseReconnect(conn)

	// Take over the stream before reading the cursor: a message the old reader has already
	// read but not forwarded is dropped here and replayed by the new watch.
	conn.forwardMu.Lock()
	conn.superseded = true
	resourceVersion := conn.resourceVersion
	conn.forwardMu.Unlock()

	if heartbeatErr != nil {
		conn.updateStatus(StateError, fmt.Errorf("heartbeat failed: %w", heartbeatErr))
	}

	dialQuery := query
	if watch {
		dialQuery = resumeWatchQuery(query, resourceVersion)
	}

	// Snapshot under conn.mu rather than reading conn.Token/conn.impersonation directly: the
	// message-processing goroutine writes both (refreshConnectionToken, checkConnectionIdentity)
	// under the same lock, concurrently with this heartbeat goroutine, so an unsynchronized read
	// here is a data race and could also observe a stale impersonation expiry.
	conn.mu.RLock()
	token := conn.RequestToken
	impersonation := conn.impersonation
	conn.mu.RUnlock()

	newConn, err := m.establishClusterConnectionContext(
		ctx, key, conn.OwnerID, query, dialQuery, conn.watchContextKey, token, impersonation,
	)
	if err != nil {
		return nil, m.handleReconnectDialError(ctx, key, conn, err)
	}

	if watch {
		newConn.resourceVersion = resourceVersion
	}

	if err := m.startConnectionContext(ctx, key, newConn, conn); err != nil {
		conn.detachAndClose()

		return nil, err
	}

	return newConn, nil
}

// handleReconnectDialError classifies a failed establishClusterConnectionContext dial during
// reconnect: an expired impersonated identity closes the subscription outright, since retrying
// later never helps once expiry is monotonic, unlike an ordinary dial failure that could feed
// the caller's generic backoff-and-retry path. One superseded or cancelled while dialing is
// detached and reported as inactive instead of surfacing the dial's own error.
func (m *Multiplexer) handleReconnectDialError(
	ctx context.Context, key connectionKey, conn *Connection, err error,
) error {
	if errors.Is(err, errImpersonationExpired) {
		m.closeConnection(key)

		return err
	}

	m.mutex.RLock()
	active := m.connections[key] == conn
	m.mutex.RUnlock()

	if ctx.Err() != nil || !active {
		conn.detachAndClose()

		return fmt.Errorf("subscription changed while connecting: %w", errSubscriptionInactive)
	}

	return err
}

// reserveReconnect atomically excludes payload writes and claims an owned
// subscription, without waiting for any client writer under the global lock.
func (m *Multiplexer) reserveReconnect(
	ctx context.Context, conn *Connection, heartbeatErr error,
) (context.Context, connectionKey, error) {
	conn.upstreamMu.Lock()
	m.mutex.Lock()
	conn.mu.Lock()
	clientConn := conn.Client
	key := m.createConnectionKey(conn.ClusterID, conn.Path, conn.UserID, clientConn, conn.Query)

	var claimErr error

	switch {
	case ctx.Err() != nil || clientConn == nil || m.connections[key] != conn || (heartbeatErr != nil && conn.closed):
		claimErr = errSubscriptionInactive
	case conn.reconnecting:
		claimErr = errReconnectInProgress
	default:
		m.forgetCompletedConnectionLocked(key)

		conn.reconnecting = true
		if isWatchQuery(conn.Query) {
			// Once superseded, the existing reader cannot resume even if its socket is alive.
			conn.Status.State = StateError
		}

		ctx, conn.dialCancel = context.WithCancel(ctx)
	}

	conn.mu.Unlock()
	m.mutex.Unlock()
	conn.upstreamMu.Unlock()

	if claimErr != nil {
		return nil, key, claimErr
	}

	return ctx, key, nil
}

func (m *Multiplexer) releaseReconnect(conn *Connection) {
	conn.releaseReconnect()
	m.retainCompletedConnection(conn)
}

func (conn *Connection) releaseReconnect() {
	conn.mu.Lock()
	conn.dialCancel()
	conn.dialCancel = nil
	conn.reconnecting = false
	conn.mu.Unlock()
}

// HandleClientWebSocket handles incoming WebSocket connections from clients.
func (m *Multiplexer) HandleClientWebSocket(w http.ResponseWriter, r *http.Request) {
	clientConn, err := m.upgradeClient(w, r)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "upgrading connection")
		return
	}

	lockClientConn := NewWSConnLock(clientConn)
	m.registerHandshakeOwnerFromRequest(lockClientConn, r)
	work := m.newClientWork(r, lockClientConn)

	defer func() {
		work.cancel()

		_ = lockClientConn.Close()
		m.closeClientConnections(lockClientConn)
		<-work.done
	}()

	for {
		msg, isFatal, err := m.readClientMessage(clientConn)
		if err != nil {
			if isFatal {
				logUnexpectedClientReadClose(err)

				break
			}
			// For non-fatal errors (like parsing), log and continue because
			// there is no routable client message context available.
			logger.Log(logger.LevelError, nil, err, "failed to read client message")

			continue
		}

		var validationErr error

		if msg.ClusterID == "" || msg.Path == "" || (!msg.ServerContext && msg.UserID == "") || msg.Type == "" {
			validationErr = fmt.Errorf(
				"missing required routing fields: clusterId='%s', path='%s', userId='%s', type='%s'",
				msg.ClusterID, msg.Path, msg.UserID, msg.Type,
			)
			logger.Log(logger.LevelError, nil, validationErr, "invalid client message")

			if msg.Type != multiplexerRequestType || msg.RequestID == "" {
				continue
			}
		}

		key := m.createConnectionKey(msg.ClusterID, msg.Path, msg.UserID, lockClientConn, msg.Query)
		if msg.Type == "CLOSE" {
			work.closeSubscription(key)

			continue
		}

		if !work.enqueue(&clientRequest{key: key, msg: msg, err: validationErr}) {
			// A bounded queue prevents a slow dial/write from accumulating work.
			closeOverloadedMultiplexerClient(clientConn)

			return
		}
	}
}

// registerHandshakeOwnerFromRequest records a valid owner session before the
// WebSocket receives its first subscription.
func (m *Multiplexer) registerHandshakeOwnerFromRequest(client *WSConnLock, r *http.Request) {
	if session, ok := r.Context().Value(
		multiplexerOwnerSessionKey{},
	).(multiplexerOwnerSession); ok && session.valid {
		ownerID, expires, valid := dynamicOwnerSessionAt(r, time.Now())
		if !valid || ownerID != session.ownerID ||
			dynamicOwnerGeneration(r) != session.generation ||
			!expires.Equal(session.expires) {
			m.fenceClientHandshake(client)

			return
		}
	}

	ownerID, expires, ok := dynamicOwnerSessionAt(r, time.Now())
	if ok {
		m.registerHandshakeOwnerForGeneration(
			client, ownerID, dynamicOwnerGeneration(r), expires)

		return
	}

	// An absent or process-stale session at resolver creation still permits
	// trusted server subscriptions. Stateless capabilities remain unusable
	// because the resolver captured no validated owner.
}

// registerHandshakeOwnerForGeneration atomically coordinates the active
// generation check with login invalidation. Once m.mutex is held, a transition
// either revoked the generation before this check or waits to invalidate the
// newly registered socket.
func (m *Multiplexer) registerHandshakeOwnerForGeneration(
	client *WSConnLock, ownerID, generation string, expires time.Time,
) bool {
	m.mutex.Lock()
	if !expires.After(time.Now()) || !dynamicOwnerGenerationActive(generation) {
		m.invalidatedClients[client] = struct{}{}
		delete(m.handshakeOwners, client)
		delete(m.handshakeExpiryTimers, client)
		m.mutex.Unlock()

		if client != nil && client.conn != nil {
			_ = client.Close()
		}

		return false
	}

	m.registerHandshakeOwnerLocked(client, ownerID, expires)
	m.mutex.Unlock()

	return true
}

// fenceClientHandshake prevents a socket whose captured identity became stale
// during upgrade from registering any subscription.
func (m *Multiplexer) fenceClientHandshake(client *WSConnLock) {
	m.mutex.Lock()
	m.invalidatedClients[client] = struct{}{}
	delete(m.handshakeOwners, client)
	delete(m.handshakeExpiryTimers, client)
	m.mutex.Unlock()

	if client != nil && client.conn != nil {
		_ = client.Close()
	}
}

func (m *Multiplexer) upgradeClient(w http.ResponseWriter, r *http.Request) (*websocket.Conn, error) {
	upgrader := m.upgrader

	for _, protocol := range websocket.Subprotocols(r) {
		if protocol == MultiplexerWatchProtocol {
			// This websocket version selects in client order, despite its
			// documented server preference. Restrict a per-request copy.
			upgrader.Subprotocols = []string{MultiplexerWatchProtocol}
			break
		}
	}

	return upgrader.Upgrade(w, r, nil)
}

func closeOverloadedMultiplexerClient(client *websocket.Conn) {
	_ = client.WriteControl(websocket.CloseMessage,
		websocket.FormatCloseMessage(websocket.CloseTryAgainLater, "multiplexer request queue full"),
		time.Now().Add(time.Second))
}

const (
	clientRequestQueueSize = 32
	multiplexerRequestType = "REQUEST"
)

type clientRequest struct {
	key    connectionKey
	msg    Message
	status *Connection
	ctx    context.Context
	cancel context.CancelFunc
	err    error
}

// One bounded worker per client keeps reads (especially CLOSE/disconnect)
// responsive without automatically replaying requests queued during a dial.
type clientWork struct {
	m             *Multiplexer
	ctx           context.Context
	cancel        context.CancelFunc
	queue         chan *clientRequest
	notifications chan *clientRequest
	done          chan struct{}
	mu            sync.Mutex
	pending       map[*clientRequest]struct{}
}

func (m *Multiplexer) newClientWork(r *http.Request, client *WSConnLock) *clientWork {
	ctx, cancel := context.WithCancel(r.Context())
	work := &clientWork{
		m:   m,
		ctx: ctx, cancel: cancel,
		queue:         make(chan *clientRequest, clientRequestQueueSize),
		notifications: make(chan *clientRequest, clientRequestQueueSize),
		done:          make(chan struct{}),
		pending:       make(map[*clientRequest]struct{}),
	}

	go func() {
		defer close(work.done)

		for {
			select {
			case <-ctx.Done():
				return
			case notification := <-work.notifications:
				m.mutex.RLock()
				reopened := m.connections[notification.key] != nil
				m.mutex.RUnlock()

				if !reopened {
					_ = notification.status.writeStatusContext(ctx)
				}
			case request := <-work.queue:
				if request.ctx.Err() == nil {
					switch {
					case request.err != nil:
						m.handleConnectionErrorContext(request.ctx, client, request.msg, request.err)
					default:
						m.processClientMessage(r.WithContext(request.ctx), client, request.msg)
					}
				}

				if request.msg.Type == multiplexerRequestType && request.msg.RequestID != "" && ctx.Err() == nil {
					_ = client.WriteJSON(Message{
						ClusterID: request.msg.ClusterID, Path: request.msg.Path, Query: request.msg.Query,
						UserID: request.msg.UserID, RequestID: request.msg.RequestID, Type: "ACK",
					})
				}

				work.mu.Lock()
				delete(work.pending, request)
				request.cancel()
				work.mu.Unlock()
			}
		}
	}()

	return work
}

func (work *clientWork) enqueue(request *clientRequest) bool {
	if request.status != nil {
		select {
		case work.notifications <- request:
			return true
		default:
			return false
		}
	}

	work.mu.Lock()
	defer work.mu.Unlock()

	request.ctx, request.cancel = context.WithCancel(work.ctx)
	if request.err == nil && request.msg.Type == multiplexerRequestType {
		needsDial, reconnecting := work.connectionState(request.key)
		if reconnecting {
			request.err = errReconnectInProgress
		} else if needsDial {
			for pending := range work.pending {
				if pending.key == request.key && pending.msg.Type == multiplexerRequestType &&
					pending.err == nil && pending.ctx.Err() == nil {
					request.err = errReconnectInProgress
					break
				}
			}
		}
	}

	select {
	case work.queue <- request:
		work.pending[request] = struct{}{}

		return true
	default:
		request.cancel()

		return false
	}
}

func (work *clientWork) connectionState(key connectionKey) (needsDial, reconnecting bool) {
	work.m.mutex.RLock()
	conn := work.m.connections[key]
	work.m.mutex.RUnlock()

	if conn == nil {
		return true, false
	}

	conn.mu.RLock()
	defer conn.mu.RUnlock()

	return conn.closed || conn.reconnecting || conn.Status.State != StateConnected, conn.reconnecting
}

func (work *clientWork) cancelKey(key connectionKey) {
	work.mu.Lock()
	defer work.mu.Unlock()

	for pending := range work.pending {
		if pending.key == key {
			pending.cancel()
		}
	}
}

func (work *clientWork) closeSubscription(key connectionKey) {
	work.cancelKey(key)
	conn := work.m.removeConnection(key, nil)

	// Invalidate and close immediately; only the notification waits for work.
	if conn != nil && conn.closeTransport() {
		// Notifications are best effort; lifecycle cancellation must never
		// disconnect other subscriptions because the worker queue is full.
		_ = work.enqueue(&clientRequest{key: key, status: conn})
	}
}

// processClientMessage processes a single client message that has been verified to be routable.
func (m *Multiplexer) processClientMessage(
	r *http.Request,
	lockClientConn *WSConnLock,
	msg Message,
) {
	if msg.Type == "CLOSE" {
		m.handleCloseMessage(lockClientConn, msg)

		return
	}

	if msg.Type != multiplexerRequestType {
		m.sendClientErrorContext(
			r.Context(),
			lockClientConn,
			msg.ClusterID,
			msg.Path,
			msg.Query,
			msg.UserID,
			fmt.Errorf("unsupported message type: %s", msg.Type),
		)

		return
	}

	tokenPtr, impersonation, ok := m.resolveMessageIdentity(r, lockClientConn, msg)
	if !ok {
		return
	}

	conn, err := m.connectionForClientRequest(r, msg, lockClientConn, tokenPtr, impersonation)
	if err != nil {
		if r.Context().Err() == nil && !errors.Is(err, errSubscriptionInactive) {
			m.handleConnectionErrorContext(r.Context(), lockClientConn, msg, err)
		}

		return
	}

	if err := m.writeMessageToClusterContext(r.Context(), conn, []byte(msg.Data)); err != nil {
		if r.Context().Err() == nil {
			m.handleConnectionErrorContext(r.Context(), lockClientConn, msg, err)
		}
	}
}

// handleCloseMessage closes the connection msg names, telling the client only when it was not
// already gone (removeConnection returning nil).
func (m *Multiplexer) handleCloseMessage(lockClientConn *WSConnLock, msg Message) {
	connKey := m.createConnectionKey(msg.ClusterID, msg.Path, msg.UserID, lockClientConn, msg.Query)
	if conn := m.removeConnection(connKey, nil); conn != nil {
		conn.safeClose()

		return
	}

	statusData := []byte(`{"state":"closed","error":""}`)
	_ = lockClientConn.WriteJSON(Message{
		ClusterID: msg.ClusterID,
		Path:      msg.Path,
		Query:     msg.Query,
		UserID:    msg.UserID,
		Data:      string(statusData),
		Type:      "STATUS",
	})
}

// resolveMessageIdentity resolves the token and impersonated identity to connect msg's cluster
// under. On failure it reports the error to the client itself (and, for an impersonation
// failure, closes the socket -- see below) and returns ok=false, so the caller only needs to
// return.
func (m *Multiplexer) resolveMessageIdentity(
	r *http.Request, lockClientConn *WSConnLock, msg Message,
) (tokenPtr *string, impersonation *kubeconfig.Impersonation, ok bool) {
	token := auth.BearerTokenValue(r.Header.Get("Authorization"))
	if token == "" {
		var err error

		token, err = auth.GetTokenFromCookie(r, msg.ClusterID)
		if err != nil {
			logger.Log(logger.LevelError, map[string]string{logFieldClusterID: msg.ClusterID}, err, "getting token from cookie")
			m.sendClientErrorContext(r.Context(), lockClientConn, msg.ClusterID, msg.Path, msg.Query, msg.UserID, err)

			return nil, nil, false
		}
	}

	if token != "" {
		tokenPtr = &token
	}

	impersonation, err := m.impersonationForMessage(r, msg)
	if err != nil {
		m.sendClientErrorContext(r.Context(), lockClientConn, msg.ClusterID, msg.Path, msg.Query, msg.UserID, err)

		// r is the original /wsMultiplexer upgrade request: its cookie is fixed for the
		// connection's lifetime and can never pick up a token the browser has since
		// refreshed. Left open, every later message on this socket would keep failing the
		// same way, for every cluster, forever. Closing it is what lets the frontend's
		// existing reconnect logic open a fresh handshake, carrying the browser's current
		// cookie.
		logger.Log(logger.LevelInfo, map[string]string{logFieldClusterID: msg.ClusterID}, err,
			"closing multiplexer connection: identity could not be re-verified")

		_ = lockClientConn.Close()

		return nil, nil, false
	}

	return tokenPtr, impersonation, true
}

// connectionForClientRequest returns the subscription connection for msg on
// clientConn after resolving which stateless connection the caller on r may
// use. token is the caller's credential, if any.
func (m *Multiplexer) connectionForClientRequest(
	r *http.Request, msg Message, clientConn *WSConnLock, token *string, impersonation *kubeconfig.Impersonation,
) (*Connection, error) {
	ownerID, err := m.webSocketOwnerID(r, msg.ClusterID, msg.UserID)
	if err != nil {
		return nil, err
	}

	return m.getOrCreateConnectionContextWithOwner(
		r.Context(), msg, ownerID, clientConn, token, impersonation)
}

// closeClientConnections closes all connections associated with a specific client.
func (m *Multiplexer) closeClientConnections(clientConn *WSConnLock) {
	var connsToClose []*Connection

	m.mutex.Lock()
	for key, conn := range m.connections {
		if key.client == clientConn {
			connsToClose = append(connsToClose, conn)

			delete(m.connections, key)
		}
	}

	delete(m.completed, clientConn)
	delete(m.invalidatedClients, clientConn)
	delete(m.handshakeOwners, clientConn)

	if timer := m.handshakeExpiryTimers[clientConn]; timer != nil {
		timer.Stop()
		delete(m.handshakeExpiryTimers, clientConn)
	}
	m.mutex.Unlock()

	for _, conn := range connsToClose {
		conn.mu.Lock()
		if conn.dialCancel != nil {
			conn.dialCancel()
		}

		if conn.Client == clientConn {
			conn.Client = nil
			conn.Status.State = StateClosed
			conn.Status.LastMsg = time.Now()
			conn.Status.Error = ""
		}
		conn.mu.Unlock()

		conn.safeClose()
	}
}

// registerHandshakeOwner associates client with one server-validated owner and
// closes the client when that session expires.
func (m *Multiplexer) registerHandshakeOwner(
	client *WSConnLock, ownerID string, expires time.Time,
) {
	m.mutex.Lock()
	m.registerHandshakeOwnerLocked(client, ownerID, expires)
	m.mutex.Unlock()
}

func (m *Multiplexer) registerHandshakeOwnerLocked(
	client *WSConnLock, ownerID string, expires time.Time,
) {
	if timer := m.handshakeExpiryTimers[client]; timer != nil {
		timer.Stop()
	}

	m.handshakeOwners[client] = ownerID
	m.handshakeExpiryTimers[client] = time.AfterFunc(time.Until(expires), func() {
		m.invalidateExpiredHandshake(client, ownerID)
	})
}

// invalidateExpiredHandshake closes only the one socket authorized by an
// expired session. A newer session for the same owner cannot be swept by an
// older socket's timer.
func (m *Multiplexer) invalidateExpiredHandshake(client *WSConnLock, ownerID string) {
	var connections []*Connection

	m.mutex.Lock()
	if m.handshakeOwners[client] != ownerID {
		m.mutex.Unlock()

		return
	}

	delete(m.handshakeOwners, client)
	delete(m.handshakeExpiryTimers, client)
	m.invalidatedClients[client] = struct{}{}

	for key, conn := range m.connections {
		if key.client == client {
			delete(m.connections, key)
			m.forgetCompletedConnectionLocked(key)

			connections = append(connections, conn)
		}
	}

	delete(m.completed, client)
	m.mutex.Unlock()

	for _, conn := range connections {
		conn.detachAndClose()
	}

	if client != nil && client.conn != nil {
		_ = client.Close()
	}
}

// InvalidateStatelessConnections closes and fences only client WebSockets
// authenticated for ownerID. A new owner session must perform a fresh
// handshake; cached handshake authorization cannot survive an account change.
func (m *Multiplexer) InvalidateStatelessConnections(ownerID string) {
	if ownerID == "" {
		return
	}

	var (
		connections []*Connection
		clients     = map[*WSConnLock]struct{}{}
	)

	m.mutex.Lock()
	m.invalidateHandshakeOwnersLocked(ownerID, clients)
	m.invalidateActiveConnectionsLocked(ownerID, clients, &connections)
	m.invalidateCompletedConnectionsLocked(ownerID, clients)
	m.mutex.Unlock()

	for _, conn := range connections {
		conn.safeClose()
	}

	for client := range clients {
		if client != nil && client.conn != nil {
			_ = client.Close()
		}
	}
}

// invalidateHandshakeOwnersLocked fences all sockets opened by ownerID.
func (m *Multiplexer) invalidateHandshakeOwnersLocked(
	ownerID string, clients map[*WSConnLock]struct{},
) {
	for client, handshakeOwner := range m.handshakeOwners {
		if handshakeOwner == ownerID {
			m.invalidatedClients[client] = struct{}{}
			clients[client] = struct{}{}
		}
	}
}

// invalidateActiveConnectionsLocked removes ownerID's active and in-flight state.
func (m *Multiplexer) invalidateActiveConnectionsLocked(
	ownerID string, clients map[*WSConnLock]struct{}, connections *[]*Connection,
) {
	for key, conn := range m.connections {
		_, ownerClient := m.invalidatedClients[key.client]

		connectionOwner := m.connectionOwnerID(conn)
		if !ownerClient && connectionOwner != ownerID {
			continue
		}

		delete(m.connections, key)
		m.forgetCompletedConnectionLocked(key)

		if key.client != nil {
			m.invalidatedClients[key.client] = struct{}{}
			clients[key.client] = struct{}{}
		}

		*connections = append(*connections, conn)

		conn.mu.Lock()

		conn.Client = nil
		if conn.dialCancel != nil {
			conn.dialCancel()
		}
		conn.mu.Unlock()
	}
}

// invalidateCompletedConnectionsLocked removes ownerID's completed subscriptions.
func (m *Multiplexer) invalidateCompletedConnectionsLocked(
	ownerID string, clients map[*WSConnLock]struct{},
) {
	for client, completed := range m.completed {
		for key, entry := range completed {
			_, ownerClient := m.invalidatedClients[client]
			if entry.conn != nil && (ownerClient || m.connectionOwnerID(entry.conn) == ownerID) {
				delete(completed, key)

				if client != nil {
					m.invalidatedClients[client] = struct{}{}
					clients[client] = struct{}{}
				}
			}
		}
	}
}

// connectionOwnerID resolves the validated account that owns a stateless
// connection capability. It returns "" for trusted or expired contexts.
func (m *Multiplexer) connectionOwnerID(conn *Connection) string {
	if conn == nil || !isStatelessConnectionCapability(conn.OwnerID) {
		return ""
	}

	stored, err := m.kubeConfigStore.GetContext(
		statelessContextKey(conn.ClusterID, conn.OwnerID))
	if err != nil || !stored.SharedDynamicCluster {
		return ""
	}

	return stored.OwnerID
}

func logUnexpectedClientReadClose(err error) {
	if websocket.IsUnexpectedCloseError(err, websocket.CloseNormalClosure, websocket.CloseGoingAway) {
		logger.Log(logger.LevelError, nil, err, "reading client message")
	}
}

// readClientMessage reads a message from the client WebSocket connection.
// It returns the message, a boolean indicating if the error is fatal for the connection, and the error.
func (m *Multiplexer) readClientMessage(clientConn *websocket.Conn) (Message, bool, error) {
	var msg Message

	_, rawMessage, err := clientConn.ReadMessage()
	if err != nil {
		return Message{}, true, err
	}

	err = json.Unmarshal(rawMessage, &msg)
	if err != nil {
		return Message{}, false, err
	}

	if msg.ServerContext {
		// Keep context lookup, connection keys, and reconnects on the registered route.
		msg.UserID = ""
	}

	return msg, false, nil
}

// getOrCreateConnection gets an existing connection or creates a new one if it doesn't exist.
// Reusing a socket requires the same credentials as its upstream handshake.
func (m *Multiplexer) getOrCreateConnection(
	msg Message, clientConn *WSConnLock, token *string, impersonation *kubeconfig.Impersonation,
) (*Connection, error) {
	return m.getOrCreateConnectionContextWithOwner(
		context.Background(), msg, msg.UserID, clientConn, token, impersonation)
}

// validateConnectionRequest checks the credential requirement -- an impersonated identity
// satisfies it the same as a token -- and ensures an existing watch still has its pinned
// context before reuse or reopen.
func (m *Multiplexer) validateConnectionRequest(
	msg Message, ownerID, watchContextKey string, token *string, impersonation *kubeconfig.Impersonation,
) error {
	hasToken := impersonation != nil || (token != nil && strings.TrimSpace(*token) != "")
	if hasToken && watchContextKey == "" {
		return nil
	}

	clusterContext, err := m.resolveSubscriptionContext(msg.ClusterID, ownerID, watchContextKey)
	if err != nil {
		if watchContextKey == "" {
			// The initial dial reports lookup failures through the subscription status.
			return nil
		}

		return err
	}

	if !hasToken && clusterContext.RequiresUserAuthentication() {
		return errUserAuthRequired
	}

	return nil
}

// getOrCreateConnectionContext is getOrCreateConnectionContextWithOwner with the
// client-supplied user ID as the owner and no impersonation: only tests exercising the
// non-impersonating, non-owner-resolved path use it, since every production caller goes
// through connectionForClientRequest/getOrCreateConnectionContextWithOwner instead.
func (m *Multiplexer) getOrCreateConnectionContext(
	ctx context.Context, msg Message, clientConn *WSConnLock, token *string,
) (*Connection, error) {
	return m.getOrCreateConnectionContextWithOwner(ctx, msg, msg.UserID, clientConn, token, nil)
}

// getOrCreateConnectionContextWithOwner returns the connection for msg on
// clientConn, reusing an existing or in-flight dial for the same key. ownerID
// selects the stateless context to dial and token is the caller's credential.
// It returns errSubscriptionInactive when ctx ends before the connection is
// registered.
func (m *Multiplexer) getOrCreateConnectionContextWithOwner(
	ctx context.Context, msg Message, ownerID string, clientConn *WSConnLock,
	token *string, impersonation *kubeconfig.Impersonation,
) (*Connection, error) {
	if msg.Reopen && !isWatchQuery(msg.Query) {
		return nil, fmt.Errorf("reopen is only supported for watches")
	}

	connKey := m.createConnectionKey(msg.ClusterID, msg.Path, msg.UserID, clientConn, msg.Query)
	validatedWatchKey := m.pinnedWatchContextKey(connKey)

	for {
		if err := m.validateConnectionRequest(msg, ownerID, validatedWatchKey, token, impersonation); err != nil {
			return nil, err
		}

		m.mutex.Lock()
		if err := m.connectionReservationErrorLocked(ctx, clientConn); err != nil {
			m.mutex.Unlock()

			return nil, err
		}

		conn := m.connections[connKey]
		if currentWatchKey := connectionWatchKey(conn); currentWatchKey != validatedWatchKey {
			validatedWatchKey = currentWatchKey
			m.mutex.Unlock()

			continue
		}

		if conn != nil {
			return m.reuseOrReconnectLocked(ctx, connKey, conn, msg, token, impersonation)
		}

		return m.reserveAndDialLocked(ctx, connKey, msg, ownerID, clientConn, token, impersonation)
	}
}

func (m *Multiplexer) pinnedWatchContextKey(connKey connectionKey) string {
	m.mutex.RLock()
	defer m.mutex.RUnlock()

	return connectionWatchKey(m.connections[connKey])
}

func connectionWatchKey(conn *Connection) string {
	if conn == nil {
		return ""
	}

	return conn.watchContextKey
}

// reuseOrReconnectLocked handles an existing connection while m.mutex is held,
// releasing m.mutex before waiting, reconnecting, or returning.
func (m *Multiplexer) reuseOrReconnectLocked(
	ctx context.Context, connKey connectionKey, conn *Connection, msg Message,
	token *string, impersonation *kubeconfig.Impersonation,
) (*Connection, error) {
	if call := m.inFlight[connKey]; call != nil {
		if err := m.refreshConnectionToken(conn, token); err != nil {
			m.mutex.Unlock()

			return nil, err
		}

		call.waiters++
		m.mutex.Unlock()

		waited, err := call.wait(ctx)
		if err != nil {
			return nil, err
		}

		if err := checkConnectionIdentity(waited, impersonation); err != nil {
			// The dial this call waited on may have been established for a different
			// identity, since connKey does not encode it. Reusing it here would be the same
			// cross-identity leak the exists-from-the-start branch below guards against, so
			// apply the identical teardown. removeConnection only removes the entry if it is
			// still exactly waited: a concurrent caller may have already superseded it with a
			// connection of its own by the time this runs, which must not be torn down for a
			// leak that was this call's own waited, not it.
			m.removeConnection(connKey, waited)

			waited.safeClose()

			return nil, err
		}

		return waited, nil
	}

	m.mutex.Unlock()

	return m.reuseExistingConnectionContext(ctx, connKey, conn, msg, token, impersonation)
}

// reserveAndDialLocked reserves a new initial dial while m.mutex is held,
// releases m.mutex, and dials the upstream connection.
func (m *Multiplexer) reserveAndDialLocked(
	ctx context.Context, connKey connectionKey, msg Message, ownerID string,
	clientConn *WSConnLock, token *string, impersonation *kubeconfig.Impersonation,
) (*Connection, error) {
	// Reserve initial dials so CLOSE can invalidate a subscription before its handshake finishes.
	previous := m.createConnection(
		msg.ClusterID, msg.UserID, msg.Path, msg.Query, clientConn, token)
	previous.OwnerID = ownerID
	ctx, previous.dialCancel = context.WithCancel(ctx)
	previous.reconnecting = true
	m.connections[connKey] = previous
	call := &inFlightDial{done: make(chan struct{}), err: errDialIncomplete}
	m.inFlight[connKey] = call
	m.mutex.Unlock()

	return m.dialInitialConnection(ctx, connKey, previous, call, impersonation)
}

// connectionReservationErrorLocked rejects reservation work whose caller
// stopped or whose WebSocket identity changed while m.mutex is held.
func (m *Multiplexer) connectionReservationErrorLocked(
	ctx context.Context, clientConn *WSConnLock,
) error {
	if ctx.Err() != nil {
		return errSubscriptionInactive
	}

	if _, invalidated := m.invalidatedClients[clientConn]; invalidated {
		return errMultiplexerIdentityChanged
	}

	return nil
}

// reuseExistingConnectionContext is getOrCreateConnectionContext's path for a connKey that
// already maps to conn (with no dial for it in flight): verify conn is still authorized for
// token/impersonation before handing it back, reopening it first if it is closed or msg asks to.
func (m *Multiplexer) reuseExistingConnectionContext(
	ctx context.Context, connKey connectionKey, conn *Connection, msg Message,
	token *string, impersonation *kubeconfig.Impersonation,
) (*Connection, error) {
	if err := m.refreshConnectionToken(conn, token); err != nil {
		return nil, err
	}

	if err := checkConnectionIdentity(conn, impersonation); err != nil {
		// The existing connection's upstream watch must not be left running under the old
		// identity: left alone, handleClusterMessages keeps reading from it and forwarding its
		// events to the client indefinitely, continuing to expose data under privileges this new
		// message's identity no longer has, even though this one message is rejected. Closing
		// conn.WSConn (via removeConnection, idempotent regardless of what else concurrently
		// removes the same entry) breaks its blocked ReadMessage(), which ends that loop, and
		// removes the stale mapping so the next message establishes a fresh connection under the
		// new identity instead of finding this one still there. removeConnection only removes
		// the entry if it is still exactly conn, for the same reason as the waited case in
		// getOrCreateConnectionContext.
		m.removeConnection(connKey, conn)

		conn.safeClose()

		return nil, err
	}

	if msg.Reopen && !isWatchQuery(conn.Query) {
		return nil, fmt.Errorf("reopen cannot replace a non-watch subscription")
	}

	if conn.IsClosed() || msg.Reopen {
		return m.reconnectContext(ctx, conn, msg.Query, nil)
	}

	return conn, nil
}

// dialInitialConnection performs the in-flight dial call for connKey,
// replacing previous when it is non-nil, and publishes the result to waiting
// callers. It removes connKey from the in-flight set on return.
func (m *Multiplexer) dialInitialConnection(
	ctx context.Context, connKey connectionKey, previous *Connection, call *inFlightDial,
	impersonation *kubeconfig.Impersonation,
) (*Connection, error) {
	defer previous.releaseReconnect()
	defer func() {
		m.mutex.Lock()
		if m.inFlight[connKey] == call {
			delete(m.inFlight, connKey)
		}
		m.mutex.Unlock()
		close(call.done)
	}()

	conn, err := m.establishClusterConnectionContext(
		ctx, connKey, previous.OwnerID, previous.Query, previous.Query, "", previous.Token, impersonation)
	if err != nil {
		call.err = err

		m.mutex.Lock()
		if m.connections[connKey] == previous {
			delete(m.connections, connKey)
		}
		m.mutex.Unlock()

		return nil, err
	}

	if err := m.startConnectionContext(ctx, connKey, conn, previous); err != nil {
		call.err = err
		return nil, err
	}

	call.conn = conn
	call.err = nil

	return conn, nil
}

// impersonationForMessage returns the verified identity a client message acts as, or nil when
// impersonation does not apply to the cluster.
func (m *Multiplexer) impersonationForMessage(r *http.Request, msg Message) (*kubeconfig.Impersonation, error) {
	if m.resolveImpersonation == nil {
		// Impersonation is not configured, so the connection uses the caller's token.
		return nil, nil
	}

	// A nil context is handled by the resolver, and establishing the connection reports an unknown cluster.
	kContext, _ := m.resolveSubscriptionContext(msg.ClusterID, msg.UserID, "")

	return m.resolveImpersonation(r, msg.ClusterID, kContext)
}

// checkConnectionIdentity rejects a request whose identity differs from the one the connection was
// opened for, so a connection opened for one identity is never reused for another. When the
// identity matches, it also updates the connection's stored impersonation to this freshly
// verified one: a later automatic reconnect (see reconnect) reuses conn.impersonation with no
// client message available to re-verify against, so its Expiry must be the latest one actually
// verified for this connection, not whatever expiry happened to be on the token present when the
// connection was first established -- otherwise a reconnect could be wrongly rejected as expired
// even though a newer token had since been verified for the same identity.
func checkConnectionIdentity(conn *Connection, impersonation *kubeconfig.Impersonation) error {
	conn.mu.Lock()
	defer conn.mu.Unlock()

	if !sameImpersonation(conn.impersonation, impersonation) {
		return errors.New("connection belongs to a different identity")
	}

	conn.impersonation = impersonation

	return nil
}

func sameImpersonation(a, b *kubeconfig.Impersonation) bool {
	if a == nil || b == nil {
		return a == b
	}

	return a.Username == b.Username && kubeconfig.SameGroupSet(a.Groups, b.Groups)
}

// refreshConnectionToken checks that requestToken matches the credential conn
// was opened with. Connections using the service account token are always
// accepted. A token that differs from the original returns an error, so a
// subscription cannot be reused by another credential.
func (m *Multiplexer) refreshConnectionToken(conn *Connection, requestToken *string) error {
	conn.mu.RLock()
	defer conn.mu.RUnlock()

	if conn.usesServiceAccountToken {
		return nil
	}

	var current, requested string
	if conn.RequestToken != nil {
		current = *conn.RequestToken
	}

	if requestToken != nil {
		requested = *requestToken
	}

	if current != requested {
		return fmt.Errorf("connection credentials changed; open a new subscription")
	}

	return nil
}

// sendClientError sends an error message to the client WebSocket connection.
func (m *Multiplexer) sendClientErrorContext(
	ctx context.Context, clientConn *WSConnLock, clusterID, path, query, userID string, err error,
) {
	clientConn.writeMu.Lock()
	defer clientConn.writeMu.Unlock()

	if ctx.Err() != nil {
		return
	}

	errorData := struct {
		Error      string `json:"error"`
		Code       string `json:"code,omitempty"`
		RetryReady bool   `json:"retryReady,omitempty"`
	}{
		Error: err.Error(),
	}
	if errors.Is(err, errReconnectInProgress) {
		errorData.Code = "subscription_reconnecting"
		// Snapshot readiness under the client writer so it agrees with STATUS
		// ordering, including requests rejected while a worker was dialing.
		m.mutex.RLock()
		conn := m.connections[m.createConnectionKey(clusterID, path, userID, clientConn, query)]
		m.mutex.RUnlock()

		errorData.RetryReady = conn == nil
		if conn != nil {
			conn.mu.RLock()
			errorData.RetryReady = !conn.reconnecting && (conn.closed || conn.Status.State == StateConnected)
			conn.mu.RUnlock()
		}
	}

	jsonData, jsonErr := json.Marshal(errorData)
	if jsonErr != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldClusterID: clusterID}, jsonErr, "marshaling error message")
		return
	}

	errorMsg := Message{
		ClusterID: clusterID,
		Path:      path,
		Query:     query,
		UserID:    userID,
		Data:      string(jsonData),
		Type:      "ERROR",
	}

	if err := clientConn.conn.WriteJSON(errorMsg); err != nil {
		logger.Log(
			logger.LevelError,
			map[string]string{logFieldClusterID: clusterID},
			err,
			"writing error message to client",
		)
	}
}

// handleConnectionError handles errors that occur when establishing a connection.
func (m *Multiplexer) handleConnectionError(clientConn *WSConnLock, msg Message, err error) {
	m.handleConnectionErrorContext(context.Background(), clientConn, msg, err)
}

func (m *Multiplexer) handleConnectionErrorContext(
	ctx context.Context, clientConn *WSConnLock, msg Message, err error,
) {
	if errors.Is(err, errWatchExpired) {
		// Report it as the watch event the client relists on, as for a reconnect.
		expiredMsg := Message{
			ClusterID: msg.ClusterID,
			Path:      msg.Path,
			Query:     msg.Query,
			UserID:    msg.UserID,
			Data:      watchExpiredEvent,
			Type:      "DATA",
		}

		clientConn.writeMu.Lock()
		defer clientConn.writeMu.Unlock()

		if ctx.Err() != nil {
			return
		}

		if writeErr := clientConn.conn.WriteJSON(expiredMsg); writeErr != nil {
			logger.Log(logger.LevelInfo, map[string]string{logFieldClusterID: msg.ClusterID}, writeErr,
				"sending watch expiry to client")
		}

		return
	}

	m.sendClientErrorContext(ctx, clientConn, msg.ClusterID, msg.Path, msg.Query, msg.UserID, err)

	if ctx.Err() != nil {
		return
	}

	logger.Log(logger.LevelError,
		map[string]string{logFieldClusterID: msg.ClusterID}, err,
		"establishing cluster connection")
}

// writeMessageToCluster writes a message to the cluster WebSocket connection.
func (m *Multiplexer) writeMessageToCluster(conn *Connection, data []byte) error {
	return m.writeMessageToClusterContext(context.Background(), conn, data)
}

func (m *Multiplexer) writeMessageToClusterContext(ctx context.Context, conn *Connection, data []byte) error {
	conn.upstreamMu.Lock()
	conn.mu.RLock()

	var err error

	switch {
	case ctx.Err() != nil:
		err = errSubscriptionInactive
	case conn.reconnecting:
		err = errReconnectInProgress
	case !conn.closed && isWatchQuery(conn.Query) && conn.Status.State == StateError:
		err = errReconnectInProgress
	case conn.closed || conn.WSConn == nil || conn.Status.State != StateConnected:
		err = fmt.Errorf("subscription is not connected; retry after reconnection or reopen the subscription")
	}

	conn.mu.RUnlock()

	if err != nil {
		conn.upstreamMu.Unlock()

		return err
	}

	err = conn.WSConn.WriteMessage(websocket.BinaryMessage, data)
	conn.upstreamMu.Unlock()

	if err != nil {
		conn.updateStatus(StateError, err)
		logger.Log(
			logger.LevelError,
			map[string]string{logFieldClusterID: conn.ClusterID},
			err,
			"writing message to cluster",
		)

		return err
	}

	return nil
}

const maxCompletedSubscriptionsPerClient = 64

// finishClusterReader bounds retained completed subscriptions before status I/O.
// Reserved replacements remain owned even if their retiring reader exits.
func (m *Multiplexer) finishClusterReader(conn *Connection) {
	notify := conn.closeTransport()
	m.retainCompletedConnection(conn)

	if notify {
		_ = conn.writeStatus()
	}
}

func (m *Multiplexer) retainCompletedConnection(conn *Connection) {
	conn.mu.RLock()
	completed := conn.closed && !conn.reconnecting && conn.Client != nil
	conn.mu.RUnlock()

	if !completed {
		return
	}

	m.mutex.Lock()
	defer m.mutex.Unlock()

	conn.mu.RLock()

	client := conn.Client

	key := m.createConnectionKey(conn.ClusterID, conn.Path, conn.UserID, client, conn.Query)
	if client == nil || !conn.closed || conn.reconnecting || m.connections[key] != conn {
		conn.mu.RUnlock()

		return
	}

	entry := completedSubscription{conn, conn.Status.LastMsg}
	conn.mu.RUnlock()

	entries := m.completed[client]
	if entries == nil {
		entries = make(map[connectionKey]completedSubscription)
		m.completed[client] = entries
	}

	entries[key] = entry
	if len(entries) <= maxCompletedSubscriptionsPerClient {
		return
	}

	oldestKey, oldest := key, entries[key]
	for candidateKey, candidate := range entries {
		if candidate.closedAt.Before(oldest.closedAt) {
			oldestKey, oldest = candidateKey, candidate
		}
	}

	delete(m.connections, oldestKey)
	delete(entries, oldestKey)
	oldest.conn.mu.Lock()
	oldest.conn.Client = nil
	oldest.conn.mu.Unlock()
}

// Caller holds m.mutex.
func (m *Multiplexer) forgetCompletedConnectionLocked(key connectionKey) {
	entries := m.completed[key.client]
	delete(entries, key)

	if len(entries) == 0 {
		delete(m.completed, key.client)
	}
}

// handleClusterMessages handles messages from a cluster connection.
func (m *Multiplexer) handleClusterMessages(conn *Connection, clientConn *WSConnLock) {
	// Keep the subscription available for an in-flight replacement or a new request.
	closeOnExit := true
	defer func() {
		if closeOnExit {
			m.finishClusterReader(conn)
		}
	}()

	var lastResourceVersion string

	for {
		select {
		case <-conn.Done:
			return
		default:
			if err := m.processClusterMessage(conn, clientConn, &lastResourceVersion); err != nil {
				if errors.Is(err, errConnectionSuperseded) && isWatchQuery(conn.Query) {
					// The transport is retired, not the owned subscription: a failed
					// replacement must leave the monitor eligible for its next retry.
					closeOnExit = false
					_ = conn.WSConn.Close()

					return
				}

				if errors.Is(err, errConnectionSuperseded) || errors.Is(err, errWatchExpired) {
					return
				}

				var writeErr clientWriteError
				if errors.As(err, &writeErr) {
					logger.Log(logger.LevelInfo, map[string]string{
						logFieldClusterID: conn.ClusterID,
						"userID":          conn.UserID,
					}, err, "writing to client connection failed; stopping client pump")
					m.removeRegisteredConnection(conn)

					return
				}

				if isWatchQuery(conn.Query) {
					// Watch close frames, including routine timeout code 1000, resume
					// from the last forwarded cursor. Finite streams remain terminal.
					closeOnExit = false

					conn.updateStatus(StateError, err)
				}

				return
			}
		}
	}
}

// processClusterMessage processes a single message from the cluster.
func (m *Multiplexer) processClusterMessage(
	conn *Connection,
	clientConn *WSConnLock,
	lastResourceVersion *string,
) error {
	messageType, message, err := conn.WSConn.ReadMessage()
	if err != nil {
		if websocket.IsUnexpectedCloseError(err, websocket.CloseNormalClosure, websocket.CloseGoingAway) {
			logger.Log(logger.LevelError,
				map[string]string{
					logFieldClusterID: conn.ClusterID,
					"userID":          conn.UserID,
				},
				err,
				"reading cluster message",
			)
		}

		return err
	}

	conn.forwardMu.Lock()
	defer conn.forwardMu.Unlock()

	if conn.superseded {
		return errConnectionSuperseded
	}

	expired := errors.Is(m.sendIfNewResourceVersion(message, conn, clientConn, lastResourceVersion), errWatchExpired)

	if err := m.sendDataMessage(conn, clientConn, messageType, message); err != nil {
		return err
	}

	if expired {
		// The client received the expiry event and lists again; a watch resumed from here
		// would miss what changed meanwhile, such as deletions. Removing conn before releasing
		// forwardMu keeps a concurrent reconnect from replacing it.
		m.removeRegisteredConnection(conn)

		return errWatchExpired
	}

	// Advance the resume cursor only once the client has the message.
	if *lastResourceVersion != "" {
		conn.resourceVersion = *lastResourceVersion
	}

	return nil
}

// endExpiredWatch tells the client that conn's watch expired, so it lists again, and closes
// conn instead of resuming it.
func (m *Multiplexer) endExpiredWatch(conn *Connection) {
	conn.mu.RLock()
	client := conn.Client
	conn.mu.RUnlock()

	if client != nil {
		if err := m.sendDataMessage(conn, client, websocket.TextMessage, []byte(watchExpiredEvent)); err != nil {
			logger.Log(logger.LevelInfo, map[string]string{logFieldClusterID: conn.ClusterID}, err,
				"sending watch expiry to client")
		}
	}

	m.removeRegisteredConnection(conn)
}

// sendIfNewResourceVersion checks the version of a resource from an incoming message
// and sends a complete message to the client if the resource version has changed.
//
// This function is used to ensure that the client is always aware of the latest version
// of a resource. When a new message is received, it extracts the resource version from
// the message metadata. If the resource version has changed since the last known version,
// it sends a complete message to the client to update them with the latest resource state.
// Non-JSON payloads (e.g., terminal/exec raw bytes or binary payloads) are gracefully
// ignored and do not trigger an error.
// Parameters:
//   - message: The message containing resource information (or non-JSON frames to be ignored).
//   - conn: The connection object representing the current connection.
//   - clientConn: The WebSocket connection to the client.
//   - lastResourceVersion: A pointer to the last known resource version string.
//
// resourceVersionExtractor is a minimal struct used to extract resourceVersion from
// Kubernetes messages (either metadata.resourceVersion or object.metadata.resourceVersion).
// Using a typed struct instead of map[string]interface{} avoids reflect-heavy
// decoding and reduces allocations by skipping per-field map/interface values.
type resourceVersionExtractor struct {
	Type     string `json:"type"`
	Metadata struct {
		ResourceVersion string `json:"resourceVersion"`
	} `json:"metadata"`
	Object struct {
		// Code is set on the Status object of a watch ERROR event.
		Code     int `json:"code"`
		Metadata struct {
			ResourceVersion string `json:"resourceVersion"`
		} `json:"metadata"`
	} `json:"object"`
}

// sendIfNewResourceVersion checks if a message contains a new resource version
// and sends a COMPLETE message to the client if it does.
//
// This function is called on every incoming WebSocket message from Kubernetes
// cluster watches — it is the hottest path in the multiplexer. It uses a minimal
// typed struct for JSON unmarshalling to avoid the allocation overhead of
// map[string]interface{}.
//
// Parameters:
//   - message: The raw WebSocket message bytes.
//   - conn: The connection associated with this message.
//   - clientConn: The client WebSocket connection to notify.
//   - lastResourceVersion: Pointer to the last known resource version for comparison.
//
// Returns:
//   - errWatchExpired if the message reports the watch's resource version as expired,
//     otherwise nil.
func (m *Multiplexer) sendIfNewResourceVersion(
	message []byte,
	conn *Connection,
	clientConn *WSConnLock,
	lastResourceVersion *string,
) error {
	var ext resourceVersionExtractor
	if err := json.Unmarshal(message, &ext); err != nil {
		// If we can't unmarshal as JSON, it might be binary data (e.g. from a terminal)
		// We just return nil here to indicate no new resource version was found,
		// but we don't want to stop processing messages.
		return nil
	}

	if ext.Type == "ERROR" && ext.Object.Code == http.StatusGone {
		return errWatchExpired
	}

	// Try to find resourceVersion directly in metadata, then fall back to object.metadata
	rv := ext.Metadata.ResourceVersion
	if rv == "" {
		rv = ext.Object.Metadata.ResourceVersion
	}

	if rv == "" {
		// No resourceVersion field, nothing to do
		return nil
	}

	// Update version and send complete message if version is different
	if rv != *lastResourceVersion {
		*lastResourceVersion = rv

		return m.sendCompleteMessage(conn, clientConn)
	}

	return nil
}

// sendCompleteMessage sends a COMPLETE message to the client.
func (m *Multiplexer) sendCompleteMessage(conn *Connection, clientConn *WSConnLock) error {
	conn.mu.RLock()

	if conn.closed {
		conn.mu.RUnlock()
		return nil // Connection is already closed, no need to send message
	}

	completeMsg := Message{
		ClusterID: conn.ClusterID,
		Path:      conn.Path,
		Query:     conn.Query,
		UserID:    conn.UserID,
		Type:      "COMPLETE",
	}
	conn.mu.RUnlock()

	conn.writeMu.Lock()
	defer conn.writeMu.Unlock()

	err := clientConn.WriteJSON(completeMsg)
	if err != nil {
		logger.Log(logger.LevelInfo, nil, err, "connection closed while writing complete message")

		return nil // Just return nil for any error - connection is dead anyway
	}

	return nil
}

// sendDataMessage sends the actual data message to the client.
func (m *Multiplexer) sendDataMessage(
	conn *Connection,
	clientConn *WSConnLock,
	messageType int,
	message []byte,
) error {
	dataMsg := m.createWrapperMessage(conn, messageType, message)

	conn.writeMu.Lock()
	err := clientConn.WriteJSON(dataMsg)
	conn.writeMu.Unlock()

	if err != nil {
		return clientWriteError{err: err}
	}

	conn.mu.Lock()
	conn.Status.LastMsg = time.Now()
	conn.mu.Unlock()

	return nil
}

// removeConnection closes conn and removes it from the registry. A replacement client may
// have registered the same key since, so the entry is only removed if it still is conn.
func (m *Multiplexer) removeRegisteredConnection(conn *Connection) {
	m.mutex.Lock()
	conn.mu.Lock()

	connKey := m.createConnectionKey(conn.ClusterID, conn.Path, conn.UserID, conn.Client, conn.Query)
	if m.connections[connKey] == conn {
		delete(m.connections, connKey)
		m.forgetCompletedConnectionLocked(connKey)
	}

	if conn.dialCancel != nil {
		conn.dialCancel()
	}
	conn.mu.Unlock()
	m.mutex.Unlock()

	conn.safeClose()
}

// createWrapperMessage creates a wrapper message for a cluster connection.
func (m *Multiplexer) createWrapperMessage(conn *Connection, messageType int, message []byte) Message {
	var data string
	if messageType == websocket.BinaryMessage {
		data = base64.StdEncoding.EncodeToString(message)
	} else {
		data = string(message)
	}

	return Message{
		ClusterID: conn.ClusterID,
		Path:      conn.Path,
		Query:     conn.Query,
		UserID:    conn.UserID,
		Data:      data,
		Binary:    messageType == websocket.BinaryMessage,
		Type:      "DATA",
	}
}

// cleanupConnections closes and removes all connections.
func (m *Multiplexer) cleanupConnections() {
	m.mutex.Lock()
	connections := make([]*Connection, 0, len(m.connections))

	for key, conn := range m.connections {
		connections = append(connections, conn)
		delete(m.connections, key)
		conn.mu.Lock()
		if conn.dialCancel != nil {
			conn.dialCancel()
		}
		conn.mu.Unlock()
	}

	clear(m.completed)
	m.mutex.Unlock()

	notifications := make([]*Connection, 0, len(connections))
	for _, conn := range connections {
		if conn.closeTransport() {
			notifications = append(notifications, conn)
		}
	}

	for _, conn := range notifications {
		_ = conn.writeStatus()
	}
}

// getClusterConfig retrieves the REST config for a given cluster.
func (m *Multiplexer) getClusterContext(clusterID string) (*kubeconfig.Context, error) {
	ctxtProxy, err := m.kubeConfigStore.GetContext(clusterID)
	if err != nil {
		return nil, fmt.Errorf("getting context: %w", err)
	}

	return ctxtProxy, nil
}

// closeConnection closes the upstream connection for a single subscription.
func (m *Multiplexer) closeConnection(connKey connectionKey) {
	if conn := m.removeConnection(connKey, nil); conn != nil {
		conn.safeClose()
	}
}

// removeConnection removes the registry entry for connKey and cancels any in-flight dial for
// it, returning the removed connection. If expected is non-nil, the entry is only removed (and
// non-nil returned) when it still holds exactly expected: a replacement may have been installed
// under the same key since the caller last observed conn, and checking identity under the same
// lock as the delete -- rather than in a separate, earlier check -- closes the race where that
// replacement would otherwise be removed instead.
func (m *Multiplexer) removeConnection(connKey connectionKey, expected *Connection) *Connection {
	m.mutex.Lock()
	defer m.mutex.Unlock()

	conn, exists := m.connections[connKey]
	if !exists || (expected != nil && conn != expected) {
		return nil
	}

	delete(m.connections, connKey)
	m.forgetCompletedConnectionLocked(connKey)
	conn.mu.Lock()
	if conn.dialCancel != nil {
		conn.dialCancel()
	}
	conn.mu.Unlock()

	return conn
}

func (m *Multiplexer) createConnectionKey(
	clusterID, path, userID string, client *WSConnLock, query ...string,
) connectionKey {
	key := connectionKey{client: client, clusterID: clusterID, path: path, userID: userID}
	if len(query) != 0 && query[0] != "" {
		key.query = query[0]
		if values, err := url.ParseQuery(query[0]); err == nil {
			key.query = values.Encode()
		}
	}

	return key
}

// createWebSocketURL creates a WebSocket URL from the given parameters.
// It converts HTTP schemes to WebSocket schemes: https:// -> wss://, http:// -> ws://.
// If url.Parse fails, a warning is logged and a fallback invalid WebSocket URL is returned,
// which will cause the connection attempt to fail with a clear error.
func createWebSocketURL(host, path, query string) string {
	// If host doesn't have a scheme, prepend https:// for proper parsing
	if !strings.Contains(host, "://") {
		host = "https://" + host
	}

	u, err := url.Parse(host)
	if err != nil {
		// Log a warning but continue with best effort - the connection will fail anyway
		logger.Log(logger.LevelWarn, nil, err, "parsing cluster host URL")
		// Return a fallback URL that will cause a clear connection error
		return SecureWebSocketScheme + "://invalid-url" + path
	}

	// Convert HTTP/HTTPS scheme to WebSocket scheme and preserve existing ws/wss schemes.
	switch u.Scheme {
	case "https":
		u.Scheme = SecureWebSocketScheme
	case "http":
		u.Scheme = "ws"
	case "ws", SecureWebSocketScheme:
		// Preserve existing WebSocket scheme
	default:
		// For unknown schemes, default to secure WebSocket.
		u.Scheme = SecureWebSocketScheme
	}

	u.Path = singleJoiningSlash(u.Path, path)
	u.RawQuery = query

	return u.String()
}

// singleJoiningSlash joins two URL paths with a single slash, mirroring the
// helper used by net/http/httputil. It preserves the cluster server's path
// prefix (e.g. when the kubeconfig points at a reverse-proxy that routes by
// URL path such as Warpgate).
func singleJoiningSlash(a, b string) string {
	aslash := strings.HasSuffix(a, "/")
	bslash := strings.HasPrefix(b, "/")

	switch {
	case aslash && bslash:
		return a + b[1:]
	case !aslash && !bslash:
		return a + "/" + b
	}

	return a + b
}

type clientWriteError struct {
	err error
}

func (e clientWriteError) Error() string {
	return "client write error: " + e.err.Error()
}

func (e clientWriteError) Unwrap() error {
	return e.err
}
