#ifndef LOGBREW_OBJC_H
#define LOGBREW_OBJC_H

#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

FOUNDATION_EXPORT NSString *const LogBrewObjectiveCVersion;
FOUNDATION_EXPORT NSString *const LBWHTTPTransportDefaultEndpoint;
FOUNDATION_EXPORT NSString *const LBWErrorDomain;
FOUNDATION_EXPORT NSString *const LBWErrorStableCodeKey;
FOUNDATION_EXPORT NSString *const LBWErrorRetryableKey;

typedef NS_ENUM(NSInteger, LBWErrorKind) {
  LBWErrorKindConfig = 1,
  LBWErrorKindValidation = 2,
  LBWErrorKindTransport = 3,
  LBWErrorKindShutdown = 4,
  LBWErrorKindStorage = 5
};

@interface LBWConfig : NSObject

@property(nonatomic, copy) NSString *apiKey;
@property(nonatomic, copy) NSString *sdkName;
@property(nonatomic, copy) NSString *sdkVersion;
@property(nonatomic) NSUInteger maxRetries;
@property(nonatomic, copy, nullable) NSDictionary<NSString *, id> *context;
@property(nonatomic) BOOL includeAutomaticContext;

+ (instancetype)configWithAPIKey:(NSString *)apiKey;

@end

@interface LBWTransportResponse : NSObject

@property(nonatomic) NSInteger statusCode;
@property(nonatomic) NSUInteger attempts;
/// Readable `Retry-After` delay in seconds from a `429` response, or nil.
@property(nonatomic, copy, nullable) NSNumber *retryAfter;
/// String `code` field from a `429` JSON response body, or nil.
@property(nonatomic, copy, nullable) NSString *errorCode;

- (instancetype)initWithStatusCode:(NSInteger)statusCode attempts:(NSUInteger)attempts NS_DESIGNATED_INITIALIZER;
- (instancetype)init NS_UNAVAILABLE;

@end

@protocol LBWTransport <NSObject>

- (nullable LBWTransportResponse *)sendWithAPIKey:(NSString *)apiKey
                                             body:(NSString *)body
                                            error:(NSError *_Nullable *_Nullable)error;

@end

@interface LBWHTTPTransport : NSObject <LBWTransport>

- (instancetype)init;
- (nullable instancetype)initWithEndpoint:(nullable NSString *)endpoint
                                  headers:(nullable NSDictionary<NSString *, NSString *> *)headers
                                  timeout:(NSTimeInterval)timeout
                                    error:(NSError *_Nullable *_Nullable)error NS_DESIGNATED_INITIALIZER;

@end

@interface LBWRecordingStep : NSObject

+ (instancetype)statusCodeStep:(NSInteger)statusCode;
+ (instancetype)networkFailureWithMessage:(NSString *)message;

@end

@interface LBWRecordingTransport : NSObject <LBWTransport>

@property(nonatomic, copy, readonly) NSArray<NSString *> *sentBodies;
@property(nonatomic, copy, readonly, nullable) NSString *lastBody;

- (instancetype)initWithSteps:(nullable NSArray<LBWRecordingStep *> *)steps NS_DESIGNATED_INITIALIZER;
- (instancetype)init;

@end

typedef NS_ENUM(NSInteger, LBWDeliveryState) {
  LBWDeliveryStateManual = 0,
  LBWDeliveryStateRunning = 1,
  LBWDeliveryStateRetrying = 2,
  LBWDeliveryStatePaused = 3,
  LBWDeliveryStateShuttingDown = 4,
  LBWDeliveryStateClosed = 5
};

typedef NS_ENUM(NSInteger, LBWDeliveryOutcome) {
  LBWDeliveryOutcomeNone = 0,
  LBWDeliveryOutcomeAccepted = 1,
  LBWDeliveryOutcomeRetryableFailure = 2,
  LBWDeliveryOutcomeTerminalFailure = 3,
  LBWDeliveryOutcomeDropped = 4
};

typedef NS_ENUM(NSInteger, LBWDeliveryPauseReason) {
  LBWDeliveryPauseReasonNone = 0,
  LBWDeliveryPauseReasonAuthentication = 1,
  LBWDeliveryPauseReasonQuota = 2,
  LBWDeliveryPauseReasonValidation = 3,
  LBWDeliveryPauseReasonNonRetryable = 4,
  LBWDeliveryPauseReasonRetryExhausted = 5,
  LBWDeliveryPauseReasonStorage = 6
};

