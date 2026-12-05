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

package terminal //nolint:testpackage // Tests cover unexported buildTerminalPodSpec.

import (
	"bytes"
	"context"
	"errors"
	"io"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	authenticationv1 "k8s.io/api/authentication/v1"
	k8sruntime "k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	ktesting "k8s.io/client-go/testing"
	"k8s.io/client-go/tools/remotecommand"
)

func TestVerifyUserWithClient(t *testing.T) {
	for _, testCase := range []struct {
		name     string
		username string
		apiErr   error
		wantErr  error
	}{
		{name: "authenticated user", username: "alice"},
		{name: "empty username", wantErr: ErrUnauthorizedUser},
		{name: "anonymous user", username: "system:anonymous", wantErr: ErrUnauthorizedUser},
		{name: "API failure", apiErr: errors.New("API unavailable"), wantErr: nil},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			client := fake.NewSimpleClientset()
			client.PrependReactor(
				"create",
				"selfsubjectreviews",
				func(action ktesting.Action) (bool, k8sruntime.Object, error) {
					if testCase.apiErr != nil {
						return true, nil, testCase.apiErr
					}

					review := action.(ktesting.CreateAction).GetObject().(*authenticationv1.SelfSubjectReview)
					review.Status.UserInfo.Username = testCase.username

					return true, review, nil
				},
			)

			username, err := VerifyUserWithClient(t.Context(), client)
			if testCase.apiErr != nil {
				assert.ErrorIs(t, err, testCase.apiErr)
				return
			}

			if testCase.wantErr != nil {
				assert.ErrorIs(t, err, testCase.wantErr)
				return
			}

			require.NoError(t, err)
			assert.Equal(t, testCase.username, username)
		})
	}

	client := fake.NewSimpleClientset()
	client.PrependReactor(
		"create",
		"selfsubjectreviews",
		func(ktesting.Action) (bool, k8sruntime.Object, error) {
			return true, nil, context.Canceled
		},
	)

	ctx, cancel := context.WithCancel(t.Context())
	cancel()

	_, err := VerifyUserWithClient(ctx, client)
	assert.ErrorIs(t, err, context.Canceled)
}

func TestVerifyUserIdentityWithClient(t *testing.T) {
	client := fake.NewSimpleClientset()
	client.PrependReactor(
		"create",
		"selfsubjectreviews",
		func(action ktesting.Action) (bool, k8sruntime.Object, error) {
			review := action.(ktesting.CreateAction).GetObject().(*authenticationv1.SelfSubjectReview)
			review.Status.UserInfo = authenticationv1.UserInfo{
				Username: "alice",
				UID:      "issuer-user-id",
				Groups:   []string{"developers"},
			}

			return true, review, nil
		},
	)

	identity, err := VerifyUserIdentityWithClient(t.Context(), client)

	require.NoError(t, err)
	assert.Equal(t, "alice", identity.Username)
	assert.Equal(t, "issuer-user-id", identity.UID)
	assert.Equal(t, []string{"developers"}, identity.Groups)
}

func TestSessionTokenStore(t *testing.T) {
	store := NewSessionTokenStore()

	assert.True(t, store.Reserve("alice", "oidc-secret-token", "prod-cluster"))
	assert.True(t, store.Reserve("alice", "oidc-secret-token", "prod-cluster"))
	assert.False(t, store.Reserve("alice", "oidc-secret-token", "prod-cluster"))
	store.Release("alice", "oidc-secret-token", "prod-cluster")
	store.Release("alice", "oidc-secret-token", "prod-cluster")

	tok, err := store.Issue("oidc-secret-token", "prod-cluster", "alice", time.Minute)
	require.NoError(t, err)
	assert.True(t, strings.HasPrefix(tok, sessionTokenPrefix))

	// Resolves for matching cluster.
	resolved, ok := store.Resolve(tok, "prod-cluster")
	assert.True(t, ok)
	assert.Equal(t, "oidc-secret-token", resolved)

	assert.True(t, store.Update(tok, "prod-cluster", "refreshed-token"))
	otherToken, err := store.Issue("oidc-secret-token", "prod-cluster", "bob", time.Minute)
	require.NoError(t, err)
	store.ReplaceCurrentUserToken("refreshed-token", "second-refresh", "prod-cluster")
	store.ReplaceCurrentUserToken("oidc-secret-token", "new-browser-token", "prod-cluster")
	resolved, ok = store.Resolve(tok, "prod-cluster")
	assert.True(t, ok)
	assert.Equal(t, "second-refresh", resolved)
	resolved, ok = store.Resolve(otherToken, "prod-cluster")
	assert.True(t, ok)
	assert.Equal(t, "new-browser-token", resolved)

	store.RevokeUserSessions("second-refresh", "prod-cluster")
	_, ok = store.Resolve(tok, "prod-cluster")
	assert.False(t, ok)

	_, err = store.Issue(
		"second-refresh",
		"prod-cluster",
		"alice",
		time.Minute,
	)
	assert.Error(t, err)

	// Rejected for a different cluster.
	_, ok = store.Resolve(tok, "other-cluster")
	assert.False(t, ok)

	// Revoke invalidates immediately.
	store.Revoke(tok)
	_, ok = store.Resolve(tok, "prod-cluster")
	assert.False(t, ok)
}

