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
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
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
)

var (
	// errWatchExpired reports that the cluster no longer has the watch's resource version,
	// so the watch cannot resume and the client has to list again.
	errWatchExpired = errors.New("watch resource version expired")
	// errConnectionSuperseded reports that a reconnect took over the connection's stream.
	errConnectionSuperseded = errors.New("connection superseded by a reconnect")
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
	// clusterWriteMu is a mutex to synchronize writes to the cluster WebSocket connection.
	clusterWriteMu sync.Mutex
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
	// closeOnce is used to ensure the connection is closed only once.
	closeOnce sync.Once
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
	// Data contains the message payload.
	Data string `json:"data,omitempty"`
	// Binary is a flag to indicate if the message is binary.
	Binary bool `json:"binary,omitempty"`
	// Type is the type of the message.
	Type string `json:"type"`
}

// Multiplexer manages multiple WebSocket connections.
type Multiplexer struct {
	// connections is a map of connections indexed by the cluster ID and path.
	connections map[string]*Connection
	// mutex is a mutex to synchronize access to the connections.
	mutex sync.RWMutex
	// inFlight tracks the upstream dials in progress, indexed like connections, so concurrent
	// requests for the same key share one dial. It is guarded by mutex.
	inFlight map[string]*inFlightDial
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

// Close safely closes the WebSocket connection.
// It ensures thread-safety by acquiring the write mutex before closing,
// preventing any concurrent writes during the close operation.
func (conn *WSConnLock) Close() error {
	conn.writeMu.Lock()
	defer conn.writeMu.Unlock()

	return conn.conn.Close()
}

// NewMultiplexer creates a new Multiplexer instance.
func NewMultiplexer(kubeConfigStore kubeconfig.ContextStore, unsafeUseServiceAccountToken bool) *Multiplexer {
	m := &Multiplexer{
		connections:                  make(map[string]*Connection),
		inFlight:                     make(map[string]*inFlightDial),
		kubeConfigStore:              kubeConfigStore,
		unsafeUseServiceAccountToken: unsafeUseServiceAccountToken,
		saTokenCache:                 make(map[string]saTokenCacheEntry),
		heartbeatInterval:            HeartbeatInterval,
	}

	m.upgrader = websocket.Upgrader{
		Subprotocols: []string{MultiplexerProtocol},
		CheckOrigin:  m.checkOrigin,
	}

	return m
}

// checkOrigin allows any origin unless OIDC impersonation is enabled. Once impersonation is
// enabled, this socket is authenticated by the deployment-scoped auth cookie
// reissueDeploymentScopedCookie installs (Path=/, so it reaches /wsMultiplexer): that cookie is
// SameSite=Strict, which blocks a genuinely cross-site page, but not a same-site sibling
// subdomain -- a page on such a subdomain could still open this socket and have the browser
// attach the cookie, reading watch data as the impersonated user. Requiring the handshake's
// Origin, when a browser sends one, to match the request's own Host closes that gap. A request
// with no Origin header was not sent by a browser page making a cross-origin request in the
// first place, so it is let through unconditionally, exactly as before this check existed.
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

// readServiceAccountToken reads the service account token from path, caching the value
// per path and refreshing it when the file's mtime changes (e.g. kubelet token rotation).
func (m *Multiplexer) readServiceAccountToken(path string) (string, error) {
	stat, err := os.Stat(path) //nolint:gosec // Service account token file path from cluster config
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

	if c.Client == nil {
		c.mu.Unlock()

		if state == StateClosed {
			c.safeClose()
		}

		return
	}

	writeErr := c.writeStatusLocked()
	c.mu.Unlock()

	if writeErr != nil {
		if !websocket.IsCloseError(writeErr, websocket.CloseNormalClosure, websocket.CloseGoingAway) {
			logger.Log(logger.LevelError,
				map[string]string{logFieldClusterID: c.ClusterID},
				writeErr,
				"writing status message to client")
		}
	}

	if state == StateClosed {
		c.safeClose()
	}
}

func (c *Connection) writeStatusLocked() error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()

	if c.closed {
		return nil
	}

	statusData := struct {
		State string `json:"state"`
		Error string `json:"error"`
	}{
		State: string(c.Status.State),
		Error: c.Status.Error,
	}

	jsonData, jsonErr := json.Marshal(statusData)
	if jsonErr != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldClusterID: c.ClusterID}, jsonErr, "marshaling status message")

		return jsonErr
	}

	statusMsg := Message{
		ClusterID: c.ClusterID,
		Path:      c.Path,
		Query:     c.Query,
		Data:      string(jsonData),
		Type:      "STATUS",
	}

	return c.Client.WriteJSON(statusMsg)
}

