package auth

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/telemetry"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"golang.org/x/oauth2"
	"golang.org/x/sync/singleflight"
)

type ownerTTLRecordingCache struct {
	cache.Cache[interface{}]
	setTTLs    map[string]time.Duration
	updateTTLs map[string]time.Duration
}

func (c *ownerTTLRecordingCache) SetWithTTL(
	ctx context.Context,
	key string,
	value interface{},
	ttl time.Duration,
) error {
	c.setTTLs[key] = ttl

	return c.Cache.SetWithTTL(ctx, key, value, ttl)
}

func (c *ownerTTLRecordingCache) UpdateTTL(ctx context.Context, key string, ttl time.Duration) error {
	c.updateTTLs[key] = ttl

	return c.Cache.UpdateTTL(ctx, key, ttl)
}

func TestPendingRecoveryRetainsAndThenExpiresRefreshOwner(t *testing.T) {
	const (
		token       = "PENDING_OWNER"
		chain       = "pending-owner-chain"
		destination = "pending-owner\x00base"
		issuerURL   = "https://issuer.example"
	)

	base := cache.New[interface{}]()

	t.Cleanup(func() { require.NoError(t, base.Close()) })

	recording := &ownerTTLRecordingCache{
		Cache:      base,
		setTTLs:    make(map[string]time.Duration),
		updateTTLs: make(map[string]time.Duration),
	}
	result := &tokenRefreshResult{
		chainID:     chain,
		generation:  refreshGeneration.Add(1),
		sourceToken: token,
	}
	result.markPendingCookieDelivery(destination)

	require.NoError(t, updateOIDCRefreshOwnerAfterRefresh(
		t.Context(),
		recording,
		token,
		"client",
		issuerURL,
		time.Hour,
		result,
	))
	assert.Equal(t, time.Hour, recording.setTTLs[oidcOwnerKeyPrefix+token])
	assert.Empty(t, recording.updateTTLs)

	result.completeCookieDeliveryAndRetire(
		recording,
		recoveryTokenKeyPrefix+token,
		destination,
	)
	assert.Equal(t, oldTokenTTL, recording.updateTTLs[oidcOwnerKeyPrefix+token])
}

func TestRetainedRecoveryRenewsOwnerWithoutExpiringCurrentToken(t *testing.T) {
	const (
		token     = "CURRENT_TOKEN"
		issuerURL = "https://issuer.example"
	)

	base := cache.New[interface{}]()

	t.Cleanup(func() { require.NoError(t, base.Close()) })

	recording := &ownerTTLRecordingCache{
		Cache:      base,
		setTTLs:    make(map[string]time.Duration),
		updateTTLs: make(map[string]time.Duration),
	}
	recovery := &tokenRefreshResult{
		token:       &oauth2.Token{AccessToken: token, Expiry: time.Now().Add(time.Hour)},
		sourceToken: token,
	}
	require.NoError(t, base.Set(
		t.Context(),
		recoveryTokenKeyPrefix+token,
		recovery,
	))

	require.NoError(t, retainValidatedRecoveryOwner(
		t.Context(),
		recording,
		token,
		"client",
		issuerURL,
		time.Hour,
	))
	assert.Equal(t, time.Hour, recording.setTTLs[oidcOwnerKeyPrefix+token])

	recovery.retireRecovery(recording, recoveryTokenKeyPrefix+token)
	assert.NotContains(t, recording.updateTTLs, oidcOwnerKeyPrefix+token)
}

func TestCookieDeliveryStateExpiresOnlyAfterIdle(t *testing.T) {
	const (
		chain       = "idle-expiry-chain"
		destination = "cluster\x00base"
	)

	key := cookieDeliveryKey(chain, destination)
	latestCookieDelivery.Delete(key)
	t.Cleanup(func() { latestCookieDelivery.Delete(key) })

	result := &tokenRefreshResult{
		token:        &oauth2.Token{AccessToken: "token"},
		cookieClaims: &sync.Map{},
		chainID:      chain,
		generation:   refreshGeneration.Add(1),
	}

	delivery, claimed := result.claimCookieWrite(context.Background(), destination)
	if !claimed {
		t.Fatal("expected delivery claim")
	}

	const idleTTL = 20 * time.Millisecond

	scheduleCookieDeliveryCleanupAfter(key, delivery.state, idleTTL)
	time.Sleep(3 * idleTTL)

	if _, ok := latestCookieDelivery.Load(key); !ok {
		t.Fatal("active delivery state expired before its reference was released")
	}

	delivery.finish(false)
	requireEventually(t, 500*time.Millisecond, func() bool {
		_, ok := latestCookieDelivery.Load(key)

		return !ok
	})
}

func TestCanceledUntrackedDeliveryReleasesAuthNotification(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())

	result := &tokenRefreshResult{chainID: "canceled-untracked-notification"}
	notification := result.claimAuthNotification(t.Context(), "destination")
	require.NotNil(t, notification)

	delivery := &cookieDelivery{
		result:           result,
		authNotification: notification,
		authDestination:  "destination",
		authHeader:       http.Header{authChangeHeader: {"1"}},
	}
	writer := &refreshResponseWriter{
		ResponseWriter: httptest.NewRecorder(),
		delivery:       delivery,
		ctx:            ctx,
	}

	cancel()

	assert.False(t, writer.prepareUntrackedDelivery())

	_, retained := result.authNotifications.Load("destination")
	assert.False(t, retained)
	assert.Empty(t, delivery.authHeader.Get(authChangeHeader))
}

func TestCanceledUntrackedDeliveryAbortsAfterStaging(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	result := &tokenRefreshResult{
		token:        &oauth2.Token{AccessToken: "token"},
		chainID:      "canceled-after-staging",
		generation:   refreshGeneration.Add(1),
		cookieClaims: &sync.Map{},
	}
	delivery := &cookieDelivery{
		result:          result,
		needsAuthChange: true,
		authDestination: "destination",
		stage: func() error {
			cancel()

			return nil
		},
	}
	writer := &refreshResponseWriter{
		ResponseWriter: httptest.NewRecorder(),
		delivery:       delivery,
		ctx:            ctx,
	}

	assert.False(t, writer.prepareUntrackedDelivery())
	assert.Empty(t, writer.Header().Get(authChangeHeader))

	_, retained := result.authNotifications.Load("destination")
	assert.False(t, retained)
}

func TestUntrackedDeliveryRejectsLatestRefreshWithMismatchedPolicy(t *testing.T) {
	const chain = "mixed-policy-header-only"

	latestRefreshByChain.Delete(refreshStateKey{chainID: chain})
	t.Cleanup(func() { latestRefreshByChain.Delete(refreshStateKey{chainID: chain}) })

	expected := refreshValidationPolicy{
		clientID:  "client",
		tokenType: "access_token",
		endpoint:  "https://issuer.example",
	}
	original := &tokenRefreshResult{
		token:            &oauth2.Token{AccessToken: "VALID"},
		validationPolicy: &expected,
		chainID:          chain,
		generation:       refreshGeneration.Add(1),
		lifetime:         time.Hour,
	}
	insecure := expected
	insecure.skipTLSVerify = true
	latest := &tokenRefreshResult{
		token:            &oauth2.Token{AccessToken: "INSECURE"},
		validationPolicy: &insecure,
		chainID:          chain,
		generation:       refreshGeneration.Add(1),
		lifetime:         time.Hour,
	}
	recordLatestRefreshResult(chain, latest)

	delivery := &cookieDelivery{
		result:         original,
		expectedPolicy: &expected,
		refreshState:   retainActiveRefreshState(chain, nil),
		useAccessToken: true,
	}
	writer := &refreshResponseWriter{
		ResponseWriter: httptest.NewRecorder(),
		delivery:       delivery,
		ctx:            t.Context(),
	}
	t.Cleanup(func() { delivery.finish(false) })

	require.True(t, writer.prepareUntrackedDelivery())
	writer.commitStatus()
	assert.Same(t, original, delivery.result)
	assert.Equal(t, "Bearer VALID", writer.Header().Get("Authorization"))
}

func TestFailedNotificationOwnerHandsOffToHeaderOnlyFollower(t *testing.T) {
	result := &tokenRefreshResult{chainID: "notification-handoff"}
	owner := &cookieDelivery{
		result:          result,
		needsAuthChange: true,
		authDestination: "destination",
	}
	ownerHeader := make(http.Header)
	owner.stageAuthNotification(t.Context(), ownerHeader)
	require.NotNil(t, owner.authNotification)

	follower := &cookieDelivery{
		result:          result,
		needsAuthChange: true,
		authDestination: "destination",
	}
	followerHeader := make(http.Header)
	followerDone := make(chan struct{})

	go func() {
		follower.stageAuthNotification(t.Context(), followerHeader)
		close(followerDone)
	}()

	select {
	case <-followerDone:
		t.Fatal("follower committed before the earlier claim finished")
	case <-time.After(20 * time.Millisecond):
	}

	owner.finish(false)

	select {
	case <-followerDone:
	case <-time.After(time.Second):
		t.Fatal("follower did not receive the released notification")
	}

	assert.Equal(t, "1", followerHeader.Get(authChangeHeader))
	require.NotNil(t, follower.authNotification)
	follower.finish(true)
}

func TestCookieDeliveryStateCoordinatesParallelVersions(t *testing.T) {
	state := &cookieDeliveryState{gate: make(chan struct{}, 1)}
	firstGeneration := refreshGeneration.Add(1)

	first := state.cookieVersionFor(100, firstGeneration)
	parallel := state.cookieVersionFor(100, firstGeneration)
	assert.Equal(t, first, parallel)

	relogin := state.cookieVersionFor(200, firstGeneration)
	assert.NotEqual(t, first, relogin)
	assert.Equal(t, relogin, state.cookieVersionFor(100, firstGeneration))

	successor := state.cookieVersionFor(200, firstGeneration+1)
	assert.NotEqual(t, relogin, successor)
	assert.Equal(t, successor, state.cookieVersionFor(200, firstGeneration+1))

	latest := state.cookieVersionFor(200, firstGeneration+2)
	delayed := state.cookieVersionFor(100, firstGeneration+3)

	assert.Greater(t, latest, successor)
	assert.Greater(t, delayed, latest)
	assert.Equal(t, delayed, state.cookieVersionFor(100, firstGeneration+3))
}

func TestCachedRefreshReinstallsCookieAboveNewLoginCutoff(t *testing.T) {
	const destination = "cluster\x00base"

	result := &tokenRefreshResult{
		cookieClaims: &sync.Map{},
		chainID:      "reinstalled-login-refresh",
		generation:   refreshGeneration.Add(1),
	}
	owner, claimed := result.claimCookieWrite(t.Context(), destination)
	require.True(t, claimed)

	owner.cookieEpoch = 100
	owner.cookieVersion = owner.state.cookieVersionFor(owner.cookieEpoch, result.generation)
	owner.finish(false)

	follower, claimed := result.claimCookieWrite(t.Context(), destination)
	require.True(t, claimed)

	follower.cookieEpoch = 200
	follower.cookieVersion = follower.state.cookieVersionFor(follower.cookieEpoch, result.generation)

	t.Cleanup(func() { follower.finish(false) })

	assert.Greater(t, follower.cookieVersion, follower.cookieEpoch)
	assert.NotEqual(t, owner.cookieVersion, follower.cookieVersion)
}

func TestRefreshCleanupRetainsPendingBrowserIntent(t *testing.T) {
	const chain = "pending-intent-cleanup"

	stateKey := refreshStateKey{chainID: chain}
	latestRefreshByChain.Delete(stateKey)
	t.Cleanup(func() { latestRefreshByChain.Delete(stateKey) })

	require.True(t, recordPendingCookieDelivery(chain, "cluster", "old"))
	state := currentLatestRefreshState(chain)
	require.NotNil(t, state)

	assert.Greater(
		t,
		state.recoveryDeadline.Load(),
		time.Now().Add(refreshTimeout).UnixNano(),
	)

	runLatestRefreshCleanup(stateKey, state, time.Millisecond)
	_, retained := latestRefreshByChain.Load(stateKey)
	assert.True(t, retained)
}

func TestSuccessorRefreshExtendsPreviousRecoveryDeadline(t *testing.T) {
	const chain = "successor-recovery-deadline"

	stateKey := refreshStateKey{chainID: chain}
	latestRefreshByChain.Delete(stateKey)
	t.Cleanup(func() { latestRefreshByChain.Delete(stateKey) })

	previous := &tokenRefreshResult{
		chainID:    chain,
		generation: refreshGeneration.Add(1),
		lifetime:   time.Hour,
	}
	recordLatestRefreshResult(chain, previous)
	recordPendingCookieDelivery(chain, "cluster", previous.sourceToken)

	shortDeadline := time.Now().Add(time.Second).UnixNano()
	state := currentLatestRefreshState(chain)
	require.NotNil(t, state)
	state.recoveryDeadline.Store(shortDeadline)
	previous.recoveryDeadline.Store(shortDeadline)

	successor := &tokenRefreshResult{
		chainID:    chain,
		generation: refreshGeneration.Add(1),
		lifetime:   time.Hour,
	}
	recordLatestRefreshResult(chain, successor)

	assert.Greater(t, state.recoveryDeadline.Load(), time.Now().Add(59*time.Minute).UnixNano())
	assert.Greater(t, successor.recoveryDeadline.Load(), time.Now().Add(59*time.Minute).UnixNano())
}

func TestRefreshCookieDestinationScopesHostnames(t *testing.T) {
	const cluster = "shared-session"

	firstRequest := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/"+cluster, nil)
	firstRequest.Host = "FIRST.example.test:8443"
	secondRequest := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/"+cluster, nil)
	secondRequest.Host = "second.example.test"

	firstDestination := refreshCookieDestination(RefreshAndSetTokenParams{
		Request: firstRequest,
		Cluster: cluster,
	})
	secondDestination := refreshCookieDestination(RefreshAndSetTokenParams{
		Request: secondRequest,
		Cluster: cluster,
	})
	firstRequest.Host = "first.example.test:9443"
	normalizedFirst := refreshCookieDestination(RefreshAndSetTokenParams{
		Request: firstRequest,
		Cluster: cluster,
	})

	assert.Equal(t, firstDestination, normalizedFirst)
	assert.NotEqual(t, firstDestination, secondDestination)

	result := &tokenRefreshResult{
		cookieClaims: &sync.Map{},
		chainID:      "shared-host-session",
		generation:   refreshGeneration.Add(1),
	}
	firstDelivery, firstClaimed := result.claimCookieWrite(t.Context(), firstDestination)
	secondDelivery, secondClaimed := result.claimCookieWrite(t.Context(), secondDestination)
	require.True(t, firstClaimed)
	require.True(t, secondClaimed)
	assert.NotSame(t, firstDelivery.state, secondDelivery.state)

	firstDelivery.finish(false)
	secondDelivery.finish(false)
}

