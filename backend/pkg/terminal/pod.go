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

package terminal

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sync"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/scheme"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
	"k8s.io/client-go/tools/remotecommand"
)

const (
	defaultTerminalContainerName = "terminal"
	bootstrapReadyMarker         = "__HEADLAMP_TERMINAL_READY__"
	podStartTimeout              = 60 * time.Second
	podPollInterval              = 500 * time.Millisecond
	podCleanupAttempts           = 3
	podCleanupBaseDelay          = 100 * time.Millisecond
)

// PodSessionConfig configures an in-cluster per-session terminal pod.
type PodSessionConfig struct {
	// Client creates, monitors, and deletes the terminal pod.
	Client kubernetes.Interface
	// RestConfig attaches the SPDY exec stream to the hosting cluster.
	RestConfig *rest.Config
	// Namespace is the hosting-cluster namespace containing terminal pods.
	Namespace string
	// Image provides the shell, kubectl, and Helm used by the terminal.
	Image string
	// ClusterName selects the Headlamp cluster proxy.
	ClusterName string
	// Username records the verified user for diagnostics.
	Username string
	// UserID records the stable issuer-provided identifier of the verified user.
	UserID string
	// ProxyServerURL is the pod-reachable Headlamp endpoint.
	ProxyServerURL string
	// ProxyCAData configures trust for a private Headlamp TLS certificate.
	ProxyCAData []byte
	// ContextNamespace is the selected context's default workload namespace.
	ContextNamespace string
	// SessionToken is the revocable alias placed in the pod kubeconfig.
	SessionToken string
	// OnClose revokes session credentials after any terminal exit path.
	OnClose func()
	// IdleTimeout closes an inactive terminal.
	IdleTimeout time.Duration
	// MaxDuration bounds the lifetime of the terminal and pod.
	MaxDuration time.Duration
}

type sizeQueue struct {
	ch   chan remotecommand.TerminalSize
	done <-chan struct{}
}

func (q *sizeQueue) Next() *remotecommand.TerminalSize {
	select {
	case size := <-q.ch:
		return &size
	case <-q.done:
		return nil
	}
}

type podSession struct {
	client      kubernetes.Interface
	namespace   string
	podName     string
	stdinWriter *io.PipeWriter
	stdoutRead  *io.PipeReader
	sizeQueue   *sizeQueue
	done        chan struct{}
	closeOnce   sync.Once
	cancel      context.CancelFunc
	closeErr    error
	onClose     func()
	idleResetCh chan struct{}
}

type bootstrapOutputWriter struct {
	mu        sync.Mutex
	dst       io.Writer
	ready     chan struct{}
	buffer    []byte
	readyOnce sync.Once
	bootstrap bool
}

func (w *bootstrapOutputWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()

	originalLength := len(p)
	if w.bootstrap {
		_, err := w.dst.Write(p)

		return originalLength, err
	}

	w.buffer = append(w.buffer, p...)
	markerIndex := bytes.Index(w.buffer, []byte(bootstrapReadyMarker))

	if markerIndex < 0 {
		keep := len(bootstrapReadyMarker) - 1

		if len(w.buffer) > keep {
			toWrite := len(w.buffer) - keep
			if _, err := w.dst.Write(w.buffer[:toWrite]); err != nil {
				return originalLength, err
			}

			w.buffer = append([]byte(nil), w.buffer[toWrite:]...)
		}

		return originalLength, nil
	}

	beforeMarker := append([]byte(nil), w.buffer[:markerIndex]...)
	afterMarker := append([]byte(nil), w.buffer[markerIndex+len(bootstrapReadyMarker):]...)
	w.buffer = nil
	w.bootstrap = true
	w.readyOnce.Do(func() { close(w.ready) })

	if len(beforeMarker) > 0 {
		if _, err := w.dst.Write(beforeMarker); err != nil {
			return originalLength, err
		}
	}

	if len(afterMarker) > 0 {
		_, err := w.dst.Write(afterMarker)
		return originalLength, err
	}

	return originalLength, nil
}