// safeClose safely closes the connection and its resources.
func (c *Connection) safeClose() {
	c.closeOnce.Do(func() {
		c.mu.Lock()
		if !c.closed {
			shouldWriteStatus := c.Status.State != StateClosed
			c.Status.State = StateClosed
			c.Status.LastMsg = time.Now()
			c.Status.Error = ""

			if shouldWriteStatus && c.Client != nil {
				_ = c.writeStatusLocked()
			}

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
}

// dialClusterConnection creates and dials a new WebSocket connection to a Kubernetes cluster
// without registering it.
func (m *Multiplexer) dialClusterConnection(
	clusterID,
	userID,
	path,
	query string,
	clientConn *WSConnLock,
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

	clusterContext, err := m.getClusterContextWithFallback(clusterID, userID)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldClusterID: clusterID}, err, "getting cluster config")
		return nil, err
	}

	config, err := clusterContext.RESTConfig()
	if err != nil {
		return nil, fmt.Errorf("getting REST config: %w", err)
	}

	authToken, err := m.clusterConnectionToken(clusterContext, token, impersonation)
	if err != nil {
		return nil, err
	}

	connection := m.createConnection(clusterID, userID, path, query, clientConn, authToken)
	connection.impersonation = impersonation

	if impersonation != nil || (m.unsafeUseServiceAccountToken && clusterContext.UsesInClusterServiceAccountToken()) {
		connection.usesServiceAccountToken = true
	}

	wsURL := createWebSocketURL(config.Host, path, query)

	tlsConfig, err := rest.TLSConfigFor(config)
	if err != nil {
		connection.updateStatus(StateError, err)

		return nil, fmt.Errorf("failed to get TLS config: %w", err)
	}

	conn, err := m.dialWebSocket(wsURL, tlsConfig, config.Host, authToken, impersonation)
	if err != nil {
		connection.updateStatus(StateError, err)

		return nil, err
	}

	connection.WSConn = conn
	connection.updateStatus(StateConnected, nil)

	return connection, nil
}

// establishClusterConnection creates, registers, and monitors a new WebSocket connection to a Kubernetes cluster.
func (m *Multiplexer) establishClusterConnection(
	clusterID,
	userID,
	path,
	query string,
	clientConn *WSConnLock,
	token *string,
	impersonation *kubeconfig.Impersonation,
) (*Connection, error) {
	connection, err := m.dialClusterConnection(clusterID, userID, path, query, clientConn, token, impersonation)
	if err != nil {
		return nil, err
	}

	m.mutex.Lock()
	connKey := m.createConnectionKey(clusterID, path, userID, query)
	m.connections[connKey] = connection
	m.mutex.Unlock()

	go m.monitorConnection(connection)

	return connection, nil
}

// getClusterConfigWithFallback attempts to get the cluster config,
// falling back to a combined key for stateless clusters.
func (m *Multiplexer) getClusterConfigWithFallback(clusterID, userID string) (*rest.Config, error) {
	clusterContext, err := m.getClusterContextWithFallback(clusterID, userID)
	if err != nil {
		return nil, err
	}

	config, err := clusterContext.RESTConfig()
	if err != nil {
		return nil, fmt.Errorf("getting REST config: %w", err)
	}

	return config, nil
}

func (m *Multiplexer) getClusterContextWithFallback(clusterID, userID string) (*kubeconfig.Context, error) {
	// Try to get config for stateful cluster first.
	clusterContext, err := m.getClusterContext(clusterID)
	if err != nil {
		// If not found, try with the combined key for stateless clusters.
		combinedKey := fmt.Sprintf("%s%s", clusterID, userID)

		clusterContext, err = m.getClusterContext(combinedKey)
		if err != nil {
			return nil, fmt.Errorf("getting cluster config: %w", err)
		}
	}

	return clusterContext, nil
}