//nolint:funlen // The deterministic upgrade test coordinates hijacking, flushing, and cookie commit.
func TestRefreshResponseWriterHijackCommitsAfterUpgradeWrite(t *testing.T) {
	chain := "hijack-commit-chain"
	destination := "cluster\x00base"
	latestCookieDelivery.Delete(cookieDeliveryKey(chain, destination))

	result := &tokenRefreshResult{
		token:        &oauth2.Token{AccessToken: "token"},
		cookieClaims: &sync.Map{},
		chainID:      chain,
		generation:   refreshGeneration.Add(1),
	}

	delivery, claimed := result.claimCookieWrite(context.Background(), destination)
	if !claimed {
		t.Fatal("expected delivery claim")
	}

	rawServerConn, clientConn := net.Pipe()
	serverConn := &deadlineRecordingConn{Conn: rawServerConn}

	t.Cleanup(func() {
		_ = serverConn.Close()
		_ = clientConn.Close()
	})

	upgrade := make(chan string, 1)

	go func() {
		payload, _ := io.ReadAll(clientConn)
		upgrade <- string(payload)
	}()

	underlying := &hijackResponseWriter{
		ResponseRecorder: httptest.NewRecorder(),
		hijack: func() (net.Conn, *bufio.ReadWriter, error) {
			return serverConn, bufio.NewReadWriter(
				bufio.NewReader(serverConn),
				bufio.NewWriter(serverConn),
			), nil
		},
	}
	delivery.stage = func() error {
		underlying.Header().Add("Set-Cookie", "headlamp-auth-cluster.0=new")

		delivery.setCookies = []string{"headlamp-auth-cluster.0=new"}

		return nil
	}
	writer := &refreshResponseWriter{
		ResponseWriter: underlying,
		delivery:       delivery,
		ctx:            context.Background(),
	}

	_, rw, err := writer.Hijack()
	if err != nil {
		t.Fatalf("Hijack failed: %v", err)
	}

	if delivery.finished.Load() {
		t.Fatal("delivery committed before upgrade headers were written")
	}

	if serverConn.writeDeadline.IsZero() {
		t.Fatal("hijacked connection did not receive a write deadline")
	}

	_, err = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\n")
	require.NoError(t, err)

	if delivery.finished.Load() {
		t.Fatal("delivery committed while the complete response remained buffered")
	}

	_, err = rw.WriteString(
		"X-Large: " + strings.Repeat("x", 16*1024) + "\r\n",
	)
	require.NoError(t, err)

	if delivery.finished.Load() {
		t.Fatal("delivery committed before the complete upgrade header block")
	}

	_, err = io.WriteString(
		rw,
		"Set-Cookie: "+underlying.Header().Get("Set-Cookie")+"\r\n\r\n",
	)
	if err != nil {
		t.Fatalf("writing buffered upgrade response failed: %v", err)
	}

	if delivery.finished.Load() {
		t.Fatal("delivery committed before the outer buffered writer was flushed")
	}

	if err := rw.Flush(); err != nil {
		t.Fatalf("flushing upgrade response failed: %v", err)
	}

	if !delivery.finished.Load() {
		t.Fatal("delivery was not committed after upgrade headers were flushed")
	}

	if !serverConn.writeDeadline.IsZero() {
		t.Fatal("hijacked connection retained its write deadline after commit")
	}

	_ = serverConn.Close()

	payload := <-upgrade
	if !strings.Contains(payload, "101 Switching Protocols") ||
		!strings.Contains(payload, "Set-Cookie: headlamp-auth-cluster.0=new") {
		t.Fatalf("upgrade response missing expected headers: %q", payload)
	}
}

func TestRefreshDeliverySkipsFlushAfterImmediateHijackReturn(t *testing.T) {
	const (
		chain       = "immediate-hijack-return-chain"
		destination = "cluster\x00base"
	)

	previousTimeout := cookieDeliveryWriteTimeout
	cookieDeliveryWriteTimeout = 20 * time.Millisecond

	t.Cleanup(func() { cookieDeliveryWriteTimeout = previousTimeout })

	result := &tokenRefreshResult{
		token:        &oauth2.Token{AccessToken: "token"},
		cookieClaims: &sync.Map{},
		chainID:      chain,
		generation:   refreshGeneration.Add(1),
	}
	delivery, claimed := result.claimCookieWrite(t.Context(), destination)
	require.True(t, claimed)

	rawServerConn, clientConn := net.Pipe()

	t.Cleanup(func() {
		_ = rawServerConn.Close()
		_ = clientConn.Close()
	})

	recorder := httptest.NewRecorder()
	underlying := &hijackResponseWriter{
		ResponseRecorder: recorder,
		hijack: func() (net.Conn, *bufio.ReadWriter, error) {
			return rawServerConn, bufio.NewReadWriter(
				bufio.NewReader(rawServerConn),
				bufio.NewWriter(rawServerConn),
			), nil
		},
	}

	var hijacked net.Conn

	serveWithRefreshDelivery(
		t.Context(),
		underlying,
		httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/test", nil),
		http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			conn, _, err := w.(http.Hijacker).Hijack()
			require.NoError(t, err)

			hijacked = conn
		}),
		delivery,
	)

	assert.False(t, delivery.finished.Load())
	assert.False(t, recorder.Flushed)
	requireEventually(t, time.Second, delivery.finished.Load)
	assert.NoError(t, hijacked.Close())
}

//nolint:funlen // Coordinates a delayed upgrade across two refresh generations.
func TestDelayedHeaderOnlyHijackUsesLatestGeneration(t *testing.T) {
	const chain = "header-only-upgrade-chain"

	stateKey := refreshStateKey{chainID: chain}
	latestRefreshByChain.Delete(stateKey)
	t.Cleanup(func() { latestRefreshByChain.Delete(stateKey) })

	policy := refreshValidationPolicy{
		clientID:  "client",
		tokenType: "access_token",
		endpoint:  "https://issuer.example",
	}
	initial := &tokenRefreshResult{
		token: &oauth2.Token{
			AccessToken: "B",
			Expiry:      time.Now().Add(time.Hour),
		},
		validationPolicy: &policy,
		chainID:          chain,
		generation:       refreshGeneration.Add(1),
	}
	recordLatestRefreshResult(chain, initial)

	delivery := &cookieDelivery{
		result: initial,
		responseHeaders: http.Header{
			"Authorization": {"Bearer B"},
		},
		expectedPolicy: &policy,
		useAccessToken: true,
	}
	latest := &tokenRefreshResult{
		token: &oauth2.Token{
			AccessToken: "C",
			Expiry:      time.Now().Add(time.Hour),
		},
		validationPolicy: &policy,
		chainID:          chain,
		generation:       refreshGeneration.Add(1),
	}
	recordLatestRefreshResult(chain, latest)

	rawServerConn, clientConn := net.Pipe()

	t.Cleanup(func() {
		_ = rawServerConn.Close()
		_ = clientConn.Close()
	})

	underlying := &hijackResponseWriter{
		ResponseRecorder: httptest.NewRecorder(),
		hijack: func() (net.Conn, *bufio.ReadWriter, error) {
			return rawServerConn, bufio.NewReadWriter(
				bufio.NewReader(rawServerConn),
				bufio.NewWriter(rawServerConn),
			), nil
		},
	}
	writer := &refreshResponseWriter{
		ResponseWriter: underlying,
		delivery:       delivery,
		ctx:            t.Context(),
	}

	conn, _, err := writer.Hijack()
	require.NoError(t, err)
	assert.Equal(t, "Bearer C", underlying.Header().Get("Authorization"))
	assert.Equal(t, "private, no-store", underlying.Header().Get("Cache-Control"))
	require.NoError(t, conn.Close())
}

func TestRefreshResponseWriterDefersContentDetectionForEmptyWrite(t *testing.T) {
	const (
		chain       = "empty-write-chain"
		destination = "cluster\x00base"
	)

	result := &tokenRefreshResult{
		token:        &oauth2.Token{AccessToken: "token"},
		cookieClaims: &sync.Map{},
		chainID:      chain,
		generation:   refreshGeneration.Add(1),
	}
	delivery, claimed := result.claimCookieWrite(t.Context(), destination)
	require.True(t, claimed)

	recorder := httptest.NewRecorder()
	writer := &refreshResponseWriter{
		ResponseWriter: recorder,
		delivery:       delivery,
		ctx:            t.Context(),
	}

	written, err := writer.Write(nil)
	require.NoError(t, err)
	assert.Zero(t, written)
	assert.Empty(t, recorder.Header().Get("Content-Type"))
	assert.False(t, writer.headerWritten)
	assert.False(t, delivery.finished.Load())

	_, err = writer.Write([]byte("<html><body>content</body></html>"))
	require.NoError(t, err)
	assert.Equal(t, "text/html; charset=utf-8", recorder.Header().Get("Content-Type"))
	assert.True(t, delivery.finished.Load())
}

func TestRefreshResponseWriterIgnoresInformationalStatusAfterFinalSelection(t *testing.T) {
	underlying := &recordingHeaderResponseWriter{
		ResponseRecorder: httptest.NewRecorder(),
	}
	writer := &refreshResponseWriter{
		ResponseWriter: underlying,
		delivery:       &cookieDelivery{},
		ctx:            t.Context(),
	}

	writer.WriteHeader(http.StatusOK)
	writer.WriteHeader(http.StatusEarlyHints)

	assert.Zero(t, underlying.writeHeaderCalls)
	require.NoError(t, writer.FlushError())
	assert.Equal(t, 1, underlying.writeHeaderCalls)
	assert.Equal(t, http.StatusOK, underlying.Code)
}

func TestRefreshResponseWriterRestagesNotificationAfterEarlyHints(t *testing.T) {
	result := &tokenRefreshResult{
		token:        &oauth2.Token{AccessToken: "token"},
		chainID:      "early-hints-notification",
		generation:   refreshGeneration.Add(1),
		cookieClaims: &sync.Map{},
	}
	delivery := &cookieDelivery{
		result:          result,
		needsAuthChange: true,
		authDestination: "destination",
	}
	underlying := &informationalHeaderResetWriter{
		ResponseRecorder: httptest.NewRecorder(),
	}
	writer := &refreshResponseWriter{
		ResponseWriter: underlying,
		delivery:       delivery,
		ctx:            t.Context(),
	}

	require.True(t, writer.prepareUntrackedDelivery())
	writer.WriteHeader(http.StatusEarlyHints)
	assert.Empty(t, underlying.Header().Get(authChangeHeader))

	writer.WriteHeader(http.StatusOK)
	require.NoError(t, writer.FlushError())
	assert.Equal(t, "1", underlying.Result().Header.Get(authChangeHeader))
	assert.Equal(t, []int{http.StatusEarlyHints}, underlying.informational)
}

type informationalHeaderResetWriter struct {
	*httptest.ResponseRecorder
	informational []int
}

func (w *informationalHeaderResetWriter) WriteHeader(statusCode int) {
	if statusCode >= 100 && statusCode < 200 {
		w.informational = append(w.informational, statusCode)
		clear(w.Header())

		return
	}

	w.ResponseRecorder.WriteHeader(statusCode)
}

func TestHijackedOversizedHeaderReleasesUndeliveredClaim(t *testing.T) {
	const (
		chain       = "oversized-hijack-chain"
		destination = "cluster\x00base"
	)

	result := &tokenRefreshResult{
		cookieClaims: &sync.Map{},
		chainID:      chain,
		generation:   refreshGeneration.Add(1),
	}
	delivery, claimed := result.claimCookieWrite(context.Background(), destination)
	require.True(t, claimed)

	t.Cleanup(func() { delivery.finish(false) })

	claimKey := fmt.Sprintf("%d\x00%s", result.generation, destination)
	result.cookieClaims.Store(claimKey, struct{}{})

	delivery.acquired = true

	rawServerConn, clientConn := net.Pipe()
	serverConn := &deadlineRecordingConn{Conn: rawServerConn}

	t.Cleanup(func() {
		_ = serverConn.Close()
		_ = clientConn.Close()
	})

	commit := &hijackedCommitState{
		delivery: delivery,
		conn:     serverConn,
	}
	commit.observe([]byte(strings.Repeat("x", http.DefaultMaxHeaderBytes+1)))

	assert.True(t, delivery.finished.Load())
	assert.True(t, commit.headerDone)
	assert.Nil(t, commit.headers)
	assert.True(t, serverConn.writeDeadline.IsZero())

	_, claimRemains := result.cookieClaims.Load(claimKey)
	assert.False(t, claimRemains)
}

func TestRefreshResponseWriterHijackCommitsBufferedSwitchingProtocols(t *testing.T) {
	chain := "buffered-101-chain"
	destination := "cluster\x00base"
	latestCookieDelivery.Delete(cookieDeliveryKey(chain, destination))

	result := &tokenRefreshResult{
		token:        &oauth2.Token{AccessToken: "token"},
		cookieClaims: &sync.Map{},
		chainID:      chain,
		generation:   refreshGeneration.Add(1),
	}
	delivery, claimed := result.claimCookieWrite(context.Background(), destination)
	require.True(t, claimed)

	rawServerConn, clientConn := net.Pipe()
	serverConn := &deadlineRecordingConn{Conn: rawServerConn}

	t.Cleanup(func() {
		_ = serverConn.Close()
		_ = clientConn.Close()
	})

	underlying := &hijackResponseWriter{
		ResponseRecorder: httptest.NewRecorder(),
		hijack: func() (net.Conn, *bufio.ReadWriter, error) {
			return serverConn, bufio.NewReadWriter(
				bufio.NewReader(serverConn),
				bufio.NewWriter(serverConn),
			), nil
		},
	}
	writer := &refreshResponseWriter{
		ResponseWriter: underlying,
		delivery:       delivery,
		ctx:            context.Background(),
	}
	writer.WriteHeader(http.StatusSwitchingProtocols)
	require.NoError(t, writer.FlushError())

	conn, readWriter, err := writer.Hijack()
	require.NoError(t, err)
	assert.True(t, delivery.finished.Load())
	assert.Equal(t, http.StatusSwitchingProtocols, underlying.Code)
	assert.Same(t, serverConn, conn)
	assert.True(t, serverConn.writeDeadline.IsZero())

	received := make(chan string, 1)
	go func() {
		payload := make([]byte, len("websocket-frame"))

		_, readErr := io.ReadFull(clientConn, payload)
		if readErr == nil {
			received <- string(payload)
		}
	}()

	_, err = readWriter.WriteString("websocket-frame")
	require.NoError(t, err)
	require.NoError(t, readWriter.Flush())
	assert.Equal(t, "websocket-frame", <-received)
}

func TestRefreshResponseWriterStagesCookieAgainstCommittedHeaderSnapshot(t *testing.T) {
	const (
		chain       = "post-status-auth-cookie-chain"
		cluster     = "post-status"
		destination = cluster + "\x00"
	)

	key := cookieDeliveryKey(chain, destination)
	latestCookieDelivery.Delete(key)
	t.Cleanup(func() { latestCookieDelivery.Delete(key) })

	result := &tokenRefreshResult{
		token:        &oauth2.Token{AccessToken: "NEW"},
		cookieClaims: &sync.Map{},
		chainID:      chain,
		generation:   refreshGeneration.Add(1),
	}
	delivery, claimed := result.claimCookieWrite(context.Background(), destination)
	require.True(t, claimed)

	underlying := httptest.NewRecorder()
	writer := &refreshResponseWriter{
		ResponseWriter: underlying,
		delivery:       delivery,
		ctx:            context.Background(),
	}
	request := httptest.NewRequestWithContext(
		context.Background(),
		http.MethodGet,
		"/clusters/"+cluster,
		nil,
	)
	params := RefreshAndSetTokenParams{
		Writer:           underlying,
		Request:          request,
		Cluster:          cluster,
		TelemetryHandler: &telemetry.RequestHandler{},
		SessionTTL:       3600,
	}
	delivery.stage = stageRefreshCookies(params, result.token, "NEW", delivery)

	writer.WriteHeader(http.StatusAccepted)
	writer.Header().Add("Set-Cookie", "headlamp-auth-"+cluster+".0=downstream")

	_, err := writer.Write([]byte("ok"))
	require.NoError(t, err)

	response := underlying.Result()

	t.Cleanup(func() { _ = response.Body.Close() })

	authCookies := response.Cookies()
	require.NotEmpty(t, authCookies)
	assert.NotEqual(t, "downstream", authCookies[0].Value)
	assert.True(t, delivery.finished.Load())
}

