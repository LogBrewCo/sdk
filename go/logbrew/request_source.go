package logbrew

import (
	"context"
	"net/http"
	"net/url"
	"strings"
	"unicode"
)

const maxRequestSourceValue = 100

var campaignQueryKeys = [...]string{"utm_source", "utm_medium", "utm_campaign"}

// SetLogBrewRequestSource records where the request came from on the scope of
// ctx, so every later span, issue, log, and metric of the request carries it as
// the utm_source, utm_medium, utm_campaign, and referrer_domain tags. It reads
// only those 3 query values and the host name of an outside Referer header, and
// skips values over 100 characters. The SDK's net/http handler and Gin
// middleware call it for you. It returns false when ctx has no scope or the
// request has no visit source.
func SetLogBrewRequestSource(ctx context.Context, request *http.Request) bool {
	scope := scopeFromContext(ctx)
	tags := requestSourceTags(request)
	if scope == nil || len(tags) == 0 {
		return false
	}
	scope.mu.Lock()
	defer scope.mu.Unlock()
	scope.source = tags
	return true
}

func requestSourceTags(request *http.Request) map[string]string {
	tags := map[string]string{}
	if request == nil || request.URL == nil {
		return tags
	}
	query := request.URL.Query()
	for _, key := range campaignQueryKeys {
		if value, ok := requestSourceValue(query.Get(key)); ok {
			tags[key] = value
		}
	}
	referrer, err := url.Parse(request.Referer())
	if err != nil || (referrer.Scheme != "http" && referrer.Scheme != "https") {
		return tags
	}
	domain, ok := requestSourceValue(strings.ToLower(referrer.Hostname()))
	if ok && domain != strings.ToLower(requestHostname(request)) {
		tags["referrer_domain"] = domain
	}
	return tags
}

func requestHostname(request *http.Request) string {
	host := request.Host
	if host == "" {
		host = request.URL.Host
	}
	return (&url.URL{Host: host}).Hostname()
}

func requestSourceValue(value string) (string, bool) {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" || len([]rune(trimmed)) > maxRequestSourceValue || strings.ContainsFunc(trimmed, unicode.IsControl) {
		return "", false
	}
	return trimmed, true
}
