/*
Copyright 2025 The Kubernetes Authors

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

package kubeconfig

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"os"
	"unicode/utf16"
	"unicode/utf8"

	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
)

var (
	utf8BOM    = []byte{0xEF, 0xBB, 0xBF}
	utf16LEBOM = []byte{0xFF, 0xFE}
	utf16BEBOM = []byte{0xFE, 0xFF}
)

// DecodeKubeConfigData normalizes kubeconfig bytes to UTF-8.
// It strips a UTF-8 BOM and decodes UTF-16 LE/BE payloads (with BOM, or
// BOM-less payloads whose leading bytes are NUL-interleaved ASCII) so YAML
// parsers and clientcmd.Load can parse files generated on Windows (for
// example via PowerShell redirection or Out-File).
func DecodeKubeConfigData(data []byte) ([]byte, error) {
	if bytes.HasPrefix(data, utf8BOM) {
		return data[len(utf8BOM):], nil
	}

	if bytes.HasPrefix(data, utf16LEBOM) {
		return decodeUTF16(data[len(utf16LEBOM):], binary.LittleEndian)
	}

	if bytes.HasPrefix(data, utf16BEBOM) {
		return decodeUTF16(data[len(utf16BEBOM):], binary.BigEndian)
	}

	// Support BOM-less UTF-16 payloads (e.g. "apiVersion:", "clusters:",
	// comments including non-ASCII like "#日本語", or whitespace), where
	// NUL bytes appear at consistent positions in a prefix that are invalid in UTF-8 YAML.
	if len(data) < 4 || len(data)%2 != 0 {
		return data, nil
	}

	order, ok := detectBOMlessUTF16Order(data)
	if !ok {
		return data, nil
	}

	decoded, err := decodeUTF16(data, order)
	if err != nil {
		return nil, err
	}

	if utf8.Valid(decoded) && !bytes.Contains(decoded, []byte{0x00}) {
		return decoded, nil
	}

	return data, nil
}

func detectBOMlessUTF16Order(data []byte) (binary.ByteOrder, bool) {
	limit := len(data)
	if limit > 512 {
		limit = 512
	}

	lePairs := 0
	bePairs := 0

	for i := 0; i+1 < limit; i += 2 {
		if data[i] != 0x00 && data[i+1] == 0x00 {
			lePairs++
		} else if data[i] == 0x00 && data[i+1] != 0x00 {
			bePairs++
		}
	}

	if lePairs >= 2 && lePairs > bePairs*2 {
		return binary.LittleEndian, true
	}

	if bePairs >= 2 && bePairs > lePairs*2 {
		return binary.BigEndian, true
	}

	return nil, false
}

func decodeUTF16(payload []byte, order binary.ByteOrder) ([]byte, error) {
	if len(payload)%2 != 0 {
		return nil, fmt.Errorf("invalid UTF-16 kubeconfig: odd byte count (%d)", len(payload))
	}

	words := make([]uint16, len(payload)/2)
	for i := range words {
		words[i] = order.Uint16(payload[i*2 : i*2+2])
	}

	for i := 0; i < len(words); i++ {
		if words[i] >= 0xD800 && words[i] <= 0xDBFF {
			if i+1 >= len(words) || words[i+1] < 0xDC00 || words[i+1] > 0xDFFF {
				return nil, fmt.Errorf("invalid UTF-16 kubeconfig: unpaired high surrogate at code unit %d", i)
			}

			i++
		} else if words[i] >= 0xDC00 && words[i] <= 0xDFFF {
			return nil, fmt.Errorf("invalid UTF-16 kubeconfig: unpaired low surrogate at code unit %d", i)
		}
	}

	return []byte(string(utf16.Decode(words))), nil
}

func loadKubeConfigData(data []byte) (*api.Config, error) {
	decoded, err := DecodeKubeConfigData(data)
	if err != nil {
		return nil, err
	}

	return clientcmd.Load(decoded)
}

// LoadFromFile loads a kubeconfig file from disk, decoding UTF-16 or BOM-prefixed
// files to UTF-8 before parsing with clientcmd.Load.
func LoadFromFile(path string) (*api.Config, error) {
	data, err := os.ReadFile(path) //nolint:gosec // Kubeconfig file path is provided via configuration.
	if err != nil {
		return nil, err
	}

	config, err := loadKubeConfigData(data)
	if err != nil {
		return nil, err
	}

	for key, obj := range config.AuthInfos {
		obj.LocationOfOrigin = path
		config.AuthInfos[key] = obj
	}

	for key, obj := range config.Clusters {
		obj.LocationOfOrigin = path
		config.Clusters[key] = obj
	}

	for key, obj := range config.Contexts {
		obj.LocationOfOrigin = path
		config.Contexts[key] = obj
	}

	if config.AuthInfos == nil {
		config.AuthInfos = map[string]*api.AuthInfo{}
	}

	if config.Clusters == nil {
		config.Clusters = map[string]*api.Cluster{}
	}

	if config.Contexts == nil {
		config.Contexts = map[string]*api.Context{}
	}

	return config, nil
}
