package main

import (
	"encoding/json"
	"io"
	"net"
	"strings"
	"sync"
	"time"

	"github.com/sirupsen/logrus"
	"github.com/stripe/smokescreen/pkg/smokescreen"
)

type VisitHook struct {
	Output io.Writer
	mu     sync.Mutex
	second int64
	count  int
}

func (hook *VisitHook) Levels() []logrus.Level { return logrus.AllLevels }

func (hook *VisitHook) Fire(entry *logrus.Entry) error {
	raw, ok := entry.Data[smokescreen.LogFieldRequestedHost].(string)
	if !ok || entry.Message != smokescreen.CanonicalProxyDecision ||
		entry.Data[smokescreen.LogFieldAllow] != true || entry.Data[smokescreen.LogFieldError] != nil {
		return nil
	}
	host, _, err := net.SplitHostPort(raw)
	if err != nil {
		host = raw
	}
	host = strings.ToLower(strings.TrimSuffix(host, "."))
	ip := net.ParseIP(host)
	if (ip == nil && HostProblem(host) != "") || (ip != nil && (AddressDenied(ip) || ip.String() != host)) {
		return nil
	}

	hook.mu.Lock()
	defer hook.mu.Unlock()
	second := entry.Time.Unix()
	if second < hook.second {
		return nil
	}
	if second > hook.second {
		hook.second = second
		hook.count = 0
	}
	if hook.count >= 4 {
		return nil
	}
	hook.count++
	return json.NewEncoder(hook.Output).Encode(struct {
		Host string `json:"host"`
		At   string `json:"at"`
	}{host, entry.Time.UTC().Format(time.RFC3339Nano)})
}
