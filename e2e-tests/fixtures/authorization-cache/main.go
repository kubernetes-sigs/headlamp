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

package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"flag"
	"fmt"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const scenarioTimeout = 75 * time.Second

type pki struct {
	ca, serverCert, serverKey []byte
	clientCerts, clientKeys   map[string][]byte
}

type upstream struct {
	*httptest.Server
	identity                  atomic.Value
	reviews, resourceRequests atomic.Int32
	reviewTokensMu            sync.Mutex
	reviewTokens              map[string]int
	reviewPeers               map[string]map[string]int
	reviewStarted             chan struct{}
	reviewRelease             chan struct{}
	reviewStartedOnce         sync.Once
	reviewReleaseOnce         sync.Once
	blockReviews              atomic.Bool
}

type headlampProcess struct {
	command *exec.Cmd
	baseURL string
	output  *lockedBuffer
	done    chan error
}

type lockedBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()

	return b.b.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()

	return b.b.String()
}

type contextFixture struct {
	server, certPath, keyPath string
}

func main() {
	backend := flag.String("backend", "", "path to a built Headlamp backend executable")
	scenario := flag.String("scenario", "", "authorization cache E2E scenario")
	flag.Parse()

	if *backend == "" {
		fatalf("-backend is required")
	}

	ctx, cancel := context.WithTimeout(context.Background(), scenarioTimeout)
	defer cancel()

	root, err := os.MkdirTemp("", "headlamp-cache-e2e-*")
	must(err)
	defer os.RemoveAll(root)

	switch *scenario {
	case "credential-rotation":
		must(runCredentialRotation(ctx, *backend, root))
	case "context-and-user-isolation":
		must(runContextAndUserIsolation(ctx, *backend, root))
	case "capacity-pressure":
		must(runCapacityPressure(ctx, *backend, root))
	case "removal-fence":
		must(runRemovalFence(ctx, *backend, root))
	default:
		fatalf("unknown scenario %q", *scenario)
	}

	fmt.Printf("authorization cache E2E %s passed\n", *scenario)
}

func runCredentialRotation(ctx context.Context, backend, root string) error {
	pki := newPKI("credential-one", "credential-two")
	caPath, certPath, keyPath, kubeconfigPath := writePKI(root, pki, "credential-one")
	server := newUpstream("rotating", pki)
	server.release()
	defer server.Close()

	writeKubeconfig(kubeconfigPath, caPath, map[string]contextFixture{
		"rotating": {server: server.URL, certPath: certPath, keyPath: keyPath},
	})
	process := startHeadlamp(ctx, backend, kubeconfigPath, 4)
	defer process.stop()

	status, body, _, err := request(ctx, process, "rotating", "operator")
	if err != nil {
		return err
	}
	if status != http.StatusOK || !strings.Contains(body, "rotating-credential-one-operator") {
		return fmt.Errorf("initial credential request: status=%d body=%s", status, body)
	}
	if server.reviewPeerCount("operator", "credential-one") == 0 {
		return fmt.Errorf("initial SSAR did not use credential-one: %v", server.reviewTokenSnapshot())
	}

	must(os.WriteFile(certPath, pki.clientCerts["credential-two"], 0o600))
	writeKubeconfig(kubeconfigPath, caPath, map[string]contextFixture{
		"rotating": {server: server.URL, certPath: certPath, keyPath: keyPath},
	})

	if err := eventually(ctx, "rotated certificate did not reach Headlamp", func() bool {
		status, body, _, err = requestQuery(
			ctx, process, "rotating", "operator", "labelSelector=rotation%3Dcredential-two",
		)

		return err == nil &&
			status == http.StatusOK &&
			strings.Contains(body, "rotating-credential-two-operator") &&
			!strings.Contains(body, "credential-one")
	}); err != nil {
		return err
	}

	timer := time.NewTimer(31 * time.Second)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return fmt.Errorf("waiting for SSAR expiry: %w", ctx.Err())
	case <-timer.C:
	}

	return eventually(ctx, "rotated SSAR client did not present credential-two", func() bool {
		status, body, _, err = requestQuery(
			ctx, process, "rotating", "operator", "labelSelector=rotation%3Dcredential-two",
		)

		return err == nil &&
			status == http.StatusOK &&
			server.reviewPeerCount("operator", "credential-two") > 0 &&
			strings.Contains(body, "credential-two")
	})
}

