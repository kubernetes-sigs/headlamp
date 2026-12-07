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
	"cmp"
	"context"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"

	"github.com/gorilla/websocket"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	authenticationv1 "k8s.io/api/authentication/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
)

// errInputFromDetachedClient is returned for terminal input from a client that is not
// attached to the session, e.g. one a reattach replaced, which is told so separately.
var errInputFromDetachedClient = errors.New("terminal input from a client that is not attached")

// sessionMovedMessage is shown in a terminal whose session was taken over by a reattach.
const sessionMovedMessage = "The terminal session was opened in another window."

// terminalSubprotocols are the Kubernetes channel protocols requested for exec and
// attach streams, newest first, matching the frontend's direct terminal streams.
var terminalSubprotocols = []string{"v4.channel.k8s.io", "v3.channel.k8s.io", "v2.channel.k8s.io", "channel.k8s.io"}

// terminalSubprotocolsFor returns the subprotocols to request for a stream at wsURL:
// terminalSubprotocols for a terminal, or none.
func terminalSubprotocolsFor(wsURL string) []string {
	if u, err := url.Parse(wsURL); err == nil && isTerminalPath(u.Path) {
		return terminalSubprotocols
	}

	return nil
}

// isTerminalPath reports whether the given connection path represents an interactive
// terminal session: the exec or attach subresource of a pod,
// .../api/v1/namespaces/{namespace}/pods/{name}/{exec,attach}. The whole shape is
// matched, so a watch of a pod named "attach" or of a custom resource whose plural
// is "exec" stays a watch. Only the end of the path is matched, as a cluster
// server URL can have a path prefix.
func isTerminalPath(path string) bool {
	parts := strings.Split(path, "/")
	n := len(parts)

	return n >= 7 &&
		(parts[n-1] == "exec" || parts[n-1] == "attach") &&
		parts[n-3] == "pods" &&
		parts[n-5] == "namespaces" &&
		parts[n-6] == "v1" &&
		parts[n-7] == "api"
}

// terminalSessionKey is the key a terminal session is found by to reattach to.
type terminalSessionKey struct {
	connectionKey
	ownerID string
}

// terminalKey returns the key of the terminal session that ownerID opened at key: the
// connection key without the client, which a reattaching client is a new one, and with
// the owner, so a session is never found from another owner session.
func terminalKey(key connectionKey, ownerID string) terminalSessionKey {
	key.client = nil

	return terminalSessionKey{connectionKey: key, ownerID: ownerID}
}

func (m *Multiplexer) terminalKeyOf(conn *Connection) terminalSessionKey {
	return terminalKey(m.createConnectionKey(conn.ClusterID, conn.Path, conn.UserID, nil, conn.Query), conn.OwnerID)
}

// forgetTerminalLocked makes conn no longer found to reattach to. The caller holds m.mutex.
func (m *Multiplexer) forgetTerminalLocked(conn *Connection) {
	key := m.terminalKeyOf(conn)
	if m.terminals[key] == conn {
		delete(m.terminals, key)
	}
}

func (m *Multiplexer) forgetTerminal(conn *Connection) {
	m.mutex.Lock()
	m.forgetTerminalLocked(conn)
	m.mutex.Unlock()
}