// BuildProxyKubeconfig builds a minimal kubeconfig pointing at Headlamp's cluster proxy
// authenticated with a revocable Headlamp session token.
func BuildProxyKubeconfig(
	proxyServerURL, clusterName, sessionToken, namespace string,
	caData []byte,
) ([]byte, error) {
	parsedURL, err := url.Parse(proxyServerURL)
	if err != nil || parsedURL.Host == "" || parsedURL.Scheme != "https" {
		return nil, errors.New("proxy server URL must be HTTPS")
	}

	encodedCluster := base64.RawURLEncoding.EncodeToString([]byte(clusterName))
	server := fmt.Sprintf("%s/terminal-proxy/%s", proxyServerURL, encodedCluster)

	cfg := api.NewConfig()
	cfg.Clusters[clusterName] = &api.Cluster{
		Server:                   server,
		CertificateAuthorityData: append([]byte(nil), caData...),
	}
	cfg.Contexts[clusterName] = &api.Context{
		Cluster:   clusterName,
		AuthInfo:  "headlamp-session",
		Namespace: namespace,
	}
	cfg.AuthInfos["headlamp-session"] = &api.AuthInfo{Token: sessionToken}
	cfg.CurrentContext = clusterName

	return clientcmd.Write(*cfg)
}

func terminalUserLabel(username, userID string) string {
	identity := sha256.Sum256([]byte(username + "\x00" + userID))
	return hex.EncodeToString(identity[:16])
}

func buildTerminalPodSpec(namespace, image string, maxDuration time.Duration) *corev1.Pod {
	runAsNonRoot := true
	allowPrivEsc := false
	runAsUser := int64(1000)
	runAsGroup := int64(1000)

	activeDeadline := int64(maxDuration.Seconds())
	if activeDeadline <= 0 {
		activeDeadline = int64(DefaultMaxDuration.Seconds())
	}

	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			GenerateName: "headlamp-term-",
			Namespace:    namespace,
			Labels: map[string]string{
				"app.kubernetes.io/managed-by": "headlamp",
				"headlamp.dev/terminal":        "true",
			},
		},
		Spec: corev1.PodSpec{
			RestartPolicy:         corev1.RestartPolicyNever,
			ActiveDeadlineSeconds: &activeDeadline,
			AutomountServiceAccountToken: func() *bool {
				b := false
				return &b
			}(),
			SecurityContext: &corev1.PodSecurityContext{
				RunAsNonRoot: &runAsNonRoot,
				RunAsUser:    &runAsUser,
				RunAsGroup:   &runAsGroup,
				SeccompProfile: &corev1.SeccompProfile{
					Type: corev1.SeccompProfileTypeRuntimeDefault,
				},
			},
			Containers: []corev1.Container{
				{
					Name:    defaultTerminalContainerName,
					Image:   image,
					Command: []string{"/bin/sh", "-c", "while :; do sleep 3600; done"},
					Resources: corev1.ResourceRequirements{
						Requests: corev1.ResourceList{
							corev1.ResourceCPU:    resource.MustParse("50m"),
							corev1.ResourceMemory: resource.MustParse("64Mi"),
						},
						Limits: corev1.ResourceList{
							corev1.ResourceCPU:    resource.MustParse("1"),
							corev1.ResourceMemory: resource.MustParse("512Mi"),
						},
					},
					SecurityContext: &corev1.SecurityContext{
						AllowPrivilegeEscalation: &allowPrivEsc,
						Capabilities: &corev1.Capabilities{
							Drop: []corev1.Capability{"ALL"},
						},
					},
				},
			},
		},
	}
}

func waitForPodRunning(ctx context.Context, client kubernetes.Interface, namespace, name string) error {
	deadlineCtx, cancel := context.WithTimeout(ctx, podStartTimeout)
	defer cancel()

	ticker := time.NewTicker(podPollInterval)
	defer ticker.Stop()

	for {
		pod, err := client.CoreV1().Pods(namespace).Get(deadlineCtx, name, metav1.GetOptions{})
		if err != nil {
			return err
		}

		if pod.Status.Phase == corev1.PodRunning {
			return nil
		}

		if pod.Status.Phase == corev1.PodFailed || pod.Status.Phase == corev1.PodSucceeded {
			return fmt.Errorf("terminal pod exited prematurely with phase %s", pod.Status.Phase)
		}

		select {
		case <-deadlineCtx.Done():
			return deadlineCtx.Err()
		case <-ticker.C:
		}
	}
}