func TestDeferredRefreshUsesSnapshottedCookiesForMigrationCleanup(t *testing.T) {
	const (
		chain       = "snapshotted-cookie-cleanup"
		cluster     = "snapshot"
		destination = cluster + "\x00\x00"
	)

	result := &tokenRefreshResult{
		token:        &oauth2.Token{AccessToken: "NEW"},
		cookieClaims: &sync.Map{},
		chainID:      chain,
		generation:   refreshGeneration.Add(1),
	}
	delivery, claimed := result.claimCookieWrite(t.Context(), destination)
	require.True(t, claimed)

	delivery.cookieVersion = result.generation

	request := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodGet,
		"/clusters/"+cluster,
		nil,
	)
	request.AddCookie(&http.Cookie{
		Name:     "headlamp-auth-" + cluster + ".0",
		Value:    "OLD",
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})
	delivery.cookieRequest = request.Clone(t.Context())
	delivery.cookieRequest.Header = request.Header.Clone()
	request.Header.Del("Cookie")

	recorder := httptest.NewRecorder()
	params := RefreshAndSetTokenParams{
		Writer:             recorder,
		Request:            request,
		Cluster:            cluster,
		TelemetryHandler:   &telemetry.RequestHandler{},
		OIDCUseAccessToken: true,
		SessionTTL:         3600,
	}
	delivery.stage = stageRefreshCookies(params, result.token, "NEW", delivery)

	require.NoError(t, delivery.stage())
	assert.Contains(
		t,
		recorder.Header().Values("Set-Cookie"),
		"headlamp-auth-"+cluster+".0=; Path=/clusters/"+cluster+"; Max-Age=0; SameSite=Lax",
	)
	delivery.finish(false)
}

func TestRefreshCleanupRetainsCurrentLoginAfterExplicitReplacement(t *testing.T) {
	const cluster = "current-cleanup"

	request := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodGet,
		"https://example.test/clusters/"+cluster,
		nil,
	)
	request.AddCookie(&http.Cookie{
		Name:     "headlamp-auth-" + cluster + ".current.0",
		Value:    "old",
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})
	request.AddCookie(&http.Cookie{
		Name:     "headlamp-auth-" + cluster + ".v2.0",
		Value:    "new",
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})

	recorder := httptest.NewRecorder()

	clearOlderVersionedTokenCookies(recorder, request, cluster, "", 3)

	assert.NotContains(t, recorder.Header().Values("Set-Cookie"),
		"headlamp-auth-"+cluster+".current.0=; Path=/clusters/"+cluster+"; Max-Age=0; HttpOnly; Secure; SameSite=Strict")
}

func TestRefreshResponseWriterHijackFailureReleasesClaim(t *testing.T) {
	chain := "hijack-failure-chain"
	destination := "cluster\x00base"
	latestCookieDelivery.Delete(cookieDeliveryKey(chain, destination))

	result := &tokenRefreshResult{
		token:        &oauth2.Token{AccessToken: "token"},
		cookieClaims: &sync.Map{},
		chainID:      chain,
		generation:   refreshGeneration.Add(1),
	}

	delivery, claimed := result.claimCookieWrite(context.Background(), destination)
	if !claimed {
		t.Fatal("expected delivery claim")
	}

	underlying := &hijackResponseWriter{
		ResponseRecorder: httptest.NewRecorder(),
		hijack: func() (net.Conn, *bufio.ReadWriter, error) {
			return nil, nil, errors.New("upgrade failed")
		},
	}
	writer := &refreshResponseWriter{
		ResponseWriter: underlying,
		delivery:       delivery,
		ctx:            context.Background(),
	}

	if _, _, err := writer.Hijack(); err == nil {
		t.Fatal("expected hijack failure")
	}

	assert.Empty(t, underlying.Header().Values("Set-Cookie"))

	retry, claimed := result.claimCookieWrite(context.Background(), destination)
	if !claimed {
		t.Fatal("failed hijack did not release the cookie claim")
	}

	retryWriter := &refreshResponseWriter{
		ResponseWriter: httptest.NewRecorder(),
		delivery:       retry,
		ctx:            context.Background(),
	}
	if !retryWriter.prepareCookies() {
		t.Fatal("follower could not acquire the released cookie claim")
	}

	retry.finish(true)
}

//nolint:funlen // Coordinates hijack, injected transport failure, and follow-up claim.
func TestRefreshResponseWriterHijackFlushFailureReleasesClaim(t *testing.T) {
	chain := "hijack-flush-failure-chain"
	destination := "cluster\x00base"
	latestCookieDelivery.Delete(cookieDeliveryKey(chain, destination))

	result := &tokenRefreshResult{
		token:        &oauth2.Token{AccessToken: "token"},
		cookieClaims: &sync.Map{},
		chainID:      chain,
		generation:   refreshGeneration.Add(1),
	}

	delivery, claimed := result.claimCookieWrite(context.Background(), destination)
	if !claimed {
		t.Fatal("expected delivery claim")
	}

	failingConn := &failingWriteConn{
		Conn: &discardConn{},
	}
	underlying := &hijackResponseWriter{
		ResponseRecorder: httptest.NewRecorder(),
		hijack: func() (net.Conn, *bufio.ReadWriter, error) {
			return failingConn, bufio.NewReadWriter(
				bufio.NewReader(failingConn),
				bufio.NewWriterSize(failingConn, 8),
			), nil
		},
	}
	delivery.stage = func() error {
		underlying.Header().Add("Set-Cookie", "headlamp-auth-cluster.0=new")

		delivery.setCookies = []string{"headlamp-auth-cluster.0=new"}

		return nil
	}
	writer := &refreshResponseWriter{
		ResponseWriter: underlying,
		delivery:       delivery,
		ctx:            context.Background(),
	}

	_, rw, err := writer.Hijack()
	require.NoError(t, err)

	_, err = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\n")
	require.NoError(t, err)

	_, err = rw.WriteString("Set-Cookie: refreshed\r\n\r\n")
	require.NoError(t, err)
	require.Error(t, rw.Flush())
	assert.True(t, delivery.finished.Load())

	follower, claimed := result.claimCookieWrite(context.Background(), destination)
	require.True(t, claimed, "failed upgrade flush must release the cookie claim")

	followerWriter := &refreshResponseWriter{
		ResponseWriter: httptest.NewRecorder(),
		delivery:       follower,
		ctx:            context.Background(),
	}
	require.True(t, followerWriter.prepareCookies())
	follower.finish(true)
}

func TestRefreshResponseWriterFlushFailureReleasesClaim(t *testing.T) {
	chain := "flush-failure-chain"
	destination := "cluster\x00base"
	latestCookieDelivery.Delete(cookieDeliveryKey(chain, destination))

	result := &tokenRefreshResult{
		token:        &oauth2.Token{AccessToken: "token"},
		cookieClaims: &sync.Map{},
		chainID:      chain,
		generation:   refreshGeneration.Add(1),
	}

	delivery, claimed := result.claimCookieWrite(context.Background(), destination)
	if !claimed {
		t.Fatal("expected delivery claim")
	}

	underlying := &flushErrorResponseWriter{
		ResponseRecorder: httptest.NewRecorder(),
	}
	writer := &refreshResponseWriter{
		ResponseWriter: underlying,
		delivery:       delivery,
		ctx:            context.Background(),
	}

	writer.WriteHeader(200)
	require.Error(t, writer.FlushError())

	if !delivery.finished.Load() {
		t.Fatal("failed flush did not finish delivery")
	}

	retry, claimed := result.claimCookieWrite(context.Background(), destination)
	if !claimed {
		t.Fatal("failed flush did not release the cookie claim")
	}

	retryWriter := &refreshResponseWriter{
		ResponseWriter: httptest.NewRecorder(),
		delivery:       retry,
		ctx:            context.Background(),
	}
	if !retryWriter.prepareCookies() {
		t.Fatal("follower could not acquire the claim after a flush failure")
	}

	retry.finish(true)
}

func TestRefreshResponseWriterExplicitFlushStagesCookieAndCommits(t *testing.T) {
	chain := "explicit-flush-chain"
	destination := "cluster\x00base"
	latestCookieDelivery.Delete(cookieDeliveryKey(chain, destination))

	result := &tokenRefreshResult{
		token:        &oauth2.Token{AccessToken: "token"},
		cookieClaims: &sync.Map{},
		chainID:      chain,
		generation:   refreshGeneration.Add(1),
	}

	delivery, claimed := result.claimCookieWrite(context.Background(), destination)
	if !claimed {
		t.Fatal("expected delivery claim")
	}

	underlying := &flushTrackingResponseWriter{
		ResponseRecorder: httptest.NewRecorder(),
	}
	delivery.stage = func() error {
		underlying.Header().Add("Set-Cookie", "headlamp-auth-cluster.0=new")

		delivery.setCookies = []string{"headlamp-auth-cluster.0=new"}

		return nil
	}
	writer := &refreshResponseWriter{
		ResponseWriter: underlying,
		delivery:       delivery,
		ctx:            context.Background(),
	}

	if err := writer.FlushError(); err != nil {
		t.Fatalf("flush failed: %v", err)
	}

	assertCookieHeader(t, underlying.Header().Values("Set-Cookie"), "headlamp-auth-cluster.0=new")

	if !underlying.flushed {
		t.Fatal("underlying response was not flushed")
	}

	if !delivery.finished.Load() {
		t.Fatal("explicit flush did not commit the cookie delivery")
	}
}

func TestRefreshResponseWriterCanRepeatCommittedCookieDelivery(t *testing.T) {
	chain := "lost-claim-chain"
	destination := "cluster\x00base"
	latestCookieDelivery.Delete(cookieDeliveryKey(chain, destination))

	result := &tokenRefreshResult{
		token:        &oauth2.Token{AccessToken: "token"},
		cookieClaims: &sync.Map{},
		chainID:      chain,
		generation:   refreshGeneration.Add(1),
	}

	winner, claimed := result.claimCookieWrite(context.Background(), destination)
	if !claimed {
		t.Fatal("expected winner claim")
	}

	winningWriter := &refreshResponseWriter{
		ResponseWriter: httptest.NewRecorder(),
		delivery:       winner,
		ctx:            context.Background(),
	}
	requirePrepareCookies(t, winningWriter)
	winner.finish(true)

	follower, claimed := result.claimCookieWrite(context.Background(), destination)
	if !claimed {
		t.Fatal("expected follower delivery")
	}

	underlying := &flushTrackingResponseWriter{
		ResponseRecorder: httptest.NewRecorder(),
	}
	writer := &refreshResponseWriter{
		ResponseWriter: underlying,
		delivery:       follower,
		ctx:            context.Background(),
	}

	if _, err := writer.Write([]byte("body")); err != nil {
		t.Fatalf("writing follower response failed: %v", err)
	}

	assert.True(t, underlying.flushed)

	claims := 0

	result.cookieClaims.Range(func(_, _ any) bool {
		claims++

		return true
	})
	assert.Zero(t, claims)
}

func TestConcurrentFollowersShareCookieGeneration(t *testing.T) {
	result := &tokenRefreshResult{
		cookieClaims: &sync.Map{},
		chainID:      "shared-cookie-generation",
		generation:   refreshGeneration.Add(1),
	}
	first, firstClaimed := result.claimCookieWrite(t.Context(), "cluster\x00base")
	second, secondClaimed := result.claimCookieWrite(t.Context(), "cluster\x00base")
	require.True(t, firstClaimed)
	require.True(t, secondClaimed)

	first.cookieEpoch = 100
	second.cookieEpoch = 100
	firstWriter := &refreshResponseWriter{
		ResponseWriter: httptest.NewRecorder(),
		delivery:       first,
		ctx:            t.Context(),
	}
	secondWriter := &refreshResponseWriter{
		ResponseWriter: httptest.NewRecorder(),
		delivery:       second,
		ctx:            t.Context(),
	}
	assert.True(t, firstWriter.prepareCookies())
	first.finish(true)

	assert.True(t, secondWriter.prepareCookies())
	assert.Equal(t, first.cookieVersion, second.cookieVersion)

	second.finish(true)
}

func TestRefreshResponseWriterLostClaimCommitsPendingStatusBeforeBody(t *testing.T) {
	chain := "lost-claim-status-chain"
	destination := "cluster\x00base"
	latestCookieDelivery.Delete(cookieDeliveryKey(chain, destination))

	result := &tokenRefreshResult{
		token:        &oauth2.Token{AccessToken: "token"},
		cookieClaims: &sync.Map{},
		chainID:      chain,
		generation:   refreshGeneration.Add(1),
	}
	winner, claimed := result.claimCookieWrite(context.Background(), destination)
	require.True(t, claimed)

	winnerWriter := &refreshResponseWriter{
		ResponseWriter: httptest.NewRecorder(),
		delivery:       winner,
		ctx:            context.Background(),
	}
	require.True(t, winnerWriter.prepareCookies())
	winner.finish(true)

	follower, claimed := result.claimCookieWrite(context.Background(), destination)
	require.True(t, claimed)

	recorder := httptest.NewRecorder()
	followerWriter := &refreshResponseWriter{
		ResponseWriter: recorder,
		delivery:       follower,
		ctx:            context.Background(),
	}

	followerWriter.WriteHeader(http.StatusForbidden)
	_, err := followerWriter.Write([]byte("forbidden"))
	require.NoError(t, err)
	assert.Equal(t, http.StatusForbidden, recorder.Code)
}

func TestRefreshResponseWriterTreatsUnsupportedFlushAsOptional(t *testing.T) {
	chain := "unsupported-flush-chain"
	destination := "cluster\x00base"
	latestCookieDelivery.Delete(cookieDeliveryKey(chain, destination))

	result := &tokenRefreshResult{
		token:        &oauth2.Token{AccessToken: "token"},
		cookieClaims: &sync.Map{},
		chainID:      chain,
		generation:   refreshGeneration.Add(1),
	}

	delivery, claimed := result.claimCookieWrite(context.Background(), destination)
	if !claimed {
		t.Fatal("expected delivery claim")
	}

	underlying := &unsupportedFlushResponseWriter{header: make(http.Header)}
	delivery.stage = func() error {
		underlying.Header().Add("Set-Cookie", "headlamp-auth-cluster.0=new")

		delivery.setCookies = []string{"headlamp-auth-cluster.0=new"}

		return nil
	}
	writer := &refreshResponseWriter{
		ResponseWriter: underlying,
		delivery:       delivery,
		ctx:            context.Background(),
	}

	written, err := writer.Write([]byte("payload"))
	require.NoError(t, err)
	assert.Equal(t, len("payload"), written)
	assert.Equal(t, http.StatusOK, underlying.status)
	assert.True(t, underlying.deadline.IsZero(), "cookie deadline must be cleared before body write")
	assert.True(t, delivery.finished.Load())
	assertCookieHeader(t, underlying.Header().Values("Set-Cookie"), "headlamp-auth-cluster.0=new")
}

func TestRefreshResponseWriterDefersHeaderFlushForContentTypeDetection(t *testing.T) {
	chain := "content-type-chain"
	destination := "cluster\x00base"
	latestCookieDelivery.Delete(cookieDeliveryKey(chain, destination))

	result := &tokenRefreshResult{
		token:        &oauth2.Token{AccessToken: "token"},
		cookieClaims: &sync.Map{},
		chainID:      chain,
		generation:   refreshGeneration.Add(1),
	}
	delivery, claimed := result.claimCookieWrite(context.Background(), destination)
	require.True(t, claimed)

	underlying := &unsupportedFlushResponseWriter{header: make(http.Header)}
	writer := &refreshResponseWriter{
		ResponseWriter: underlying,
		delivery:       delivery,
		ctx:            context.Background(),
	}

	writer.WriteHeader(http.StatusOK)
	assert.Zero(t, underlying.status, "header must remain uncommitted until content is inspected")

	_, err := writer.Write([]byte("<html>ok</html>"))
	require.NoError(t, err)
	assert.Equal(t, http.StatusOK, underlying.status)
	assert.Equal(t, "text/html; charset=utf-8", underlying.Header().Get("Content-Type"))
}

