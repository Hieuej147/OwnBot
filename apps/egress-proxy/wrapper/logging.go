package main

import (
	"encoding/json"
	"time"

	"github.com/sirupsen/logrus"
)

// loggedFields are the only Smokescreen fields written: the host asked for, the
// kind of request and the decision. Never the client address, a trace id, a URL path, a header or
// anything the request carried.
var loggedFields = []string{"requested_host", "proxy_type", "allow", "decision_reason"}

const maxFieldRunes = 200

// WhitelistFormatter writes one JSON line per entry with the time, level, a cut message, the
// whitelisted fields (strings cut) and the policy revision; every other field is dropped.
type WhitelistFormatter struct {
	Revision int64
}

func cut(text string) string {
	runes := []rune(text)
	if len(runes) > maxFieldRunes {
		return string(runes[:maxFieldRunes])
	}
	return text
}

func (f WhitelistFormatter) Format(entry *logrus.Entry) ([]byte, error) {
	line := map[string]interface{}{
		"time":     entry.Time.UTC().Format(time.RFC3339Nano),
		"level":    entry.Level.String(),
		"msg":      cut(entry.Message),
		"revision": f.Revision,
	}
	// The standard library's server messages may name the client's address: only their kind is kept.
	if _, fromStdlog := entry.Data["stdlog"]; fromStdlog {
		line["msg"] = "server_message"
	}
	for _, name := range loggedFields {
		value, ok := entry.Data[name]
		if !ok {
			continue
		}
		switch typed := value.(type) {
		case bool:
			line[name] = typed
		case string:
			line[name] = cut(typed)
		}
	}
	out, err := json.Marshal(line)
	if err != nil {
		return nil, err
	}
	return append(out, '\n'), nil
}
