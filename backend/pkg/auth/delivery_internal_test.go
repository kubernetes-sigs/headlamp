package auth

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"golang.org/x/oauth2"
)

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

	_, _ = rw.WriteString(
		"HTTP/1.1 101 Switching Protocols\r\nX-Large: " + strings.Repeat("x", 16*1024) + "\r\n",
	)

	if delivery.finished.Load() {
		t.Fatal("delivery committed before the complete upgrade header block")
	}

	_, _ = rw.WriteString("Set-Cookie: " + underlying.Header().Get("Set-Cookie") + "\r\n\r\n")
	if err := rw.Flush(); err != nil {
		t.Fatalf("flushing upgrade failed: %v", err)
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

func TestRefreshResponseWriterDoesNotFlushAfterLostClaim(t *testing.T) {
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

	if underlying.flushed {
		t.Fatal("a response that lost the cookie claim forced a network flush")
	}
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
	t.Cleanup(releaseEndpoint)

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
	t.Cleanup(server.Close)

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

type deadlineRecordingConn struct {
	net.Conn
	writeDeadline time.Time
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