func TestRefreshResponseWriterDetectsContentTypeWithoutExplicitStatus(t *testing.T) {
	writer := newTestRefreshResponseWriter(make(http.Header))
	underlying := writer.ResponseWriter.(*recordingHeaderResponseWriter)

	_, err := writer.Write([]byte("<html>implicit</html>"))
	require.NoError(t, err)
	assert.Equal(t, http.StatusOK, underlying.Code)
	assert.Equal(t, "text/html; charset=utf-8", underlying.Header().Get("Content-Type"))
}

func TestRefreshResponseWriterRespectsContentTypeAndEncodingSuppression(t *testing.T) {
	for _, test := range []struct {
		name   string
		header http.Header
	}{
		{
			name:   "explicitly absent content type",
			header: http.Header{"Content-Type": nil},
		},
		{
			name:   "gzip content",
			header: http.Header{"Content-Encoding": []string{"gzip"}},
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			writer := newTestRefreshResponseWriter(test.header)

			_, err := writer.Write([]byte("payload"))

			require.NoError(t, err)
			assert.NotEqual(t, http.DetectContentType([]byte("payload")), test.header.Get("Content-Type"))
		})
	}
}

func TestRefreshResponseWriterWritesHeadersOnceAcrossChunksAndFlushes(t *testing.T) {
	writer := newTestRefreshResponseWriter(make(http.Header))
	underlying := writer.ResponseWriter.(*recordingHeaderResponseWriter)

	writer.WriteHeader(http.StatusAccepted)
	_, err := writer.Write([]byte("first"))
	require.NoError(t, err)
	_, err = writer.Write([]byte("second"))
	require.NoError(t, err)
	require.NoError(t, writer.FlushError())

	assert.Equal(t, 1, underlying.writeHeaderCalls)
	assert.Equal(t, http.StatusAccepted, underlying.Code)
}

func TestRefreshResponseWriterSnapshotsHeadersAtFirstFinalStatus(t *testing.T) {
	header := make(http.Header)
	header.Set("X-Before", "kept")
	writer := newTestRefreshResponseWriter(header)
	underlying := writer.ResponseWriter.(*recordingHeaderResponseWriter)

	writer.WriteHeader(http.StatusCreated)
	underlying.Header().Set("X-After", "ignored")

	_, err := writer.Write([]byte("payload"))
	require.NoError(t, err)

	assert.Equal(t, http.StatusCreated, underlying.Code)
	assert.Equal(t, "kept", underlying.Header().Get("X-Before"))
	assert.Empty(t, underlying.Header().Get("X-After"))
}

func TestRefreshResponseWriterPreservesDynamicTrailers(t *testing.T) {
	writer := newTestRefreshResponseWriter(make(http.Header))
	underlying := writer.ResponseWriter.(*recordingHeaderResponseWriter)

	writer.WriteHeader(http.StatusOK)
	underlying.Header().Set(http.TrailerPrefix+"X-Result", "complete")

	_, err := writer.Write([]byte("payload"))
	require.NoError(t, err)

	assert.Equal(t, "complete", underlying.Header().Get(http.TrailerPrefix+"X-Result"))
}

func newTestRefreshResponseWriter(header http.Header) *refreshResponseWriter {
	result := &tokenRefreshResult{
		token:        &oauth2.Token{AccessToken: "token"},
		cookieClaims: &sync.Map{},
		chainID:      "response-header-chain",
		generation:   refreshGeneration.Add(1),
	}
	delivery, _ := result.claimCookieWrite(context.Background(), "cluster\x00base")

	return &refreshResponseWriter{
		ResponseWriter: &recordingHeaderResponseWriter{
			ResponseRecorder: httptest.NewRecorder(),
			customHeader:     header,
		},
		delivery: delivery,
		ctx:      context.Background(),
	}
}

func TestRefreshResponseWriterWriteHeaderDoesNotHoldDeliveryGate(t *testing.T) {
	chain := "header-stall-chain"
	destination := "cluster\x00base"
	latestCookieDelivery.Delete(cookieDeliveryKey(chain, destination))

	result := &tokenRefreshResult{
		token:        &oauth2.Token{AccessToken: "token"},
		cookieClaims: &sync.Map{},
		chainID:      chain,
		generation:   refreshGeneration.Add(1),
	}
	first, claimed := result.claimCookieWrite(context.Background(), destination)
	require.True(t, claimed)

	firstWriter := &refreshResponseWriter{
		ResponseWriter: httptest.NewRecorder(),
		delivery:       first,
		ctx:            context.Background(),
	}
	firstWriter.WriteHeader(http.StatusAccepted)
	assert.False(t, first.locked, "WriteHeader must not acquire the cookie-delivery gate")

	follower, claimed := result.claimCookieWrite(context.Background(), destination)
	require.True(t, claimed)

	followerWriter := &refreshResponseWriter{
		ResponseWriter: httptest.NewRecorder(),
		delivery:       follower,
		ctx:            context.Background(),
	}
	acquired := make(chan bool, 1)

	go func() {
		acquired <- followerWriter.prepareCookies()
	}()

	select {
	case ok := <-acquired:
		require.True(t, ok)
	case <-time.After(time.Second):
		t.Fatal("follower blocked behind WriteHeader")
	}

	follower.finish(true)

	_ = firstWriter.FlushError()
}

func TestRefreshResponseWriterCancellationAfterWriteHeaderReleasesClaim(t *testing.T) {
	chain := "header-cancellation-chain"
	destination := "cluster\x00base"
	latestCookieDelivery.Delete(cookieDeliveryKey(chain, destination))

	result := &tokenRefreshResult{
		token:        &oauth2.Token{AccessToken: "token"},
		cookieClaims: &sync.Map{},
		chainID:      chain,
		generation:   refreshGeneration.Add(1),
	}
	ctx, cancel := context.WithCancel(context.Background())
	canceled, claimed := result.claimCookieWrite(ctx, destination)
	require.True(t, claimed)

	writer := &refreshResponseWriter{
		ResponseWriter: httptest.NewRecorder(),
		delivery:       canceled,
		ctx:            ctx,
	}
	writer.WriteHeader(http.StatusCreated)
	cancel()
	require.NoError(t, writer.FlushError())
	assert.Equal(t, http.StatusCreated, writer.ResponseWriter.(*httptest.ResponseRecorder).Code)

	follower, claimed := result.claimCookieWrite(context.Background(), destination)
	require.True(t, claimed, "canceled delivery did not release its uncommitted claim")
	follower.finish(true)
}

//nolint:funlen // Coordinates a blocked flush with a follower attempting the same cookie claim.
func TestRefreshResponseWriterBoundsSlowCookieFlush(t *testing.T) {
	oldTimeout := cookieDeliveryWriteTimeout
	cookieDeliveryWriteTimeout = 20 * time.Millisecond

	t.Cleanup(func() { cookieDeliveryWriteTimeout = oldTimeout })

	chain := "bounded-flush-chain"
	destination := "cluster\x00base"
	latestCookieDelivery.Delete(cookieDeliveryKey(chain, destination))

	result := &tokenRefreshResult{
		token:        &oauth2.Token{AccessToken: "token"},
		cookieClaims: &sync.Map{},
		chainID:      chain,
		generation:   refreshGeneration.Add(1),
	}

	winner, claimed := result.claimCookieWrite(context.Background(), destination)
	if !claimed {
		t.Fatal("expected winner claim")
	}

	underlying := &blockedFlushResponseWriter{
		ResponseRecorder: httptest.NewRecorder(),
		started:          make(chan struct{}),
	}
	writer := &refreshResponseWriter{
		ResponseWriter: underlying,
		delivery:       winner,
		ctx:            context.Background(),
	}

	firstDone := make(chan struct{})

	go func() {
		writer.WriteHeader(http.StatusOK)
		_ = writer.FlushError()

		close(firstDone)
	}()

	<-underlying.started

	follower, claimed := result.claimCookieWrite(context.Background(), destination)
	if !claimed {
		t.Fatal("expected follower delivery")
	}

	followerDone := make(chan bool, 1)

	go func() {
		followerWriter := &refreshResponseWriter{
			ResponseWriter: httptest.NewRecorder(),
			delivery:       follower,
			ctx:            context.Background(),
		}
		followerDone <- followerWriter.prepareCookies()
	}()

	select {
	case acquired := <-followerDone:
		if !acquired {
			t.Fatal("follower did not acquire cookie delivery after the bounded write")
		}

		follower.finish(true)
	case <-time.After(time.Second):
		t.Fatal("slow response write blocked the follower indefinitely")
	}

	<-firstDone
}

//nolint:funlen // The live-server test holds a request body open until the response is delivered.
func TestRefreshResponseWriterEnablesFullDuplexForWithheldBody(t *testing.T) {
	chain := "withheld-body-chain"
	destination := "cluster\x00base"
	latestCookieDelivery.Delete(cookieDeliveryKey(chain, destination))

	result := &tokenRefreshResult{
		token:        &oauth2.Token{AccessToken: "token"},
		cookieClaims: &sync.Map{},
		chainID:      chain,
		generation:   refreshGeneration.Add(1),
	}

	delivery, claimed := result.claimCookieWrite(context.Background(), destination)
	if !claimed {
		t.Fatal("expected delivery claim")
	}

	handled := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		writer := &refreshResponseWriter{
			ResponseWriter: w,
			delivery:       delivery,
			ctx:            context.Background(),
		}
		writer.WriteHeader(http.StatusOK)
		_ = writer.FlushError()

		close(handled)
	}))
	t.Cleanup(server.Close)

	dialer := &net.Dialer{}

	conn, err := dialer.DialContext(
		context.Background(),
		"tcp",
		strings.TrimPrefix(server.URL, "http://"),
	)
	if err != nil {
		t.Fatalf("dialing test server failed: %v", err)
	}

	t.Cleanup(func() { _ = conn.Close() })

	_, err = io.WriteString(
		conn,
		"POST / HTTP/1.1\r\nHost: headlamp.test\r\nContent-Length: 10\r\n\r\n",
	)
	if err != nil {
		t.Fatalf("writing request headers failed: %v", err)
	}

	_ = conn.SetReadDeadline(time.Now().Add(time.Second))

	response, err := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: http.MethodPost})
	if err != nil {
		t.Fatalf("reading response while request body was withheld failed: %v", err)
	}

	_ = response.Body.Close()

	if response.StatusCode != http.StatusOK {
		t.Fatalf("response status = %d, want %d", response.StatusCode, http.StatusOK)
	}

	select {
	case <-handled:
	case <-time.After(time.Second):
		t.Fatal("handler did not finish after flushing the response")
	}
}

//nolint:funlen // Coordinates an old token flight, successor follower, cancellation, and blocked endpoint.
func TestRefreshSuccessorUsesNewFlightContext(t *testing.T) {
	entered := make(chan struct{})
	release := make(chan struct{})

	var releaseOnce sync.Once

	releaseEndpoint := func() {
		releaseOnce.Do(func() { close(release) })
	}

	var calls atomic.Int32

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		close(entered)
		<-release

		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"access_token":  "ACCESS_NEW",
			"token_type":    "Bearer",
			"expires_in":    3600,
			"refresh_token": "REFRESH_NEW",
		})
	}))

	t.Cleanup(func() {
		releaseEndpoint()
		server.Close()
	})

	tokenCache := cache.New[interface{}]()

	t.Cleanup(func() { _ = tokenCache.Close() })

	expired := &oauth2.Token{
		AccessToken: "ACCESS_EXPIRED",
		Expiry:      time.Now().Add(-time.Minute),
	}
	require.NoError(t, tokenCache.Set(
		context.Background(),
		"oidc-refreshed-token-OLD",
		expired,
	))
	require.NoError(t, tokenCache.Set(
		context.Background(),
		"oidc-token-ACCESS_EXPIRED",
		"REFRESH_SUCCESSOR",
	))

	oldCtx, cancelOld := context.WithCancel(context.Background())
	oldDone := make(chan error, 1)

	go func() {
		_, err := refreshTokenFromIDP(
			oldCtx,
			"cid",
			"secret",
			tokenCache,
			"access_token",
			"OLD",
			server.URL,
			time.Hour,
			"OLD",
			tokenURLRefreshValidationPolicy("cid", "secret", "access_token", server.URL),
		)
		oldDone <- err
	}()

	<-entered

	followerDone := make(chan error, 1)

	go func() {
		_, err := getNewToken(
			"cid",
			"secret",
			tokenCache,
			"access_token",
			"ACCESS_EXPIRED",
			server.URL,
			context.Background(),
			time.Hour,
		)
		followerDone <- err
	}()

	time.Sleep(20 * time.Millisecond)
	cancelOld()

	select {
	case err := <-oldDone:
		require.ErrorIs(t, err, context.Canceled)
	case <-time.After(time.Second):
		t.Fatal("canceled old-token caller did not return while the successor exchange was blocked")
	}

	releaseEndpoint()
	require.NoError(t, <-followerDone)
	assert.Equal(t, int32(1), calls.Load())
}

func TestLatestRefreshPublicationWinsAgainstCleanup(t *testing.T) {
	const chain = "cleanup-publication-chain"

	stateKey := refreshStateKey{chainID: chain}
	latestRefreshByChain.Delete(stateKey)
	t.Cleanup(func() { latestRefreshByChain.Delete(stateKey) })

	oldResult := &tokenRefreshResult{chainID: chain, generation: 1}
	state := &latestRefreshState{
		gate:   make(chan struct{}, 1),
		result: oldResult,
	}
	state.lastActivity.Store(time.Now().Add(-time.Hour).UnixNano())
	latestRefreshByChain.Store(stateKey, state)

	state.gate <- struct{}{}

	cleanupDone := make(chan struct{})

	go func() {
		runLatestRefreshCleanup(stateKey, state, 300*time.Millisecond)
		close(cleanupDone)
	}()

	newResult := &tokenRefreshResult{chainID: chain, generation: 2}
	publishDone := make(chan struct{})

	go func() {
		recordLatestRefreshResult(chain, newResult)
		close(publishDone)
	}()

	<-state.gate
	<-cleanupDone
	<-publishDone

	require.Same(t, newResult, latestRefreshResult(chain))
}

func TestLatestRefreshCleanupUsesRemainingIdleInterval(t *testing.T) {
	const chain = "cleanup-remaining-chain"

	stateKey := refreshStateKey{chainID: chain}
	latestRefreshByChain.Delete(stateKey)
	t.Cleanup(func() { latestRefreshByChain.Delete(stateKey) })

	const idleTTL = 300 * time.Millisecond

	state := &latestRefreshState{
		gate:   make(chan struct{}, 1),
		result: &tokenRefreshResult{chainID: chain, generation: 1},
	}
	state.recoveryDeadline.Store(time.Now().Add(idleTTL / 2).UnixNano())
	latestRefreshByChain.Store(stateKey, state)

	runLatestRefreshCleanup(stateKey, state, idleTTL)
	time.Sleep(2 * idleTTL)

	if _, ok := latestRefreshByChain.Load(stateKey); ok {
		t.Fatal("latest refresh state was retained beyond the remaining idle interval")
	}
}

func TestRetainActiveRefreshStateRetriesAfterCleanupReplacement(t *testing.T) {
	const chain = "active-delivery-cleanup-race"

	stateKey := refreshStateKey{chainID: chain}
	oldState := newLatestRefreshState()
	oldState.result = &tokenRefreshResult{chainID: chain, generation: 1}
	newState := newLatestRefreshState()
	newState.result = &tokenRefreshResult{chainID: chain, generation: 2}

	latestRefreshByChain.Store(stateKey, oldState)
	t.Cleanup(func() { latestRefreshByChain.Delete(stateKey) })

	oldState.gate <- struct{}{}

	retained := make(chan *latestRefreshState, 1)
	go func() {
		retained <- retainActiveRefreshState(chain, nil)
	}()

	latestRefreshByChain.Store(stateKey, newState)
	<-oldState.gate

	assert.Same(t, newState, <-retained)
	assert.Zero(t, oldState.activeDeliveries.Load())
	assert.Equal(t, int64(1), newState.activeDeliveries.Load())
}