func runContextAndUserIsolation(ctx context.Context, backend, root string) error {
	pki := newPKI("identity-client")
	caPath, certPath, keyPath, kubeconfigPath := writePKI(root, pki, "identity-client")
	oldServer := newUpstream("old-config", pki)
	oldServer.release()
	defer oldServer.Close()
	newServer := newUpstream("new-config", pki)
	newServer.release()
	defer newServer.Close()

	writeKubeconfig(kubeconfigPath, caPath, map[string]contextFixture{
		"logical": {server: oldServer.URL, certPath: certPath, keyPath: keyPath},
	})
	process := startHeadlamp(ctx, backend, kubeconfigPath, 4)
	defer process.stop()

	for _, token := range []string{"user-a", "user-b"} {
		status, body, _, err := request(ctx, process, "logical", token)
		if err != nil || status != http.StatusOK ||
			!strings.Contains(body, "old-config-identity-client") {
			return fmt.Errorf("old context for %s: status=%d body=%s err=%v", token, status, body, err)
		}
	}

	if oldServer.reviewCount("user-a") == 0 || oldServer.reviewCount("user-b") == 0 {
		return fmt.Errorf("separate bearer identities did not receive separate authorization clients: %v",
			oldServer.reviewTokenSnapshot())
	}

	writeKubeconfig(kubeconfigPath, caPath, map[string]contextFixture{
		"logical": {server: newServer.URL, certPath: certPath, keyPath: keyPath},
	})
	if err := process.waitForContext(ctx, "logical", newServer.URL); err != nil {
		return err
	}

	for _, token := range []string{"user-a", "user-b"} {
		err := eventually(ctx, "new context did not isolate "+token, func() bool {
			status, body, _, requestErr := request(ctx, process, "logical", token)

			return requestErr == nil &&
				status == http.StatusOK &&
				strings.Contains(body, "new-config-identity-client") &&
				!strings.Contains(body, "old-config")
		})
		if err != nil {
			return err
		}
	}

	for _, token := range []string{"user-a", "user-b"} {
		if newServer.reviewCount(token) == 0 {
			return fmt.Errorf("new config did not create an independent client for %s: %v",
				token, newServer.reviewTokenSnapshot())
		}
	}

	return nil
}

func runCapacityPressure(ctx context.Context, backend, root string) error {
	pki := newPKI("capacity-client")
	caPath, certPath, keyPath, kubeconfigPath := writePKI(root, pki, "capacity-client")
	server := newUpstream("capacity", pki)
	server.release()
	defer server.Close()

	contexts := make(map[string]contextFixture)
	for index := range 4 {
		name := fmt.Sprintf("capacity-%d", index)
		contexts[name] = contextFixture{server: server.URL, certPath: certPath, keyPath: keyPath}
	}
	writeKubeconfig(kubeconfigPath, caPath, contexts)

	small := startHeadlamp(ctx, backend, kubeconfigPath, 2)
	const requests = 20
	results := make(chan error, requests)
	for index := range requests {
		go func(index int) {
			name := fmt.Sprintf("capacity-%d", index%len(contexts))
			status, body, _, err := request(ctx, small, name, fmt.Sprintf("token-%d", index%2))
			if err != nil {
				results <- err

				return
			}
			if status != http.StatusOK {
				results <- fmt.Errorf("%s status=%d body=%s", name, status, body)

				return
			}

			results <- nil
		}(index)
	}
	for range requests {
		if err := <-results; err != nil {
			small.stop()

			return err
		}
	}
	for index, name := range []string{"capacity-0", "capacity-1", "capacity-2"} {
		status, body, _, err := request(ctx, small, name, fmt.Sprintf("eviction-token-%d", index))
		if err != nil || status != http.StatusOK {
			small.stop()

			return fmt.Errorf("eviction request %s: status=%d body=%s err=%v",
				name, status, body, err)
		}
	}
	if err := eventually(ctx, "capacity process did not evict an LRU entry", func() bool {
		return strings.Contains(small.output.String(), "clientset cache eviction (LRU capacity)")
	}); err != nil {
		small.stop()

		return err
	}
	small.stop()

	large := startHeadlamp(ctx, backend, kubeconfigPath, 4)
	defer large.stop()
	for name := range contexts {
		status, body, _, err := request(ctx, large, name, "fresh-token")
		if err != nil || status != http.StatusOK {
			return fmt.Errorf("fresh process %s: status=%d body=%s err=%v", name, status, body, err)
		}
	}
	if strings.Contains(large.output.String(), "clientset cache eviction (LRU capacity)") {
		return fmt.Errorf("separate process inherited the smaller cache capacity")
	}

	return nil
}

