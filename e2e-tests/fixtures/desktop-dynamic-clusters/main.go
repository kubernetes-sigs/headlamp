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

// Command desktop-dynamic-clusters drives a real Headlamp backend in desktop
// mode through its dynamic cluster HTTP API. It checks behavior that must hold
// both before and after dynamic cluster hardening: backend-token protection,
// the add, rename, and delete lifecycle of uploaded clusters, tags on
// file-backed clusters, and stateless kubeconfigs that use inline tokens,
// token files, or exec plugins.
package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"flag"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const (
	// backendToken is the desktop backend token the fixture starts Headlamp with.
	backendToken = "desktop-e2e-backend-token"
	// backendTokenKey is the header that carries backendToken.
	backendTokenKey = "X-HEADLAMP_BACKEND-TOKEN"
	// execMarkerEnv, when set, makes the fixture act as an exec credential
	// plugin that writes a marker file at the given path.
	execMarkerEnv = "HEADLAMP_E2E_EXEC_PLUGIN_MARKER"
	// execPluginToken is the token the exec plugin returns.
	execPluginToken = "exec-plugin-token"
	// requestTimeout bounds each HTTP request to the backend.
	requestTimeout = 20 * time.Second
	// backendStartLimit bounds how long the backend may take to listen.
	backendStartLimit = 30 * time.Second
)

// main runs the scenario named by -scenario against the backend binary named
// by -backend, exiting non-zero on the first failed check. When execMarkerEnv
// is set it acts as an exec credential plugin instead.
func main() {
	// The fixture doubles as a client-go exec credential plugin.
	if marker := os.Getenv(execMarkerEnv); marker != "" {
		runExecPlugin(marker)
		return
	}

	backend := flag.String("backend", "", "path to a built Headlamp backend executable")
	scenario := flag.String("scenario", "", "desktop dynamic cluster E2E scenario")
	flag.Parse()

	if *backend == "" {
		fatalf("-backend is required")
	}

	root, err := os.MkdirTemp("", "headlamp-desktop-dynamic-")
	must(err)

	defer func() { _ = os.RemoveAll(root) }()

	ctx, cancel := context.WithTimeout(context.Background(), 75*time.Second)
	defer cancel()

	switch *scenario {
	case "lifecycle":
		err = runLifecycle(ctx, *backend, root)
	case "stateless-credentials":
		err = runStatelessCredentials(ctx, *backend, root)
	case "persisted-file-rotation":
		err = runPersistedFileRotation(ctx, *backend, root)
	default:
		err = fmt.Errorf("unknown scenario %q", *scenario)
	}

	if err != nil {
		_ = os.RemoveAll(root)

		fatalf("desktop dynamic clusters E2E %s failed: %v", *scenario, err)
	}

	fmt.Printf("desktop dynamic clusters E2E %s passed\n", *scenario)
}

// runPersistedFileRotation proves that a registered desktop kubeconfig retains
// file-backed token, CA, client certificate, and key support across live
// credential rotation. This is a compatibility boundary for the shared-mode
// sanitization and watcher work that follows this baseline test.
func runPersistedFileRotation(ctx context.Context, backend, root string) error {
	api := newFakeAPI()
	api.TLS.ClientAuth = tls.RequestClientCert
	defer api.Close()

	caFile := filepath.Join(root, "server-ca.pem")
	tokenFile := filepath.Join(root, "token")
	certFile := filepath.Join(root, "client.crt")
	keyFile := filepath.Join(root, "client.key")

	ca := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: api.Certificate().Raw})
	if err := os.WriteFile(caFile, ca, 0o600); err != nil {
		return err
	}

	if err := writeClientCertificate(certFile, keyFile, "baseline-a", 1); err != nil {
		return err
	}

	if err := os.WriteFile(tokenFile, []byte("rotation-a"), 0o600); err != nil {
		return err
	}

	kubeconfig := api.rawFileKubeconfig("rotating", caFile, map[string]any{
		"tokenFile":          tokenFile,
		"client-certificate": certFile,
		"client-key":         keyFile,
	})
	headlamp, err := startHeadlamp(ctx, backend, root, kubeconfig)
	if err != nil {
		return err
	}
	defer headlamp.stop()

	if err := expectCredentialRotation(
		ctx, headlamp, api, "rotation-a", "baseline-a", "initial file credentials",
	); err != nil {
		return err
	}

	if err := os.WriteFile(tokenFile, []byte("rotation-b"), 0o600); err != nil {
		return err
	}

	if err := writeClientCertificate(certFile, keyFile, "baseline-b", 2); err != nil {
		return err
	}

	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		err := expectCredentialRotation(
			ctx, headlamp, api, "rotation-b", "baseline-b", "rotated file credentials",
		)
		if err == nil {
			return nil
		}

		time.Sleep(250 * time.Millisecond)
	}

	return fmt.Errorf("rotated file credentials never became active: %w", err)
}