func TestHeaderOnlyDeliveryReleasesRetainedRefreshState(t *testing.T) {
	const chain = "header-only-retained-state"

	stateKey := refreshStateKey{chainID: chain}
	result := &tokenRefreshResult{
		chainID:    chain,
		generation: refreshGeneration.Add(1),
	}
	recordLatestRefreshResult(chain, result)
	t.Cleanup(func() { latestRefreshByChain.Delete(stateKey) })

	delivery := &cookieDelivery{
		result:       result,
		refreshState: retainActiveRefreshState(chain, nil),
	}
	require.NotNil(t, delivery.refreshState)
	assert.Equal(t, int64(1), delivery.refreshState.activeDeliveries.Load())

	delivery.finish(false)
	assert.Equal(t, int64(0), delivery.refreshState.activeDeliveries.Load())
}

func TestRecoveryRetirementIsFixedPerAlias(t *testing.T) {
	result := &tokenRefreshResult{sourceToken: "TOKEN_B"}
	tokenCache := cache.New[interface{}]()

	t.Cleanup(func() { _ = tokenCache.Close() })
	require.NoError(t, tokenCache.Set(
		context.Background(),
		recoveryTokenKeyPrefix+"TOKEN_A",
		"result",
	))
	require.NoError(t, tokenCache.Set(
		context.Background(),
		recoveryTokenKeyPrefix+"TOKEN_B",
		"result",
	))

	result.retireRecovery(tokenCache, recoveryTokenKeyPrefix+"TOKEN_A")
	result.retireRecovery(tokenCache, recoveryTokenKeyPrefix+"TOKEN_A")

	_, retiredA := result.recoveryRetirementKeys().Load(recoveryTokenKeyPrefix + "TOKEN_A")
	_, retiredB := result.recoveryRetirementKeys().Load(recoveryTokenKeyPrefix + "TOKEN_B")

	assert.True(t, retiredA)
	assert.True(t, retiredB)
}

func TestPendingCookieDestinationsSurviveRefreshGenerations(t *testing.T) {
	const (
		chain       = "shared-pending-generation-chain"
		destination = "cluster\x00base"
	)

	latestRefreshByChain.Delete(refreshStateKey{chainID: chain})
	t.Cleanup(func() { latestRefreshByChain.Delete(refreshStateKey{chainID: chain}) })

	first := &tokenRefreshResult{
		chainID:     chain,
		generation:  refreshGeneration.Add(1),
		sourceToken: "A",
	}
	recordPendingCookieDelivery(chain, destination, "A")
	recordLatestRefreshResult(chain, first)
	assert.True(t, first.hasPendingCookieDelivery())

	latest := &tokenRefreshResult{
		chainID:     chain,
		generation:  refreshGeneration.Add(1),
		sourceToken: "B",
	}
	recordLatestRefreshResult(chain, latest)

	assert.True(t, latest.hasPendingCookieDelivery())
	latest.markPendingCookieDelivery(destination)

	committed := &cookieDeliveryState{}
	committed.committedGeneration.Store(first.generation)
	latestCookieDelivery.Store(cookieDeliveryKey(chain, destination), committed)
	assert.True(t, first.hasPendingCookieDelivery())

	latestCookieDelivery.Delete(cookieDeliveryKey(chain, destination))
	latest.completeCookieDelivery(destination)

	_, pending := first.pendingCookieDestinations().Load(
		pendingCookieIntentKey{destination: destination, ownerToken: "A"},
	)
	assert.False(t, pending)
	assert.False(t, first.hasPendingCookieDelivery())
	assert.False(t, latest.hasPendingCookieDelivery())
}

//nolint:funlen // Coordinates a blocked header-only leader with a canceled browser follower.
func TestCanceledBrowserFollowerRegistersCookieIntentBeforeSharedRefreshCompletes(t *testing.T) {
	const (
		token       = "CANCELED_BROWSER_FOLLOWER"
		cluster     = "canceled-browser-follower"
		destination = cluster + "\x00\x00example.com"
	)

	entered := make(chan struct{})
	release := make(chan struct{})

	var enterOnce sync.Once

	var server *httptest.Server

	server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/.well-known/openid-configuration" {
			require.NoError(t, json.NewEncoder(w).Encode(map[string]any{
				"issuer":                 server.URL,
				"authorization_endpoint": server.URL + "/authorize",
				"token_endpoint":         server.URL + "/token",
				"jwks_uri":               server.URL + "/keys",
			}))

			return
		}

		enterOnce.Do(func() { close(entered) })
		<-release
		w.Header().Set("Content-Type", "application/json")
		require.NoError(t, json.NewEncoder(w).Encode(map[string]any{
			"access_token":  "NEW_ACCESS",
			"token_type":    "Bearer",
			"expires_in":    3600,
			"refresh_token": "NEW_REFRESH",
		}))
	}))
	t.Cleanup(server.Close)

	tokenCache := cache.New[interface{}]()

	t.Cleanup(func() { require.NoError(t, tokenCache.Close()) })

	stateKey := refreshStateKey{chainID: token, cacheScope: cacheScopeOf(tokenCache)}
	latestRefreshByChain.Delete(stateKey)
	t.Cleanup(func() { latestRefreshByChain.Delete(stateKey) })
	require.NoError(t, tokenCache.Set(
		context.Background(),
		oidcKeyPrefix+token,
		"REFRESH_OLD",
	))
	require.NoError(t, CacheOIDCRefreshOwner(
		context.Background(),
		tokenCache,
		token,
		"cid",
		server.URL,
		time.Hour,
	))
	require.NoError(t, tokenCache.Set(
		context.Background(),
		oidcIDTokenKeyPrefix+token,
		"OLD_ID_TOKEN",
	))
	require.NoError(t, CacheOIDCRefreshOwner(
		context.Background(),
		tokenCache,
		token,
		"cid",
		server.URL,
		time.Hour,
	))

	newParams := func(ctx context.Context, browser bool) RefreshAndSetTokenParams {
		request := httptest.NewRequestWithContext(ctx, http.MethodGet, "/clusters/"+cluster, nil)
		if !browser {
			request.Header.Set("Authorization", "Bearer "+token)
		}

		return RefreshAndSetTokenParams{
			Ctx:                ctx,
			OIDCAuthConfig:     &kubeconfig.OidcConfig{ClientID: "cid", ClientSecret: "secret"},
			Cache:              tokenCache,
			Token:              token,
			Cluster:            cluster,
			Writer:             httptest.NewRecorder(),
			Request:            request,
			TelemetryHandler:   &telemetry.RequestHandler{},
			OIDCUseAccessToken: true,
			OIDCIdpIssuerURL:   server.URL,
			SessionTTL:         3600,
		}
	}

	leaderDone := make(chan struct{})

	go func() {
		_ = refreshAndSetToken(newParams(context.Background(), false), true)

		close(leaderDone)
	}()

	<-entered

	followerCtx, cancelFollower := context.WithCancel(context.Background())
	cancelFollower()

	followerStarted := make(chan struct{})
	followerDone := make(chan struct{})

	go func() {
		close(followerStarted)

		_ = refreshAndSetToken(newParams(followerCtx, true), true)

		close(followerDone)
	}()

	<-followerStarted
	<-followerDone

	close(release)
	<-leaderDone

	result := latestRefreshResult(token, cacheScopeOf(tokenCache))
	require.NotNil(t, result)
	_, pending := result.pendingCookieDestinations().Load(
		pendingCookieIntentKey{destination: destination, ownerToken: token},
	)
	assert.False(t, pending)
	assert.False(t, result.hasPendingCookieDelivery())
}

//nolint:funlen // Coordinates a successor refresh with an already-published previous generation.
func TestCanceledSuccessorFollowerKeepsPendingCookieIntent(t *testing.T) {
	const (
		token       = "CANCELED_SUCCESSOR_FOLLOWER"
		cluster     = "canceled-successor-follower"
		destination = cluster + "\x00\x00example.com"
	)

	var (
		entered     = make(chan struct{})
		release     = make(chan struct{})
		enteredOnce sync.Once
		releaseOnce sync.Once
		server      *httptest.Server
	)

	server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/.well-known/openid-configuration" {
			require.NoError(t, json.NewEncoder(w).Encode(map[string]any{
				"issuer":         server.URL,
				"token_endpoint": server.URL + "/token",
				"jwks_uri":       server.URL + "/keys",
			}))

			return
		}

		enteredOnce.Do(func() { close(entered) })
		<-release
		w.Header().Set("Content-Type", "application/json")
		require.NoError(t, json.NewEncoder(w).Encode(map[string]any{
			"access_token":  "TOKEN_C",
			"token_type":    "Bearer",
			"expires_in":    3600,
			"refresh_token": "REFRESH_C",
		}))
	}))

	t.Cleanup(func() {
		releaseOnce.Do(func() { close(release) })
		server.Close()
	})

	tokenCache := cache.New[interface{}]()

	t.Cleanup(func() { require.NoError(t, tokenCache.Close()) })
	require.NoError(t, tokenCache.Set(context.Background(), oidcKeyPrefix+token, "REFRESH_B"))
	require.NoError(t, CacheOIDCRefreshOwner(
		context.Background(),
		tokenCache,
		token,
		"cid",
		server.URL,
		time.Hour,
	))
	require.NoError(t, tokenCache.Set(
		context.Background(),
		refreshChainKeyPrefix+token,
		token,
	))
	require.NoError(t, CacheOIDCRefreshOwner(
		context.Background(),
		tokenCache,
		token,
		"cid",
		server.URL,
		time.Hour,
	))

	stateKey := refreshStateKey{chainID: token, cacheScope: cacheScopeOf(tokenCache)}
	latestRefreshByChain.Delete(stateKey)
	t.Cleanup(func() { latestRefreshByChain.Delete(stateKey) })

	previous := &tokenRefreshResult{
		token: &oauth2.Token{
			AccessToken: token,
			Expiry:      time.Now().Add(time.Hour),
		},
		chainID:     token,
		generation:  refreshGeneration.Add(1),
		sourceToken: "TOKEN_A",
		cacheScope:  cacheScopeOf(tokenCache),
		lifetime:    time.Hour,
	}
	recordLatestRefreshResult(token, previous)

	newParams := func(ctx context.Context, browser bool) RefreshAndSetTokenParams {
		request := httptest.NewRequestWithContext(ctx, http.MethodGet, "/clusters/"+cluster, nil)
		if !browser {
			request.Header.Set("Authorization", "Bearer "+token)
		}

		return RefreshAndSetTokenParams{
			Ctx:                ctx,
			OIDCAuthConfig:     &kubeconfig.OidcConfig{ClientID: "cid", ClientSecret: "secret"},
			Cache:              tokenCache,
			Token:              token,
			Cluster:            cluster,
			Writer:             httptest.NewRecorder(),
			Request:            request,
			TelemetryHandler:   &telemetry.RequestHandler{},
			OIDCUseAccessToken: true,
			OIDCIdpIssuerURL:   server.URL,
			SessionTTL:         int(time.Hour.Seconds()),
		}
	}

	leaderDone := make(chan struct{})

	go func() {
		_ = refreshAndSetToken(newParams(context.Background(), false), true)

		close(leaderDone)
	}()

	<-entered

	followerCtx, cancelFollower := context.WithCancel(context.Background())
	followerDone := make(chan struct{})

	go func() {
		_ = refreshAndSetToken(newParams(followerCtx, true), true)

		close(followerDone)
	}()

	requireEventually(t, time.Second, func() bool {
		_, pending := previous.pendingCookieDestinations().Load(
			pendingCookieIntentKey{destination: destination, ownerToken: token},
		)

		return pending
	})
	cancelFollower()
	<-followerDone
	releaseOnce.Do(func() { close(release) })
	<-leaderDone

	latest := latestRefreshResult(token, cacheScopeOf(tokenCache))
	require.NotNil(t, latest)
	_, pending := latest.pendingCookieDestinations().Load(
		pendingCookieIntentKey{destination: destination, ownerToken: token},
	)
	assert.True(t, pending)
	assert.True(t, latest.hasPendingCookieDelivery())
	assert.Greater(t, latest.generation, previous.generation)
}

func TestDeliveredCookieDestinationCannotReopenPendingRecovery(t *testing.T) {
	const (
		chain       = "late-follower-delivery-chain"
		delivered   = "cluster-a\x00base"
		undelivered = "cluster-b\x00base"
	)

	latestRefreshByChain.Delete(refreshStateKey{chainID: chain})
	latestCookieDelivery.Delete(cookieDeliveryKey(chain, delivered))
	latestCookieDelivery.Delete(cookieDeliveryKey(chain, undelivered))

	t.Cleanup(func() {
		latestRefreshByChain.Delete(refreshStateKey{chainID: chain})
		latestCookieDelivery.Delete(cookieDeliveryKey(chain, delivered))
		latestCookieDelivery.Delete(cookieDeliveryKey(chain, undelivered))
	})

	result := &tokenRefreshResult{
		chainID:     chain,
		generation:  refreshGeneration.Add(1),
		sourceToken: "A",
	}
	recordLatestRefreshResult(chain, result)
	recordPendingCookieDelivery(chain, delivered, "A")
	recordPendingCookieDelivery(chain, undelivered, "A")

	deliveredState := &cookieDeliveryState{}
	deliveredState.committedGeneration.Store(result.generation)
	latestCookieDelivery.Store(cookieDeliveryKey(chain, delivered), deliveredState)

	// A late follower for the completed destination must not make it pending again.
	result.markPendingCookieDelivery(delivered)
	assert.True(t, result.hasPendingCookieDelivery())

	result.markPendingCookieDelivery(undelivered)

	undeliveredState := &cookieDeliveryState{}
	undeliveredState.committedGeneration.Store(result.generation)
	latestCookieDelivery.Store(cookieDeliveryKey(chain, undelivered), undeliveredState)
	assert.False(t, result.hasPendingCookieDelivery())
}

func TestBrowserIntentRemainsUnboundUntilOwningRefreshPublishes(t *testing.T) {
	const (
		chain       = "successor-browser-intent-chain"
		destination = "cluster\x00base"
	)

	latestRefreshByChain.Delete(refreshStateKey{chainID: chain})
	t.Cleanup(func() { latestRefreshByChain.Delete(refreshStateKey{chainID: chain}) })

	completed := &tokenRefreshResult{
		chainID:     chain,
		generation:  refreshGeneration.Add(1),
		sourceToken: "A",
	}
	recordLatestRefreshResult(chain, completed)

	committed := &cookieDeliveryState{}
	committed.committedGeneration.Store(completed.generation)
	latestCookieDelivery.Store(cookieDeliveryKey(chain, destination), committed)
	t.Cleanup(func() { latestCookieDelivery.Delete(cookieDeliveryKey(chain, destination)) })

	recordPendingCookieDelivery(chain, destination, "B")
	key := pendingCookieIntentKey{destination: destination, ownerToken: "B"}
	value, pending := completed.pendingCookieDestinations().Load(key)
	require.True(t, pending)
	assert.Zero(t, value.(pendingCookieIntent).generation)
	completed.completeCookieDelivery(destination)
	_, pending = completed.pendingCookieDestinations().Load(key)
	require.True(t, pending)

	successor := &tokenRefreshResult{
		chainID:     chain,
		generation:  refreshGeneration.Add(1),
		sourceToken: "B",
	}
	recordLatestRefreshResult(chain, successor)

	value, pending = completed.pendingCookieDestinations().Load(key)
	require.True(t, pending)
	assert.Equal(t, successor.generation, value.(pendingCookieIntent).generation)
	assert.True(t, successor.hasPendingCookieDelivery())
}

