package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"strings"

	"github.com/stripe/smokescreen/pkg/smokescreen/hostport"
)

// MaxHosts is the most hosts one bot's policy may allow.
const MaxHosts = 128

// maxPolicyBytes bounds the policy text: 128 hosts of 253 bytes, quoted, plus the envelope.
const maxPolicyBytes = 64 * 1024

// Policy is what the supervisor renders for one bot's proxy from validated data only:
// the access mode, allowed hosts and revision.
type Policy struct {
	Mode         string   `json:"mode"`
	Revision     int64    `json:"revision"`
	Hosts        []string `json:"hosts"`
	RecordVisits bool     `json:"recordVisits,omitempty"`
}

// ParsePolicy reads OWNBOT_EGRESS_POLICY and validates it again (the supervisor validated it
// already; this process trusts nothing it did not check itself). Any problem is an error: the
// proxy then does not start, so the bot stays offline.
func ParsePolicy(raw string) (Policy, error) {
	var policy Policy
	if raw == "" {
		return policy, errors.New("OWNBOT_EGRESS_POLICY is required")
	}
	if len(raw) > maxPolicyBytes {
		return policy, errors.New("policy too large")
	}
	decoder := json.NewDecoder(bytes.NewReader([]byte(raw)))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&policy); err != nil {
		return policy, fmt.Errorf("policy is not valid JSON: %w", err)
	}
	if _, err := decoder.Token(); err != io.EOF {
		return policy, errors.New("policy has trailing data")
	}
	if policy.Revision < 1 || policy.Revision > 1<<31-1 {
		return policy, errors.New("policy revision must be from 1 to 2147483647")
	}
	if policy.Mode != "" && policy.Mode != "allowlist" && policy.Mode != "open" {
		return policy, errors.New("unknown egress policy mode")
	}
	if policy.Hosts == nil {
		return policy, errors.New("policy hosts are required")
	}
	if len(policy.Hosts) > MaxHosts {
		return policy, fmt.Errorf("policy allows more than %d hosts", MaxHosts)
	}
	seen := make(map[string]bool, len(policy.Hosts))
	for index, host := range policy.Hosts {
		if problem := HostProblem(host); problem != "" {
			return policy, fmt.Errorf("policy host %d refused: %s", index, problem)
		}
		if seen[host] {
			return policy, fmt.Errorf("policy host %d is a duplicate", index)
		}
		seen[host] = true
	}
	return policy, nil
}

// HostProblem says why `host` is not an exact, canonical host name, or "" when it is one. Same
// rules as packages/contracts/src/sandbox-egress.ts: lower-case ASCII (IDNA A-labels for
// international names) already in canonical form, at least two labels, each 1–63 of [a-z0-9-]
// not starting or ending with "-", at most 253 bytes, the last label not all digits (so no
// IPv4 in any notation), no IP literal, wildcard, port, trailing dot or user info.
func HostProblem(host string) string {
	if host == "" {
		return "empty"
	}
	if len(host) > 253 {
		return "too_long"
	}
	for _, char := range host {
		if char > 0x7e || char < 0x21 {
			return "not_ascii"
		}
	}
	if strings.Contains(host, "*") {
		return "wildcard"
	}
	if net.ParseIP(strings.Trim(host, "[]")) != nil {
		return "ip_literal"
	}
	labels := strings.Split(host, ".")
	if len(labels) < 2 {
		return "single_label"
	}
	for _, label := range labels {
		if label == "" || len(label) > 63 {
			return "bad_label"
		}
		for _, char := range label {
			if !(char >= 'a' && char <= 'z' || char >= '0' && char <= '9' || char == '-') {
				return "bad_character"
			}
		}
		if strings.HasPrefix(label, "-") || strings.HasSuffix(label, "-") {
			return "bad_label"
		}
	}
	last := labels[len(labels)-1]
	if strings.Trim(last, "0123456789") == "" {
		return "numeric_tld"
	}
	normalized, err := hostport.NormalizeHost(host, false)
	if err != nil || normalized != host {
		return "not_canonical"
	}
	return ""
}