func deleteTerminalPod(
	ctx context.Context,
	client kubernetes.Interface,
	namespace, name string,
) error {
	var (
		zero    int64
		lastErr error
	)

	for attempt := range podCleanupAttempts {
		deleteCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		err := client.CoreV1().Pods(namespace).Delete(deleteCtx, name, metav1.DeleteOptions{
			GracePeriodSeconds: &zero,
		})

		cancel()

		if err == nil || apierrors.IsNotFound(err) {
			return nil
		}

		lastErr = err

		if attempt+1 < podCleanupAttempts {
			time.Sleep(podCleanupBaseDelay << attempt)
		}
	}

	return fmt.Errorf("deleting terminal pod %s/%s after %d attempts: %w",
		namespace, name, podCleanupAttempts, lastErr)
}

func podBootstrapCommand() string {
	return fmt.Sprintf(
		"terminal_stty=$(stty -g); stty -echo -icanon min 1 time 0; "+
			"printf %s; IFS= read -r terminal_kubeconfig; ",
		bootstrapReadyMarker,
	) +
		"printf %s \"$terminal_kubeconfig\" | base64 -d > /tmp/kubeconfig && " +
		"chmod 600 /tmp/kubeconfig && stty \"$terminal_stty\" && " +
		"export KUBECONFIG=/tmp/kubeconfig HOME=/tmp TERM=xterm-256color && exec /bin/sh"
}

//nolint:funlen // Sets up the secret-free SPDY bootstrap and all stream lifecycle paths.
func startPodExecStream(
	ctx context.Context,
	cfg PodSessionConfig,
	podName string,
	cleanupPod func() error,
) (Session, error) {
	kubeconfigYAML, err := BuildProxyKubeconfig(
		cfg.ProxyServerURL, cfg.ClusterName, cfg.SessionToken, cfg.ContextNamespace, cfg.ProxyCAData,
	)
	if err != nil {
		return nil, errors.Join(
			fmt.Errorf("building proxy kubeconfig: %w", err),
			cleanupPod(),
		)
	}

	bootstrapCmd := podBootstrapCommand()

	req := cfg.Client.CoreV1().RESTClient().Post().
		Resource("pods").
		Name(podName).
		Namespace(cfg.Namespace).
		SubResource("exec").
		VersionedParams(&corev1.PodExecOptions{
			Container: defaultTerminalContainerName,
			Command:   []string{"/bin/sh", "-c", bootstrapCmd},
			Stdin:     true,
			Stdout:    true,
			Stderr:    true,
			TTY:       true,
		}, scheme.ParameterCodec)

	exec, err := remotecommand.NewSPDYExecutor(cfg.RestConfig, http.MethodPost, req.URL())
	if err != nil {
		return nil, errors.Join(
			fmt.Errorf("creating pod exec executor: %w", err),
			cleanupPod(),
		)
	}

	stdinR, stdinW := io.Pipe()
	streamStdinR, streamStdinW := io.Pipe()
	stdoutR, stdoutW := io.Pipe()
	sq := &sizeQueue{ch: make(chan remotecommand.TerminalSize, 8)}
	streamCtx, cancel := context.WithCancel(ctx)
	ready := make(chan struct{})

	s := &podSession{
		client:      cfg.Client,
		namespace:   cfg.Namespace,
		podName:     podName,
		stdinWriter: stdinW,
		stdoutRead:  stdoutR,
		sizeQueue:   sq,
		done:        make(chan struct{}),
		cancel:      cancel,
		onClose:     cfg.OnClose,
		idleResetCh: make(chan struct{}, 1),
	}
	sq.done = s.done

	go func() {
		defer func() { _ = streamStdinW.Close() }()

		select {
		case <-ready:
		case <-s.done:
			return
		}

		if _, err := io.WriteString(
			streamStdinW,
			base64.StdEncoding.EncodeToString(kubeconfigYAML)+"\n",
		); err != nil {
			return
		}

		_, _ = io.Copy(streamStdinW, stdinR)
	}()

	go func() {
		output := &bootstrapOutputWriter{
			dst:   stdoutW,
			ready: ready,
		}
		_ = exec.StreamWithContext(streamCtx, remotecommand.StreamOptions{
			Stdin:             streamStdinR,
			Stdout:            output,
			Stderr:            output,
			Tty:               true,
			TerminalSizeQueue: sq,
		})
		_ = streamStdinR.Close()
		_ = stdoutW.Close()
		_ = s.Close()
	}()

	return s, nil
}