@interface LBWDurableDeliveryOptions : NSObject

@property(nonatomic, copy, readonly) NSURL *directoryURL;

- (instancetype)initWithDirectoryURL:(NSURL *)directoryURL NS_DESIGNATED_INITIALIZER;
- (instancetype)init NS_UNAVAILABLE;

@end

@interface LBWAutomaticDeliveryOptions : NSObject

@property(nonatomic) NSTimeInterval interval;
@property(nonatomic) NSUInteger threshold;
@property(nonatomic) NSTimeInterval retryBaseDelay;
@property(nonatomic) NSTimeInterval maxRetryDelay;

@end

@interface LBWDeliveryHealth : NSObject

@property(nonatomic, readonly) LBWDeliveryState state;
@property(nonatomic, readonly) NSUInteger queuedEvents;
@property(nonatomic, readonly) NSUInteger queuedBytes;
@property(nonatomic, readonly) BOOL inFlight;
@property(nonatomic, readonly) NSUInteger acceptedEvents;
@property(nonatomic, readonly) NSUInteger droppedEvents;
@property(nonatomic, readonly) NSUInteger deliveryAttempts;
@property(nonatomic, readonly) NSUInteger consecutiveFailures;
@property(nonatomic, readonly) LBWDeliveryOutcome lastOutcome;
@property(nonatomic, readonly) LBWDeliveryPauseReason pauseReason;
/// Seconds until the scheduled automatic retry or paused-delivery probe, or 0 when none is scheduled.
@property(nonatomic, readonly) NSTimeInterval nextRetryDelay;

- (NSDictionary<NSString *, id> *)dictionaryValue;
- (instancetype)init NS_UNAVAILABLE;

@end

@interface LBWTraceContext : NSObject

@property(nonatomic, copy, readonly) NSString *traceID;
@property(nonatomic, copy, readonly) NSString *spanID;
@property(nonatomic, copy, readonly, nullable) NSString *parentSpanID;
@property(nonatomic, copy, readonly) NSString *traceFlags;
@property(nonatomic, readonly) BOOL sampled;
@property(nonatomic, copy, readonly) NSString *traceparent;

+ (instancetype)rootContext;
+ (nullable instancetype)rootContextWithTraceFlags:(NSString *)traceFlags
                                             error:(NSError *_Nullable *_Nullable)error;
+ (nullable instancetype)contextWithTraceID:(NSString *)traceID
                                     spanID:(NSString *)spanID
                               parentSpanID:(nullable NSString *)parentSpanID
                                 traceFlags:(NSString *)traceFlags
                                      error:(NSError *_Nullable *_Nullable)error;
+ (nullable instancetype)contextFromTraceparent:(NSString *)traceparent
                                          error:(NSError *_Nullable *_Nullable)error;
+ (instancetype)continueOrCreateContextFromTraceparent:(nullable NSString *)traceparent;

- (instancetype)childContext;
- (NSDictionary<NSString *, id> *)metadata;
- (NSDictionary<NSString *, NSString *> *)outgoingHeaders;
- (nullable NSDictionary<NSString *, id> *)spanAttributesWithName:(NSString *)name
                                                           status:(NSString *)status
                                                       durationMs:(nullable NSNumber *)durationMs
                                                         metadata:(nullable NSDictionary<NSString *, id> *)metadata
                                                            error:(NSError *_Nullable *_Nullable)error;

@end

@interface LBWOpenTelemetrySpanContext : NSObject

@property(nonatomic, copy, readonly) NSString *traceID;
@property(nonatomic, copy, readonly) NSString *spanID;
@property(nonatomic, copy, readonly) NSString *traceFlags;
@property(nonatomic, readonly) BOOL sampled;

+ (nullable instancetype)contextWithTraceID:(NSString *)traceID
                                     spanID:(NSString *)spanID
                                 traceFlags:(NSString *)traceFlags
                                      error:(NSError *_Nullable *_Nullable)error;
+ (nullable instancetype)contextWithTraceID:(NSString *)traceID
                                     spanID:(NSString *)spanID
                                    sampled:(BOOL)sampled
                                      error:(NSError *_Nullable *_Nullable)error;

- (instancetype)init NS_UNAVAILABLE;

@end

@interface LBWTraceScope : NSObject

- (void)close;

@end