// terminalConnection handles a request for a terminal session at key. It reports
// handled as false when the request is for a new session, or waits for a dial the
// client already started, which getOrCreateConnectionContextWithOwner then does as for any
// other stream. A request without data from another client of the session's owner
// reattaches the session to that client, taking it over from a client still attached,
// which after a network drop may be dead without the backend knowing yet.
func (m *Multiplexer) terminalConnection(
	ctx context.Context, msg Message, key connectionKey, ownerID string, token *string,
) (*Connection, bool, error) {
	if !isTerminalPath(msg.Path) {
		return nil, false, nil
	}

	m.mutex.RLock()
	conn := m.connections[key]
	dialing := m.inFlight[key] != nil
	session := m.terminals[terminalKey(key, ownerID)]
	m.mutex.RUnlock()

	// A session closed without its client leaving, e.g. when its owner session was
	// invalidated, is not reattached to; the request opens a new one.
	if session != nil && session.IsClosed() {
		m.forgetTerminal(session)

		session = nil
	}

	input := msg.Data != ""

	switch {
	case dialing:
		return nil, false, nil
	case conn != nil:
		conn, err := m.attachedTerminal(ctx, conn, key, msg, ownerID, token)

		return conn, true, err
	case input:
		// Input never opens a terminal session; it comes from a client whose session ended.
		return nil, true, errInputFromDetachedClient
	case session == nil:
		return nil, false, nil
	case ownerID == "" && token == nil:
		// Without a token, only the owner session tells clients apart, and users of a
		// shared deployment's cluster have none, so the request opens a new session.
		return nil, false, nil
	case !m.ownsTerminal(session, token):
		// Only the owner may reattach to the session, or read its buffered output.
		return nil, true, errors.New("terminal session belongs to a different authenticated session")
	}

	if !m.handleTerminalReconnect(ctx, session, key, true) {
		return nil, true, fmt.Errorf("terminal session could not be reattached (busy or flush failed)")
	}

	return session, true, nil
}

// attachedTerminal handles a request for the terminal session conn that the client of
// key opened or reattached to.
func (m *Multiplexer) attachedTerminal(
	ctx context.Context, conn *Connection, key connectionKey, msg Message, ownerID string, token *string,
) (*Connection, error) {
	if conn.OwnerID != ownerID {
		return nil, errors.New("terminal session belongs to a different authenticated session")
	}

	input := msg.Data != ""

	// Input only goes to the session from its attached client. Check that before the
	// owner: a client a takeover replaced may still send input it queued, with a token
	// that has expired since, and an ownership error would make it retry and take the
	// session back.
	if input && !m.handleTerminalReconnect(ctx, conn, key, false) {
		return nil, errInputFromDetachedClient
	}

	if input && m.afterTerminalInputCheck != nil {
		m.afterTerminalInputCheck(msg)
	}

	if !m.ownsTerminal(conn, token) {
		return nil, errors.New("terminal session belongs to a different authenticated session")
	}

	if !input && !m.handleTerminalReconnect(ctx, conn, key, true) {
		return nil, fmt.Errorf("terminal session could not be reattached (busy or flush failed)")
	}

	return conn, nil
}

// handledTerminalRequest finishes the request msg from sender for the terminal session
// conn, which connectionForClientRequest returned with err, and reports whether it
// did. It writes the request's input to the session; a request without data only opens
// or reattaches it. Input from a client that is not attached is dropped quietly: a
// replaced client was told its session moved, and an error would make it retry,
// taking the session back.
func (m *Multiplexer) handledTerminalRequest(
	ctx context.Context, sender *WSConnLock, conn *Connection, msg Message, err error,
) bool {
	if errors.Is(err, errInputFromDetachedClient) {
		return true
	}

	if err != nil || !isTerminalPath(conn.Path) {
		return false
	}

	if msg.Data != "" {
		m.writeTerminalInput(ctx, sender, conn, msg)
	}

	return true
}

// writeTerminalInput writes the input of a client message to the terminal's cluster
// connection. Terminal input is binary, as its first byte selects the channel.
func (m *Multiplexer) writeTerminalInput(ctx context.Context, sender *WSConnLock, conn *Connection, msg Message) {
	data := []byte(msg.Data)

	if msg.Binary {
		var err error

		data, err = base64.StdEncoding.DecodeString(msg.Data)
		if err != nil {
			m.sendClientErrorContext(ctx, sender, msg.ClusterID, msg.Path, msg.Query, msg.UserID, err)

			return
		}
	}

	err := m.writeTerminalToCluster(ctx, conn, sender, data)

	// A failed write leaves the terminal looking connected while its input is lost, so
	// close its stream: the reader then reports the break, and the client attaches anew.
	if err != nil && !errors.Is(err, errInputFromDetachedClient) {
		_ = conn.WSConn.Close()
	}
}