func TestCompletedDeliveryDoesNotBindDelayedSuccessorRecoveryIntent(t *testing.T) {
	const (
		chain       = "completed-delayed-successor-chain"
		destination = "cluster\x00base"
		ownerToken  = "A"
	)

	stateKey := refreshStateKey{chainID: chain}
	deliveryKey := cookieDeliveryKey(chain, destination)

	latestRefreshByChain.Delete(stateKey)
	latestCookieDelivery.Delete(deliveryKey)
	t.Cleanup(func() {
		latestRefreshByChain.Delete(stateKey)
		latestCookieDelivery.Delete(deliveryKey)
	})

	completed := &tokenRefreshResult{
		chainID:     chain,
		generation:  refreshGeneration.Add(1),
		sourceToken: ownerToken,
	}
	recordLatestRefreshResult(chain, completed)

	committed := &cookieDeliveryState{lastActivity: atomic.Int64{}}
	committed.committedGeneration.Store(completed.generation)
	latestCookieDelivery.Store(deliveryKey, committed)
	latestRefreshByChain.Delete(stateKey)

	registered := recordPendingCookieDelivery(
		chain,
		destination,
		ownerToken,
		nil,
		time.Hour,
		completed.generation,
	)
	assert.False(t, registered)

	successor := &tokenRefreshResult{
		chainID:     chain,
		generation:  refreshGeneration.Add(1),
		sourceToken: "B",
	}
	recordLatestRefreshResult(chain, successor)

	_, pending := successor.pendingCookieDestinations().Load(
		pendingCookieIntentKey{destination: destination, ownerToken: ownerToken},
	)
	assert.False(t, pending)
	assert.False(t, successor.hasPendingCookieDelivery())
}

func TestCanceledStaleBrowserIntentIsRemoved(t *testing.T) {
	const (
		chain       = "stale-canceled-browser-intent-chain"
		destination = "cluster\x00base"
	)

	latestRefreshByChain.Delete(refreshStateKey{chainID: chain})
	t.Cleanup(func() {
		latestRefreshByChain.Delete(refreshStateKey{chainID: chain})
	})

	current := &tokenRefreshResult{
		chainID:     chain,
		generation:  refreshGeneration.Add(1),
		sourceToken: "B",
	}
	recordLatestRefreshResult(chain, current)
	recordPendingCookieDelivery(chain, destination, "A")

	abandonPendingCookieIntent(chain, destination, "A", nil)

	_, pending := current.pendingCookieDestinations().Load(
		pendingCookieIntentKey{destination: destination, ownerToken: "A"},
	)
	assert.False(t, pending)
	assert.False(t, current.hasPendingCookieDelivery())
}

func TestRefreshFlightKeyScopesCacheAndTokenAcrossOIDCConfiguration(t *testing.T) {
	firstCache := cache.New[interface{}]()
	secondCache := cache.New[interface{}]()

	t.Cleanup(func() {
		require.NoError(t, firstCache.Close())
		require.NoError(t, secondCache.Close())
	})

	base := refreshFlightKey(firstCache, "client", "secret", "id_token", "OLD", "issuer-a")
	assert.Equal(
		t,
		base,
		refreshFlightKey(firstCache, "client", "secret", "id_token", "OLD", "issuer-a"),
	)
	assert.NotEqual(
		t,
		base,
		refreshFlightKey(secondCache, "client", "secret", "id_token", "OLD", "issuer-a"),
	)
	assert.Equal(
		t,
		base,
		refreshFlightKey(firstCache, "client-b", "secret", "id_token", "OLD", "issuer-a"),
	)
	assert.Equal(
		t,
		base,
		refreshFlightKey(firstCache, "client", "secret", "id_token", "OLD", "issuer-b"),
	)
}

func TestRefreshValidationPolicyIncludesEffectiveTransport(t *testing.T) {
	transport := &http.Transport{
		//nolint:gosec // The test verifies that an explicitly insecure caller cannot share results.
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
	}
	ctx := context.WithValue(
		context.Background(),
		oauth2.HTTPClient,
		&http.Client{Transport: transport},
	)

	base := tokenURLRefreshValidationPolicy(
		"client",
		"secret",
		"access_token",
		"https://issuer.example/token",
	)
	insecure := effectiveRefreshValidationPolicy(ctx, base)
	result := &tokenRefreshResult{validationPolicy: &insecure}

	require.Error(t, result.validatePolicy(base))
	assert.True(t, insecure.skipTLSVerify)

	oidcPolicy := oidcRefreshValidationPolicy(
		&kubeconfig.OidcConfig{
			ClientID:     "client",
			ClientSecret: "secret",
		},
		"access_token",
		"https://issuer.example",
		"",
	)
	oidcInsecure := effectiveRefreshValidationPolicy(ctx, oidcPolicy)
	result.validationPolicy = &oidcInsecure
	require.Error(t, result.validatePolicy(oidcPolicy))
}

func TestRefreshValidationPolicyRejectsDifferentCustomRootPool(t *testing.T) {
	firstPool := x509.NewCertPool()
	secondPool := x509.NewCertPool()

	firstPool.AddCert(&x509.Certificate{Raw: []byte("first-root"), RawSubject: []byte("first")})
	secondPool.AddCert(&x509.Certificate{Raw: []byte("second-root"), RawSubject: []byte("second")})

	first := tokenURLRefreshValidationPolicy(
		"client",
		"secret",
		"access_token",
		"https://issuer.example/token",
	)
	first.rootCAs = firstPool
	second := first
	second.rootCAs = secondPool

	require.Error(t, (&tokenRefreshResult{validationPolicy: &first}).validatePolicy(second))
	require.NoError(t, (&tokenRefreshResult{validationPolicy: &first}).validatePolicy(first))
}

func TestRefreshCookieVersionRejectsForgedEpochOverflow(t *testing.T) {
	original := refreshCookieVersion.Swap(uint64(time.Now().UnixNano()))

	t.Cleanup(func() { refreshCookieVersion.Store(original) })

	forged := refreshedCookieVersion(math.MaxUint64, 10)
	assert.LessOrEqual(t, forged, uint64(time.Now().Add(time.Minute).UnixNano()))

	refreshCookieVersion.Store(math.MaxUint64)

	recovered := nextRefreshCookieVersion()
	assert.LessOrEqual(t, recovered, uint64(time.Now().Add(time.Minute).UnixNano()))
}

func TestPendingBrowserIntentSurvivesRefreshExchangeTimeout(t *testing.T) {
	const chain = "slow-refresh-intent"

	latestRefreshByChain.Delete(refreshStateKey{chainID: chain})
	t.Cleanup(func() { latestRefreshByChain.Delete(refreshStateKey{chainID: chain}) })

	require.True(t, recordPendingCookieDelivery(
		chain,
		"cluster\x00example",
		"OLD",
		nil,
		oldTokenTTL,
		uint64(0),
	))

	value, ok := latestRefreshByChain.Load(refreshStateKey{chainID: chain})
	require.True(t, ok)

	deadline := time.Unix(0, value.(*latestRefreshState).recoveryDeadline.Load())
	assert.GreaterOrEqual(t, time.Until(deadline), refreshTimeout-time.Second)
}

func TestQueuedSuccessfulRefreshCountsAsSharedSuccessorOnCancellation(t *testing.T) {
	policy := refreshValidationPolicy{tokenType: "access_token"}
	result := &tokenRefreshResult{validationPolicy: &policy}

	assert.True(t, successfulSharedRefresh(singleflight.Result{
		Val: result,
	}, policy))
	assert.False(t, successfulSharedRefresh(singleflight.Result{
		Err: errors.New("refresh failed"),
	}, policy))
}

func TestCachedRefreshRejectsWeakerValidationPolicy(t *testing.T) {
	skipTLS := true
	server := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Fatal("policy-incompatible cache result should not reach discovery")
	}))
	t.Cleanup(server.Close)

	tokenCache := cache.New[interface{}]()

	t.Cleanup(func() { require.NoError(t, tokenCache.Close()) })

	insecureConfig := &kubeconfig.OidcConfig{
		ClientID:      "client",
		ClientSecret:  "secret",
		SkipTLSVerify: &skipTLS,
	}
	insecurePolicy := oidcRefreshValidationPolicy(
		insecureConfig,
		"access_token",
		server.URL,
		"",
	)
	result := &tokenRefreshResult{
		token: &oauth2.Token{
			AccessToken: "CACHED",
			Expiry:      time.Now().Add(time.Hour),
		},
		validationPolicy: &insecurePolicy,
		chainID:          "OLD",
		generation:       refreshGeneration.Add(1),
		sourceToken:      "OLD",
		cacheScope:       cacheScopeOf(tokenCache),
	}
	require.NoError(t, tokenCache.Set(
		context.Background(),
		refreshedTokenKeyPrefix+"OLD",
		result,
	))
	require.NoError(t, CacheOIDCRefreshOwner(
		context.Background(),
		tokenCache,
		"OLD",
		"client",
		server.URL,
		time.Hour,
	))

	_, err := refreshAndCacheNewToken(
		context.Background(),
		&kubeconfig.OidcConfig{ClientID: "client", ClientSecret: "secret"},
		tokenCache,
		"access_token",
		"OLD",
		server.URL,
		"",
		time.Hour,
	)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "incompatible with certificate or issuer validation policy")
}

//nolint:funlen // Exercises terminal policy rejection, intent release, and recovery retirement.
func TestTerminalPolicyFailureRetiresPendingRecovery(t *testing.T) {
	const (
		token   = "POLICY_FAILURE_OLD"
		cluster = "policy-failure"
	)

	insecure := true
	weakPolicy := oidcRefreshValidationPolicy(
		&kubeconfig.OidcConfig{
			ClientID:      "client",
			ClientSecret:  "secret",
			SkipTLSVerify: &insecure,
		},
		"access_token",
		"https://issuer.example",
		"",
	)
	tokenCache := cache.New[interface{}]()

	t.Cleanup(func() { require.NoError(t, tokenCache.Close()) })

	result := &tokenRefreshResult{
		token: &oauth2.Token{
			AccessToken: "POLICY_FAILURE_NEW",
			Expiry:      time.Now().Add(time.Hour),
		},
		validationPolicy: &weakPolicy,
		cookieClaims:     &sync.Map{},
		chainID:          token,
		generation:       refreshGeneration.Add(1),
		sourceToken:      token,
		cacheScope:       cacheScopeOf(tokenCache),
	}
	recordLatestRefreshResult(token, result)
	t.Cleanup(func() {
		latestRefreshByChain.Delete(refreshStateKey{
			chainID:    token,
			cacheScope: cacheScopeOf(tokenCache),
		})
	})
	require.NoError(t, tokenCache.Set(
		t.Context(),
		refreshedTokenKeyPrefix+token,
		result,
	))
	require.NoError(t, tokenCache.Set(
		t.Context(),
		recoveryTokenKeyPrefix+token,
		result,
	))
	require.NoError(t, CacheOIDCRefreshOwner(
		t.Context(),
		tokenCache,
		token,
		"client",
		"https://issuer.example",
		time.Hour,
	))

	request := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodGet,
		"/clusters/"+cluster,
		nil,
	)
	request.AddCookie(&http.Cookie{
		Name:     "headlamp-auth-" + SanitizeClusterName(cluster) + ".0",
		Value:    token,
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})
	params := RefreshAndSetTokenParams{
		Ctx:                t.Context(),
		OIDCAuthConfig:     &kubeconfig.OidcConfig{ClientID: "client", ClientSecret: "secret"},
		Cache:              tokenCache,
		Token:              token,
		Cluster:            cluster,
		Writer:             httptest.NewRecorder(),
		Request:            request,
		TelemetryHandler:   &telemetry.RequestHandler{},
		OIDCUseAccessToken: true,
		OIDCIdpIssuerURL:   "https://issuer.example",
		SessionTTL:         int(time.Hour.Seconds()),
	}

	_ = refreshAndSetToken(params, true)

	_, pending := result.pendingCookieDestinations().Load(
		pendingCookieIntentKey{
			destination: refreshCookieDestination(params),
			ownerToken:  token,
		},
	)
	assert.False(t, pending)

	_, retiring := result.recoveryRetirementKeys().Load(recoveryTokenKeyPrefix + token)
	assert.True(t, retiring)
}

//nolint:funlen // Coordinates two generations and a delayed policy-incompatible cookie write.
func TestDelayedCookieDeliveryRejectsWeakerValidationPolicy(t *testing.T) {
	const (
		chain       = "mixed-policy-delivery-chain"
		destination = "strict-cluster\x00base"
	)

	stateKey := refreshStateKey{chainID: chain}
	latestRefreshByChain.Delete(stateKey)
	latestCookieDelivery.Delete(cookieDeliveryKey(chain, destination))
	t.Cleanup(func() {
		latestRefreshByChain.Delete(stateKey)
		latestCookieDelivery.Delete(cookieDeliveryKey(chain, destination))
	})

	insecure := true
	strongerPolicy := oidcRefreshValidationPolicy(
		&kubeconfig.OidcConfig{ClientID: "client", ClientSecret: "secret"},
		"access_token",
		"https://issuer.example",
		"",
	)
	weakerPolicy := oidcRefreshValidationPolicy(
		&kubeconfig.OidcConfig{
			ClientID:      "client",
			ClientSecret:  "secret",
			SkipTLSVerify: &insecure,
		},
		"access_token",
		"https://issuer.example",
		"",
	)
	original := &tokenRefreshResult{
		token:            &oauth2.Token{AccessToken: "STRICT", Expiry: time.Now().Add(time.Hour)},
		validationPolicy: &strongerPolicy,
		cookieClaims:     &sync.Map{},
		chainID:          chain,
		generation:       refreshGeneration.Add(1),
	}
	recordLatestRefreshResult(chain, original)

	request := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodGet,
		"/clusters/strict-cluster/api",
		nil,
	)
	recorder := httptest.NewRecorder()
	delivery, claimed := original.claimCookieWrite(t.Context(), destination)
	require.True(t, claimed)

	delivery.stageLatest = stageLatestRefreshCookies(
		RefreshAndSetTokenParams{
			Request:            request,
			Writer:             recorder,
			OIDCUseAccessToken: true,
			Cluster:            "strict-cluster",
			BaseURL:            "base",
			TelemetryHandler:   &telemetry.RequestHandler{},
		},
		delivery,
		strongerPolicy,
	)

	newer := &tokenRefreshResult{
		token:            &oauth2.Token{AccessToken: "INSECURE", Expiry: time.Now().Add(time.Hour)},
		validationPolicy: &weakerPolicy,
		cookieClaims:     &sync.Map{},
		chainID:          chain,
		generation:       refreshGeneration.Add(1),
	}
	recordLatestRefreshResult(chain, newer)

	writer := &refreshResponseWriter{
		ResponseWriter: recorder,
		delivery:       delivery,
		ctx:            t.Context(),
	}
	assert.False(t, writer.prepareCookies())
	assert.Empty(t, request.Header.Get("Authorization"))
	assert.Empty(t, recorder.Header().Get("Set-Cookie"))
}