/// A synchronous, thread-local shared telemetry context scope.
///
/// Capture and reactivate `LBWTelemetry.currentContext` explicitly when work
/// crosses a queue or thread boundary.
@interface LBWTelemetryScope : NSObject

- (void)close;

@end

/// Shared schema-v1 resource, trace, session, opaque subject, and tag context.
@interface LBWTelemetry : NSObject

+ (nullable NSDictionary<NSString *, id> *)currentContext;
+ (nullable LBWTelemetryScope *)activateContext:(NSDictionary<NSString *, id> *)context
                                          error:(NSError *_Nullable *_Nullable)error;
+ (nullable NSDictionary<NSString *, id> *)contextByMergingBase:
    (nullable NSDictionary<NSString *, id> *)baseContext
                                                        override:
    (nullable NSDictionary<NSString *, id> *)overrideContext
                                                           error:(NSError *_Nullable *_Nullable)error;

@end

/// Builds privacy-bounded structured issue attributes from an NSError.
@interface LBWIssueDiagnostics : NSObject

+ (nullable NSDictionary<NSString *, id> *)attributesForError:(NSError *)capturedError
                                                        title:(nullable NSString *)title
                                                        level:(NSString *)level
                                                    mechanism:(NSString *)mechanism
                                                       handled:(BOOL)handled
                                                          file:(NSString *)file
                                                          line:(NSUInteger)line
                                                        column:(NSUInteger)column
                                                      function:(nullable NSString *)function
                                                      metadata:(nullable NSDictionary<NSString *, id> *)metadata
                                                       context:(nullable NSDictionary<NSString *, id> *)context
                                                         error:(NSError *_Nullable *_Nullable)error;

@end

@interface LBWURLSessionSpan : NSObject

@property(nonatomic, copy, readonly) NSURLRequest *request;
@property(nonatomic, strong, readonly) LBWTraceContext *traceContext;
@property(nonatomic, copy, readonly) NSString *method;
@property(nonatomic, copy, readonly) NSString *routeTemplate;

- (instancetype)init NS_UNAVAILABLE;

@end

@interface LBWURLSessionTimings : NSObject

@property(nonatomic, copy, readonly) NSDictionary<NSString *, NSNumber *> *metadata;

+ (nullable instancetype)timingsWithFetchMs:(nullable NSNumber *)fetchMs
                                 redirectMs:(nullable NSNumber *)redirectMs
                               nameLookupMs:(nullable NSNumber *)nameLookupMs
                                  connectMs:(nullable NSNumber *)connectMs
                                      tlsMs:(nullable NSNumber *)tlsMs
                                     sendMs:(nullable NSNumber *)sendMs
                                     waitMs:(nullable NSNumber *)waitMs
                                  receiveMs:(nullable NSNumber *)receiveMs
                           requestBodyBytes:(nullable NSNumber *)requestBodyBytes
                          responseBodyBytes:(nullable NSNumber *)responseBodyBytes
                                      error:(NSError *_Nullable *_Nullable)error;
+ (nullable instancetype)timingsWithTaskMetrics:(NSURLSessionTaskMetrics *)metrics
                                           error:(NSError *_Nullable *_Nullable)error;

- (instancetype)init NS_UNAVAILABLE;

@end

@interface LBWTrace : NSObject

+ (nullable LBWTraceContext *)currentContext;
+ (LBWTraceScope *)activateContext:(LBWTraceContext *)context;
+ (nullable NSDictionary<NSString *, id> *)metadataByMergingActiveContextIntoMetadata:
    (nullable NSDictionary<NSString *, id> *)metadata;
+ (NSDictionary<NSString *, NSString *> *)outgoingHeaders;
+ (nullable LBWOpenTelemetrySpanContext *)openTelemetrySpanContextWithTraceID:(NSString *)traceID
                                                                       spanID:(NSString *)spanID
                                                                  traceFlags:(NSString *)traceFlags
                                                                        error:(NSError *_Nullable *_Nullable)error;
+ (nullable LBWOpenTelemetrySpanContext *)openTelemetrySpanContextWithTraceID:(NSString *)traceID
                                                                       spanID:(NSString *)spanID
                                                                      sampled:(BOOL)sampled
                                                                        error:(NSError *_Nullable *_Nullable)error;
+ (nullable LBWOpenTelemetrySpanContext *)openTelemetrySpanContextFromSpanContextObject:(nullable id)spanContext
                                                                                 error:(NSError *_Nullable *_Nullable)error;
