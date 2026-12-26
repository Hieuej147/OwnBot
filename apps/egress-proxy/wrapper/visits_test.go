package main

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/sirupsen/logrus"
)

func TestVisitHookRecordsOnlyAllowedHostsAndTime(t *testing.T) {
	var output bytes.Buffer
	hook := VisitHook{Output: &output}
	at := time.Date(2026, 12, 26, 0, 0, 0, 0, time.UTC)
	entry := logrus.Entry{
		Time:    at,
		Message: "CANONICAL-PROXY-DECISION",
		Data: logrus.Fields{
			"requested_host": "EXAMPLE.COM:443",
			"allow":          false,
			"url":            "/fixture?sample=1",
		},
	}
	if err := hook.Fire(&entry); err != nil || output.Len() != 0 {
		t.Fatalf("denied request recorded: %v", err)
	}
	entry.Data["allow"] = true
	entry.Data["error"] = "blocked address"
	if err := hook.Fire(&entry); err != nil || output.Len() != 0 {
		t.Fatalf("failed proxy decision recorded: %v", err)
	}
	delete(entry.Data, "error")
	for i := 0; i < 10; i++ {
		if err := hook.Fire(&entry); err != nil {
			t.Fatal(err)
		}
	}
	lines := strings.Split(strings.TrimSpace(output.String()), "\n")
	if len(lines) != 4 {
		t.Fatalf("expected four records in one second; got %d", len(lines))
	}
	for _, line := range lines {
		var visit map[string]string
		if err := json.Unmarshal([]byte(line), &visit); err != nil {
			t.Fatal(err)
		}
		if len(visit) != 2 || visit["host"] != "example.com" || visit["at"] != at.Format(time.RFC3339Nano) {
			t.Fatalf("unexpected visit record: %s", line)
		}
	}
}