// writeTerminalToCluster writes input from sender to the terminal's cluster connection.
// A terminal only takes input from its attached client. A takeover can replace sender
// after the request was checked, so it is checked again holding the write lock: input
// the new client sends waits for that lock, so input from the replaced client is either
// written before it or dropped. The session's lock is only held for the check, so a
// slow write doesn't hold up a takeover.
func (m *Multiplexer) writeTerminalToCluster(
	ctx context.Context, conn *Connection, sender *WSConnLock, data []byte,
) error {
	conn.upstreamMu.Lock()
	defer conn.upstreamMu.Unlock()

	conn.mu.RLock()
	// A request the client canceled, by closing the session or disconnecting, drops its input.
	attached := ctx.Err() == nil && !conn.closed && conn.Client == sender && !conn.isFlushing
	timeout := cmp.Or(conn.inputTimeout, clientWriteTimeout)
	conn.mu.RUnlock()

	if !attached {
		return errInputFromDetachedClient
	}

	// A container that stops reading its stdin must not hold up the client's requests,
	// which wait for this write, so the write fails and the stream is closed instead.
	_ = conn.WSConn.SetWriteDeadline(time.Now().Add(timeout))

	if err := conn.WSConn.WriteMessage(websocket.BinaryMessage, data); err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldClusterID: conn.ClusterID}, err,
			"writing terminal input to cluster")

		return err
	}

	return nil
}

// claimTerminal claims the terminal session for client to close it, as the grace timer
// does, so a takeover cannot start while it closes. Only the client attached to the
// session may: a client a takeover replaced may close its terminal before it is told
// the session moved, which would end the session in the window that took it over.
func (c *Connection) claimTerminal(client *WSConnLock) bool {
	c.mu.Lock()
	defer c.mu.Unlock()

	if c.isFlushing || c.Client != client {
		return false
	}

	c.isFlushing = true

	return true
}

// notifySessionMoved tells a client that a reattach replaced that its session moved,
// with a closed status the terminal shows, so it ends without retrying. It writes
// through the client's own connection lock only, so a dead client cannot hold up the
// session's other writes.
func (m *Multiplexer) notifySessionMoved(conn *Connection, client *WSConnLock) {
	// Output whose attachment check passed before the takeover is still written to
	// this client, holding the session's write lock. Let it finish first, as the
	// terminal ends its stream on this status and would drop that output.
	conn.writeMu.Lock()
	conn.writeMu.Unlock() //nolint:staticcheck // Only waits for the writes in flight.

	data, err := json.Marshal(struct {
		State string `json:"state"`
		Error string `json:"error"`
	}{State: string(StateClosed), Error: sessionMovedMessage})
	if err != nil {
		return
	}

	_ = client.WriteJSON(Message{
		ClusterID: conn.ClusterID,
		Path:      conn.Path,
		Query:     conn.Query,
		UserID:    conn.UserID,
		Type:      "STATUS",
		Data:      string(data),
	})
}

// ownsTerminal reports whether a request with token may act on the terminal session
// conn. It may when token opened the session, or when the API server identifies token
// as the same user, e.g. after an OIDC token refresh; the session then belongs to the
// new token. The token is only sent for that to a cluster that may receive it.
func (m *Multiplexer) ownsTerminal(conn *Connection, token *string) bool {
	if conn.isOwnedBy(token) {
		return true
	}

	if conn.ownerIdentityReady != nil {
		<-conn.ownerIdentityReady
	}

	conn.mu.RLock()
	identity := conn.ownerIdentity
	conn.mu.RUnlock()

	if identity == "" || token == nil {
		return false
	}

	clusterContext, err := m.resolveSubscriptionContext(conn.ClusterID, conn.OwnerID, "")
	if err != nil {
		return false
	}

	clusterContext = revalidateMultiplexerDynamicBinding(m.kubeConfigStore, clusterContext, conn.ClusterID)
	if !receivesRequestCredentials(clusterContext) {
		return false
	}

	config, err := clusterContext.RESTConfig()
	if err != nil || tokenIdentity(config, *token) != identity {
		return false
	}

	conn.mu.Lock()
	conn.ownerToken = token
	conn.mu.Unlock()

	return true
}