+ (nullable LBWOpenTelemetrySpanContext *)openTelemetrySpanContextFromSpanObject:(nullable id)span
                                                                          error:(NSError *_Nullable *_Nullable)error;
+ (LBWTraceContext *)contextFromOpenTelemetrySpanContext:(LBWOpenTelemetrySpanContext *)context;
+ (nullable LBWTraceContext *)contextFromOpenTelemetrySpanObject:(nullable id)span
                                                          error:(NSError *_Nullable *_Nullable)error;
+ (nullable NSDictionary<NSString *, id> *)
    spanAttributesFromOpenTelemetrySpanContext:(LBWOpenTelemetrySpanContext *)context
                                          name:(NSString *)name
                                        status:(NSString *)status
                                    durationMs:(nullable NSNumber *)durationMs
                                      metadata:(nullable NSDictionary<NSString *, id> *)metadata
                                         error:(NSError *_Nullable *_Nullable)error;
+ (nullable NSDictionary<NSString *, id> *)spanAttributesFromOpenTelemetrySpanObject:(nullable id)span
                                                                                name:(NSString *)name
                                                                              status:(NSString *)status
                                                                          durationMs:(nullable NSNumber *)durationMs
                                                                            metadata:(nullable NSDictionary<NSString *, id> *)metadata
                                                                               error:(NSError *_Nullable *_Nullable)error;

@end

@interface LBWTrace (URLSession)

+ (nullable LBWURLSessionSpan *)startURLSessionSpanForRequest:(NSURLRequest *)request
                                                        error:(NSError *_Nullable *_Nullable)error;
+ (nullable LBWURLSessionSpan *)startURLSessionSpanForRequest:(NSURLRequest *)request
                                                routeTemplate:(nullable NSString *)routeTemplate
                                                      context:(nullable LBWTraceContext *)context
                                                        error:(NSError *_Nullable *_Nullable)error;

@end

@interface LBWClient : NSObject

@property(nonatomic, readonly) NSUInteger pendingEvents;
@property(nonatomic, readonly) LBWDeliveryHealth *deliveryHealth;

- (nullable instancetype)initWithConfig:(LBWConfig *)config error:(NSError *_Nullable *_Nullable)error
    NS_DESIGNATED_INITIALIZER;
- (instancetype)init NS_UNAVAILABLE;

- (nullable NSString *)previewJSONWithError:(NSError *_Nullable *_Nullable)error;
- (nullable LBWTransportResponse *)flushWithTransport:(id<LBWTransport>)transport
                                                error:(NSError *_Nullable *_Nullable)error;
- (nullable LBWTransportResponse *)shutdownWithTransport:(id<LBWTransport>)transport
                                                   error:(NSError *_Nullable *_Nullable)error;
- (BOOL)startAutomaticDeliveryWithTransport:(id<LBWTransport>)transport
                                    options:(LBWAutomaticDeliveryOptions *)options
                                      error:(NSError *_Nullable *_Nullable)error;
- (BOOL)recoverAutomaticDeliveryWithError:(NSError *_Nullable *_Nullable)error;
- (void)stopAutomaticDelivery;
- (BOOL)enableDurableDeliveryWithOptions:(LBWDurableDeliveryOptions *)options
                                   error:(NSError *_Nullable *_Nullable)error;
- (BOOL)purgeDurableDeliveryWithError:(NSError *_Nullable *_Nullable)error;
- (nullable LBWTransportResponse *)flushOwnedTransportWithError:(NSError *_Nullable *_Nullable)error;
- (nullable LBWTransportResponse *)shutdownOwnedTransportWithError:(NSError *_Nullable *_Nullable)error;
- (BOOL)addBreadcrumb:(NSDictionary<NSString *, id> *)breadcrumb
                 error:(NSError *_Nullable *_Nullable)error;
- (void)clearBreadcrumbs;

/// Records where the app was opened from, so every later event carries it as the utm_source,
/// utm_medium, utm_campaign, and referrer_domain tags. Call it with the URL that opened the app. It
/// reads only those 3 query values and the host of an outside web referrer, and skips values over
/// 100 characters. Each call replaces the source of the previous link. Tags the app sets win.
- (void)setVisitSourceFromURL:(NSURL *)url referrer:(nullable NSURL *)referrer
    NS_SWIFT_NAME(setVisitSource(from:referrer:));