func writeClientCertificate(certFile, keyFile, commonName string, serial int64) error {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		return err
	}

	template := &x509.Certificate{
		SerialNumber: big.NewInt(serial),
		Subject:      pkix.Name{CommonName: commonName},
		NotBefore:    time.Now().Add(-time.Minute),
		NotAfter:     time.Now().Add(time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth},
	}

	raw, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		return err
	}

	cert := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: raw})
	encodedKey := pem.EncodeToMemory(&pem.Block{
		Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(key),
	})

	if err := os.WriteFile(certFile, cert, 0o600); err != nil {
		return err
	}

	return os.WriteFile(keyFile, encodedKey, 0o600)
}

func expectCredentialRotation(
	ctx context.Context,
	headlamp *headlampProcess,
	api *fakeAPI,
	token, commonName, action string,
) error {
	if err := expectStatus(
		ctx,
		headlamp,
		http.MethodGet,
		"/clusters/rotating/version",
		authorized(),
		nil,
		http.StatusOK,
		action,
	); err != nil {
		return err
	}

	if got := api.lastAuthorization("/version"); got != "Bearer "+token {
		return fmt.Errorf("%s Authorization = %q, want %q", action, got, "Bearer "+token)
	}

	if got := api.lastClientCommonName("/version"); got != commonName {
		return fmt.Errorf("%s client certificate = %q, want %q", action, got, commonName)
	}

	return nil
}

// runExecPlugin writes an ExecCredential for client-go to stdout and records
// at marker that the plugin ran.
func runExecPlugin(marker string) {
	must(os.WriteFile(marker, []byte("ran"), 0o600))
	fmt.Printf(`{"apiVersion":"client.authentication.k8s.io/v1","kind":"ExecCredential",`+
		`"status":{"token":%q}}`, execPluginToken)
}

// runLifecycle checks that cluster mutations need the backend token, that an
// upload can be used, renamed, and deleted, and that a file-backed cluster can
// be tagged. It returns the first unmet expectation.
func runLifecycle(ctx context.Context, backend, root string) error {
	api := newFakeAPI()
	defer api.Close()

	headlamp, err := startHeadlamp(ctx, backend, root, api.rawKubeconfig("local", map[string]any{"token": "local"}))
	if err != nil {
		return err
	}
	defer headlamp.stop()

	upload := map[string]string{"kubeconfig": api.kubeconfig("desk", map[string]any{"token": "upload-token"})}

	if err := expectStatus(ctx, headlamp, http.MethodPost, "/cluster", nil, upload, http.StatusForbidden,
		"adding a cluster without the backend token"); err != nil {
		return err
	}

	if err := expectStatus(ctx, headlamp, http.MethodPost, "/cluster", authorized(), upload, http.StatusCreated,
		"adding a cluster"); err != nil {
		return err
	}

	if err := expectConfigClusters(ctx, headlamp, []string{"desk"}, nil); err != nil {
		return err
	}

	if err := expectStatus(ctx, headlamp, http.MethodGet, "/clusters/desk/version", authorized(), nil,
		http.StatusOK, "requesting the uploaded cluster"); err != nil {
		return err
	}

	if got := api.lastAuthorization("/version"); got != "Bearer upload-token" {
		return fmt.Errorf("uploaded cluster sent Authorization %q, want the uploaded token", got)
	}

	rename := map[string]any{"newClusterName": "desk-renamed", "source": "dynamic_cluster", "stateless": false}
	if err := expectProtected(ctx, headlamp, http.MethodPut, "/cluster/desk", rename, http.StatusCreated,
		"renaming"); err != nil {
		return err
	}

	if err := expectConfigClusters(ctx, headlamp, []string{"desk-renamed"}, []string{"desk"}); err != nil {
		return err
	}

	tags := map[string]any{"tags": map[string]string{"environment": "e2e"}}
	if err := expectProtected(ctx, headlamp, http.MethodPut, "/cluster/local/tags", tags, http.StatusOK,
		"tagging a file-backed cluster"); err != nil {
		return err
	}

	if err := expectProtected(ctx, headlamp, http.MethodDelete, "/cluster/desk-renamed?removeKubeConfig=true",
		nil, http.StatusOK, "deleting"); err != nil {
		return err
	}

	return expectConfigClusters(ctx, headlamp, nil, []string{"desk", "desk-renamed"})
}