// trackTerminalOwner records token as the owner of a new terminal session, and, if
// review, looks up who that is, in the background rather than delaying every terminal.
// review is false for a cluster that may not receive the token. It runs once the dial
// has succeeded, so failed dials, retried while a shell pod starts, don't send reviews.
func (c *Connection) trackTerminalOwner(config *rest.Config, token *string, review bool) {
	if !isTerminalPath(c.Path) {
		return
	}

	c.ownerToken = token
	if token == nil || !review {
		return
	}

	ready := make(chan struct{})
	c.ownerIdentityReady = ready

	go func() {
		defer close(ready)

		identity := tokenIdentity(config, *token)

		c.mu.Lock()
		c.ownerIdentity = identity
		c.mu.Unlock()
	}()
}

// tokenIdentity returns the user the API server identifies token as, or "" when it
// cannot tell, e.g. before Kubernetes 1.28 or when self subject reviews are denied.
// The token is the only credential sent, so a client certificate or impersonation in
// the kubeconfig cannot make different tokens look like the same user.
func tokenIdentity(config *rest.Config, token string) string {
	reviewConfig := rest.AnonymousClientConfig(config)
	reviewConfig.BearerToken = token
	reviewConfig.Timeout = 10 * time.Second

	clientset, err := kubernetes.NewForConfig(reviewConfig)
	if err != nil {
		return ""
	}

	review, err := clientset.AuthenticationV1().SelfSubjectReviews().Create(
		context.Background(), &authenticationv1.SelfSubjectReview{}, metav1.CreateOptions{},
	)
	if err != nil {
		logger.Log(logger.LevelInfo, nil, err, "reviewing terminal owner token")

		return ""
	}

	userInfo := review.Status.UserInfo
	// Every token that fails to authenticate is anonymous, so that is no identity.
	if userInfo.Username == "" || userInfo.Username == "system:anonymous" {
		return ""
	}

	return userInfo.Username + "\x00" + userInfo.UID
}

// isOwnedBy reports whether requestToken matches the token that opened the terminal session.
// Without a token on either side there is no principal to tell requesters apart, so any
// requester can already open a new session with the same credentials.
func (c *Connection) isOwnedBy(requestToken *string) bool {
	c.mu.RLock()
	ownerToken := c.ownerToken
	c.mu.RUnlock()

	if ownerToken == nil || requestToken == nil {
		return ownerToken == nil && requestToken == nil
	}

	return subtle.ConstantTimeCompare([]byte(*ownerToken), []byte(*requestToken)) == 1
}

// handleTerminalReconnect handles a request from the client of key for the terminal
// session conn. reattach is whether the request opens or reattaches the session, rather
// than carrying input. A reattach flushes the output buffered while no client was
// attached and attaches the client. It returns true if the client is attached, or
// reattached successfully, and false if the session was busy, the flush failed, or the
// request carries input from another client.
func (m *Multiplexer) handleTerminalReconnect(
	ctx context.Context, conn *Connection, key connectionKey, reattach bool,
) bool {
	clientConn := key.client

	conn.mu.Lock()
	// Fast path: if the same client is already attached, don't enter flush mode on every
	// REQUEST. Input only goes to the session from that client, and never takes it over:
	// a client a reattach replaced may still send input it had queued. The session may
	// have ended since it was looked up, e.g. while another reattach drained it. Its
	// status was already sent, so a client attached to it would never hear back.
	attached := !conn.closed && conn.Client == clientConn && !conn.isFlushing
	if conn.closed || attached || !reattach {
		conn.mu.Unlock()
		return attached
	}

	// A takeover reserves the session until its drain ends, even for the client it
	// replaces. An attached client is replaced, as the owner check passed and after
	// a network drop the old connection may be dead without the backend knowing yet.
	if conn.isFlushing || conn.drained != nil {
		conn.mu.Unlock()
		return false
	}

	var replacedClient *WSConnLock
	if conn.Client != clientConn {
		replacedClient = conn.Client
	}

	conn.isFlushing = true
	conn.attachment.Add(1)

	if conn.cleanupTimer != nil {
		conn.cleanupTimer.Stop()
		conn.cleanupTimer = nil
	}

	bufferToFlush := conn.buffer
	conn.buffer = nil
	conn.bufferBytes = 0
	conn.mu.Unlock()

	// Tell the replaced client the session moved, so it ends without retrying. It may
	// be dead, so the reattach does not wait for that write.
	if replacedClient != nil {
		go m.notifySessionMoved(conn, replacedClient)
	}

	// Flush buffered messages to the newly connected client outside the lock
	for i, bm := range bufferToFlush {
		if err := m.sendDataMessage(conn, clientConn, bm.Type, bm.Data); err != nil {
			// Client dropped again during flush: re-buffer remaining messages and allow a future reconnect to retry.
			m.handleTerminalFlushFailure(conn, bufferToFlush[i:])

			return false
		}
	}

	return m.drainBufferedMessages(ctx, conn, key)
}

