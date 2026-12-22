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

package helm

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"helm.sh/helm/v3/pkg/repo"
)

func writeTestClientKeyPair(t *testing.T, dir string) (string, string) {
	t.Helper()

	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)

	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "helm-client"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth},
	}

	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	require.NoError(t, err)

	keyDER, err := x509.MarshalECPrivateKey(key)
	require.NoError(t, err)

	certPath := filepath.Join(dir, "client.pem")
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})

	require.NoError(t, os.WriteFile(certPath, certPEM, privateRepositoryFileMode))

	keyPath := filepath.Join(dir, "client-key.pem")
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER})

	require.NoError(t, os.WriteFile(keyPath, keyPEM, privateRepositoryFileMode))

	return certPath, keyPath
}

func TestRepositoryDownloadTLSConfigLoadsBoundedClientCert(t *testing.T) {
	dir := t.TempDir()
	certPath, keyPath := writeTestClientKeyPair(t, dir)

	tlsConfig, err := repositoryDownloadTLSConfig(&repo.Entry{
		CAFile:   certPath,
		CertFile: certPath,
		KeyFile:  keyPath,
	}, nil)
	require.NoError(t, err)
	require.NotNil(t, tlsConfig.RootCAs)
	assert.Len(t, tlsConfig.Certificates, 1)
}

type tlsFailureCase struct {
	name      string
	entry     repo.Entry
	wantError string
}

func assertTLSConfigFailsWith(t *testing.T, cases []tlsFailureCase) {
	t.Helper()

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := repositoryDownloadTLSConfig(&tc.entry, nil)
			require.Error(t, err)
			assert.Contains(t, err.Error(), tc.wantError)
		})
	}
}

func TestRepositoryDownloadTLSConfigRejectsOversizedFiles(t *testing.T) {
	dir := t.TempDir()
	certPath, keyPath := writeTestClientKeyPair(t, dir)

	oversizedPath := filepath.Join(dir, "oversized.pem")
	require.NoError(t, os.WriteFile(oversizedPath, make([]byte, maxRepositoryTLSFileSize+1), privateRepositoryFileMode))

	assertTLSConfigFailsWith(t, []tlsFailureCase{
		{
			name:      "oversized_ca_file",
			entry:     repo.Entry{CAFile: oversizedPath},
			wantError: "repository CA exceeds",
		},
		{
			name:      "oversized_cert_file",
			entry:     repo.Entry{CertFile: oversizedPath, KeyFile: keyPath},
			wantError: "repository client certificate exceeds",
		},
		{
			name:      "oversized_key_file",
			entry:     repo.Entry{CertFile: certPath, KeyFile: oversizedPath},
			wantError: "repository client key exceeds",
		},
	})
}

func TestRepositoryDownloadTLSConfigRejectsNonRegularAndIncompleteFiles(t *testing.T) {
	dir := t.TempDir()
	certPath, keyPath := writeTestClientKeyPair(t, dir)

	assertTLSConfigFailsWith(t, []tlsFailureCase{
		{
			name:      "directory_ca_file",
			entry:     repo.Entry{CAFile: dir},
			wantError: "regular",
		},
		{
			name:      "directory_cert_file",
			entry:     repo.Entry{CertFile: dir, KeyFile: keyPath},
			wantError: "regular",
		},
		{
			name:      "directory_key_file",
			entry:     repo.Entry{CertFile: certPath, KeyFile: dir},
			wantError: "regular",
		},
		{
			name:      "missing_key_file",
			entry:     repo.Entry{CertFile: certPath},
			wantError: "load repository client certificate",
		},
	})
}
