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

// Package networkpolicy restricts dynamic server-side destinations to
// operator-approved networks.
package networkpolicy

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"strings"
	"time"
)

var nonPublicPrefixes = []netip.Prefix{
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("2001:db8::/32"),
}

// Policy validates and dials resolved dynamic-upstream addresses.
type Policy struct {
	Allowed []netip.Prefix
	Lookup  func(context.Context, string, string) ([]netip.Addr, error)
	Dial    func(context.Context, string, string) (net.Conn, error)
}

// ParseAllowedNetworks parses a comma-separated allowlist of CIDRs or IPs.
func ParseAllowedNetworks(value string) ([]netip.Prefix, error) {
	parts := strings.Split(value, ",")
	allowed := make([]netip.Prefix, 0, len(parts))

	for _, part := range parts {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}

		prefix, err := netip.ParsePrefix(part)
		if err != nil {
			address, addressErr := netip.ParseAddr(part)
			if addressErr != nil {
				return nil, fmt.Errorf("invalid allowed network %q: %w", part, err)
			}

			prefix = netip.PrefixFrom(address, address.BitLen())
		}

		allowed = append(allowed, prefix.Masked())
	}

	return allowed, nil
}

// Allows reports whether the address is explicitly allowed or is a public
// unicast address allowed by the default policy.
func (p Policy) Allows(address netip.Addr) bool {
	address = address.WithZone("").Unmap()

	for _, prefix := range p.Allowed {
		if prefix.Contains(address) {
			return true
		}
	}

	for _, prefix := range nonPublicPrefixes {
		if prefix.Contains(address) {
			return false
		}
	}

	return address.IsValid() &&
		address.IsGlobalUnicast() &&
		!address.IsPrivate() &&
		!address.IsLoopback() &&
		!address.IsLinkLocalUnicast() &&
		!address.IsLinkLocalMulticast() &&
		!address.IsMulticast() &&
		!address.IsUnspecified()
}

func (p Policy) lookup() func(context.Context, string, string) ([]netip.Addr, error) {
	if p.Lookup != nil {
		return p.Lookup
	}

	return net.DefaultResolver.LookupNetIP
}

func (p Policy) dial() func(context.Context, string, string) (net.Conn, error) {
	if p.Dial != nil {
		return p.Dial
	}

	dialer := &net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}

	return dialer.DialContext
}

// Resolve checks every answer and returns one concrete address for dialing.
// Resolving and then dialing that IP prevents a DNS rebinding between the
// policy check and the actual connection.
func (p Policy) Resolve(ctx context.Context, network, address string) (string, error) {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return "", fmt.Errorf("invalid dynamic upstream address %q: %w", address, err)
	}

	addresses := []netip.Addr{}
	if parsed, parseErr := netip.ParseAddr(host); parseErr == nil {
		addresses = append(addresses, parsed)
	} else {
		lookupNetwork := "ip"
		if network == "tcp4" {
			lookupNetwork = "ip4"
		} else if network == "tcp6" {
			lookupNetwork = "ip6"
		}

		addresses, err = p.lookup()(ctx, lookupNetwork, host)
		if err != nil {
			return "", fmt.Errorf("resolving dynamic upstream %q: %w", host, err)
		}
	}

	if len(addresses) == 0 {
		return "", fmt.Errorf("dynamic upstream %q resolved to no addresses", host)
	}

	// Reject mixed or rotating answers unless every address is permitted.
	for _, resolved := range addresses {
		if !p.Allows(resolved) {
			return "", fmt.Errorf("dynamic upstream %q resolves to disallowed address %s",
				host, resolved)
		}
	}

	return net.JoinHostPort(addresses[0].WithZone("").String(), port), nil
}

// DialContext validates the resolved target immediately before connecting.
func (p Policy) DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	resolved, err := p.Resolve(ctx, network, address)
	if err != nil {
		return nil, err
	}

	conn, err := p.dial()(ctx, network, resolved)
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return nil, err
	}

	return conn, err
}
