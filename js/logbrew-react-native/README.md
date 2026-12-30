# @logbrew/react-native

<p align="center">
  <img src="https://raw.githubusercontent.com/LogBrewCo/sdk/main/assets/brand/logbrew-logo-transparent-512.png" alt="LogBrew logo" width="96" height="96">
</p>

React Native helpers for the public LogBrew JavaScript SDK.

This package keeps event validation, retry, flush, and shutdown behavior in `@logbrew/sdk`. It adds mobile helpers for screen views, app-state changes, product actions, API milestones, bounded issue breadcrumbs, typed handled and unhandled JavaScript errors, Promise rejection tracking, provider and hook usage, W3C trace correlation and propagation, lifecycle spans, resource spans, reversible instrumentation, and opt-in native crash and app-hang diagnostics.

- Documentation: [React Native guide](https://docs.logbrew.co/guides/react-native), [Docs home](https://docs.logbrew.co/introduction)
- Website: [logbrew.co](https://logbrew.co) (generous free tier, no card needed)
- AI coding agents and MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server) | [Agent skills](https://www.skills.sh/logbrewco/observability)
- Package: [npm (@logbrew/react-native)](https://www.npmjs.com/package/@logbrew/react-native)

## Install

```bash
npm install @logbrew/sdk @logbrew/react-native react react-native
pnpm add @logbrew/sdk @logbrew/react-native react react-native
```

## Basic Usage

```js
import { AppState, Platform } from "react-native";
import {
  captureScreenView,
  createAppStateListener,
  createLogBrewReactNativeClient,
  createReactNativeFetchTransport
} from "@logbrew/react-native";

// Expo example. Bare React Native apps can use the same public key from
// their app-owned configuration layer.
const clientKey = process.env.EXPO_PUBLIC_LOGBREW_CLIENT_KEY;
if (!clientKey) {
  throw new Error("Set EXPO_PUBLIC_LOGBREW_CLIENT_KEY to the public app-scoped key");
}

const client = createLogBrewReactNativeClient({
  clientKey,
  sdkName: "logbrew-react-native",
  sdkVersion: "0.1.62",
  context: {
    schemaVersion: 1,
    resource: {
      application: { name: "my-mobile-app" }
    }
  },
  transport: createReactNativeFetchTransport()
});

captureScreenView(client, "Checkout", {
  platform: Platform,
  appState: AppState
});

const stopListening = createAppStateListener(client, AppState, {
  flushOnBackground: true,
  platform: Platform
});

export async function verifyLogBrewSetup() {
  const timestamp = new Date().toISOString();
  client.log(`evt_react_native_setup_${Date.now()}`, timestamp, {
    level: "info",
    message: "React Native setup check",
    metadata: {
      environment: __DEV__ ? "development" : "production",
      service: "my-mobile-app"
    }
  });

  const receipt = await client.flush();
  return {
    delivery: "hosted_accepted",
    statusCode: receipt.statusCode,
    attempts: receipt.attempts,
    batches: receipt.batches
  };
}
```

Screen labels remain available as the original `metadata.screen` value. The
helper preserves an already machine-safe action name and otherwise normalizes
and bounds it for hosted ingestion, so labels such as `Checkout Complete` do
not cause a rejected batch.

For mobile apps, prefer an app-scoped public key through `clientKey`. Expo
inlines `EXPO_PUBLIC_*` values into the app, so never use a server key there.
`apiKey` is still accepted for compatibility with lower-level SDK examples.

Supplying `transport` enables the core SDK's bounded automatic delivery. It
sends 1 second after the first queued event or at 50 queued events, whichever
comes first; set `deliveryIntervalMs` to change it. It
coalesces concurrent work, retries transient failures, retains rejected
batches, waits out short rate limits on its own, and pauses repeated automatic
sends after authentication, usage-limit, or non-retryable failures. Do not add a second app-owned flush interval.
`flushOnBackground: true` requests one final flush when AppState becomes
`inactive` or `background`; a failure never escapes the AppState callback.
Helpers generate a fresh opaque event ID by default. Explicit `id` and
`idFactory` values remain available for app-owned idempotency.

### App Start Metric

The React Native client sends one cold start metric per process. You do not
need extra app code. The metric has these values:

- `name`: `app.start.duration`
- `kind`: `histogram`, with `temporality` `delta`
- `unit`: `ms`
- `value`: the time from process start to the first frame after the package
  loads
- `metadata`: `{ startType: "cold" }`

The process start time comes from the linked native module, so the metric
needs a development build or a bare app. Expo Go sends no metric. The metric
is not sent for iOS prewarmed launches or for values above 60 seconds.
Import the package and create the client in your app entry file, before the
first screen renders. To turn the metric off, set `captureAppStart: false`:

```js
const client = createLogBrewReactNativeClient({
  clientKey,
  captureAppStart: false,
  transport: createReactNativeFetchTransport()
});
```

## Confirm Hosted Delivery And Event Visibility

Call `verifyLogBrewSetup()` once from a development-only button or setup
screen. A returned `hosted_accepted` receipt means the configured HTTPS intake
accepted every batch in that flush. Then use an authenticated CLI session to
confirm that LogBrew stored the event for the intended project:

```bash
logbrew read logs --project <project_id> \
  --search "React Native setup check" --since 1h --json
```

These checks have different meanings:

- `client.previewJson()` validates and displays the local queued payload.
- `RecordingTransport.alwaysAccept()` is a local recording transport. Its
  synthetic HTTP `202` makes no network request and never indicates hosted
  delivery.
- `createReactNativeFetchTransport()` returns the actual intake status to
  `client.flush()`.
- An authenticated CLI read confirms that the accepted event is visible in the
  selected project. An intake `2xx` alone does not confirm event visibility.

Use `client.deliveryHealth()` for content-free queue and delivery state. In
particular, inspect `deliveryState`, `lastOutcome`, `lastStatusClass`,
`pausedReason`, `queueEvents`, and `acceptedEvents`. A `401` pauses automatic
delivery with `pausedReason: "authentication"`; rotate or correct the public
client key before creating a new client. A `429` always preserves the queue.
When it carries `Retry-After` or `code: "rate_limited"`, delivery waits that
long (1 second to 1 hour, plus a little jitter) and then resends on its own,
with `deliveryState: "retrying"`. A `429` with `code: "usage_limit_exceeded"`,
or with neither signal, reports `pausedReason: "rate_limit"` until a
successful `flush()`.

## Read Events Back

A successful send shows that LogBrew accepted the request. It does not show
that you can read the event. After your app sends one event, read it
back with a project read key:

```bash
logbrew projects keys create "<project_id>" --kind read \
  --ingest-key-file "$HOME/.logbrew/setup-check.read" --json
export LOGBREW_TOKEN="$(< "$HOME/.logbrew/setup-check.read")"
logbrew read logs --since 1h --json
logbrew issues --since 1h --json
```

A read key reads 1 project and cannot send telemetry. Run `unset LOGBREW_TOKEN`
when you finish. [Read your events back](https://docs.logbrew.co/guides/verify-setup)
covers key kinds, empty results, and how to revoke the key.

## Offline And Restart Delivery

The React Native entry uses an app-private native queue by default when the
current app binary contains the linked LogBrew module. Each accepted event is
written before it enters memory. After a JavaScript runtime or app restart,
the client loads pending events oldest first with their original IDs. A
successful intake response commits which records were accepted before removing
them, so an interrupted removal can cause a duplicate but cannot silently lose
an unaccepted event. Replayed events keep their stable IDs. Delivery is at
least once, so apps must tolerate duplicates, including when retries regroup
events into different batches.

Inspect the delivery health snapshot to observe the active behavior:

```js
const health = client.deliveryHealth();
if (health.storage !== "persistent") {
  // The app is running without the linked native queue.
}
```

The default `persistentQueue: "auto"` mode uses memory when the native module
is absent, including Expo Go and an older app binary after a JavaScript-only
update. For a production build that must not start without restart recovery,
set `persistentQueue: "required"`. Use `persistentQueue: "disabled"` only
when the app intentionally accepts a memory-only queue.

```js
const client = createLogBrewReactNativeClient({
  clientKey,
  persistentQueue: "required",
  transport: createReactNativeFetchTransport()
});
```

The native queue stores one compact event per atomic record, is limited to
1,000 events and 4 MiB of compact event data, and uses the same smaller limits
when you configure them on the client. Both platforms use app-private storage.
The client key is not written to disk; its SHA-256 digest separates queues
after key rotation. The queue does not provide mathematically exactly-once
delivery. When the queue is full, a fatal JavaScript report removes the oldest
events that are not fatal and are not being sent, and counts each one as
`evicted_for_fatal` in `deliveryHealth().droppedByReason`. The fatal is dropped
only when the rest of the queue is fatal reports or a batch being sent.
Drop counts not yet reported to LogBrew are kept in a separate native queue,
so the next app start sends them, and a report that was already sent keeps
its `report_id` so LogBrew counts it once.

A successful `shutdown()` drains and closes the queue. A failed flush or
shutdown leaves the exact remainder available to the same client and the next
app start. Call `client.purgePendingEvents()` only when no flush or shutdown is
active. To retire an active key without sending its remainder, purge that
client first and then close it:

```js
client.purgePendingEvents();
await client.shutdown();
```

When no client owns the key, remove any remaining records explicitly with:

```js
import { purgeLogBrewReactNativePersistentQueue } from "@logbrew/react-native";

purgeLogBrewReactNativePersistentQueue({ clientKey: previousClientKey });
```

Use only one active persistent client for a given key across an app process.
The SDK rejects duplicates within one JavaScript runtime; apps with multiple
React Native runtimes or platform processes must coordinate that ownership.
Different client keys use separate native queues. The Node ESM and CommonJS
entries remain platform-neutral and never load React Native.

## Product Actions And API Milestones

Use explicit action and network helpers for important mobile funnel steps your app already understands. These events are designed for timelines and agent analysis without enabling broad automatic replay:

```js
import {
  captureReactNativeAction,
  captureReactNativeNetwork,
  createReactNativeTraceContext,
  withLogBrewTrace
} from "@logbrew/react-native";

const incomingTraceparent = undefined; // Pass an inbound W3C traceparent header when available.
const trace = createReactNativeTraceContext({
  traceparent: incomingTraceparent
});

withLogBrewTrace(trace, () => {
  captureReactNativeAction(client, {
    name: "checkout.submit",
    screen: "Checkout",
    sessionId: "session_123",
    metadata: {
      funnel: "checkout",
      step: "submit"
    }
  });

  captureReactNativeNetwork(client, {
    method: "POST",
    routeTemplate: "/api/checkout",
    statusCode: 202,
    durationMs: 128,
    screen: "Checkout",
    sessionId: "session_123"
  });
});
```

`routeTemplate` is stripped of query strings and hashes before capture. Keep metadata low-cardinality and primitive-only, such as screen names, route templates, funnel names, step names, status codes, durations, session IDs, or trace IDs. Active trace metadata overwrites caller-supplied trace keys so accidental spoofed IDs do not break correlation. Do not send request bodies, response bodies, authorization headers, user-entered form values, or full URLs with private query text. LogBrew does not patch global `fetch` or record visual replay from this package.

## Error Capture

Use `captureReactNativeError()` in app-owned error boundaries, route handlers, async catch blocks, or global handlers. It records a typed exception with `react-native.error`, `handled: true`, prior screen/app-state/action/network breadcrumbs, and React Native context. Global errors and Promise rejections use their own mechanism with `handled: false`. Raw stack text stays omitted by default:

```js
import { captureReactNativeError } from "@logbrew/react-native";

try {
  await checkout();
} catch (error) {
  captureReactNativeError(client, error, {
    platform: Platform,
    appState: AppState,
    screen: "Checkout",
    metadata: { flow: "checkout" }
  });
  throw error;
}
```

Set `includeStack: true` only when your app has decided stack text is safe to send. Non-`Error` thrown values are accepted and converted into issue messages so app error handlers do not need custom guards.

When the error is an Axios error (`isAxiosError`), the issue metadata also carries the request `method`, the `routeTemplate`, and the response `statusCode` when the server answered. The route template is the URL path, joined with `baseURL`, with no host, userinfo, query string, or hash, and with numeric, UUID, and long hex segments replaced by `:id`. Request and response bodies, headers, and params stay out. Metadata that you pass overrides these fields.

### Reversible global JavaScript reports

Install the optional global JavaScript handler before root registration when you want supported nonfatal `ErrorUtils` failures captured without an app-owned capture call:

```js
import { installLogBrewReactNativeGlobalErrorHandler } from "@logbrew/react-native/global-errors";

const errorHandler = installLogBrewReactNativeGlobalErrorHandler({
  client,
  onDiagnostic({ code }) {
    console.warn(`LogBrew error handler: ${code}`);
  }
});

// Roll back during teardown or when disabling the integration.
errorHandler.remove();
```

Installation is idempotent for the active React Native `ErrorUtils` object. The wrapper captures a fixed-content, path-bounded issue for nonfatal global JavaScript errors and then calls the handler that was installed before it. Capture and diagnostic callback failures cannot prevent that prior handler from running. `remove()` reinstates the previous handler only while LogBrew still owns the global slot, so a later integration is not overwritten.

The React Native conditional export admits fatal JavaScript reports directly
into the same app-private persistent queue used by normal delivery, then calls
the previous handler. Queue admission is synchronous and must increase the
pending count without increasing the dropped count. Otherwise capture fails
closed and reports a fixed diagnostic code. The next process provides
stable-ID at-least-once replay. Its acknowledgement happens only after local queue admission
is observable through the SDK queue counters. Normal batch acknowledgement
removes the event only after accepted delivery. Use
`persistentQueue: "required"` when fatal
survival is required. `fatalHealth()` exposes frozen bounded counters and
status. The Node ESM and CommonJS entries never import React Native;
non-React-Native callers may still inject the documented advanced `fatalStore`
adapter.

Automatic events keep structured stack frames with the file basename, line,
column, function name, and the bundle Debug ID that symbolication needs,
including Hermes bytecode positions. They also keep the error type, the client
breadcrumbs and context (such as release and session), and the last route that
the screen or navigation helpers recorded, as `metadata.lastRoute`. They
exclude the original error message, raw stack text, arbitrary metadata, full
URLs, hosts, query strings, local directories, payloads, and native error text.
The exception chain marks the removed message as `redacted`. Records replayed
from an injected `fatalStore` keep only the file basename, line, and column of
each frame. `onDiagnostic` receives only a fixed code. This error-handler integration does not claim mathematically exactly-once delivery, native crash capture, ANR or hang detection, or symbolication. The client-level persistent queue owns restart delivery.

### Apple native crash and app-hang diagnostics

Apple native diagnostics are an iOS-only, opt-in build feature. They capture a
fatal native process crash and replay one privacy-bounded issue after the next
launch. Set `hangThresholdSeconds` to also capture recovered or ongoing UIKit
main-thread hangs.

### Android native crash and ANR diagnostics

Android diagnostics are opt-in and require a native build. They persist Java
crashes, one NDK fault frame, and main-thread hangs to the normal app-private
event queue. NDK evidence enters that queue on the next launch and remains
until queue admission succeeds. A Java crash or hang report that finds the
queue full waits in a separate app-private pending store and enters the queue
when diagnostics are next installed with room. Native signal records retain the project,
release, environment, and service active at crash time, so an app update before
relaunch cannot reassign the crash to a newer build.

Remove other Android fatal handlers, then install before creating the client or
registering the React root:

```js
import {
  createLogBrewReactNativeClient,
  createReactNativeFetchTransport,
  installLogBrewAndroidNativeDiagnostics
} from "@logbrew/react-native";

installLogBrewAndroidNativeDiagnostics({
  clientKey: process.env.EXPO_PUBLIC_LOGBREW_CLIENT_KEY,
  projectId: "550e8400-e29b-41d4-a716-446655440000",
  release: "com.example.app@1.2.3+45",
  environment: "production",
  service: "android-app",
  fatalHandlerOwnership: "logbrew",
  anrThresholdMs: 5000
});

const client = createLogBrewReactNativeClient({
  clientKey: process.env.EXPO_PUBLIC_LOGBREW_CLIENT_KEY,
  persistentQueue: "required",
  transport: createReactNativeFetchTransport()
});
```

Capture excludes messages, thread names, console output, local variables,
request data, authentication values, device identifiers, and raw tombstones. Java and
hang reports keep at most 32 frames; NDK reports keep one build ID and offset.

React Native ends a fatal JavaScript error on Android with a
`JavascriptException` crash. When the global error handler persisted that
fatal report in the same process less than 10 seconds earlier, Android
diagnostics skip the crash once, so one JavaScript fatal produces one issue.
Otherwise the crash is recorded as usual.

`uninstallLogBrewAndroidNativeDiagnostics()` reinstates prior
handlers, stops the watchdog, and leaves queued events available. After closing
the client, purge only for an explicit discard. Upload exact-release Android
symbols with `logbrew debug-artifacts upload`, require build-ID/architecture
lookup. Keep your existing crash reporter until you have confirmed crash
replay, hang capture, and symbolicated issues in LogBrew.

For Expo prebuild or development builds, add the config plugin:

```json
{
  "expo": {
    "plugins": ["@logbrew/react-native/expo"]
  }
}
```

Then run your normal Expo prebuild or EAS build. Expo Go cannot load this native
module. For a bare React Native app, add the optional subspec inside the app
target in `ios/Podfile`, then run `pod install`:

```ruby
require 'pathname'
logbrew_react_native_path = Pathname(File.dirname(`bun --print "require.resolve('@logbrew/react-native')"`)).relative_path_from(Pathname(__dir__)).to_s
pod 'LogBrewReactNative/AppleNativeDiagnostics', :path => logbrew_react_native_path
```

Keep the resolved package path relative to the Podfile directory. React Native
autolinking declares the core pod with that relative source; CocoaPods rejects
the same pod when the optional subspec uses an absolute source.

The default `LogBrewReactNative/Core` subspec remains unchanged and supports
iOS 13. `AppleNativeDiagnostics` requires iOS 15. Install it on the main thread
before root registration, then start replay:

```js
import { createReactNativeTraceContext } from "@logbrew/react-native";
import {
  installLogBrewAppleNativeDiagnostics,
  replayLogBrewAppleNativeDiagnostics,
  setLogBrewAppleNativeCrashContext
} from "@logbrew/react-native/apple-native-diagnostics";

const nativeStatus = installLogBrewAppleNativeDiagnostics({
  clientKey: process.env.EXPO_PUBLIC_LOGBREW_CLIENT_KEY,
  projectId: "550e8400-e29b-41d4-a716-446655440000",
  release: "com.example.app@1.2.3+45",
  environment: "production",
  service: "ios-app",
  fatalHandlerOwnership: "logbrew",
  hangThresholdSeconds: 2
});

const trace = createReactNativeTraceContext();
setLogBrewAppleNativeCrashContext({
  schemaVersion: 1,
  trace: { traceId: trace.traceId, spanId: trace.spanId, sampled: trace.sampled },
  session: { id: "session_123" },
  subject: { id: "subject_456", kind: "user" },
  impact: {
    failedAction: "checkout.submit",
    userVisibleOutcome: "The order was not confirmed."
  }
});

void replayLogBrewAppleNativeDiagnostics().catch((error) => {
  console.warn(error?.code ?? "native_diagnostics_failed");
});
```

`fatalHandlerOwnership: "logbrew"` is an explicit process-lifetime ownership
claim. Do not install these diagnostics while another crash reporter or
integration owns the native fatal signal or Mach exception handlers. Linking both SDKs is
allowed, but only one integration may install native fatal capture in a given
process. LogBrew cannot transfer or remove that ownership before process
restart.

Update this snapshot when the active trace, session, subject, or failed action changes, and
clear it with `setLogBrewAppleNativeCrashContext(null)` on logout or session
end. The crash report keeps one atomic snapshot from the crashed process, so a
later app launch cannot replace it. `impact` is explicit app knowledge. Use a
stable action name and an optional safe user-visible result. Never include raw
input, request data, authentication values, or identity. Session and subject values must
be opaque app-owned identifiers made from ASCII letters, numbers, `_`, or `-`.
Resource context, tags, arbitrary fields, and values over the fixed 4 KiB
snapshot limit fail before storage.

The iOS `createLogBrewReactNativeClient()` entry also mirrors its validated
breadcrumb history into native crash capture. Install Apple diagnostics first,
then use the normal screen, app-state, action, network, or `addBreadcrumb()`
helpers. A fatal crash retains the newest complete entries in oldest-to-newest
order. The snapshot keeps at most 64 entries and 64 KiB, drops oldest entries
when either limit is reached, and reports truncation. `clearBreadcrumbs()`
clears both the JavaScript history and its native crash snapshot. Missing,
corrupt, and captured breadcrumb state remains explicit on replay; corrupt
optional context never discards the crash.

React Native ends a fatal JavaScript error on iOS with an `RCTFatalException`.
After the global error handler stores that fatal report, it adds a
`react-native.fatal` breadcrumb. When that breadcrumb is the last one in the
native crash report, replay discards the `RCTFatalException` report and counts
it as `discarded`, so one JavaScript fatal produces one issue. Otherwise the
native crash replays as usual.

Installation creates app-private, data-protected storage that iOS excludes from
device data archives. Pending reports are partitioned by project, so changing
the configured project does not replay an earlier project's records with the
new project's key. The raw local KSCrash report can still contain sensitive
process details, so apply the app's consent and retention policy to it. Hosted
replay uploads only the bounded crash or hang issue described by the Swift
`LogBrewCrash` contract, including its capture-time service, deployment, OS,
device-class, and application-version context. Status and error results expose fixed codes and bounded
counters, not keys, paths, raw reports, or native error text. A custom endpoint
must be a plain HTTPS path without embedded authentication, a query, or a fragment.

Use the same project, release, environment, and service values for the runtime
and its Apple dSYM. After signing in with `logbrew login`, upload and inspect
the exact debug object with the released CLI:

```bash
logbrew debug-artifacts upload ios/build/MyApp.app.dSYM \
  --project 550e8400-e29b-41d4-a716-446655440000 \
  --release com.example.app@1.2.3+45 \
  --environment production \
  --service ios-app \
  --json

logbrew debug-artifacts lookup \
  --project 550e8400-e29b-41d4-a716-446655440000 \
  --release com.example.app@1.2.3+45 \
  --environment production \
  --service ios-app \
  --image-uuid <mach_o_uuid> \
  --architecture arm64 \
  --json
```

The SDK does not upload debug objects during a build or at runtime. Hosted
symbolication begins only after the exact Mach-O UUID and architecture lookup
succeeds.

### Opt-in Hermes Promise rejection tracking

React Native exposes one Promise rejection tracker slot. Claim it explicitly
when LogBrew is the only tracker owner:

```js
import {
  installLogBrewReactNativePromiseRejectionTracker
} from "@logbrew/react-native";

const promiseRejectionTracker =
  installLogBrewReactNativePromiseRejectionTracker({
    client,
    takeOwnership: true,
    onDiagnostic({ code }) {
      console.warn(`LogBrew Promise rejection tracker: ${code}`);
    }
  });

promiseRejectionTracker.health();
promiseRejectionTracker.rejectionHealth();
```

The React Native export discovers the active Hermes runtime and uses its
native tracker without replacing `globalThis.Promise`. Installation is
idempotent for that runtime slot. It records fixed-content issues without
reading the rejection value or emitting the runtime rejection identifier.
`rejectionHealth()` returns bounded duplicate, eviction, and later-handled
counters.

Do not install this helper while another crash reporter or integration owns
the same tracker slot. Use the app-owned callback composition below when another
integration must remain the owner. Hermes does not expose a previous-owner
restoration API. `deactivate()` therefore stops LogBrew capture through its
installed callbacks but cannot reinstate an earlier tracker. Install
the replacement owner after deactivation when switching integrations.

For JavaScriptCore or another runtime, pass an explicit `tracker` with an
`enable(options)` function that already controls the Promise implementation
used by the app. LogBrew does not replace the global Promise or add a hidden
Promise polyfill.

### App-owned Promise rejection reports

Use the Promise rejection callbacks when your app or framework already owns rejection tracking:

```js
import {
  createLogBrewReactNativePromiseRejectionHandlers
} from "@logbrew/react-native/global-errors";

const logBrewPromiseRejections =
  createLogBrewReactNativePromiseRejectionHandlers({
    client,
    onDiagnostic({ code }) {
      console.warn(`LogBrew Promise rejection handler: ${code}`);
    }
  });

const promiseRejectionTrackerOptions = {
  allRejections: true,
  onUnhandled: logBrewPromiseRejections.onUnhandled,
  onHandled: logBrewPromiseRejections.onHandled
};

// Pass promiseRejectionTrackerOptions to the tracker your app already owns.
```

The callbacks match the common `(id, rejection)` and `(id)` tracker shapes, but LogBrew does not install, replace, or patch Promise, Hermes, JavaScriptCore, or a global rejection tracker. If another integration already has callbacks, keep that integration as the tracker owner and call both callback sets from the app-owned composition point.

`onUnhandled()` emits a fixed-content issue and deliberately does not inspect or send the rejection value, raw runtime rejection ID, error message, stack, Promise, or arbitrary metadata. Numeric IDs and bounded strings are retained only in local memory for duplicate suppression and `onHandled()` health. The set defaults to 128 entries and can be configured from 1 to 1024 with `maxTrackedRejections`; old entries are evicted. Missing or unsafe IDs still produce an untracked privacy-safe report. `onHandled()` updates local health only and cannot retract an issue that was already queued. Use `health()` for frozen counters and the last bounded outcome. Capture and diagnostic failures never escape these callbacks.

When you prepare Expo release artifacts, create the Expo Metro config through
LogBrew. The helper uses Expo's pre-serialization hook, so each production
bundle receives Expo's final Debug ID before Hermes compilation. Apply
the React Native Worklets bundle-mode transform after
`getLogBrewExpoConfig()`, as shown:

```js
// metro.config.js
const { getLogBrewExpoConfig } = require("@logbrew/react-native/metro");
const { getBundleModeMetroConfig } = require("react-native-worklets/bundleMode");

const config = getLogBrewExpoConfig(__dirname);

module.exports = getBundleModeMetroConfig(config);
```

Pass normal Expo Metro options directly to the helper. If the app owns a
custom `getDefaultConfig` function, pass it as the `getDefaultConfig` option.
Existing `unstable_beforeAssetSerializationPlugins` are preserved and run
before LogBrew's plugin.

Bare React Native apps should instead wrap the completed app-owned Metro
config once. Production bundles and source maps receive one matching Debug ID,
while development and hot-reload serialization remain unchanged:

```js
// metro.config.js
const { getDefaultConfig, mergeConfig } = require("@react-native/metro-config");
const { withLogBrewMetroConfig } = require("@logbrew/react-native/metro");

module.exports = withLogBrewMetroConfig(
  mergeConfig(getDefaultConfig(__dirname), {})
);
```

Do not apply `withLogBrewMetroConfig()` to an Expo config. Expo static exports
return asset sets and can produce Hermes bytecode; the bare React Native
serializer wrapper stops with a recovery message that points to
`getLogBrewExpoConfig()` rather than producing an untraceable build.

Then use the same release identity when capturing the error. The Metro-injected runtime registry connects each matching parsed JavaScript frame to its Debug ID without another app option:

```js
captureReactNativeError(client, error, {
  platform: Platform,
  appState: AppState,
  screen: "Checkout",
  release: "2026.06.18",
  environment: "production",
  service: "checkout-mobile",
  runtime: "react-native"
});
```

The Expo helper and bare wrapper add no network behavior. The bare wrapper
composes an existing custom serializer and is idempotent. A string-returning
custom serializer may preserve Metro's default bundle code; a serializer that
changes code must return `{ code, map }` so LogBrew cannot attach a mismatched
source map. If an advanced build pipeline cannot use either integration,
`debugIdMap` remains an explicit override and takes precedence over runtime
discovery. LogBrew records up to 32 ordered path-only generated frames with
matching Debug IDs, release/environment/service/runtime, and active trace IDs
when available. It strips query strings, hashes, hosts, and local absolute
paths from React Native frame data. Grouping keeps an informative sanitized
path, or falls back to a safe function name and then generated position for a
root-only runtime URL; raw stack text is still opt-in with `includeStack: true`.
LogBrew resolves source maps from the matching uploaded release artifact.

## Provider And Hooks

```js
import React from "react";
import { AppState, Platform } from "react-native";
import {
  createReactNativeTraceContext,
  LogBrewNativeProvider,
  useLogBrewNativeActions
} from "@logbrew/react-native";

function CheckoutScreen() {
  const {
    captureReactNativeAction,
    captureReactNativeNetwork,
    captureScreenView
  } = useLogBrewNativeActions();

  React.useEffect(() => {
    captureScreenView("Checkout");
    captureReactNativeAction({
      name: "checkout.view",
      screen: "Checkout",
      metadata: { funnel: "checkout", step: "view" }
    });
    captureReactNativeNetwork({
      method: "GET",
      routeTemplate: "/api/cart",
      statusCode: 200,
      durationMs: 42,
      screen: "Checkout"
    });
  }, [captureReactNativeAction, captureReactNativeNetwork, captureScreenView]);

  return null;
}

export function App({ client, incomingTraceparent }) {
  const trace = createReactNativeTraceContext({
    traceparent: incomingTraceparent
  });
  return (
    <LogBrewNativeProvider client={client} platform={Platform} appState={AppState} trace={trace}>
      <CheckoutScreen />
    </LogBrewNativeProvider>
  );
}
```

Screen views carry the versioned `screen_view` analytics classification, and explicit product actions carry `interaction`. The SDK uses the app-owned screen name as a bounded surface and does not inspect view hierarchies, selectors, or input values. Caller metadata cannot replace the reserved classification. See the repository [product analytics capture contract](../../README.md#product-analytics-capture).

The package ships a `react-native` entry that binds platform state and linked native services for Metro, while the default server entry accepts runtime dependencies explicitly. That keeps mobile setup explicit without treating a server process as a native runtime.

## Sessions And Trace Context

`createLogBrewReactNativeClient()` adds a session ID to every event as `context.session.id`. The ID is 32 random hexadecimal characters and stays in memory while the app runs. A session ends after 30 minutes without events, or 4 hours after it starts; the next event then starts a new session. A cold start always starts a new session. Set `session: false` to send no session ID. A `session` that you set in `context` replaces the automatic one.

While a trace is active (see `withLogBrewTrace()` below), every event from the client carries it in `context.trace`, and `captureReactNativeError()` puts the trace that you pass in `context.trace` of the issue.

## Campaign Attribution

Call `createReactNativeVisitSourceListener(client, Linking)` one time after you create the client. It reads the link that opened the app from `Linking.getInitialURL()` and each later link from the `url` event. The client then reads `utm_source`, `utm_medium`, and `utm_campaign` from the link. These values become the `utm_source`, `utm_medium`, and `utm_campaign` tags on every later event. This is the app version of the landing page that the browser SDK reads.

```js
import { Linking } from "react-native";
import { createReactNativeVisitSourceListener } from "@logbrew/react-native";

const stopVisitSource = createReactNativeVisitSourceListener(client, Linking);
```

`Linking` does not give the referring web page. When your app gets it in a different way, call `setReactNativeVisitSource()` with the link and the referrer:

```js
import { setReactNativeVisitSource } from "@logbrew/react-native";

setReactNativeVisitSource(client, url, { referrer: "https://news.example.org/story" });
```

The host name of the referrer becomes the `referrer_domain` tag when the referrer is a web page on a host that is not the link's own. Each link replaces the source of the previous link, so a link without campaign values clears it. A start from the home screen has no link and changes nothing.

Nothing else from the link or the referrer is read: no other query values, no path, no referrer path, and no value longer than 100 characters. Tags you set in the client `context` or in an event `context` win over these. When the tags of the client `context` and the source together are more than 32, events keep only the client tags. An event with its own tags counts toward the same limit of 32: the client rejects an event whose tags, client tags, and source tags together are more than 32. The client records nothing until you call one of these functions.

## Trace Propagation

Use an active trace when one product operation should connect screen views, logs, handled errors, actions, network milestones, explicit spans, and outbound request headers. `createReactNativeTraceContext()` continues a valid W3C `traceparent` with a fresh local span ID and falls back to a local root when the incoming value is missing or malformed.

The React Native entry creates trace and span IDs with the linked platform's
cryptographic random source, or Expo Crypto in a managed runtime. It fails
closed when neither source exists and never falls back to `Math.random` or
predictable bytes. Callers may still inject `randomValues` when deterministic
input control is required.

```js
import {
  createReactNativeSpanAttributes,
  createReactNativeTraceContext,
  createReactNativeTraceHeaders,
  getReactNativeTraceMetadata,
  getActiveLogBrewTrace,
  withLogBrewTrace
} from "@logbrew/react-native";

const incomingTraceparent = undefined; // Pass an inbound W3C traceparent header when available.
const trace = createReactNativeTraceContext({
  traceparent: incomingTraceparent
});

withLogBrewTrace(trace, activeTrace => {
  client.log({
    message: "checkout started",
    level: "info",
    metadata: {
      screen: "Checkout",
      ...getReactNativeTraceMetadata(activeTrace)
    }
  });
  client.span(createReactNativeSpanAttributes({
    name: "mobile.checkout",
    status: "ok",
    durationMs: 132,
    trace: activeTrace
  }));
  console.log(getActiveLogBrewTrace()?.traceId);
});

const headers = createReactNativeTraceHeaders(trace);
```

For async handlers, keep the returned `trace` object and pass it explicitly after `await` boundaries, or use provider `trace` so hook helpers receive it directly. This avoids pretending React Native has a universal async context manager while still making event-handler correlation simple and predictable.

Use `createTraceparentFetch()` when a React Native app should connect mobile fetch work to backend traces. Propagation is target-scoped by default: no `traceparent` header is attached unless the request URL matches `tracePropagationTargets`.

```js
import {
  createReactNativeTraceContext,
  createTraceparentFetch
} from "@logbrew/react-native";

const incomingTraceparent = undefined; // Pass an inbound W3C traceparent header when available.
const trace = createReactNativeTraceContext({
  traceparent: incomingTraceparent
});

const tracedFetch = createTraceparentFetch({
  trace,
  tracePropagationTargets: [
    "https://api.example.com/",
    /^\/mobile-api\//
  ]
});

await tracedFetch("https://api.example.com/checkout", {
  method: "POST",
  headers: { accept: "application/json" }
});
```

Use `createReactNativeTraceparent()` when you need a standalone W3C `traceparent` header outside `createTraceparentFetch()`.

When `traceparentFactory` is omitted, `createTraceparentFetch()` reuses the supplied or active trace context. `tracePropagationTargets` accepts strings, regular expressions, or `(url) => boolean` functions. String URL targets apply only to the same origin plus a path prefix, so `https://api.example.com/v1` covers `/v1/orders` on that origin but not `https://wrong.example.com` or `/v10`. Keep targets narrow so mobile requests do not send tracing headers to unrelated origins. If the API is cross-origin or behind a gateway, allow the `traceparent` request header there too.

## Lifecycle, Navigation, And Resource Spans

Use explicit span helpers when you want app foreground/background transitions, route changes, and API resources to appear in the same trace as mobile actions and errors. The AppState lifecycle listener records app-owned lifecycle spans without replacing the simpler action-only `createAppStateListener()`:

```js
import { createReactNativeTraceContext } from "@logbrew/react-native";
import { createAppStateLifecycleSpanListener } from "@logbrew/react-native/lifecycle";

const incomingTraceparent = undefined;
const trace = createReactNativeTraceContext({
  traceparent: incomingTraceparent
});

const stopLifecycleTracing = createAppStateLifecycleSpanListener(client, AppState, {
  trace,
  platform: Platform,
  screen: "Checkout",
  sessionId: "session_123",
  captureInitialState: true
});
```

`createAppStateLifecycleSpanListener()` captures the current AppState as primitive metadata, records transition names such as `app_state:active->background`, and measures duration from the previous observed state when possible. It does not patch React Native internals, derive session health, or inspect native bridge state.

The React Navigation listener accepts a navigation container ref shape without adding a React Navigation dependency:

```js
import {
  captureReactNativeResourceSpan,
  createReactNavigationSpanListener,
} from "@logbrew/react-native";

const stopNavigationTracing = createReactNavigationSpanListener(client, navigationRef, {
  trace,
  platform: Platform,
  appState: AppState,
  metadata: { flow: "checkout" }
});

captureReactNativeResourceSpan(client, {
  trace,
  method: "POST",
  routeTemplate: "/api/checkout",
  statusCode: 202,
  durationMs: 171,
  screen: "Checkout"
});
```

You can create `navigationRef` with `createNavigationContainerRef()` or `useNavigationContainerRef()` and pass it before `NavigationContainer` mounts, for example in the module that creates the client. While `navigationRef.current` is empty, LogBrew waits and attaches when the navigation tree is ready. With `captureInitialRoute: true`, it then records the first route.

```js
import { NavigationContainer, createNavigationContainerRef } from "@react-navigation/native";

export const navigationRef = createNavigationContainerRef();

createReactNavigationSpanListener(client, navigationRef, { trace });

export function App() {
  return <NavigationContainer ref={navigationRef}>{/* screens */}</NavigationContainer>;
}
```

`createReactNavigationSpanListener()` listens for React Navigation `state` changes and uses `__unsafe_action__` dispatch timing when the container exposes it. Route names and query-stripped route paths are captured; route keys are omitted unless `includeRouteKey: true` is set because they can be high-cardinality. `captureReactNativeResourceSpan()` records app-owned resource spans without patching global `fetch`/XHR, reading request bodies, copying headers, or storing full URLs with query text.

For app-owned fetch calls where you want the resource span and outbound `traceparent` in one place, use the explicit resource-fetch subpath:

```js
import {
  createReactNativeGraphQLMetadataFactory,
  createReactNativeResourceFetch
} from "@logbrew/react-native/resource-fetch";

const resourceFetch = createReactNativeResourceFetch(client, {
  trace,
  platform: Platform,
  appState: AppState,
  screen: "Checkout",
  measureResponseBodySize: true,
  metadataFactory: createReactNativeGraphQLMetadataFactory({
    endpoint: "/graphql"
  }),
  tracePropagationTargets: ["https://api.example.com/"]
});

await resourceFetch("https://api.example.com/graphql?email=hidden", {
  method: "POST",
  headers: { accept: "application/json" },
  body: JSON.stringify({
    query: "mutation CheckoutSubmit($email: String!) { checkout(email: $email) { id } }",
    variables: { email: "hidden@example.com" }
  })
});
```

`createReactNativeResourceFetch()` wraps the fetch function your app supplies, or the runtime `fetch` when available. It records status, method, duration, response-start timing, sanitized route template, screen, session, primitive metadata, response size when `Content-Length` is available, and trace correlation. Without `routeTemplate` or `routeTemplateFactory`, the route template is the URL path with each numeric, UUID, or long hex (16 or more characters) segment replaced by `:id`, so `/orders/8412/items/77` becomes `/orders/:id/items/:id`. Pass `routeTemplateFactory: ({ url }) => name` to name requests yourself, or `routeTemplate` for one fixed name. `metadataFactory` is called after each fetch completes or fails so apps can add low-cardinality request metadata such as `graphqlOperationName` or `graphqlOperationType`; by default LogBrew does not parse GraphQL payloads. If you set `measureResponseBodySize: true`, LogBrew can fall back to measuring a cloned response body's byte length when the response omits `Content-Length`; it returns the original response untouched and does not store the response content. Metadata returned from the factory keeps only primitive values and drops sensitive request fields. It does not patch global `fetch` or XHR, inspect request or response bodies by default, capture arbitrary headers, or attach `traceparent` outside `tracePropagationTargets`. Pass `trace` explicitly after `await` boundaries or build the wrapper from provider/hook state so async resource spans stay correlated.
`createReactNativeGraphQLMetadataFactory()` is an explicit helper for GraphQL requests your app already owns. Pass `endpoint` as a route template, absolute URL without query/hash, `RegExp`, predicate, or an array of those when you use it with broader fetch/XHR instrumentation; LogBrew compares route templates and query-stripped URL paths before parsing. It reads only a JSON string request body to derive `graphqlOperationName` and `graphqlOperationType`, drops variables/query text/body fields, ignores large or non-JSON bodies, and can compose an existing primitive metadata factory. Do not use it on unrelated endpoints without an endpoint matcher.

If your app uses Apollo Client, use the optional Apollo subpath with the `ApolloLink` constructor your app already imports:

```js
import { ApolloLink } from "@apollo/client";
import { createReactNativeApolloLink } from "@logbrew/react-native/apollo";

const logbrewApolloLink = createReactNativeApolloLink(client, {
  ApolloLink,
  trace,
  screen: "Checkout",
  metadata: { flow: "checkout" }
});
```

`createReactNativeApolloLink()` returns an app-owned Apollo Link. It records one `graphql.<operationType> <operationName>` span when an operation completes or fails, writes one normalized W3C `traceparent` into the operation context by default, and keeps primitive metadata such as `graphqlOperationName`, `graphqlOperationType`, `framework`, and `source`. It does not add an Apollo dependency to default LogBrew installs, patch global fetch/XHR, capture query text, variables, payloads, response data, arbitrary headers, cookies, error messages, stacks, baggage, or tracestate. Pass `propagateTraceparent: false` if another Apollo link owns outbound propagation.

## Native Bridge Scope Sync

Use the native bridge subpath when JavaScript needs to pass the active LogBrew trace into a native module call your app owns. The helper builds a primitive-only scope payload and sends it through a callback or adapter method such as `setLogBrewScope()`:

```js
import { createReactNativeTraceContext } from "@logbrew/react-native";
import { withLogBrewNativeBridgeScope } from "@logbrew/react-native/native-bridge";

const incomingTraceparent = undefined;
const trace = createReactNativeTraceContext({
  traceparent: incomingTraceparent
});

await withLogBrewNativeBridgeScope(nativeCheckoutModule, {
  trace,
  logger: "NativeCheckout",
  screen: "Checkout",
  sessionId: "session_123",
  metadata: {
    routeTemplate: "/native/checkout"
  }
}, async () => {
  await nativeCheckoutModule.submitOrder();
});
```

`withLogBrewNativeBridgeScope()` syncs the scope before the callback and clears it afterward, including async callbacks. The payload contains only trace IDs, sampled flags, and primitive metadata. It does not install a native module, inspect native bridge arguments, sync user/session identity, capture payloads or headers, derive session health, or patch React Native internals.

## Reversible Instrumentation Setup

Use the instrumentation subpath when you want one setup call to install the app-owned pieces above and receive a resource fetch wrapper:

```js
import { createReactNativeTraceContext } from "@logbrew/react-native";
import { createLogBrewReactNativeInstrumentation } from "@logbrew/react-native/instrumentation";

const incomingTraceparent = undefined;
const trace = createReactNativeTraceContext({
  traceparent: incomingTraceparent
});

const instrumentation = createLogBrewReactNativeInstrumentation(client, {
  trace,
  platform: Platform,
  appState: AppState,
  navigationContainer: navigationRef,
  nativeBridge: nativeCheckoutModule,
  screen: "Checkout",
  sessionId: "session_123",
  tracePropagationTargets: ["https://api.example.com/"],
  captureInitialLifecycleState: true,
  captureInitialNavigationRoute: true
});

await instrumentation.resourceFetch("https://api.example.com/checkout", {
  method: "POST"
});

instrumentation.remove();
```

`navigationContainer` can be a ref that is not mounted yet, as shown in the React Navigation section above. If navigation setup fails, the instrumentation sends the error to `onError`, keeps the other pieces running, and does not throw into your app. One cause is a value that is not a React Navigation container or ref.

`createLogBrewReactNativeInstrumentation()` composes existing AppState lifecycle spans, React Navigation spans, target-scoped resource fetch spans, and native bridge scope sync into a removable handle. It does not patch global `fetch`, XHR, React Navigation, AppState, or native modules by default; it only subscribes to the objects your app passes in and returns `remove()`/`stop()` so setup is reversible. Keep `tracePropagationTargets` narrow and continue to avoid request bodies, response bodies, arbitrary headers, full URLs with query text, and high-cardinality route keys.

If migrating an app with many existing `fetch(...)` calls, opt into reversible global fetch instrumentation explicitly:

```js
const instrumentation = createLogBrewReactNativeInstrumentation(client, {
  trace,
  screen: "Checkout",
  instrumentGlobalFetch: true,
  measureFetchResponseBodySize: true,
  tracePropagationTargets: ["https://api.example.com/"]
});

await fetch("https://api.example.com/checkout", { method: "POST" });
instrumentation.remove();
```

With `instrumentGlobalFetch: true`, LogBrew wraps the current `globalThis.fetch`, records the same sanitized resource spans as `resourceFetch`, and puts the original function back only if LogBrew still owns the `fetch` slot. Response-start timing is measured when the fetch promise resolves, and total duration includes any explicit cloned-body sizing you opt into. Response size is read from `Content-Length` by default; set `measureFetchResponseBodySize: true` only when your app accepts clone-based response body sizing for responses without that header. Outbound `traceparent` remains target-scoped; LogBrew still does not patch XHR, read original request or response bodies, copy arbitrary headers, persist offline requests, capture full URLs with query/hash text, or inspect GraphQL payloads unless you explicitly pass the GraphQL metadata factory above.

Apps with older libraries that still use `XMLHttpRequest` can opt into reversible XHR instrumentation separately:

```js
const instrumentation = createLogBrewReactNativeInstrumentation(client, {
  trace,
  screen: "Checkout",
  instrumentGlobalXMLHttpRequest: true,
  measureXhrResponseBodySize: true,
  tracePropagationTargets: ["https://api.example.com/"]
});

const xhr = new XMLHttpRequest();
xhr.open("POST", "https://api.example.com/checkout?email=hidden");
xhr.send(JSON.stringify({ ignored: "body is not captured" }));
instrumentation.remove();
```

With `instrumentGlobalXMLHttpRequest: true`, LogBrew patches only `XMLHttpRequest.prototype.open` and `send`, records sanitized XHR resource spans with status, response-start timing, and response size when `Content-Length` is available, and puts the original methods back when it is safe to do so. If you set `measureXhrResponseBodySize: true`, LogBrew can fall back to measuring the completed XHR response object's byte length without storing the response content. It writes a single `traceparent` through the app's existing `setRequestHeader` only for configured targets. It does not capture request bodies, response bodies, arbitrary request headers, arbitrary response headers, cookies, GraphQL payloads, full URLs with query/hash text, baggage, or tracestate.
If you pass `metadataFactory: createReactNativeGraphQLMetadataFactory({ endpoint: "/graphql" })`, XHR spans can derive the GraphQL operation name and type from JSON string request bodies your app already owns and skip unrelated endpoints. The helper still drops variables, query text, body fields, headers, payloads, response data, baggage, and tracestate; do not enable it broadly without endpoint matching.

## Release Artifact Preparation

Use the release-artifacts subpath after the wrapped React Native build has emitted a Metro bundle and source map. The helper preserves the Metro-injected Debug ID, strips embedded source content by default, writes a local manifest, and can run the installed upload path. It also injects a matching ID when used without the Metro wrapper for compatibility. Hosted JavaScript bundle upload is an explicit opt-in; rendered symbolicated issues and native crash symbolication remain separate service capabilities:

```js
import { prepareLogBrewReactNativeReleaseArtifacts } from "@logbrew/react-native/release-artifacts";

prepareLogBrewReactNativeReleaseArtifacts({
  bundle: "dist/index.android.bundle",
  sourcemap: "dist/index.android.bundle.map",
  platform: "android",
  release: "2026.06.18",
  environment: "production",
  service: "checkout-mobile",
  root: process.cwd()
});
```

For a local loopback upload check, use the upload helper against a `localhost` or `127.0.0.1` endpoint:

```js
import { uploadLogBrewReactNativeReleaseArtifacts } from "@logbrew/react-native/release-artifacts";

uploadLogBrewReactNativeReleaseArtifacts({
  bundle: "dist/index.android.bundle",
  sourcemap: "dist/index.android.bundle.map",
  platform: "android",
  release: "2026.06.18",
  environment: "production",
  service: "checkout-mobile",
  root: process.cwd(),
  endpoint: "http://127.0.0.1:4319/retry-success",
  maxRetries: 2,
  retryDelay: 0
});
```

For a hosted release-artifact endpoint, keep the release-artifact auth value in an environment variable and opt in explicitly:

```js
uploadLogBrewReactNativeReleaseArtifacts({
  bundle: "dist/index.android.bundle",
  sourcemap: "dist/index.android.bundle.map",
  projectId: "550e8400-e29b-41d4-a716-446655440000",
  platform: "android",
  release: "2026.06.18",
  environment: "production",
  service: "checkout-mobile",
  root: process.cwd(),
  endpoint: "https://api.logbrew.co/api/release-artifacts",
  allowHostedUpload: true,
  tokenEnv: "LOGBREW_RELEASE_ARTIFACT_AUTH"
});
```

The helper requires explicit `release`, `environment`, `service`, and `platform` metadata. Hosted uploads also require a UUID `projectId`; local preparation and loopback upload remain valid without it. It defaults minified bundle URLs to `app:///react-native/<platform>/...`, removes query strings and hashes from manifest URLs, and strips source paths under `root` or `stripSourcePrefix`. Hosted endpoints must use HTTPS and must not include embedded auth values, query strings, or fragments. The helper never uses normal SDK ingest keys or account/session API auth values. For text bundles, `sourcemap` can name another file inside `buildDir` and the helper updates the bundle's `sourceMappingURL`. Final Hermes bytecode is never rewritten; stage its final composed map as `<bundle>.map`, as in the example above. The explicit Metro wrapper changes only app-owned serialization and one bounded runtime Debug-ID registry; neither helper patches Gradle, Xcode, global fetch/XHR, request payloads, or transport behavior.

React Native native symbols are release artifacts, not runtime telemetry. Use
the repository release-artifact tooling for local dry-run checks of app-owned
outputs such as `ios/build/.../*.dSYM`, Android mapping files, and native shared
objects. Apple dSYM upload, storage, exact UUID and architecture lookup, and
hosted symbolication are available through `logbrew debug-artifacts`. The SDK
does not upload those artifacts automatically. Normal JavaScript error capture
does not produce native crash symbolication; use the opt-in Apple diagnostics
flow above with an exact uploaded dSYM.

## Example Source

The package includes example source for screen views, app-state metadata, handled JavaScript errors, provider/hooks, active trace correlation, target-scoped trace propagation, lifecycle/resource spans, native bridge scope sync, and reversible instrumentation setup. After installing, inspect the shipped examples with:

```bash
node node_modules/@logbrew/react-native/examples/index.mjs --list
node node_modules/@logbrew/react-native/examples/index.mjs instrumentation-kit
node node_modules/@logbrew/react-native/examples/index.mjs lifecycle-spans
node node_modules/@logbrew/react-native/examples/index.mjs native-bridge-scope
node node_modules/@logbrew/react-native/examples/index.mjs navigation-resource-spans
node node_modules/@logbrew/react-native/examples/index.mjs resource-fetch-spans
node node_modules/@logbrew/react-native/examples/index.mjs trace-correlation
```

## Check delivery with the LogBrew CLI

Confirm delivery and read events back with the LogBrew CLI ([setup guide](https://docs.logbrew.co/guides/verify-setup)):

```bash
logbrew doctor --project <project_id>
```