func TestSessionTokenStoreReservationStaysRevokedAtTombstoneCapacity(t *testing.T) {
	store := NewSessionTokenStore()

	for index := range maxRevocationEntries {
		token := "filler-" + strconv.Itoa(index)
		_, reserved := store.ReserveSession("filler", token, "prod-cluster")
		require.True(t, reserved)
		store.RevokeUserSessions(token, "prod-cluster")
		store.Release("filler", token, "prod-cluster")
	}

	reservation, reserved := store.ReserveSession("alice", "target-token", "prod-cluster")
	require.True(t, reserved)
	store.RevokeUserSessions("target-token", "prod-cluster")

	_, err := store.IssueReserved(reservation, time.Minute)
	assert.Error(t, err)
	assert.LessOrEqual(t, len(store.revoked), maxRevocationEntries)
}

func TestSessionTokenStoreRevokesActiveAndPendingLocalSessions(t *testing.T) {
	store := NewSessionTokenStore()
	closed := make(chan struct{})
	reservation := store.ReserveLocalSession("user-token", "main")
	require.NotNil(t, reservation)

	unregister, err := store.RegisterLocalSession(reservation, func() {
		close(closed)
	})
	require.NoError(t, err)

	store.RevokeUserSessions("user-token", "main")

	select {
	case <-closed:
	default:
		t.Fatal("local terminal was not closed by logout")
	}

	unregister()

	assert.Nil(t, store.ReserveLocalSession("user-token", "main"))

	store.AllowUserSessions("user-token", "main")
	pending := store.ReserveLocalSession("user-token", "main")
	require.NotNil(t, pending)
	store.RevokeUserSessions("user-token", "main")
	_, err = store.RegisterLocalSession(pending, func() {
		t.Fatal("revoked local terminal must not register")
	})
	assert.Error(t, err)
	store.ReleaseLocalSession(pending)

	emptyStore := NewSessionTokenStore()
	emptyStore.RevokeUserSessions("in-flight-token", "main")
	assert.Nil(t, emptyStore.ReserveLocalSession("in-flight-token", "main"))
	emptyStore.AllowUserSessions("in-flight-token", "main")
	assert.NotNil(t, emptyStore.ReserveLocalSession("in-flight-token", "main"))

	stale := NewSessionTokenStore()
	staleAuthentication := stale.ReserveSessionAuthentication("same-token", "main")
	require.NotNil(t, staleAuthentication)
	stale.RevokeUserSessions("same-token", "main")
	stale.AllowUserSessions("same-token", "main")
	assert.False(t, stale.PromotePodSession(staleAuthentication, "alice"))
	_, err = stale.RegisterLocalSession(staleAuthentication, func() {
		t.Fatal("pre-logout authentication must not survive same-token re-login")
	})
	assert.Error(t, err)
	stale.ReleaseLocalSession(staleAuthentication)
}

func TestBuildProxyKubeconfigAndPodSpec(t *testing.T) {
	kc, err := BuildProxyKubeconfig(
		"https://127.0.0.1:4466", "my-cluster", "hlterm_abc", "team-a", nil,
	)
	require.NoError(t, err)
	assert.Contains(t, string(kc), "https://127.0.0.1:4466/terminal-proxy/bXktY2x1c3Rlcg")
	assert.Contains(t, string(kc), "token: hlterm_abc")
	assert.Contains(t, string(kc), "namespace: team-a")
	assert.NotContains(t, string(kc), "insecure-skip-tls-verify")

	pod := buildTerminalPodSpec("headlamp-terminals", "alpine/k8s:1.31.4", 30*time.Minute)
	assert.Equal(t, "headlamp-terminals", pod.Namespace)
	require.NotNil(t, pod.Spec.ActiveDeadlineSeconds)
	assert.Equal(t, int64(1800), *pod.Spec.ActiveDeadlineSeconds)
	require.NotNil(t, pod.Spec.AutomountServiceAccountToken)
	assert.False(t, *pod.Spec.AutomountServiceAccountToken)
	assert.Empty(t, pod.Spec.Containers[0].Env)
	assert.Equal(t, "50m", pod.Spec.Containers[0].Resources.Requests.Cpu().String())
	assert.Equal(t, "512Mi", pod.Spec.Containers[0].Resources.Limits.Memory().String())
	require.NotNil(t, pod.Spec.SecurityContext.RunAsUser)
	assert.Equal(t, int64(1000), *pod.Spec.SecurityContext.RunAsUser)
	assert.NotEqual(
		t,
		terminalUserLabel("alice@example.com", "issuer-user-id"),
		terminalUserLabel("alice@example.com", "other-user-id"),
	)

	httpsKubeconfig, err := BuildProxyKubeconfig(
		"https://headlamp.internal", "my-cluster", "hlterm_abc", "", []byte("test-ca"),
	)
	require.NoError(t, err)
	assert.Contains(t, string(httpsKubeconfig), "certificate-authority-data:")
	assert.NotContains(t, string(httpsKubeconfig), "insecure-skip-tls-verify")
}