func runRemovalFence(ctx context.Context, backend, root string) error {
	pki := newPKI("removal-client")
	caPath, certPath, keyPath, kubeconfigPath := writePKI(root, pki, "removal-client")
	oldServer := newUpstream("old-removal", pki)
	defer oldServer.Close()
	defer oldServer.release()
	newServer := newUpstream("new-removal", pki)
	newServer.release()
	defer newServer.Close()

	writeKubeconfig(kubeconfigPath, caPath, map[string]contextFixture{
		"removal": {server: oldServer.URL, certPath: certPath, keyPath: keyPath},
	})
	process := startHeadlamp(ctx, backend, kubeconfigPath, 2)
	defer process.stop()

	oldDone := make(chan responseResult, 1)
	go func() {
		status, body, _, err := request(ctx, process, "removal", "operator")
		oldDone <- responseResult{status: status, body: body, err: err}
	}()
	select {
	case <-oldServer.reviewStarted:
	case <-ctx.Done():
		return fmt.Errorf("old authorization request did not start: %w", ctx.Err())
	}

	writeKubeconfig(kubeconfigPath, caPath, map[string]contextFixture{
		"removal": {server: newServer.URL, certPath: certPath, keyPath: keyPath},
	})
	if err := process.waitForContext(ctx, "removal", newServer.URL); err != nil {
		return err
	}
	if err := eventually(ctx, "replacement connection did not serve a request", func() bool {
		status, body, _, err := request(ctx, process, "removal", "operator")

		return err == nil &&
			status == http.StatusOK &&
			strings.Contains(body, "new-removal-removal-client-operator")
	}); err != nil {
		return err
	}

	oldServer.release()
	old := <-oldDone
	if old.err != nil || old.status != http.StatusOK ||
		!strings.Contains(old.body, "old-removal-removal-client-operator") {
		return fmt.Errorf("late old request: status=%d body=%s err=%v", old.status, old.body, old.err)
	}

	return eventually(ctx, "replacement connection never produced a cache hit", func() bool {
		status, body, header, err := request(ctx, process, "removal", "operator")

		return err == nil &&
			status == http.StatusOK &&
			header.Get("X-HEADLAMP-CACHE") == "true" &&
			strings.Contains(body, "new-removal-removal-client-operator") &&
			!strings.Contains(body, "old-removal")
	})
}

type responseResult struct {
	status int
	body   string
	err    error
}

func newPKI(clientNames ...string) *pki {
	caKey, err := rsa.GenerateKey(rand.Reader, 2048)
	must(err)
	now := time.Now()
	caTemplate := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "authorization-cache-ca"},
		NotBefore:             now.Add(-time.Hour),
		NotAfter:              now.Add(time.Hour),
		IsCA:                  true,
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature,
	}
	caDER, err := x509.CreateCertificate(rand.Reader, caTemplate, caTemplate, &caKey.PublicKey, caKey)
	must(err)

	result := &pki{
		ca:          pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: caDER}),
		clientCerts: make(map[string][]byte),
		clientKeys:  make(map[string][]byte),
	}
	result.serverCert, result.serverKey = signedCertificate(caTemplate, caKey, "127.0.0.1", 2, false)
	var sharedClientKey *rsa.PrivateKey
	for index, name := range clientNames {
		if sharedClientKey == nil {
			result.clientCerts[name], result.clientKeys[name] = signedCertificate(
				caTemplate, caKey, name, int64(index+3), true,
			)
			keyBlock, _ := pem.Decode(result.clientKeys[name])
			sharedClientKey, err = x509.ParsePKCS1PrivateKey(keyBlock.Bytes)
			must(err)
		} else {
			result.clientCerts[name], result.clientKeys[name] = signedCertificateWithKey(
				caTemplate, caKey, sharedClientKey, name, int64(index+3), true,
			)
		}
	}

	return result
}

func signedCertificate(
	ca *x509.Certificate,
	caKey *rsa.PrivateKey,
	name string,
	serial int64,
	client bool,
) ([]byte, []byte) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	must(err)

	return signedCertificateWithKey(ca, caKey, key, name, serial, client)
}

func signedCertificateWithKey(
	ca *x509.Certificate,
	caKey, key *rsa.PrivateKey,
	name string,
	serial int64,
	client bool,
) ([]byte, []byte) {
	template := &x509.Certificate{
		SerialNumber: big.NewInt(serial),
		Subject:      pkix.Name{CommonName: name},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth},
	}
	if !client {
		template.IPAddresses = []net.IP{net.ParseIP("127.0.0.1")}
		template.ExtKeyUsage = []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}
	}
	der, err := x509.CreateCertificate(rand.Reader, template, ca, &key.PublicKey, caKey)
	must(err)

	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}),
		pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(key)})
}