func (m *Multiplexer) clusterConnectionToken(
	clusterContext *kubeconfig.Context,
	requestToken *string,
	impersonation *kubeconfig.Impersonation,
) (*string, error) {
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
		Path:      path,
		Query:     query,
		Client:    clientConn,
		Done:      make(chan struct{}),
		Status: ConnectionStatus{
			State:   StateConnecting,
			LastMsg: time.Now(),
		},
		Token: token,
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
	dialer := websocket.Dialer{
		TLSClientConfig:  tlsConfig,
		HandshakeTimeout: HandshakeTimeout,
	}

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

	conn, resp, err := dialer.Dial(
		wsURL,
		headers,
	)
	if err == nil {
		return conn, nil
	}

	logger.Log(logger.LevelError, nil, err, "dialing WebSocket")

	return nil, webSocketDialError(resp, err)
}

func webSocketDialError(resp *http.Response, dialErr error) error {
	if resp == nil {
		return fmt.Errorf("dialing WebSocket: %w", dialErr)
	}

	logger.Log(
		logger.LevelError,
		map[string]string{
			"status":     resp.Status,
			"statusCode": fmt.Sprintf("%d", resp.StatusCode),
		},
		nil,
		"WebSocket response",
	)

	_ = resp.Body.Close()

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

	consecutiveFailures := 0

	for {
		select {
		case <-conn.Done:
			conn.updateStatus(StateClosed, nil)

			return
		case <-ticker.C:
			// A reconnected connection runs its own monitor.
			if newConn, stop := m.handleHeartbeatTick(conn, &consecutiveFailures, ticker); stop || newConn != nil {
				return
			}
		}
	}
}

// resumeWatchQuery returns the query a reconnecting watch dials with, so it resumes from the
// last resource version forwarded to the client. Only watches subscribed from a resource
// version resume; others, such as a single object's watch, start again from the current state.
func resumeWatchQuery(query, resourceVersion string) string {
	if resourceVersion == "" {
		return query
	}

	values, err := url.ParseQuery(query)
	if err != nil || values.Get("watch") == "" || values.Get("resourceVersion") == "" {
		return query
	}

	values.Set("resourceVersion", resourceVersion)

	return values.Encode()
}