// handleTerminalFlushFailure detaches the session from the client a flush could not
// write to, keeping the output it did not get, and starts the grace period.
func (m *Multiplexer) handleTerminalFlushFailure(conn *Connection, remaining []bufferedMessage) {
	conn.mu.Lock()
	defer conn.mu.Unlock()

	conn.Client = nil
	conn.isFlushing = false
	conn.Status.State = StateClosed
	conn.Status.LastMsg = time.Now()
	conn.Status.Error = ""

	conn.enforceBufferCaps(append([]bufferedMessage(nil), remaining...), true)

	m.startCleanupTimer(conn)
}

// drainBufferedMessages sends the messages buffered while the earlier buffer was
// flushed, and attaches the client of key. The client is attached before they are
// sent, so no more are buffered: output arriving faster than it is sent would otherwise
// keep the drain, which runs in the client's request worker, and the client's requests
// waiting. Until these messages and the status are written, the cluster reader's sends
// to the client wait for drained, and the session stays reserved, so another client
// cannot take it over. If the session cannot be attached to the client (see
// moveTerminalLocked), it is detached for the grace period instead.
//
// It returns true if the drain was successful and the client attached, or false if it failed.
func (m *Multiplexer) drainBufferedMessages(ctx context.Context, conn *Connection, key connectionKey) bool {
	clientConn := key.client

	m.mutex.Lock()
	conn.mu.Lock()

	if !m.moveTerminalLocked(ctx, conn, key) {
		conn.mu.Unlock()
		m.mutex.Unlock()
		m.handleTerminalFlushFailure(conn, nil)

		return false
	}

	tail := conn.buffer
	conn.buffer = nil
	conn.bufferBytes = 0
	conn.Client = clientConn
	conn.handshakeOwnerID = m.handshakeOwners[clientConn]
	conn.isFlushing = false
	drained := make(chan struct{})
	conn.drained = drained
	conn.Status.State = StateConnected
	conn.Status.LastMsg = time.Now()
	statusMsg, statusErr := conn.statusMessageLocked()
	isUpstreamClosed := conn.upstreamClosed
	upstreamErr := conn.upstreamErr
	conn.mu.Unlock()
	m.mutex.Unlock()

	// The write lock is taken without the session's lock, as a write to the replaced
	// client may hold it until the write times out, and other clients disconnecting
	// need the session's lock meanwhile. Output arriving in the meantime waits for
	// drained instead of the write lock, so it cannot get ahead of the tail.
	conn.writeMu.Lock()

	for i, bm := range tail {
		if err := clientConn.WriteJSON(m.createWrapperMessage(conn, bm.Type, bm.Data)); err != nil {
			conn.writeMu.Unlock()
			m.handleTerminalDrainFailure(conn, tail[i:])

			return false
		}
	}

	// Tell the client it is attached, as a new connection is told.
	if statusErr == nil {
		_ = clientConn.WriteJSON(statusMsg)
	}
	conn.writeMu.Unlock()

	m.finishDrain(conn)

	if isUpstreamClosed {
		// After a break the client attaches anew; after a normal end it is done.
		if upstreamErr != nil {
			m.sendClientErrorContext(context.Background(), clientConn,
				conn.ClusterID, conn.Path, conn.Query, conn.UserID, upstreamErr)
		} else {
			_ = m.sendCompleteMessage(conn, clientConn)
		}

		m.removeTerminal(conn)
	}

	return true
}