// runStatelessCredentials checks that stateless kubeconfigs kept by the
// desktop UI keep working with inline tokens, local token files, and exec
// plugins, and that they need the backend token. It returns the first unmet
// expectation.
func runStatelessCredentials(ctx context.Context, backend, root string) error {
	api := newFakeAPI()
	defer api.Close()

	headlamp, err := startHeadlamp(ctx, backend, root, []byte("apiVersion: v1\nkind: Config\n"))
	if err != nil {
		return err
	}
	defer headlamp.stop()

	executable, err := os.Executable()
	if err != nil {
		return err
	}

	tokenFile := filepath.Join(root, "token")
	if err := os.WriteFile(tokenFile, []byte("file-token"), 0o600); err != nil {
		return err
	}

	marker := filepath.Join(root, "exec-plugin-ran")

	for _, test := range []struct {
		name string
		user map[string]any
		want string
	}{
		{name: "inline", user: map[string]any{"token": "inline-token"}, want: "Bearer inline-token"},
		{name: "token-file", user: map[string]any{"tokenFile": tokenFile}, want: "Bearer file-token"},
		{name: "exec-plugin", user: map[string]any{"exec": map[string]any{
			"apiVersion":      "client.authentication.k8s.io/v1",
			"command":         executable,
			"interactiveMode": "Never",
			"env":             []map[string]string{{"name": execMarkerEnv, "value": marker}},
		}}, want: "Bearer " + execPluginToken},
	} {
		kubeconfig := api.kubeconfig(test.name, test.user)

		if err := expectStatus(ctx, headlamp, http.MethodPost, "/parseKubeConfig", authorized(),
			map[string]any{"kubeconfigs": []string{kubeconfig}}, http.StatusOK,
			"parsing the "+test.name+" kubeconfig"); err != nil {
			return err
		}

		headers := map[string]string{"KUBECONFIG": kubeconfig, "X-HEADLAMP-USER-ID": "desktop-user"}
		if err := expectStatus(ctx, headlamp, http.MethodGet, "/clusters/"+test.name+"/version", headers, nil,
			http.StatusForbidden, "using the "+test.name+" kubeconfig without the backend token"); err != nil {
			return err
		}

		headers[backendTokenKey] = backendToken
		if err := expectStatus(ctx, headlamp, http.MethodGet, "/clusters/"+test.name+"/version", headers, nil,
			http.StatusOK, "using the "+test.name+" kubeconfig"); err != nil {
			return err
		}

		if got := api.lastAuthorization("/version"); got != test.want {
			return fmt.Errorf("%s kubeconfig sent Authorization %q, want %q", test.name, got, test.want)
		}
	}

	if _, err := os.Stat(marker); err != nil {
		return fmt.Errorf("exec plugin did not run: %w", err)
	}

	return nil
}

// fakeAPI is a TLS Kubernetes API server that records the Authorization
// header last sent to each path.
type fakeAPI struct {
	// Server serves the fake API over TLS.
	*httptest.Server

	// mu guards authorizations.
	mu sync.Mutex
	// authorizations maps a request path to its last Authorization header.
	authorizations map[string]string
	// clientCommonNames maps a request path to the latest client certificate CN.
	clientCommonNames map[string]string
}

// newFakeAPI starts a fakeAPI; callers must Close it.
func newFakeAPI() *fakeAPI {
	api := &fakeAPI{
		authorizations:    map[string]string{},
		clientCommonNames: map[string]string{},
	}
	api.Server = httptest.NewTLSServer(http.HandlerFunc(api.handle))

	return api
}

// handle records the request credential and serves the minimal discovery
// endpoints that Headlamp requests.
func (a *fakeAPI) handle(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	a.authorizations[r.URL.Path] = r.Header.Get("Authorization")
	if r.TLS != nil && len(r.TLS.PeerCertificates) > 0 {
		a.clientCommonNames[r.URL.Path] = r.TLS.PeerCertificates[0].Subject.CommonName
	}
	a.mu.Unlock()

	w.Header().Set("Content-Type", "application/json")

	switch r.URL.Path {
	case "/version":
		_, _ = io.WriteString(w, `{"major":"1","minor":"32","gitVersion":"v1.32.0"}`)
	case "/api/v1/namespaces":
		_, _ = io.WriteString(w, `{"kind":"NamespaceList","apiVersion":"v1","items":[]}`)
	default:
		http.NotFound(w, r)
	}
}