// pingSucceeds sends a heartbeat ping on conn's cluster WebSocket connection and reports whether
// it succeeded, recording the failure on conn's status otherwise.
func pingSucceeds(conn *Connection) bool {
	conn.clusterWriteMu.Lock()
	err := conn.WSConn.WriteMessage(websocket.PingMessage, nil)
	conn.clusterWriteMu.Unlock()

	if err != nil {
		conn.updateStatus(StateError, fmt.Errorf("heartbeat failed: %w", err))

		return false
	}

	return true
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
	conn.mu.RUnlock()

	if closed {
		return nil, true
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

	if isConnected && pingSucceeds(conn) {
		return nil, false
	}

	newConn, err := m.reconnect(conn)
	if errors.Is(err, errWatchExpired) {
		m.endExpiredWatch(conn)

		return nil, true
	}

	if err != nil && conn.IsClosed() {
		// The connection was closed or replaced while reconnecting.
		return nil, true
	}

	if err != nil {
		*consecutiveFailures++
		delay := calculateBackoffInterval(*consecutiveFailures, m.heartbeatInterval, MaxReconnectBackoff)
		ticker.Reset(delay)

		logger.Log(logger.LevelError, map[string]string{
			logFieldClusterID: conn.ClusterID,
			"failures":        fmt.Sprintf("%d", *consecutiveFailures),
			"nextRetryIn":     delay.String(),
		}, err, "reconnecting to cluster")

		return nil, false
	}

	newConn.mu.RLock()
	clientConn := newConn.Client
	newConn.mu.RUnlock()

	if clientConn != nil {
		go m.handleClusterMessages(newConn, clientConn)
	}

	return newConn, false
}

// handleReconnectDialError decides whether a failed reconnect dial for conn should be retried,
// and returns the error reconnect should report.
func (m *Multiplexer) handleReconnectDialError(conn *Connection, err error) error {
	if errors.Is(err, errImpersonationExpired) {
		// Unlike an ordinary dial failure, retrying later never helps -- expiry is monotonic --
		// so this must not feed the generic backoff-and-retry path below. Removing it here,
		// rather than leaving it for the caller to notice IsClosed(), keeps a direct call to
		// reconnect (see tests) and the heartbeat-driven path behave identically.
		m.removeConnection(conn)

		return err
	}

	if !m.replaceRegistered(conn, nil) {
		// conn was closed or another subscription owns its key now; stop retrying for it.
		conn.safeClose()

		// %v, not %w: an expired watch on an obsolete conn must not send an expiry event.
		return fmt.Errorf("reconnect aborted: connection was closed or replaced during reconnect: %v", err)
	}

	return err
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

// reconnect attempts to reestablish a connection.
func (m *Multiplexer) reconnect(conn *Connection) (*Connection, error) {
	if conn.IsClosed() {
		return nil, fmt.Errorf("cannot reconnect closed connection")
	}

	if conn.WSConn != nil {
		_ = conn.WSConn.Close()
	}

	// Snapshot under conn.mu rather than reading conn.Token/conn.impersonation directly: the
	// message-processing goroutine writes both (refreshConnectionToken, checkConnectionIdentity)
	// under the same lock, concurrently with this heartbeat goroutine, so an unsynchronized read
	// here is a data race and could also observe a stale impersonation expiry.
	conn.mu.RLock()
	client := conn.Client
	token := conn.Token
	impersonation := conn.impersonation
	conn.mu.RUnlock()

	// Take over the stream before reading the cursor: a message the old reader has already
	// read but not forwarded is dropped here and replayed by the new watch.
	conn.forwardMu.Lock()
	conn.superseded = true
	resourceVersion := conn.resourceVersion
	conn.forwardMu.Unlock()

	// The reader may have ended the watch while this waited for forwardMu.
	if conn.IsClosed() {
		return nil, fmt.Errorf("cannot reconnect closed connection")
	}

	newConn, err := m.dialClusterConnection(
		conn.ClusterID,
		conn.UserID,
		conn.Path,
		resumeWatchQuery(conn.Query, resourceVersion),
		client,
		token,
		impersonation,
	)
	if err != nil {
		return nil, m.handleReconnectDialError(conn, err)
	}

	// Keep the query the client subscribed with, so its messages still route to it.
	newConn.Query = conn.Query
	newConn.resourceVersion = resourceVersion

	if !m.replaceRegistered(conn, newConn) {
		newConn.safeClose()
		// conn was closed or replaced by another subscription for its key; close it too,
		// so a replaced connection stops reconnecting.
		conn.safeClose()

		return nil, fmt.Errorf("reconnect aborted: connection was closed or replaced during reconnect")
	}

	go m.monitorConnection(newConn)

	return newConn, nil
}

// replaceRegistered reports whether conn is still open and registered for its key, and if so
// registers newConn in its place when newConn is not nil.
func (m *Multiplexer) replaceRegistered(conn, newConn *Connection) bool {
	m.mutex.Lock()
	defer m.mutex.Unlock()

	connKey := m.createConnectionKey(conn.ClusterID, conn.Path, conn.UserID, conn.Query)
	registeredKey := connKey

	if m.connections[registeredKey] != conn {
		legacyKey := m.createConnectionKey(conn.ClusterID, conn.Path, conn.UserID)

		if m.connections[legacyKey] == conn {
			registeredKey = legacyKey
		}
	}

	if m.connections[registeredKey] != conn || conn.IsClosed() {
		return false
	}

	if newConn != nil {
		if registeredKey != connKey {
			m.connections[registeredKey] = newConn
		} else {
			m.connections[connKey] = newConn
		}
	}

	return true
}

// HandleClientWebSocket handles incoming WebSocket connections from clients.
func (m *Multiplexer) HandleClientWebSocket(w http.ResponseWriter, r *http.Request) {
	clientConn, err := m.upgrader.Upgrade(w, r, nil)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "upgrading connection")
		return
	}

	lockClientConn := NewWSConnLock(clientConn)

	defer func() {
		_ = lockClientConn.Close()
		m.closeClientConnections(lockClientConn)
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

		// Validate required routing fields upfront
		if msg.ClusterID == "" || msg.Path == "" || msg.UserID == "" || msg.Type == "" {
			errStr := fmt.Errorf(
				"missing required routing fields: clusterId='%s', path='%s', userId='%s', type='%s'",
				msg.ClusterID, msg.Path, msg.UserID, msg.Type,
			)
			logger.Log(logger.LevelError, nil, errStr, "invalid client message")

			continue
		}

		m.processClientMessage(r, lockClientConn, msg)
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

	if msg.Type != "REQUEST" {
		m.sendClientError(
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

	conn, err := m.getOrCreateConnection(msg, lockClientConn, tokenPtr, impersonation)
	if err != nil {
		m.handleConnectionError(lockClientConn, msg, err)

		return
	}

	if conn.Status.State == StateConnected {
		_ = m.writeMessageToCluster(conn, []byte(msg.Data))
	}
}

// handleCloseMessage closes the connection msg names, telling the client only when it was not
// already gone (CloseConnection returning false).
func (m *Multiplexer) handleCloseMessage(lockClientConn *WSConnLock, msg Message) {
	if m.CloseConnection(msg.ClusterID, msg.Path, msg.UserID, msg.Query) {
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
	token, err := auth.GetTokenFromCookie(r, msg.ClusterID)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldClusterID: msg.ClusterID}, err, "getting token from cookie")
		m.sendClientError(lockClientConn, msg.ClusterID, msg.Path, msg.Query, msg.UserID, err)

		return nil, nil, false
	}

	if token != "" {
		tokenPtr = &token
	}

	impersonation, err = m.impersonationForMessage(r, msg)
	if err != nil {
		m.sendClientError(lockClientConn, msg.ClusterID, msg.Path, msg.Query, msg.UserID, err)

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

// closeClientConnections closes all connections associated with a specific client.
func (m *Multiplexer) closeClientConnections(clientConn *WSConnLock) {
	var connsToClose []*Connection

	m.mutex.Lock()
	for key, conn := range m.connections {
		conn.mu.RLock()
		isClient := conn.Client == clientConn
		conn.mu.RUnlock()

		if isClient {
			connsToClose = append(connsToClose, conn)

			delete(m.connections, key)
		}
	}
	m.mutex.Unlock()

	for _, conn := range connsToClose {
		conn.mu.Lock()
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

	return msg, false, nil
}

// getOrCreateConnection gets an existing connection or creates a new one if it doesn't exist.
// If a connection exists and a new token is provided, it updates the token to ensure it's fresh.
func (m *Multiplexer) getOrCreateConnection(
	msg Message,
	clientConn *WSConnLock,
	token *string,
	impersonation *kubeconfig.Impersonation,
) (*Connection, error) {
	if impersonation == nil && (token == nil || strings.TrimSpace(*token) == "") {
		clusterContext, err := m.kubeConfigStore.GetContext(msg.ClusterID)
		if err == nil && clusterContext.RequiresUserAuthentication() {
			return nil, errUserAuthRequired
		}
	}

	connKey := m.createConnectionKey(msg.ClusterID, msg.Path, msg.UserID, msg.Query)

	m.mutex.RLock()

	conn, exists := m.connections[connKey]

	if !exists {
		conn, exists = m.connections[m.createConnectionKey(msg.ClusterID, msg.Path, msg.UserID)]
	}

	m.mutex.RUnlock()

	if !exists {
		return m.establishNewConnection(connKey, msg, clientConn, token, impersonation)
	}

	return m.reuseExistingConnection(conn, token, impersonation)
}

// establishNewConnection dials connKey (or waits for another goroutine's in-flight dial of it,
// via establishSharedConnection) and prepares the result for use: starting its read loop if this
// call is the one that created it, or otherwise running it through the same
// identity-check-then-reuse path an already-mapped connection goes through, since a connection
// this call merely waited for is just as capable of having been established under a different
// identity as one found already in m.connections.
func (m *Multiplexer) establishNewConnection(
	connKey string,
	msg Message,
	clientConn *WSConnLock,
	token *string,
	impersonation *kubeconfig.Impersonation,
) (*Connection, error) {
	conn, created, err := m.establishSharedConnection(connKey, msg, clientConn, token, impersonation)
	if err != nil {
		logger.Log(
			logger.LevelError,
			map[string]string{logFieldClusterID: msg.ClusterID, "UserID": msg.UserID},
			err,
			"establishing cluster connection",
		)

		return nil, err
	}

	if created {
		go m.handleClusterMessages(conn, clientConn)

		return conn, nil
	}

	return m.reuseExistingConnection(conn, token, impersonation)
}

// reuseExistingConnection verifies conn is still authorized for impersonation/token before
// handing it back for reuse.
func (m *Multiplexer) reuseExistingConnection(
	conn *Connection, token *string, impersonation *kubeconfig.Impersonation,
) (*Connection, error) {
	if err := checkConnectionIdentity(conn, impersonation); err != nil {
		// The existing connection's upstream watch must not be left running under the old
		// identity: left alone, handleClusterMessages keeps reading from it and forwarding
		// its events to the client indefinitely, continuing to expose data under privileges
		// this new message's identity no longer has, even though this one message is
		// rejected. Closing conn.WSConn (via removeConnection, idempotent regardless of what
		// else concurrently removes the same entry) breaks its blocked ReadMessage(), which
		// ends that loop, and removes the stale mapping so the next message establishes a
		// fresh connection under the new identity instead of finding this one still there.
		m.removeConnection(conn)

		return nil, err
	}

	if err := m.refreshConnectionToken(conn, token); err != nil {
		return nil, err
	}

	return conn, nil
}

// establishSharedConnection dials the cluster for connKey, or waits for the dial another
// caller already started for it. created is true only for the caller that dialed.
// mutex is not held during the dial so other clusters are not blocked.
func (m *Multiplexer) establishSharedConnection(
	connKey string,
	msg Message,
	clientConn *WSConnLock,
	token *string,
	impersonation *kubeconfig.Impersonation,
) (conn *Connection, created bool, err error) {
	m.mutex.Lock()

	// The dial may have finished since the caller last checked connections.
	if existing, exists := m.connections[connKey]; exists {
		m.mutex.Unlock()

		return existing, false, nil
	}

	if call, exists := m.inFlight[connKey]; exists {
		call.waiters++
		m.mutex.Unlock()
		<-call.done

		return call.conn, false, call.err
	}

	// err stays set unless the dial returns, so waiters never get a nil connection with no error.
	call := &inFlightDial{done: make(chan struct{}), err: errDialIncomplete}
	m.inFlight[connKey] = call
	m.mutex.Unlock()

	defer func() {
		m.mutex.Lock()
		delete(m.inFlight, connKey)
		m.mutex.Unlock()
		close(call.done)
	}()

	call.conn, call.err = m.establishClusterConnection(
		msg.ClusterID, msg.UserID, msg.Path, msg.Query, clientConn, token, impersonation)

	return call.conn, true, call.err
}

// impersonationForMessage returns the verified identity a client message acts as, or nil when
// impersonation does not apply to the cluster.
func (m *Multiplexer) impersonationForMessage(r *http.Request, msg Message) (*kubeconfig.Impersonation, error) {
	if m.resolveImpersonation == nil {
		// Impersonation is not configured, so the connection uses the caller's token.
		return nil, nil
	}

	// A nil context is handled by the resolver, and establishing the connection reports an unknown cluster.
	kContext, _ := m.getClusterContextWithFallback(msg.ClusterID, msg.UserID)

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

func (m *Multiplexer) refreshConnectionToken(conn *Connection, requestToken *string) error {
	if requestToken == nil {
		return nil
	}

	if conn.usesServiceAccountToken {
		return nil
	}

	conn.mu.Lock()
	defer conn.mu.Unlock()

	if conn.Token == nil || *conn.Token != *requestToken {
		conn.Token = requestToken
	}

	return nil
}

// sendClientError sends an error message to the client WebSocket connection.
func (m *Multiplexer) sendClientError(clientConn *WSConnLock, clusterID, path, query, userID string, err error) {
	errorData := struct {
		Error string `json:"error"`
	}{
		Error: err.Error(),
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

	if err := clientConn.WriteJSON(errorMsg); err != nil {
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
		if writeErr := clientConn.WriteJSON(expiredMsg); writeErr != nil {
			logger.Log(logger.LevelInfo, map[string]string{logFieldClusterID: msg.ClusterID}, writeErr,
				"sending watch expiry to client")
		}

		return
	}

	m.sendClientError(clientConn, msg.ClusterID, msg.Path, msg.Query, msg.UserID, err)
	logger.Log(logger.LevelError,
		map[string]string{logFieldClusterID: msg.ClusterID}, err,
		"establishing cluster connection")
}

// writeMessageToCluster writes a message to the cluster WebSocket connection.
func (m *Multiplexer) writeMessageToCluster(conn *Connection, data []byte) error {
	conn.clusterWriteMu.Lock()
	err := conn.WSConn.WriteMessage(websocket.BinaryMessage, data)
	conn.clusterWriteMu.Unlock()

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

// handleClusterMessages handles messages from a cluster connection.
func (m *Multiplexer) handleClusterMessages(conn *Connection, clientConn *WSConnLock) {
	var lastResourceVersion string

	for {
		select {
		case <-conn.Done:
			return
		default:
			if err := m.processClusterMessage(conn, clientConn, &lastResourceVersion); err != nil {
				if errors.Is(err, errConnectionSuperseded) || errors.Is(err, errWatchExpired) {
					return
				}

				var writeErr clientWriteError
				if errors.As(err, &writeErr) {
					logger.Log(logger.LevelInfo, map[string]string{
						logFieldClusterID: conn.ClusterID,
						"userID":          conn.UserID,
					}, err, "writing to client connection failed; stopping client pump")
					m.removeConnection(conn)

					return
				}

				// Let monitorConnection handle reconnect/backoff on all read errors, including close frames.
				conn.updateStatus(StateError, err)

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
		m.removeConnection(conn)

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

	m.removeConnection(conn)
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
func (m *Multiplexer) removeConnection(conn *Connection) {
	m.mutex.Lock()

	connKey := m.createConnectionKey(conn.ClusterID, conn.Path, conn.UserID, conn.Query)
	if m.connections[connKey] == conn {
		delete(m.connections, connKey)
	} else {
		legacyKey := m.createConnectionKey(conn.ClusterID, conn.Path, conn.UserID)
		if m.connections[legacyKey] == conn {
			delete(m.connections, legacyKey)
		}
	}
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
	defer m.mutex.Unlock()

	for key, conn := range m.connections {
		conn.updateStatus(StateClosed, nil)
		delete(m.connections, key)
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

// CloseConnection closes a specific connection based on its identifier.
func (m *Multiplexer) CloseConnection(clusterID, path, userID string, queries ...string) bool {
	connKey := m.createConnectionKey(clusterID, path, userID, queries...)

	m.mutex.Lock()

	conn, exists := m.connections[connKey]
	if !exists {
		m.mutex.Unlock()
		return false
	}

	delete(m.connections, connKey)
	m.mutex.Unlock()

	conn.forwardMu.Lock()
	conn.superseded = true
	conn.forwardMu.Unlock()

	conn.updateStatus(StateClosed, nil)
	conn.safeClose()

	return true
}

// createConnectionKey creates a unique key for a connection based on cluster ID, path, and user ID.
// Uses string concatenation instead of fmt.Sprintf to avoid allocation overhead
// on this hot path (called on every WebSocket message routing).
func (m *Multiplexer) createConnectionKey(clusterID, path, userID string, queries ...string) string {
	query := ""

	if len(queries) > 0 {
		values, err := url.ParseQuery(queries[0])
		if err == nil {
			query = values.Encode()
		} else {
			query = queries[0]
		}
	}

	return clusterID + ":" + path + ":" + userID + ":" + query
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