// moveTerminalLocked moves the subscription of the terminal session conn from the
// client it replaces, if any, to the client of key, and reports whether it did. It is
// refused once the client's request was canceled, as the client then left or closed
// the session, or once the session closed. The caller holds m.mutex and conn.mu.
func (m *Multiplexer) moveTerminalLocked(ctx context.Context, conn *Connection, key connectionKey) bool {
	if _, fenced := m.invalidatedClients[key.client]; fenced || ctx.Err() != nil || conn.closed {
		return false
	}

	if conn.Client != nil {
		replacedKey := m.createConnectionKey(conn.ClusterID, conn.Path, conn.UserID, conn.Client, conn.Query)
		if m.connections[replacedKey] == conn {
			delete(m.connections, replacedKey)
		}
	}

	m.connections[key] = conn
	m.forgetCompletedConnectionLocked(key)

	return true
}

// finishDrain ends a drain that wrote everything to its client.
func (m *Multiplexer) finishDrain(conn *Connection) {
	conn.mu.Lock()
	defer conn.mu.Unlock()

	conn.endDrainLocked()

	// The client may have disconnected during the drain, and the grace timer that
	// started then found the session still draining and left it.
	if conn.Client == nil && conn.cleanupTimer == nil && !conn.isFlushing {
		m.startCleanupTimer(conn)
	}
}

// endDrainLocked releases the session a drain reserved, and the output waiting for
// it. The caller holds conn.mu.
func (c *Connection) endDrainLocked() {
	if c.drained != nil {
		close(c.drained)
		c.drained = nil
	}
}

// handleTerminalDrainFailure detaches a client a drain could not write to, keeping
// the messages it did not get ahead of any the cluster reader buffered after them,
// e.g. after its own send to the client failed and detached it.
func (m *Multiplexer) handleTerminalDrainFailure(conn *Connection, unsent []bufferedMessage) {
	conn.mu.Lock()
	defer conn.mu.Unlock()

	conn.endDrainLocked()
	conn.Client = nil
	conn.Status.State = StateClosed
	conn.Status.LastMsg = time.Now()
	conn.Status.Error = ""
	conn.enforceBufferCaps(append([]bufferedMessage(nil), unsent...), true)

	m.startCleanupTimer(conn)
}

// handleTerminalMessages forwards a terminal's output to its client until its cluster
// stream ends. A terminal is not reconnected, so the end of its stream is handled here.
func (m *Multiplexer) handleTerminalMessages(conn *Connection) {
	defer m.endTerminalStream(conn)

	for {
		select {
		case <-conn.Done:
			return
		default:
		}

		messageType, message, err := conn.WSConn.ReadMessage()
		if err != nil {
			if !websocket.IsCloseError(err, websocket.CloseNormalClosure) {
				if !conn.IsClosed() {
					logger.Log(logger.LevelError, map[string]string{
						logFieldClusterID: conn.ClusterID,
						"userID":          conn.UserID,
					}, err, "reading terminal output")
				}

				conn.mu.Lock()
				conn.upstreamErr = err
				conn.mu.Unlock()
			}

			return
		}

		m.sendTerminalOutput(conn, messageType, message)
	}
}