//nolint:funlen // Coordinates two validation policies around one blocked token exchange.
func TestRefreshConfigurationsShareGuardButNotValidationResult(t *testing.T) {
	const oldToken = "SHARED-GUARD-OLD"

	var (
		entered     = make(chan struct{})
		release     = make(chan struct{})
		enteredOnce sync.Once
		releaseOnce sync.Once
		exchanges   atomic.Int32
		server      *httptest.Server
	)

	server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/.well-known/openid-configuration":
			require.NoError(t, json.NewEncoder(w).Encode(map[string]any{
				"issuer":                 server.URL,
				"authorization_endpoint": server.URL + "/authorize",
				"token_endpoint":         server.URL + "/token",
				"jwks_uri":               server.URL + "/keys",
			}))
		case "/token":
			exchanges.Add(1)
			enteredOnce.Do(func() { close(entered) })
			<-release
			w.Header().Set("Content-Type", "application/json")
			require.NoError(t, json.NewEncoder(w).Encode(map[string]any{
				"access_token":  "NEW_ACCESS",
				"token_type":    "Bearer",
				"expires_in":    3600,
				"refresh_token": "NEW_REFRESH",
			}))
		default:
			http.NotFound(w, r)
		}
	}))

	t.Cleanup(func() {
		releaseOnce.Do(func() { close(release) })
		server.Close()
	})

	tokenCache := cache.New[interface{}]()

	t.Cleanup(func() { require.NoError(t, tokenCache.Close()) })
	require.NoError(t, tokenCache.Set(
		context.Background(),
		oidcKeyPrefix+oldToken,
		"SHARED_REFRESH",
	))
	require.NoError(t, CacheOIDCRefreshOwner(
		context.Background(),
		tokenCache,
		oldToken,
		"client",
		server.URL,
		time.Hour,
	))

	skipTLS := true
	loose := &kubeconfig.OidcConfig{
		ClientID:      "client",
		ClientSecret:  "secret-a",
		SkipTLSVerify: &skipTLS,
	}
	strict := &kubeconfig.OidcConfig{
		ClientID:     "client",
		ClientSecret: "secret-b",
	}

	leaderDone := make(chan error, 1)

	go func() {
		_, err := refreshAndCacheNewToken(
			context.Background(),
			loose,
			tokenCache,
			"access_token",
			oldToken,
			server.URL,
			"",
			time.Hour,
		)
		leaderDone <- err
	}()

	<-entered

	followerDone := make(chan error, 1)

	go func() {
		_, err := refreshAndCacheNewToken(
			context.Background(),
			strict,
			tokenCache,
			"access_token",
			oldToken,
			server.URL,
			"",
			time.Hour,
		)
		followerDone <- err
	}()

	require.Never(t, func() bool {
		return exchanges.Load() > 1
	}, 30*time.Millisecond, 5*time.Millisecond)
	releaseOnce.Do(func() { close(release) })

	require.NoError(t, <-leaderDone)
	require.Error(t, <-followerDone)
	assert.EqualValues(t, 1, exchanges.Load())
}

func TestStricterRefreshCanBeReusedByLooserTLSCaller(t *testing.T) {
	invalidForStrict := oidcRefreshValidationPolicy(
		&kubeconfig.OidcConfig{ClientID: "client", ClientSecret: "secret"},
		"access_token",
		"https://issuer.example",
		"",
	)
	skipTLS := true
	looser := oidcRefreshValidationPolicy(
		&kubeconfig.OidcConfig{
			ClientID:      "client",
			ClientSecret:  "secret",
			SkipTLSVerify: &skipTLS,
		},
		"access_token",
		"https://issuer.example",
		"",
	)

	assert.True(t, looser.allowsReuseOf(&invalidForStrict))
	assert.False(t, invalidForStrict.allowsReuseOf(&looser))
}

func TestRefreshedAccessTokenChecksJWTExpiryWithoutOAuthExpiry(t *testing.T) {
	expiredJWT := makeJWTWithPayloadForInternalTest(t, time.Now().Add(-time.Minute))
	validJWT := makeJWTWithPayloadForInternalTest(t, time.Now().Add(time.Minute))

	assert.False(t, refreshedTokenIsValid(
		&oauth2.Token{AccessToken: expiredJWT},
		"access_token",
	))
	assert.True(t, refreshedTokenIsValid(
		&oauth2.Token{AccessToken: validJWT},
		"access_token",
	))
	assert.True(t, refreshedTokenIsValid(
		&oauth2.Token{AccessToken: "opaque-token"}, //nolint:gosec // Opaque-token fixture.
		"access_token",
	))
}

func TestLatestGenerationAdvancesBlockedCookieDelivery(t *testing.T) {
	const (
		chain       = "latest-generation-delivery-chain"
		destination = "cluster\x00base"
	)

	stateKey := refreshStateKey{chainID: chain}
	latestRefreshByChain.Delete(stateKey)
	t.Cleanup(func() { latestRefreshByChain.Delete(stateKey) })

	older := &tokenRefreshResult{
		chainID:     chain,
		generation:  refreshGeneration.Add(1),
		sourceToken: "A",
	}
	recordLatestRefreshResult(chain, older)
	recordPendingCookieDelivery(chain, destination, "A")

	latest := &tokenRefreshResult{
		chainID:     chain,
		generation:  refreshGeneration.Add(1),
		sourceToken: "B",
	}
	recordLatestRefreshResult(chain, latest)

	intent, ok := older.pendingCookieDestinations().Load(
		pendingCookieIntentKey{destination: destination, ownerToken: "A"},
	)
	require.True(t, ok)
	assert.Equal(t, latest.generation, intent.(pendingCookieIntent).generation)

	older.completeCookieDelivery(destination)
	assert.True(t, latest.hasPendingCookieDelivery())
}

func TestRefreshStateUsesRecoveryDeadline(t *testing.T) {
	const chain = "short-recovery-refresh-state"

	stateKey := refreshStateKey{chainID: chain}
	latestRefreshByChain.Delete(stateKey)
	t.Cleanup(func() { latestRefreshByChain.Delete(stateKey) })

	result := &tokenRefreshResult{
		chainID:     chain,
		generation:  refreshGeneration.Add(1),
		sourceToken: "SHORT",
		lifetime:    time.Hour,
	}
	recordLatestRefreshResult(chain, result)

	value, ok := latestRefreshByChain.Load(stateKey)
	require.True(t, ok)

	state := value.(*latestRefreshState)
	state.recoveryDeadline.Store(time.Now().Add(-time.Second).UnixNano())

	runLatestRefreshCleanup(stateKey, state, time.Millisecond)

	_, ok = latestRefreshByChain.Load(stateKey)
	assert.False(t, ok)
}

func TestCompletedRefreshStateIsReleasedAfterFinalCookieDelivery(t *testing.T) {
	const (
		chain       = "completed-refresh-release"
		destination = "cluster\x00base"
	)

	stateKey := refreshStateKey{chainID: chain}
	latestRefreshByChain.Delete(stateKey)
	t.Cleanup(func() { latestRefreshByChain.Delete(stateKey) })

	result := &tokenRefreshResult{
		cookieClaims: &sync.Map{},
		chainID:      chain,
		generation:   refreshGeneration.Add(1),
		sourceToken:  "OLD",
		lifetime:     time.Hour,
	}
	recordPendingCookieDelivery(chain, destination, "OLD")
	recordLatestRefreshResult(chain, result)
	delivery, claimed := result.claimCookieWrite(context.Background(), destination)
	require.True(t, claimed)

	delivery.finish(true)

	_, remains := latestRefreshByChain.Load(stateKey)
	assert.True(t, remains)
}

func TestCompletedDeliveryRetainsLatestResultForDelayedRecovery(t *testing.T) {
	const chain = "completed-multi-generation-recovery"

	tokenCache := cache.New[interface{}]()

	t.Cleanup(func() { require.NoError(t, tokenCache.Close()) })

	cacheScope := cacheScopeOf(tokenCache)
	stateKey := refreshStateKey{chainID: chain, cacheScope: cacheScope}

	latestRefreshByChain.Delete(stateKey)
	t.Cleanup(func() { latestRefreshByChain.Delete(stateKey) })

	first := &tokenRefreshResult{
		token: &oauth2.Token{
			AccessToken: "B",
			Expiry:      time.Now().Add(time.Hour),
		},
		cookieClaims: &sync.Map{},
		chainID:      chain,
		generation:   refreshGeneration.Add(1),
		sourceToken:  "A",
		cacheScope:   cacheScope,
	}
	recordLatestRefreshResult(chain, first)
	firstDelivery, claimed := first.claimCookieWrite(t.Context(), "cluster\x00base")
	require.True(t, claimed)
	firstDelivery.finish(true)

	latest := &tokenRefreshResult{
		token: &oauth2.Token{
			AccessToken: "C",
			Expiry:      time.Now().Add(time.Hour),
		},
		chainID:     chain,
		generation:  refreshGeneration.Add(1),
		sourceToken: "B",
		cacheScope:  cacheScope,
	}
	recordLatestRefreshResult(chain, latest)

	require.NoError(t, tokenCache.Set(
		t.Context(),
		recoveryTokenKeyPrefix+"A",
		first,
	))

	recovered, _, err := recoveryRefreshResult(
		t.Context(),
		tokenCache,
		"access_token",
		"A",
	)
	require.NoError(t, err)
	assert.Same(t, latest, recovered)
	assert.Equal(t, "C", recovered.token.AccessToken)
}

func TestLatestRefreshAndCookieClaimsAreScopedByCache(t *testing.T) {
	const (
		chain       = "shared-chain-two-caches"
		destination = "cluster\x00base"
	)

	firstCache := cache.New[interface{}]()
	secondCache := cache.New[interface{}]()

	t.Cleanup(func() {
		_ = firstCache.Close()
		_ = secondCache.Close()
	})

	first := &tokenRefreshResult{
		token:        &oauth2.Token{AccessToken: "first"},
		cookieClaims: &sync.Map{},
		chainID:      chain,
		generation:   refreshGeneration.Add(1),
		cacheScope:   cacheScopeOf(firstCache),
	}
	second := &tokenRefreshResult{
		token:        &oauth2.Token{AccessToken: "second"},
		cookieClaims: &sync.Map{},
		chainID:      chain,
		generation:   refreshGeneration.Add(1),
		cacheScope:   cacheScopeOf(secondCache),
	}
	recordLatestRefreshResult(chain, first)
	recordLatestRefreshResult(chain, second)
	t.Cleanup(func() {
		latestRefreshByChain.Delete(refreshStateKey{chainID: chain, cacheScope: first.cacheScope})
		latestRefreshByChain.Delete(refreshStateKey{chainID: chain, cacheScope: second.cacheScope})
		latestCookieDelivery.Delete(cookieDeliveryKey(chain, destination, first.cacheScope))
		latestCookieDelivery.Delete(cookieDeliveryKey(chain, destination, second.cacheScope))
	})

	assert.Same(t, first, latestRefreshResult(chain, first.cacheScope))
	assert.Same(t, second, latestRefreshResult(chain, second.cacheScope))

	firstDelivery, firstClaimed := first.claimCookieWrite(context.Background(), destination)
	secondDelivery, secondClaimed := second.claimCookieWrite(context.Background(), destination)

	require.True(t, firstClaimed)
	require.True(t, secondClaimed)
	assert.NotSame(t, firstDelivery.state, secondDelivery.state)
}

func TestRefreshStateBoundsCookieDestinations(t *testing.T) {
	const chain = "bounded-cookie-destinations"

	stateKey := refreshStateKey{chainID: chain}
	latestRefreshByChain.Delete(stateKey)
	t.Cleanup(func() { latestRefreshByChain.Delete(stateKey) })

	result := &tokenRefreshResult{
		cookieClaims: &sync.Map{},
		chainID:      chain,
		generation:   refreshGeneration.Add(1),
	}
	recordLatestRefreshResult(chain, result)

	deliveries := make([]*cookieDelivery, 0, maxCookieDestinations)

	var fallback *cookieDelivery

	for index := 0; index <= maxCookieDestinations; index++ {
		delivery, claimed := result.claimCookieWrite(
			t.Context(),
			fmt.Sprintf("host-%d\x00", index),
		)
		if index < maxCookieDestinations {
			require.True(t, claimed)

			deliveries = append(deliveries, delivery)
		} else {
			require.True(t, claimed)
			assert.Nil(t, delivery.state)
			fallback = delivery
		}
	}

	for _, delivery := range deliveries {
		delivery.finish(false)
	}

	state := currentLatestRefreshState(chain)
	require.NotNil(t, state)
	assert.Equal(t, int64(maxCookieDestinations), state.cookieDestinationCount.Load())

	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/fallback", nil)
	recorder := httptest.NewRecorder()
	fallback.ownerToken = "OLD"
	fallback.stage = stageRefreshCookies(RefreshAndSetTokenParams{
		Writer:           recorder,
		Request:          request,
		Cluster:          "fallback",
		TelemetryHandler: &telemetry.RequestHandler{},
		SessionTTL:       3600,
	}, &oauth2.Token{AccessToken: "NEW"}, "NEW", fallback)
	writer := &refreshResponseWriter{
		ResponseWriter: recorder,
		delivery:       fallback,
		ctx:            t.Context(),
	}
	require.True(t, writer.prepareCookies())
	assert.NotEmpty(t, recorder.Header().Values("Set-Cookie"))
	fallback.finish(true)
}

func TestRecoveryRetirementSpansIntermediateRotations(t *testing.T) {
	const (
		chain       = "multi-rotation-recovery-chain"
		destination = "cluster\x00base"
	)

	latestRefreshByChain.Delete(refreshStateKey{chainID: chain})
	t.Cleanup(func() { latestRefreshByChain.Delete(refreshStateKey{chainID: chain}) })

	tokenCache := cache.New[interface{}]()

	t.Cleanup(func() { require.NoError(t, tokenCache.Close()) })

	recordPendingCookieDelivery(chain, destination, "A")

	for _, token := range []string{"A", "B", "C"} {
		result := &tokenRefreshResult{
			token:       &oauth2.Token{AccessToken: "ACCESS_" + token},
			chainID:     chain,
			generation:  refreshGeneration.Add(1),
			sourceToken: token,
		}
		recordLatestRefreshResult(chain, result)
		cacheRecoveryOutcome(context.Background(), tokenCache, token, result, time.Hour)
	}

	latest := latestRefreshResult(chain)
	require.NotNil(t, latest)
	latest.completeCookieDelivery(destination)
	latest.retireRecovery(tokenCache, recoveryTokenKeyPrefix+"A")

	for _, token := range []string{"A", "B", "C"} {
		key := recoveryTokenKeyPrefix + token
		_, retired := latest.recoveryRetirementKeys().Load(key)
		assert.Truef(t, retired, "recovery alias %s was not retired", key)
	}
}

func TestHeaderOnlyRecoveryIsRetiredInsideSharedOperation(t *testing.T) {
	const (
		chain    = "header-only-shared-retirement-chain"
		oldValue = "HEADER_ONLY_SHARED"
	)

	latestRefreshByChain.Delete(refreshStateKey{chainID: chain})
	t.Cleanup(func() { latestRefreshByChain.Delete(refreshStateKey{chainID: chain}) })

	tokenCache := cache.New[interface{}]()

	t.Cleanup(func() { require.NoError(t, tokenCache.Close()) })

	result := &tokenRefreshResult{
		token:       &oauth2.Token{AccessToken: "access"},
		chainID:     chain,
		generation:  refreshGeneration.Add(1),
		sourceToken: oldValue,
	}
	recordLatestRefreshResult(chain, result)
	cacheRecoveryOutcome(context.Background(), tokenCache, oldValue, result, time.Hour)

	_, retired := result.recoveryRetirementKeys().Load(recoveryTokenKeyPrefix + oldValue)
	assert.True(t, retired)
	assert.False(t, result.hasPendingCookieDelivery())
}