func newUpstream(identity string, pki *pki) *upstream {
	result := &upstream{
		reviewStarted: make(chan struct{}),
		reviewRelease: make(chan struct{}),
		reviewTokens:  make(map[string]int),
		reviewPeers:   make(map[string]map[string]int),
	}
	result.blockReviews.Store(true)
	result.identity.Store(identity)

	caPool := x509.NewCertPool()
	if !caPool.AppendCertsFromPEM(pki.ca) {
		panic("failed to parse fixture CA")
	}
	serverCert, err := tls.X509KeyPair(pki.serverCert, pki.serverKey)
	must(err)
	result.Server = httptest.NewUnstartedServer(http.HandlerFunc(result.handle))
	result.TLS = &tls.Config{
		MinVersion:   tls.VersionTLS12,
		Certificates: []tls.Certificate{serverCert},
		ClientAuth:   tls.RequireAndVerifyClientCert,
		ClientCAs:    caPool,
	}
	result.StartTLS()

	return result
}

func (u *upstream) handle(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	client := "none"
	if r.TLS != nil && len(r.TLS.PeerCertificates) > 0 {
		client = r.TLS.PeerCertificates[0].Subject.CommonName
	}
	token := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")

	switch {
	case strings.HasSuffix(r.URL.Path, "/selfsubjectaccessreviews"):
		u.reviews.Add(1)
		u.reviewTokensMu.Lock()
		u.reviewTokens[token]++
		if u.reviewPeers[token] == nil {
			u.reviewPeers[token] = make(map[string]int)
		}
		u.reviewPeers[token][client]++
		u.reviewTokensMu.Unlock()
		u.reviewStartedOnce.Do(func() { close(u.reviewStarted) })
		if u.blockReviews.Load() {
			<-u.reviewRelease
		}
		_, _ = w.Write([]byte(`{"apiVersion":"authorization.k8s.io/v1",` +
			`"kind":"SelfSubjectAccessReview","status":{"allowed":true}}`))
	case strings.Contains(r.Header.Get("Accept"), "as=PartialObjectMetadata"):
		serveMetadata(w, r)
	default:
		u.resourceRequests.Add(1)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"apiVersion": "v1",
			"kind":       "PodList",
			"items": []map[string]any{{"metadata": map[string]string{
				"name": u.identity.Load().(string) + "-" + client + "-" + token,
			}}},
		})
	}
}

func (u *upstream) release() {
	u.reviewReleaseOnce.Do(func() {
		u.blockReviews.Store(false)
		close(u.reviewRelease)
	})
}

func (u *upstream) reviewCount(token string) int {
	u.reviewTokensMu.Lock()
	defer u.reviewTokensMu.Unlock()

	return u.reviewTokens[token]
}

func (u *upstream) reviewTokenSnapshot() map[string]int {
	u.reviewTokensMu.Lock()
	defer u.reviewTokensMu.Unlock()

	result := make(map[string]int, len(u.reviewTokens))
	for token, count := range u.reviewTokens {
		result[token] = count
	}

	return result
}

func (u *upstream) reviewPeerCount(token, peer string) int {
	u.reviewTokensMu.Lock()
	defer u.reviewTokensMu.Unlock()

	return u.reviewPeers[token][peer]
}

func serveMetadata(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	if r.URL.Query().Get("watch") == "true" {
		w.WriteHeader(http.StatusOK)
		w.(http.Flusher).Flush()
		<-r.Context().Done()

		return
	}
	_, _ = w.Write([]byte(`{"apiVersion":"meta.k8s.io/v1","kind":"PartialObjectMetadataList",` +
		`"metadata":{"resourceVersion":"1"},"items":[]}`))
}

func writePKI(root string, pki *pki, client string) (string, string, string, string) {
	caPath := filepath.Join(root, "ca.crt")
	certPath := filepath.Join(root, "client.crt")
	keyPath := filepath.Join(root, "client.key")
	kubeconfigPath := filepath.Join(root, "kubeconfig")
	must(os.WriteFile(caPath, pki.ca, 0o600))
	must(os.WriteFile(certPath, pki.clientCerts[client], 0o600))
	must(os.WriteFile(keyPath, pki.clientKeys[client], 0o600))

	return caPath, certPath, keyPath, kubeconfigPath
}