// endTerminalStream handles the end of a terminal's cluster stream, whether it ended
// or broke.
func (m *Multiplexer) endTerminalStream(conn *Connection) {
	conn.mu.Lock()
	conn.upstreamClosed = true

	// The session was ended, e.g. by its grace timer, which closed this stream.
	// Keeping it for another grace period would only keep its output alive.
	if conn.closed {
		conn.mu.Unlock()

		return
	}

	// A client still draining is not attached yet, and its drain reports the end. A
	// detached session keeps the grace period it already has.
	if conn.Client == nil || conn.Status.State == StateClosed || conn.isFlushing {
		if conn.cleanupTimer == nil {
			m.startCleanupTimer(conn)
		}

		conn.mu.Unlock()

		logger.Log(logger.LevelInfo, map[string]string{
			logFieldClusterID: conn.ClusterID,
			"Path":            conn.Path,
		}, nil, "upstream terminal stream ended while client was disconnected; preserving buffered output for grace period")

		return
	}

	client := conn.Client
	upstreamErr := conn.upstreamErr
	drained := conn.drained

	// Claim the session, as the grace timer does, so a takeover cannot start while
	// it ends: its drain would find it closed and could not tell its client.
	if drained == nil {
		conn.isFlushing = true
	}
	conn.mu.Unlock()

	// The end, an error or that the session closed, waits for a drain still
	// writing to the client, so it follows that output, as the client ends the
	// session when it gets it.
	if drained != nil {
		<-drained

		// A takeover that started meanwhile, or a failed drain or send that detached
		// the client and kept the output it did not get, leaves the end to the drain
		// of the client attaching, which sees upstreamClosed.
		conn.mu.Lock()
		if conn.Client != client || conn.isFlushing || conn.drained != nil {
			conn.mu.Unlock()

			return
		}

		conn.isFlushing = true
		conn.mu.Unlock()
	}

	// A terminal stream that broke, rather than ended, is reported as an error,
	// so the client attaches again instead of treating the session as over.
	if upstreamErr != nil {
		conn.writeMu.Lock()
		m.sendClientErrorContext(context.Background(), client,
			conn.ClusterID, conn.Path, conn.Query, conn.UserID, upstreamErr)
		conn.writeMu.Unlock()
	}

	m.removeTerminal(conn)
}

func (m *Multiplexer) handleTerminalSendError(conn *Connection,
	failedClient *WSConnLock, sendErr error, messageType int, message []byte,
) {
	conn.mu.Lock()

	if conn.Client != failedClient {
		// The client was already detached, or another client took the session over:
		// keep the frame for the next client, or deliver it to the new one.
		conn.mu.Unlock()
		m.sendTerminalOutput(conn, messageType, message)

		return
	}

	conn.Client = nil
	conn.Status.State = StateClosed
	conn.Status.LastMsg = time.Now()
	conn.Status.Error = ""

	conn.enforceBufferCaps([]bufferedMessage{{Type: messageType, Data: message}}, false)

	logger.Log(logger.LevelInfo, map[string]string{
		logFieldClusterID: conn.ClusterID,
		"Path":            conn.Path,
	}, sendErr, "client connection lost; buffering terminal output")

	m.startCleanupTimer(conn)
	conn.mu.Unlock()
}

// sendTerminalOutput sends a frame of terminal output to the attached client, or
// buffers it while no client is attached or one is taking the session over.
func (m *Multiplexer) sendTerminalOutput(conn *Connection, messageType int, message []byte) {
	// Decide and enqueue under one lock so a reconnect cannot attach and finish
	// draining between the check and the append, which would strand this frame.
	conn.mu.Lock()
	if conn.Client == nil || conn.isFlushing {
		conn.enforceBufferCaps([]bufferedMessage{{Type: messageType, Data: message}}, false)
		conn.mu.Unlock()

		return
	}

	if drained := conn.drained; drained != nil {
		conn.mu.Unlock()

		// Follow the output the drain is writing to the client.
		<-drained
		m.sendTerminalOutput(conn, messageType, message)

		return
	}

	client := conn.Client
	attachment := conn.attachment.Load()
	conn.mu.Unlock()

	m.writeTerminalOutput(conn, client, attachment, messageType, message)
}

// writeTerminalOutput writes a frame to the client sendTerminalOutput picked for it
// when the session's attachment was attachment. If a takeover started since, the
// client may be the one it replaced, which can still accept the write, losing the
// frame, so the frame is sent again to the client attached or attaching now. The
// cluster reader reads one frame at a time, so this frame is still the newest. A
// takeover starting after the check waits for the write lock to write to its client,
// so the frame reaches the old client first, like output sent before the takeover.
func (m *Multiplexer) writeTerminalOutput(
	conn *Connection,
	client *WSConnLock,
	attachment uint64,
	messageType int,
	message []byte,
) {
	dataMsg := m.createWrapperMessage(conn, messageType, message)

	conn.writeMu.Lock()
	if conn.attachment.Load() != attachment {
		conn.writeMu.Unlock()
		m.sendTerminalOutput(conn, messageType, message)

		return
	}

	err := client.WriteJSON(dataMsg)
	conn.writeMu.Unlock()

	if err != nil {
		m.handleTerminalSendError(conn, client, err, messageType, message)

		return
	}

	conn.mu.Lock()
	conn.Status.LastMsg = time.Now()
	conn.mu.Unlock()
}

