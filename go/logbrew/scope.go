package logbrew

import (
	"context"
	"strings"
	"sync"
	"unicode"
)

type logbrewScopeContextKey struct{}

// requestScope holds what one request or job learns while it runs: the user the
// app sets, where the request came from, and the most recent breadcrumbs, which
// its issues carry.
type requestScope struct {
	mu                   sync.Mutex
	subject              *TelemetrySubjectContext
	source               map[string]string
	breadcrumbs          []IssueBreadcrumb
	breadcrumbsTruncated bool
}

// ContextWithLogBrewScope returns ctx with a scope that collects the user and
// breadcrumbs of one request or job. The SDK's net/http handler, Gin
// middleware, and Asynq middleware call it for you. A ctx that already has a
// scope is returned unchanged, so nested middleware shares one scope.
func ContextWithLogBrewScope(parent context.Context) context.Context {
	parent = ctxWithDefault(parent)
	if scopeFromContext(parent) != nil {
		return parent
	}
	return context.WithValue(parent, logbrewScopeContextKey{}, &requestScope{})
}

// SetLogBrewUser attaches an opaque user to every later span, issue, log, and
// metric of the request or job that owns ctx. Pass an app-owned ID, never an
// email address or name. It returns false when ctx has no scope, so one
// request's user never reaches another request.
func SetLogBrewUser(ctx context.Context, user TelemetrySubjectContext) (bool, error) {
	subject, err := normalizeTelemetrySubject(&user, "LogBrew user")
	if err != nil {
		return false, err
	}
	scope := scopeFromContext(ctx)
	if scope == nil {
		return false, nil
	}
	scope.mu.Lock()
	defer scope.mu.Unlock()
	scope.subject = subject
	return true, nil
}

// SpanAttributesWithUser adds the user set on ctx's scope to span attributes
// that do not name a user yet, and the request's visit source tags that the
// attributes do not set.
func SpanAttributesWithUser(ctx context.Context, attributes SpanAttributes) SpanAttributes {
	attributes.Context = telemetryContextWithScope(ctx, attributes.Context)
	return attributes
}

func scopeFromContext(ctx context.Context) *requestScope {
	if ctx == nil {
		return nil
	}
	scope, _ := ctx.Value(logbrewScopeContextKey{}).(*requestScope)
	return scope
}

func (scope *requestScope) userAndSource() (*TelemetrySubjectContext, map[string]string) {
	if scope == nil {
		return nil, nil
	}
	scope.mu.Lock()
	defer scope.mu.Unlock()
	return cloneTelemetrySubject(scope.subject), scope.source
}

// addBreadcrumb keeps the newest maxIssueBreadcrumbs valid breadcrumbs and
// ignores invalid ones, so a breadcrumb source never fails the app or an issue.
func (scope *requestScope) addBreadcrumb(breadcrumb IssueBreadcrumb) {
	if scope == nil {
		return
	}
	if _, err := cloneIssueBreadcrumbs([]IssueBreadcrumb{breadcrumb}); err != nil {
		return
	}
	scope.mu.Lock()
	defer scope.mu.Unlock()
	if len(scope.breadcrumbs) == maxIssueBreadcrumbs {
		scope.breadcrumbs = append(scope.breadcrumbs[:0], scope.breadcrumbs[1:]...)
		scope.breadcrumbsTruncated = true
	}
	scope.breadcrumbs = append(scope.breadcrumbs, breadcrumb)
}

func (scope *requestScope) breadcrumbsSnapshot() ([]IssueBreadcrumb, bool) {
	if scope == nil {
		return nil, false
	}
	scope.mu.Lock()
	defer scope.mu.Unlock()
	return append([]IssueBreadcrumb(nil), scope.breadcrumbs...), scope.breadcrumbsTruncated
}

func telemetryContextWithScope(ctx context.Context, current *TelemetryContext) *TelemetryContext {
	subject, source := scopeFromContext(ctx).userAndSource()
	if current != nil && current.Subject != nil {
		subject = nil
	}
	if subject == nil && len(source) == 0 {
		return current
	}
	cloned := cloneTelemetryContextUnchecked(current)
	if cloned == nil {
		cloned = &TelemetryContext{SchemaVersion: telemetryContextSchemaVersion}
	}
	if subject != nil {
		cloned.Subject = subject
	}
	cloned.Tags = withSourceTags(cloned.Tags, source)
	return cloned
}

// withSourceTags adds the visit source tags that tags do not set, while the
// result stays within the tag limit.
func withSourceTags(tags, source map[string]string) map[string]string {
	merged := cloneTelemetryTags(tags)
	if merged == nil && len(source) > 0 {
		merged = map[string]string{}
	}
	for key, value := range source {
		if _, set := merged[key]; !set && len(merged) < maxContextTags {
			merged[key] = value
		}
	}
	return merged
}

// breadcrumbText bounds free text for a breadcrumb message: control characters
// become spaces and at most 512 characters stay.
func breadcrumbText(value string) string {
	cleaned := strings.TrimSpace(strings.Map(func(character rune) rune {
		if unicode.IsControl(character) || character == unicode.ReplacementChar {
			return ' '
		}
		return character
	}, value))
	if runes := []rune(cleaned); len(runes) > maxIssueBreadcrumbMessage {
		cleaned = strings.TrimSpace(string(runes[:maxIssueBreadcrumbMessage]))
	}
	return cleaned
}