func TestLocalPTYSession(t *testing.T) {
	if runtime.GOOS == "windows" {
		_, err := NewLocalPTYSession(LocalPTYConfig{})
		assert.ErrorIs(t, err, ErrUnsupportedPlatform)

		return
	}

	t.Setenv("HEADLAMP_BACKEND_TOKEN", "super-secret-backend-token")

	sess, err := NewLocalPTYSession(LocalPTYConfig{
		KubeConfigYAML: []byte("apiVersion: v1\nkind: Config\n"),
		ContextName:    "test-ctx",
		Shell:          "/bin/sh",
		IdleTimeout:    5 * time.Second,
		MaxDuration:    10 * time.Second,
	})
	require.NoError(t, err)

	defer func() {
		_ = sess.Close()
	}()

	require.NoError(t, sess.Resize(100, 30))

	_, err = sess.Write([]byte(
		"printf '%s%s\\n' 'PTY_' 'OK'; " +
			"if env | grep -q '^HEADLAMP_BACKEND_TOKEN='; then " +
			"printf '%s%s\\n' 'SECRET_' 'LEAK'; else printf '%s%s\\n' 'NO_' 'SECRET'; fi\n",
	))
	require.NoError(t, err)

	deadline := time.After(3 * time.Second)

	var out strings.Builder

	buf := make([]byte, 1024)

	for !strings.Contains(out.String(), "NO_SECRET") {
		select {
		case <-deadline:
			t.Fatalf("timed out waiting for PTY output, got: %q", out.String())
		default:
			n, readErr := sess.Read(buf)
			if n > 0 {
				out.Write(buf[:n])
			}

			if readErr != nil {
				t.Fatalf("unexpected read error: %v", readErr)
			}
		}
	}

	assert.Contains(t, out.String(), "PTY_OK")
	assert.NotContains(t, out.String(), "super-secret-backend-token")
}

func TestPodSessionResizeDoesNotPanicDuringClose(t *testing.T) {
	client := fake.NewSimpleClientset()
	client.PrependReactor(
		"delete",
		"pods",
		func(_ ktesting.Action) (bool, k8sruntime.Object, error) { return true, nil, nil },
	)

	reader, writer := io.Pipe()
	inputReader, inputWriter := io.Pipe()
	_ = inputReader.Close()

	session := &podSession{
		client:      client,
		namespace:   "headlamp-terminals",
		podName:     "terminal-1",
		stdinWriter: inputWriter,
		stdoutRead:  reader,
		sizeQueue:   &sizeQueue{ch: make(chan remotecommand.TerminalSize, 128)},
		done:        make(chan struct{}),
	}
	session.sizeQueue.done = session.done
	_ = writer.Close()

	var wg sync.WaitGroup

	for range 128 {
		wg.Add(1)
		go func() {
			defer wg.Done()

			_ = session.Resize(80, 24)
		}()
	}

	require.NoError(t, session.Close())
	wg.Wait()
}

func TestDeleteTerminalPodRetriesTransientFailures(t *testing.T) {
	client := fake.NewSimpleClientset()
	attempts := 0

	client.PrependReactor(
		"delete",
		"pods",
		func(_ ktesting.Action) (bool, k8sruntime.Object, error) {
			attempts++
			if attempts < podCleanupAttempts {
				return true, nil, errors.New("transient delete failure")
			}

			return true, nil, nil
		},
	)

	require.NoError(t, deleteTerminalPod(
		context.Background(),
		client,
		"headlamp-terminals",
		"terminal-1",
	))

	assert.Equal(t, podCleanupAttempts, attempts)
}

//nolint:wsl_v5 // Sequential pipe assertions are intentionally grouped.
func TestBootstrapOutputWaitsForReadyMarker(t *testing.T) {
	var output bytes.Buffer
	ready := make(chan struct{})

	writer := &bootstrapOutputWriter{dst: &output, ready: ready}

	_, err := writer.Write([]byte("__HEADLAMP_TERMINAL_"))

	require.NoError(t, err)

	select {
	case <-ready:
		t.Fatal("bootstrap became ready before receiving the complete marker")
	default:
	}

	_, err = writer.Write([]byte("READY__prompt"))
	require.NoError(t, err)

	select {
	case <-ready:
	default:
		t.Fatal("bootstrap did not become ready")
	}

	assert.Equal(t, "prompt", output.String())
}

func TestPodBootstrapTransfersKubeconfigWithoutCanonicalInput(t *testing.T) {
	command := podBootstrapCommand()

	assert.Contains(t, command, "stty -echo -icanon min 1 time 0")
	assert.Contains(t, command, "stty \"$terminal_stty\"")
	assert.NotContains(t, command, "hlterm_")
}