// removeTerminal ends the terminal session conn: it is no longer found to reattach to,
// the subscriptions mapped to it are removed, and its buffered output is released.
func (m *Multiplexer) removeTerminal(conn *Connection) {
	m.mutex.Lock()
	m.forgetTerminalLocked(conn)

	// ponytail: scans every subscription, as a client a takeover replaced can still map
	// its key to the session; index subscriptions by connection if this shows in profiles.
	for key, registered := range m.connections {
		if registered == conn {
			delete(m.connections, key)
			m.forgetCompletedConnectionLocked(key)
		}
	}
	m.mutex.Unlock()

	conn.mu.Lock()
	if conn.cleanupTimer != nil {
		conn.cleanupTimer.Stop()
		conn.cleanupTimer = nil
	}
	conn.mu.Unlock()

	conn.safeClose()

	conn.mu.Lock()
	conn.buffer = nil
	conn.bufferBytes = 0
	conn.mu.Unlock()
}

// startCleanupTimer starts the grace period cleanup timer for a disconnected terminal
// connection. cleanupTimer is set only while a timer is pending. The caller must hold
// conn.mu.Lock().
func (m *Multiplexer) startCleanupTimer(conn *Connection) {
	if conn.cleanupTimer != nil {
		conn.cleanupTimer.Stop()
		conn.cleanupTimer = nil
	}

	var timer *time.Timer

	timer = time.AfterFunc(m.terminalGracePeriod, func() {
		conn.mu.Lock()
		if conn.cleanupTimer != timer {
			conn.mu.Unlock()
			return
		}

		// The state can be an error, e.g. from a failed write to the cluster, so only
		// whether a client is attached or attaching decides.
		stillDisconnected := conn.Client == nil && !conn.isFlushing && conn.drained == nil
		if !stillDisconnected {
			// A session without a client attached afterwards starts a new timer.
			conn.cleanupTimer = nil
			conn.mu.Unlock()

			return
		}

		// Claim the session, so a concurrent reconnect cannot attach after the timer
		// decided to clean it up.
		conn.isFlushing = true
		conn.cleanupTimer = nil
		conn.mu.Unlock()

		m.removeTerminal(conn)
	})
	conn.cleanupTimer = timer
}

// enforceBufferCaps enforces the maximum frame count limit (1000) and byte size limit (5MB) on the buffer.
// It drops the oldest messages if limits are exceeded.
func (c *Connection) enforceBufferCaps(newMessages []bufferedMessage, prepend bool) {
	for _, bm := range newMessages {
		c.bufferBytes += len(bm.Data)
	}

	if prepend {
		c.buffer = append(newMessages, c.buffer...)
	} else {
		c.buffer = append(c.buffer, newMessages...)
	}

	if len(c.buffer) > 1000 {
		droppedCount := len(c.buffer) - 1000
		for i := 0; i < droppedCount; i++ {
			c.bufferBytes -= len(c.buffer[i].Data)
		}

		// Reslicing keeps the dropped frames in the backing array, so clear them.
		clear(c.buffer[:droppedCount])
		c.buffer = c.buffer[droppedCount:]
	}

	const maxBytes = 5 * 1024 * 1024

	startIndex := 0
	for startIndex < len(c.buffer) && c.bufferBytes > maxBytes {
		c.bufferBytes -= len(c.buffer[startIndex].Data)
		startIndex++
	}

	if startIndex > 0 {
		clear(c.buffer[:startIndex])
		c.buffer = c.buffer[startIndex:]
	}
}