// NewPodSession creates a short-lived terminal pod in cfg.Namespace, attaches an
// interactive shell via SPDY exec, and injects a proxy kubeconfig with cfg.SessionToken.
func NewPodSession(ctx context.Context, cfg PodSessionConfig) (Session, error) {
	if cfg.Client == nil || cfg.RestConfig == nil {
		return nil, errors.New("kubernetes client and rest config are required")
	}

	idleTimeout := cfg.IdleTimeout
	if idleTimeout <= 0 {
		idleTimeout = DefaultIdleTimeout
	}

	maxDuration := cfg.MaxDuration
	if maxDuration <= 0 {
		maxDuration = DefaultMaxDuration
	}

	podSpec := buildTerminalPodSpec(cfg.Namespace, cfg.Image, maxDuration)
	if cfg.Username != "" {
		podSpec.Labels["headlamp.dev/terminal-user"] = terminalUserLabel(cfg.Username, cfg.UserID)
	}

	created, err := cfg.Client.CoreV1().Pods(cfg.Namespace).Create(ctx, podSpec, metav1.CreateOptions{})
	if err != nil {
		return nil, fmt.Errorf("creating terminal pod: %w", err)
	}

	cleanupPod := func() error {
		return deleteTerminalPod(context.Background(), cfg.Client, cfg.Namespace, created.Name)
	}

	if err := waitForPodRunning(ctx, cfg.Client, cfg.Namespace, created.Name); err != nil {
		return nil, errors.Join(
			fmt.Errorf("waiting for terminal pod: %w", err),
			cleanupPod(),
		)
	}

	s, err := startPodExecStream(ctx, cfg, created.Name, cleanupPod)
	if err != nil {
		return nil, err
	}

	go s.(*podSession).watchTimers(idleTimeout, maxDuration)

	return s, nil
}

func (s *podSession) watchTimers(idleTimeout, maxDuration time.Duration) {
	idleTimer := time.NewTimer(idleTimeout)
	defer idleTimer.Stop()

	maxTimer := time.NewTimer(maxDuration)
	defer maxTimer.Stop()

	for {
		select {
		case <-s.idleResetCh:
			if !idleTimer.Stop() {
				select {
				case <-idleTimer.C:
				default:
				}
			}

			idleTimer.Reset(idleTimeout)
		case <-idleTimer.C:
			_ = s.Close()
			return
		case <-maxTimer.C:
			_ = s.Close()
			return
		case <-s.done:
			return
		}
	}
}

func (s *podSession) touchActivity() {
	select {
	case s.idleResetCh <- struct{}{}:
	default:
	}
}

func (s *podSession) Read(p []byte) (int, error) {
	n, err := s.stdoutRead.Read(p)
	if n > 0 {
		s.touchActivity()
	}

	return n, err
}

func (s *podSession) Write(p []byte) (int, error) {
	s.touchActivity()
	return s.stdinWriter.Write(p)
}

func (s *podSession) Resize(cols, rows uint16) error {
	if cols == 0 || rows == 0 {
		return errors.New("invalid terminal dimensions")
	}

	select {
	case s.sizeQueue.ch <- remotecommand.TerminalSize{Width: cols, Height: rows}:
		return nil
	case <-s.done:
		return errors.New("session closed")
	default:
		return nil
	}
}

func (s *podSession) Done() <-chan struct{} {
	return s.done
}

func (s *podSession) Close() error {
	s.closeOnce.Do(func() {
		close(s.done)

		if s.cancel != nil {
			s.cancel()
		}

		_ = s.stdinWriter.Close()
		_ = s.stdoutRead.Close()

		if s.onClose != nil {
			s.onClose()
		}

		delCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()

		s.closeErr = deleteTerminalPod(delCtx, s.client, s.namespace, s.podName)
	})

	return s.closeErr
}