/// Records the source of a universal link: the activity's web page and its referrer. Activities of
/// other types change nothing.
- (void)setVisitSourceFromUserActivity:(NSUserActivity *)userActivity NS_SWIFT_NAME(setVisitSource(from:));

- (BOOL)releaseWithID:(NSString *)eventID
            timestamp:(NSString *)timestamp
           attributes:(NSDictionary<NSString *, id> *)attributes
                error:(NSError *_Nullable *_Nullable)error;

- (BOOL)environmentWithID:(NSString *)eventID
                timestamp:(NSString *)timestamp
               attributes:(NSDictionary<NSString *, id> *)attributes
                    error:(NSError *_Nullable *_Nullable)error;

- (BOOL)issueWithID:(NSString *)eventID
          timestamp:(NSString *)timestamp
         attributes:(NSDictionary<NSString *, id> *)attributes
              error:(NSError *_Nullable *_Nullable)error;

- (BOOL)logWithID:(NSString *)eventID
        timestamp:(NSString *)timestamp
       attributes:(NSDictionary<NSString *, id> *)attributes
            error:(NSError *_Nullable *_Nullable)error;

- (BOOL)spanWithID:(NSString *)eventID
         timestamp:(NSString *)timestamp
        attributes:(NSDictionary<NSString *, id> *)attributes
             error:(NSError *_Nullable *_Nullable)error;

- (BOOL)actionWithID:(NSString *)eventID
           timestamp:(NSString *)timestamp
          attributes:(NSDictionary<NSString *, id> *)attributes
               error:(NSError *_Nullable *_Nullable)error;

- (BOOL)metricWithID:(NSString *)eventID
           timestamp:(NSString *)timestamp
          attributes:(NSDictionary<NSString *, id> *)attributes
               error:(NSError *_Nullable *_Nullable)error;

- (BOOL)captureProductActionWithID:(NSString *)eventID
                          timestamp:(NSString *)timestamp
                               name:(NSString *)name
                             status:(nullable NSString *)status
                            context:(nullable NSDictionary<NSString *, id> *)context
                           metadata:(nullable NSDictionary<NSString *, id> *)metadata
                              error:(NSError *_Nullable *_Nullable)error;

- (BOOL)captureNetworkMilestoneWithID:(NSString *)eventID
                             timestamp:(NSString *)timestamp
                                method:(NSString *)method
                         routeTemplate:(NSString *)routeTemplate
                            statusCode:(nullable NSNumber *)statusCode
                            durationMs:(nullable NSNumber *)durationMs
                                status:(nullable NSString *)status
                               context:(nullable NSDictionary<NSString *, id> *)context
                               metadata:(nullable NSDictionary<NSString *, id> *)metadata
                                 error:(NSError *_Nullable *_Nullable)error;

@end

@interface LBWClient (URLSession)

- (BOOL)captureURLSessionSpanWithID:(NSString *)eventID
                           timestamp:(NSString *)timestamp
                                span:(LBWURLSessionSpan *)span
                          statusCode:(nullable NSNumber *)statusCode
                          durationMs:(nullable NSNumber *)durationMs
                           errorType:(nullable NSString *)errorType
                            metadata:(nullable NSDictionary<NSString *, id> *)metadata
                               error:(NSError *_Nullable *_Nullable)error;
- (BOOL)captureURLSessionSpanWithID:(NSString *)eventID
                           timestamp:(NSString *)timestamp
                                span:(LBWURLSessionSpan *)span
                          statusCode:(nullable NSNumber *)statusCode
                          durationMs:(nullable NSNumber *)durationMs
                           errorType:(nullable NSString *)errorType
                            metadata:(nullable NSDictionary<NSString *, id> *)metadata
                             timings:(nullable LBWURLSessionTimings *)timings
                               error:(NSError *_Nullable *_Nullable)error;

@end

@interface LBWClient (Lifecycle)

- (BOOL)captureLifecycleSpanWithID:(NSString *)eventID
                          timestamp:(NSString *)timestamp
                      previousState:(NSString *)previousState
                       currentState:(NSString *)currentState
                         durationMs:(nullable NSNumber *)durationMs
                            context:(nullable NSDictionary<NSString *, id> *)context
                           metadata:(nullable NSDictionary<NSString *, id> *)metadata
                              error:(NSError *_Nullable *_Nullable)error;

@end

NS_ASSUME_NONNULL_END

#endif