// lastAuthorization returns the Authorization header last sent to path, or
// an empty string when none was received.
func (a *fakeAPI) lastAuthorization(path string) string {
	a.mu.Lock()
	defer a.mu.Unlock()

	return a.authorizations[path]
}

func (a *fakeAPI) lastClientCommonName(path string) string {
	a.mu.Lock()
	defer a.mu.Unlock()

	return a.clientCommonNames[path]
}

// kubeconfig returns rawKubeconfig base64-encoded, as the desktop UI sends it.
func (a *fakeAPI) kubeconfig(name string, user map[string]any) string {
	return base64.StdEncoding.EncodeToString(a.rawKubeconfig(name, user))
}

// rawKubeconfig returns a kubeconfig document with one context, name, that
// reaches the fake API with the given user stanza.
func (a *fakeAPI) rawKubeconfig(name string, user map[string]any) []byte {
	ca := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: a.Certificate().Raw})
	data, err := json.Marshal(map[string]any{
		"apiVersion": "v1",
		"kind":       "Config",
		"clusters": []map[string]any{{"name": name, "cluster": map[string]any{
			"server":                     a.URL,
			"certificate-authority-data": base64.StdEncoding.EncodeToString(ca),
		}}},
		"contexts":        []map[string]any{{"name": name, "context": map[string]string{"cluster": name, "user": name}}},
		"users":           []map[string]any{{"name": name, "user": user}},
		"current-context": name,
	})
	must(err)

	return data
}

func (a *fakeAPI) rawFileKubeconfig(
	name, caFile string, user map[string]any,
) []byte {
	data, err := json.Marshal(map[string]any{
		"apiVersion": "v1",
		"kind":       "Config",
		"clusters": []map[string]any{{"name": name, "cluster": map[string]any{
			"server":                a.URL,
			"certificate-authority": caFile,
		}}},
		"contexts":        []map[string]any{{"name": name, "context": map[string]string{"cluster": name, "user": name}}},
		"users":           []map[string]any{{"name": name, "user": user}},
		"current-context": name,
	})
	must(err)

	return data
}

// headlampProcess is a running desktop-mode Headlamp backend.
type headlampProcess struct {
	// cmd is the backend process.
	cmd *exec.Cmd
	// url is the backend's base URL.
	url string
	// output collects the backend's stdout and stderr for failure reports.
	output *bytes.Buffer
}

// startHeadlamp starts backend in desktop mode with dynamic clusters, a backend
// token, and kubeconfig changes enabled, using directories under root and
// kubeconfig as its -kubeconfig file. It returns once /config answers, or an
// error with the backend output.
func startHeadlamp(ctx context.Context, backend, root string, kubeconfig []byte) (*headlampProcess, error) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}

	port := listener.Addr().(*net.TCPAddr).Port
	_ = listener.Close()

	home := filepath.Join(root, "home")
	kubeconfigDir := filepath.Join(root, "kubeconfigs")
	kubeconfigPath := filepath.Join(root, "kubeconfig")

	for _, dir := range []string{home, kubeconfigDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return nil, err
		}
	}

	if err := os.WriteFile(kubeconfigPath, kubeconfig, 0o600); err != nil {
		return nil, err
	}

	output := &bytes.Buffer{}
	cmd := exec.CommandContext(ctx, backend, //nolint:gosec // The test passes its own backend build.
		"-listen-addr=127.0.0.1",
		fmt.Sprintf("-port=%d", port),
		"-enable-dynamic-clusters",
		"-kubeconfig="+kubeconfigPath,
		"-kubeconfig-dir="+kubeconfigDir,
	)
	cmd.Env = append(filteredEnvironment(),
		"HOME="+home,
		"XDG_CONFIG_HOME="+filepath.Join(home, ".config"),
		"HEADLAMP_BACKEND_TOKEN="+backendToken,
		"HEADLAMP_CONFIG_ALLOW_KUBECONFIG_CHANGES=true",
	)
	cmd.Stdout = output
	cmd.Stderr = output

	if err := cmd.Start(); err != nil {
		return nil, err
	}

	process := &headlampProcess{cmd: cmd, url: fmt.Sprintf("http://127.0.0.1:%d", port), output: output}

	deadline := time.Now().Add(backendStartLimit)
	for time.Now().Before(deadline) {
		status, _, err := process.request(ctx, http.MethodGet, "/config", authorized(), nil)
		if err == nil && status == http.StatusOK {
			return process, nil
		}

		time.Sleep(200 * time.Millisecond)
	}

	process.stop()

	return nil, fmt.Errorf("backend did not start:\n%s", output.String())
}

