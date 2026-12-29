# LogBrew Asynq integration

This module adds producer-to-worker trace propagation, queue spans and a
duration metric for every attempt, and one correlated issue for terminal
failures or panics. It never
copies task payloads, headers, or error messages into telemetry. It requires
Go 1.26.0 or newer.

- Documentation: [Go guide](https://docs.logbrew.co/guides/go)
- Website: [logbrew.co](https://logbrew.co)
- Package: [pkg.go.dev](https://pkg.go.dev/github.com/LogBrewCo/sdk/go/logbrew/asynq)
- AI coding agents & MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server) | [Agent skills](https://www.skills.sh/logbrewco/observability) | [Docs home](https://docs.logbrew.co/introduction)

```bash
go get github.com/LogBrewCo/sdk/go/logbrew/asynq@latest
```

Enqueue through the integration so it can construct the task with the producer
span's W3C `traceparent` header. Pass normal Asynq options after the config.

```go
info, err := logbrewasynq.EnqueueContext(ctx, asynqClient, "receipt:email", payload,
  logbrewasynq.EnqueueConfig{
    Client: logbrewClient,
    Queue:  "mailers",
  },
  asynq.MaxRetry(5),
)
```

Install the middleware before application middleware that should observe the
active LogBrew trace:

```go
instrumentation, err := logbrewasynq.NewMiddleware(logbrewasynq.Config{
  Client: logbrewClient,
})
if err != nil {
  return err
}
mux.Use(instrumentation)
```

Retryable returned errors remain error spans without creating an issue on every
attempt. The last returned error, `asynq.SkipRetry`, and `asynq.RevokeTask`
create a terminal issue. Each unhandled panic creates an issue before Asynq
recovers it for its retry policy. Issues include exception type, bounded capture
frames, attempt counts when Asynq provides them, queue/task names, and exact
trace/span context. Set `DisableIssues` when the application owns issue capture.
Custom span metadata passes through the core operation metadata filter.

Each attempt also sends one `messaging.process.duration` histogram in
milliseconds, with the queue name, task name, attempt counts, and `status`
(`ok` or `error`). Set `DisableMetrics` to stop it.

The middleware gives each attempt its own scope. Call `logbrew.SetLogBrewUser`
with the handler context to attach an opaque user to the attempt's span,
issue, and metric. Records that the core slog handler writes with the handler
context become breadcrumbs on the attempt's issue:

```go
mux.HandleFunc("payment:capture", func(ctx context.Context, task *asynq.Task) error {
  if _, err := logbrew.SetLogBrewUser(ctx, logbrew.TelemetrySubjectContext{ID: "user_123", Kind: "user"}); err != nil {
    return err
  }
  logger.InfoContext(ctx, "payment capture started")
  return capturePayment(ctx, task)
})
```

The application still owns Redis, the Asynq client and server lifecycle,
retries, shutdown, and LogBrew flushing.

## Privacy Defaults

- Producer and worker spans record only the task type, queue name, duration,
  attempt counts, and status, never task payloads or headers.
- Terminal failure and panic issues include the exception type, bounded capture
  frames, and trace context without error messages or raw stack text.
- User attribution is opt-in through `logbrew.SetLogBrewUser` with an opaque
  app-owned ID scoped to the current attempt.

## Check Setup with the LogBrew CLI

After your app sends events to LogBrew, check your project setup with the CLI:

```bash
logbrew doctor --project <project_id>
```