//nolint:funlen // Coordinates retirement, restoration, and cache assertions.
func TestRecoveryRestoreSerializesWithRetirement(t *testing.T) {
	const (
		chain       = "recovery-retirement-serialization-chain"
		source      = "SERIALIZED_RECOVERY"
		destination = "cluster\x00base"
	)

	latestRefreshByChain.Delete(refreshStateKey{chainID: chain})
	t.Cleanup(func() { latestRefreshByChain.Delete(refreshStateKey{chainID: chain}) })

	baseCache := cache.New[interface{}]()

	t.Cleanup(func() { require.NoError(t, baseCache.Close()) })

	key := recoveryTokenKeyPrefix + source
	require.NoError(t, baseCache.Set(context.Background(), key, "initial"))

	blockedCache := &blockingUpdateTTLCache{
		Cache:   baseCache,
		entered: make(chan struct{}),
		release: make(chan struct{}),
	}
	result := &tokenRefreshResult{
		chainID:     chain,
		generation:  refreshGeneration.Add(1),
		sourceToken: source,
	}
	recordLatestRefreshResult(chain, result)
	result.sharedRecoveryAliasKeys().Store(key, struct{}{})

	retired := make(chan struct{})

	go func() {
		result.retireRecovery(blockedCache, key)
		close(retired)
	}()

	<-blockedCache.entered

	restored := make(chan struct{})

	go func() {
		recordPendingCookieDelivery(
			chain,
			destination,
			source,
			cacheScopeOf(blockedCache),
		)
		restorePendingCookieRecovery(
			RefreshAndSetTokenParams{
				Ctx:        context.Background(),
				Cache:      blockedCache,
				SessionTTL: int(time.Hour.Seconds()),
			},
			result,
			key,
			destination,
		)
		close(restored)
	}()

	close(blockedCache.release)
	<-retired
	<-restored

	cached, err := baseCache.Get(context.Background(), key)
	require.NoError(t, err)
	assert.Same(t, result, cached)
	_, stillRetired := result.recoveryRetirementKeys().Load(key)
	assert.False(t, stillRetired)

	_, trackedAlias := result.sharedRecoveryAliasKeys().Load(key)
	assert.True(t, trackedAlias)
	assert.True(t, result.hasPendingCookieDelivery())
}

func TestRetiringMissingAliasDoesNotScheduleTracking(t *testing.T) {
	const chain = "missing-recovery-alias-chain"

	result := &tokenRefreshResult{
		chainID:     chain,
		generation:  refreshGeneration.Add(1),
		sourceToken: "MISSING_RECOVERY",
	}
	recordLatestRefreshResult(chain, result)
	t.Cleanup(func() { latestRefreshByChain.Delete(refreshStateKey{chainID: chain}) })

	key := recoveryTokenKeyPrefix + result.sourceToken
	result.sharedRecoveryAliasKeys().Store(key, struct{}{})

	tokenCache := cache.New[interface{}]()

	t.Cleanup(func() { require.NoError(t, tokenCache.Close()) })
	result.retireRecovery(tokenCache, key)

	_, tracked := result.recoveryRetirementKeys().Load(key)
	_, retained := result.sharedRecoveryAliasKeys().Load(key)

	assert.False(t, tracked)
	assert.False(t, retained)
}

func TestFailedUntrackedRefreshLeavesNoProcessState(t *testing.T) {
	const chain = "FAILED_UNTRACKED_REFRESH"

	latestRefreshByChain.Delete(refreshStateKey{chainID: chain})
	recordPendingCookieDelivery(chain, "cluster\x00base", chain)
	stateValue, loaded := latestRefreshByChain.Load(refreshStateKey{chainID: chain})
	require.True(t, loaded)
	require.NotNil(t, stateValue.(*latestRefreshState).cleanupTimer.Load())

	abandonFailedPendingCookieDelivery(chain, nil)

	_, loaded = latestRefreshByChain.Load(refreshStateKey{chainID: chain})
	assert.False(t, loaded)
	assert.Nil(t, stateValue.(*latestRefreshState).cleanupTimer.Load())

	tokenCache := cache.New[interface{}]()

	t.Cleanup(func() { require.NoError(t, tokenCache.Close()) })

	resolvedChain, trusted, _ := pendingCookieRefreshChain(
		context.Background(),
		tokenCache,
		"id_token",
		chain,
	)
	assert.Equal(t, chain, resolvedChain)
	assert.False(t, trusted)
}

//nolint:funlen // Coordinates recovery policy, cache ownership, and discovery bypass.
func TestRefreshAndCacheNewTokenRecoversLatestUndeliveredOutcome(t *testing.T) {
	const oldToken = "OLD_RECOVERY"

	validIDToken := makeJWTWithPayloadForInternalTest(t, time.Now().Add(time.Hour))
	refreshed := (&oauth2.Token{
		AccessToken:  "ACCESS_RECOVERED",
		RefreshToken: "REFRESH_RECOVERED",
		Expiry:       time.Now().Add(time.Hour),
	}).WithExtra(map[string]interface{}{"id_token": validIDToken})
	result := &tokenRefreshResult{
		token:        refreshed,
		cookieClaims: &sync.Map{},
		chainID:      oldToken,
		generation:   refreshGeneration.Add(1),
	}

	discoveryCalled := false
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		discoveryCalled = true

		http.Error(w, "discovery should not run", http.StatusInternalServerError)
	}))
	t.Cleanup(server.Close)

	tokenCache := cache.New[interface{}]()

	t.Cleanup(func() { _ = tokenCache.Close() })
	require.NoError(t, tokenCache.SetWithTTL(
		context.Background(),
		recoveryTokenKeyPrefix+oldToken,
		result,
		time.Hour,
	))
	require.NoError(t, CacheOIDCRefreshOwner(
		context.Background(),
		tokenCache,
		oldToken,
		"cid",
		server.URL,
		time.Hour,
	))
	policy := oidcRefreshValidationPolicy(
		&kubeconfig.OidcConfig{ClientID: "cid", ClientSecret: "secret"},
		"id_token",
		server.URL,
		"",
	)
	result.validationPolicy = &policy

	recovered, err := refreshAndCacheNewToken(
		context.Background(),
		&kubeconfig.OidcConfig{ClientID: "cid", ClientSecret: "secret"},
		tokenCache,
		"id_token",
		oldToken,
		server.URL,
		"",
		time.Hour,
	)
	require.NoError(t, err)
	assert.Same(t, result, recovered)
	assert.False(t, discoveryCalled)
}

//nolint:funlen // Covers cache-scoped expired recovery and discovery bypass.
func TestRefreshAndCacheNewTokenUsesNewerChainResultForExpiredRecovery(t *testing.T) {
	const oldToken = "OLD_RECOVERY_NEWER"

	tokenCache := cache.New[interface{}]()

	t.Cleanup(func() { _ = tokenCache.Close() })

	expired := (&oauth2.Token{
		AccessToken: "ACCESS_EXPIRED",
		Expiry:      time.Now().Add(-time.Minute),
	}).WithExtra(map[string]interface{}{"id_token": "ID_EXPIRED"})
	recovery := &tokenRefreshResult{
		token:        expired,
		cookieClaims: &sync.Map{},
		chainID:      oldToken,
		generation:   refreshGeneration.Add(1),
		cacheScope:   cacheScopeOf(tokenCache),
	}

	latest := &tokenRefreshResult{
		token: &oauth2.Token{
			AccessToken: "ACCESS_CURRENT",
			Expiry:      time.Now().Add(time.Hour),
		},
		cookieClaims: &sync.Map{},
		chainID:      oldToken,
		generation:   refreshGeneration.Add(1),
		cacheScope:   cacheScopeOf(tokenCache),
	}
	recordLatestRefreshResult(oldToken, latest)
	t.Cleanup(func() {
		latestRefreshByChain.Delete(refreshStateKey{
			chainID:    oldToken,
			cacheScope: cacheScopeOf(tokenCache),
		})
	})
	require.NoError(t, tokenCache.SetWithTTL(
		context.Background(),
		recoveryTokenKeyPrefix+oldToken,
		recovery,
		time.Hour,
	))

	discoveryCalled := false
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		discoveryCalled = true

		http.Error(w, "discovery should not run", http.StatusInternalServerError)
	}))
	t.Cleanup(server.Close)
	require.NoError(t, CacheOIDCRefreshOwner(
		context.Background(),
		tokenCache,
		oldToken,
		"cid",
		server.URL,
		time.Hour,
	))
	policy := oidcRefreshValidationPolicy(
		&kubeconfig.OidcConfig{ClientID: "cid", ClientSecret: "secret"},
		"access_token",
		server.URL,
		"",
	)
	recovery.validationPolicy = &policy
	latest.validationPolicy = &policy

	recovered, err := refreshAndCacheNewToken(
		context.Background(),
		&kubeconfig.OidcConfig{ClientID: "cid", ClientSecret: "secret"},
		tokenCache,
		"access_token",
		oldToken,
		server.URL,
		"",
		time.Hour,
	)
	require.NoError(t, err)
	assert.Same(t, latest, recovered)
	assert.False(t, discoveryCalled)
}

func TestRecentRefreshResultPrefersLatestUsableGeneration(t *testing.T) {
	const chain = "latest-cached-generation"

	tokenCache := cache.New[interface{}]()

	t.Cleanup(func() { require.NoError(t, tokenCache.Close()) })

	stateKey := refreshStateKey{
		chainID:    chain,
		cacheScope: cacheScopeOf(tokenCache),
	}

	nearExpiry := makeJWTWithPayloadForInternalTest(t, time.Now().Add(time.Second))
	cached := &tokenRefreshResult{
		token: (&oauth2.Token{AccessToken: "near", Expiry: time.Now().Add(time.Hour)}).
			WithExtra(map[string]interface{}{"id_token": nearExpiry}),
		chainID:      chain,
		generation:   refreshGeneration.Add(1),
		cacheScope:   cacheScopeOf(tokenCache),
		cookieClaims: &sync.Map{},
	}
	latestToken := makeJWTWithPayloadForInternalTest(t, time.Now().Add(time.Hour))
	latest := &tokenRefreshResult{
		token: (&oauth2.Token{AccessToken: "current", Expiry: time.Now().Add(time.Hour)}).
			WithExtra(map[string]interface{}{"id_token": latestToken}),
		chainID:      chain,
		generation:   refreshGeneration.Add(1),
		cacheScope:   cacheScopeOf(tokenCache),
		cookieClaims: &sync.Map{},
	}
	recordLatestRefreshResult(chain, latest)
	t.Cleanup(func() { latestRefreshByChain.Delete(stateKey) })
	assert.Same(t, latest, latestRefreshResult(chain, cacheScopeOf(tokenCache)))
	require.NoError(t, tokenCache.Set(
		t.Context(),
		refreshedTokenKeyPrefix+"OLD",
		cached,
	))

	result, successor, err := recentRefreshResult(
		t.Context(),
		tokenCache,
		"id_token",
		"OLD",
	)
	require.NoError(t, err)
	assert.Empty(t, successor)
	assert.Same(t, latest, result)
}

func makeJWTWithPayloadForInternalTest(t *testing.T, expiry time.Time) string {
	t.Helper()

	payload := base64.RawURLEncoding.EncodeToString(
		[]byte(fmt.Sprintf(`{"exp":%d}`, expiry.Unix())),
	)

	return "eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0." + payload + "."
}

func requirePrepareCookies(t *testing.T, writer *refreshResponseWriter) {
	t.Helper()

	if !writer.prepareCookies() {
		t.Fatal("could not acquire cookie claim")
	}
}

func assertCookieHeader(t *testing.T, values []string, expected string) {
	t.Helper()

	for _, value := range values {
		if strings.HasPrefix(value, expected) {
			return
		}
	}

	t.Fatalf("cookie %q missing from %q", expected, values)
}

type hijackResponseWriter struct {
	*httptest.ResponseRecorder
	hijack func() (net.Conn, *bufio.ReadWriter, error)
}

func (w *hijackResponseWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	return w.hijack()
}

type failingWriteConn struct {
	net.Conn
}

func (c *failingWriteConn) Write(_ []byte) (int, error) {
	return 0, errors.New("injected hijack flush failure")
}

type discardConn struct{}

func (*discardConn) Read([]byte) (int, error)          { return 0, io.EOF }
func (*discardConn) Write(payload []byte) (int, error) { return len(payload), nil }
func (*discardConn) Close() error                      { return nil }
func (*discardConn) LocalAddr() net.Addr               { return nil }
func (*discardConn) RemoteAddr() net.Addr              { return nil }
func (*discardConn) SetDeadline(time.Time) error       { return nil }
func (*discardConn) SetReadDeadline(time.Time) error   { return nil }
func (*discardConn) SetWriteDeadline(time.Time) error  { return nil }

type deadlineRecordingConn struct {
	net.Conn
	writeDeadline time.Time
}

type blockingUpdateTTLCache struct {
	cache.Cache[interface{}]
	entered chan struct{}
	release chan struct{}
	once    sync.Once
}

func (c *blockingUpdateTTLCache) UpdateTTL(ctx context.Context, key string, ttl time.Duration) error {
	c.once.Do(func() { close(c.entered) })
	<-c.release

	return c.Cache.UpdateTTL(ctx, key, ttl)
}

func (c *deadlineRecordingConn) SetWriteDeadline(deadline time.Time) error {
	c.writeDeadline = deadline

	return c.Conn.SetWriteDeadline(deadline)
}

type flushErrorResponseWriter struct {
	*httptest.ResponseRecorder
}

func (w *flushErrorResponseWriter) FlushError() error {
	return errors.New("flush failed")
}

type flushTrackingResponseWriter struct {
	*httptest.ResponseRecorder
	flushed bool
}

func (w *flushTrackingResponseWriter) FlushError() error {
	w.flushed = true

	return nil
}

type blockedFlushResponseWriter struct {
	*httptest.ResponseRecorder
	deadlineMu sync.Mutex
	deadline   time.Time
	started    chan struct{}
	once       sync.Once
}

type unsupportedFlushResponseWriter struct {
	header   http.Header
	status   int
	body     bytes.Buffer
	deadline time.Time
}

type recordingHeaderResponseWriter struct {
	*httptest.ResponseRecorder
	customHeader     http.Header
	writeHeaderCalls int
}

func (w *recordingHeaderResponseWriter) Header() http.Header {
	if w.customHeader != nil {
		return w.customHeader
	}

	return w.ResponseRecorder.Header()
}

func (w *recordingHeaderResponseWriter) WriteHeader(statusCode int) {
	w.writeHeaderCalls++
	w.ResponseRecorder.WriteHeader(statusCode)
}

func (w *unsupportedFlushResponseWriter) Header() http.Header {
	return w.header
}

func (w *unsupportedFlushResponseWriter) WriteHeader(statusCode int) {
	w.status = statusCode
}

func (w *unsupportedFlushResponseWriter) Write(payload []byte) (int, error) {
	if !w.deadline.IsZero() {
		return 0, errors.New("cookie deadline remained set during body write")
	}

	return w.body.Write(payload)
}

func (w *unsupportedFlushResponseWriter) SetWriteDeadline(deadline time.Time) error {
	w.deadline = deadline

	return nil
}

func (w *blockedFlushResponseWriter) SetWriteDeadline(deadline time.Time) error {
	w.deadlineMu.Lock()
	w.deadline = deadline
	w.deadlineMu.Unlock()

	return nil
}

func (w *blockedFlushResponseWriter) FlushError() error {
	w.once.Do(func() {
		close(w.started)
	})

	for {
		w.deadlineMu.Lock()
		deadline := w.deadline
		w.deadlineMu.Unlock()

		if !deadline.IsZero() && time.Now().After(deadline) {
			return errors.New("write deadline exceeded")
		}

		time.Sleep(time.Millisecond)
	}
}

func requireEventually(t *testing.T, timeout time.Duration, condition func() bool) {
	t.Helper()

	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if condition() {
			return
		}

		time.Sleep(time.Millisecond)
	}

	t.Fatal("condition was not met before timeout")
}