// filteredEnvironment returns the current environment without variables that
// would point the backend at the developer's own clusters or configuration.
func filteredEnvironment() []string {
	var env []string

	for _, value := range os.Environ() {
		name, _, _ := strings.Cut(value, "=")
		if name == "KUBECONFIG" || strings.HasPrefix(name, "HEADLAMP_") {
			continue
		}

		env = append(env, value)
	}

	return env
}

// stop kills the backend and waits for it to exit.
func (p *headlampProcess) stop() {
	if p.cmd.Process != nil {
		_ = p.cmd.Process.Kill()
		_ = p.cmd.Wait()
	}
}

// request sends method to path with headers and, when body is not nil, a JSON
// body. It returns the response status and body, or a transport error.
func (p *headlampProcess) request(
	ctx context.Context, method, path string, headers map[string]string, body any,
) (int, string, error) {
	var reader io.Reader

	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return 0, "", err
		}

		reader = bytes.NewReader(data)
	}

	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()

	request, err := http.NewRequestWithContext(ctx, method, p.url+path, reader)
	if err != nil {
		return 0, "", err
	}

	if body != nil {
		request.Header.Set("Content-Type", "application/json")
	}

	for name, value := range headers {
		request.Header.Set(name, value)
	}

	response, err := http.DefaultClient.Do(request)
	if err != nil {
		return 0, "", err
	}

	defer func() { _ = response.Body.Close() }()

	data, err := io.ReadAll(response.Body)

	return response.StatusCode, string(data), err
}

// authorized returns the headers that carry the desktop backend token.
func authorized() map[string]string {
	return map[string]string{backendTokenKey: backendToken}
}

// expectStatus sends a request and returns an error naming action unless the
// response status is want.
func expectStatus(
	ctx context.Context, p *headlampProcess, method, path string,
	headers map[string]string, body any, want int, action string,
) error {
	status, response, err := p.request(ctx, method, path, headers, body)
	if err != nil {
		return fmt.Errorf("%s: %w", action, err)
	}

	if status != want {
		return fmt.Errorf("%s: got %d, want %d: %s", action, status, want, strings.TrimSpace(response))
	}

	return nil
}

// expectProtected checks that a mutation is refused without the backend token
// and then returns status want with it. action describes the mutation.
func expectProtected(
	ctx context.Context, p *headlampProcess, method, path string, body any, want int, action string,
) error {
	if err := expectStatus(ctx, p, method, path, nil, body, http.StatusForbidden,
		action+" without the backend token"); err != nil {
		return err
	}

	return expectStatus(ctx, p, method, path, authorized(), body, want, action)
}

// expectConfigClusters checks that /config lists every name in present and
// none in absent.
func expectConfigClusters(ctx context.Context, p *headlampProcess, present, absent []string) error {
	status, body, err := p.request(ctx, http.MethodGet, "/config", authorized(), nil)
	if err != nil {
		return err
	}

	if status != http.StatusOK {
		return fmt.Errorf("/config returned %d", status)
	}

	var config struct {
		Clusters []struct {
			Name string `json:"name"`
		} `json:"clusters"`
	}

	if err := json.Unmarshal([]byte(body), &config); err != nil {
		return err
	}

	names := map[string]bool{}
	for _, cluster := range config.Clusters {
		names[cluster.Name] = true
	}

	for _, name := range present {
		if !names[name] {
			return fmt.Errorf("/config does not list %q: %s", name, body)
		}
	}

	for _, name := range absent {
		if names[name] {
			return fmt.Errorf("/config still lists %q", name)
		}
	}

	return nil
}

// must exits the fixture when err is not nil.
func must(err error) {
	if err != nil {
		fatalf("%v", err)
	}
}

// fatalf prints a formatted failure and exits with status 1.
func fatalf(format string, args ...any) {
	fmt.Fprintf(os.Stderr, format+"\n", args...)
	os.Exit(1)
}