func writeKubeconfig(path, caPath string, contexts map[string]contextFixture) {
	var data strings.Builder
	data.WriteString("apiVersion: v1\nkind: Config\nclusters:\n")
	for name, fixture := range contexts {
		fmt.Fprintf(&data, "- name: %s\n  cluster:\n    server: %s\n    certificate-authority: %s\n",
			name, fixture.server, strings.ReplaceAll(caPath, "\\", "\\\\"))
	}
	data.WriteString("users:\n")
	for name, fixture := range contexts {
		fmt.Fprintf(&data, "- name: %s\n  user:\n    client-certificate: %s\n    client-key: %s\n",
			name,
			strings.ReplaceAll(fixture.certPath, "\\", "\\\\"),
			strings.ReplaceAll(fixture.keyPath, "\\", "\\\\"),
		)
	}
	data.WriteString("contexts:\n")
	for name := range contexts {
		fmt.Fprintf(&data, "- name: %s\n  context:\n    cluster: %s\n    user: %s\n", name, name, name)
	}
	for name := range contexts {
		fmt.Fprintf(&data, "current-context: %s\n", name)

		break
	}
	must(os.WriteFile(path, []byte(data.String()), 0o600))
}

func startHeadlamp(ctx context.Context, backend, kubeconfigPath string, capacity int) *headlampProcess {
	listener, err := (&net.ListenConfig{}).Listen(ctx, "tcp", "127.0.0.1:0")
	must(err)
	port := listener.Addr().(*net.TCPAddr).Port
	must(listener.Close())

	process := &headlampProcess{
		baseURL: fmt.Sprintf("http://127.0.0.1:%d", port),
		output:  &lockedBuffer{},
		done:    make(chan error, 1),
	}
	process.command = exec.CommandContext(ctx, backend, //nolint:gosec // Test invokes the built fixture backend.
		fmt.Sprintf("--port=%d", port),
		"--listen-addr=127.0.0.1",
		"--cache-enabled",
		fmt.Sprintf("--cache-max-clientsets=%d", capacity),
		"--kubeconfig="+kubeconfigPath,
		"--watch-plugins-changes=false",
	)
	process.command.Stdout = process.output
	process.command.Stderr = process.output
	must(process.command.Start())
	go func() { process.done <- process.command.Wait() }()

	readyErr := eventually(ctx, "Headlamp backend did not become ready", func() bool {
		response, err := get(ctx, process.baseURL+"/config")
		if err != nil {
			return false
		}
		_ = response.Body.Close()

		return response.StatusCode == http.StatusOK
	})
	if readyErr != nil {
		process.stop()
		panic(fmt.Errorf("%w; backend output:\n%s", readyErr, process.output.String()))
	}

	return process
}

func (p *headlampProcess) stop() {
	if p.command == nil || p.command.Process == nil {
		return
	}
	_ = p.command.Process.Kill()
	select {
	case <-p.done:
	case <-time.After(5 * time.Second):
	}
}

func (p *headlampProcess) waitForContext(ctx context.Context, name, server string) error {
	return eventually(ctx, "Headlamp did not load replacement context", func() bool {
		response, err := get(ctx, p.baseURL+"/config")
		if err != nil {
			return false
		}
		defer response.Body.Close()
		var body bytes.Buffer
		_, _ = body.ReadFrom(response.Body)

		return strings.Contains(body.String(), `"name":"`+name+`"`) &&
			strings.Contains(body.String(), `"server":"`+server+`"`)
	})
}

func request(
	ctx context.Context,
	process *headlampProcess,
	cluster, token string,
) (int, string, http.Header, error) {
	return requestQuery(ctx, process, cluster, token, "")
}

func requestQuery(
	ctx context.Context,
	process *headlampProcess,
	cluster, token, query string,
) (int, string, http.Header, error) {
	url := process.baseURL + "/clusters/" + cluster + "/api/v1/pods"
	if query != "" {
		url += "?" + query
	}
	req, err := http.NewRequestWithContext(
		ctx,
		http.MethodGet,
		url,
		nil,
	)
	if err != nil {
		return 0, "", nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	response, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0, "", nil, err
	}
	var body bytes.Buffer
	_, readErr := body.ReadFrom(response.Body)
	closeErr := response.Body.Close()
	if readErr != nil {
		return 0, "", nil, readErr
	}
	if closeErr != nil {
		return 0, "", nil, closeErr
	}

	return response.StatusCode, body.String(), response.Header, nil
}

func get(ctx context.Context, url string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}

	return http.DefaultClient.Do(req)
}

func eventually(ctx context.Context, message string, condition func() bool) error {
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	for {
		if condition() {
			return nil
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("%s: %w", message, ctx.Err())
		case <-ticker.C:
		}
	}
}

func must(err error) {
	if err != nil {
		panic(err)
	}
}

func fatalf(format string, args ...any) {
	_, _ = fmt.Fprintf(os.Stderr, format+"\n", args...)
	os.Exit(2)
}
