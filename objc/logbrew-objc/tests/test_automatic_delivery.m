#import "LogBrew.h"
#import "../src/LBWDeliveryEngine.h"

static void LBWAssert(BOOL condition, NSString *message) {
  if (!condition) {
    fprintf(stderr, "%s\n", [message UTF8String]);
    exit(1);
  }
}

static LBWClient *LBWNewClient(void) {
  NSError *error = nil;
  LBWConfig *config = [LBWConfig configWithAPIKey:@"LOGBREW_API_KEY"];
  config.sdkName = @"logbrew-objc-automatic-tests";
  LBWClient *client = [[LBWClient alloc] initWithConfig:config error:&error];
  LBWAssert(client != nil, @"client init failed");
  return client;
}

static BOOL LBWWaitForSentBodies(LBWRecordingTransport *transport, NSUInteger count, NSTimeInterval timeout) {
  NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:timeout];
  while ([[NSDate date] compare:deadline] == NSOrderedAscending) {
    if ([transport.sentBodies count] >= count) {
      return YES;
    }
    [NSThread sleepForTimeInterval:0.005];
  }
  return [transport.sentBodies count] >= count;
}

static BOOL LBWWaitForDeliveryState(LBWClient *client, LBWDeliveryState state, NSTimeInterval timeout) {
  NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:timeout];
  while ([[NSDate date] compare:deadline] == NSOrderedAscending) {
    if (client.deliveryHealth.state == state) {
      return YES;
    }
    [NSThread sleepForTimeInterval:0.005];
  }
  return client.deliveryHealth.state == state;
}

static NSUInteger LBWEventCount(NSString *body) {
  NSError *error = nil;
  NSData *data = [body dataUsingEncoding:NSUTF8StringEncoding];
  NSDictionary<NSString *, id> *payload = [NSJSONSerialization JSONObjectWithData:data options:0 error:&error];
  LBWAssert(payload != nil && error == nil, @"delivery body was not JSON");
  NSArray *events = payload[@"events"];
  LBWAssert([events isKindOfClass:[NSArray class]], @"delivery body events missing");
  return [events count];
}

@interface LBWBlockingTransport : NSObject <LBWTransport>

@property(nonatomic) dispatch_semaphore_t requestStarted;
@property(nonatomic) dispatch_semaphore_t releaseRequest;

@end

@implementation LBWBlockingTransport

- (instancetype)init {
  self = [super init];
  if (self != nil) {
    _requestStarted = dispatch_semaphore_create(0);
    _releaseRequest = dispatch_semaphore_create(0);
  }
  return self;
}

- (LBWTransportResponse *)sendWithAPIKey:(NSString *)apiKey body:(NSString *)body error:(NSError **)error {
  (void)apiKey;
  (void)body;
  (void)error;
  dispatch_semaphore_signal(self.requestStarted);
  dispatch_semaphore_wait(self.releaseRequest, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC));
  return [[LBWTransportResponse alloc] initWithStatusCode:202 attempts:1U];
}

@end


@interface LBWReentrantStopTransport : NSObject <LBWTransport>

@property(nonatomic, weak) LBWClient *client;
@property(nonatomic) dispatch_semaphore_t stopReturned;

@end


@implementation LBWReentrantStopTransport

- (instancetype)init {
  self = [super init];
  if (self != nil) {
    _stopReturned = dispatch_semaphore_create(0);
  }
  return self;
}

- (LBWTransportResponse *)sendWithAPIKey:(NSString *)apiKey body:(NSString *)body error:(NSError **)error {
  (void)apiKey;
  (void)body;
  (void)error;
  [self.client stopAutomaticDelivery];
  dispatch_semaphore_signal(self.stopReturned);
  return [[LBWTransportResponse alloc] initWithStatusCode:202 attempts:1U];
}

@end


static void LBWExerciseAutomaticDelivery(void) {
  NSError *error = nil;
  LBWClient *manualClient = LBWNewClient();
  LBWAssert(manualClient.deliveryHealth.state == LBWDeliveryStateManual, @"manual health state failed");

  LBWAutomaticDeliveryOptions *missingTransportOptions = [[LBWAutomaticDeliveryOptions alloc] init];
  id<LBWTransport> missingTransport = nil;
  LBWAssert(![manualClient startAutomaticDeliveryWithTransport:missingTransport
                                               options:missingTransportOptions
                                                 error:&error] &&
                error.code == LBWErrorKindConfig &&
                [error.userInfo[LBWErrorStableCodeKey] isEqualToString:@"configuration_error"],
            @"missing transport did not fail configuration");
  LBWAutomaticDeliveryOptions *unboundedOptions = [[LBWAutomaticDeliveryOptions alloc] init];
  unboundedOptions.interval = 86401.0;
  LBWAssert(![manualClient startAutomaticDeliveryWithTransport:[[LBWRecordingTransport alloc] init]
                                                        options:unboundedOptions
                                                          error:&error],
            @"automatic delivery accepted unbounded interval");
  LBWAssert(manualClient.deliveryHealth.state == LBWDeliveryStateManual,
            @"invalid automatic options changed lifecycle state");

  LBWRecordingTransport *transport = [[LBWRecordingTransport alloc] initWithSteps:@[
    [LBWRecordingStep statusCodeStep:503],
    [LBWRecordingStep statusCodeStep:202],
    [LBWRecordingStep statusCodeStep:202]
  ]];
  LBWAutomaticDeliveryOptions *options = [[LBWAutomaticDeliveryOptions alloc] init];
  options.interval = 30.0;
  options.threshold = 1U;
  options.retryBaseDelay = 0.02;
  options.maxRetryDelay = 0.02;
  LBWClient *client = LBWNewClient();
  LBWAssert([client startAutomaticDeliveryWithTransport:transport options:options error:&error],
            @"automatic delivery start failed");
  options.threshold = 100U;
  LBWAssert([client logWithID:@"objc-auto-prefix"
                    timestamp:@"2026-07-18T12:00:00Z"
                   attributes:@{ @"message": @"automatic", @"level": @"info" }
                        error:&error],
            @"automatic prefix capture failed");
  LBWAssert(LBWWaitForSentBodies(transport, 2U, 2.0), @"automatic retry did not run");
  LBWAssert([transport.sentBodies[0] isEqualToString:transport.sentBodies[1]], @"automatic retry body changed");
  LBWAssert(client.deliveryHealth.lastOutcome == LBWDeliveryOutcomeAccepted, @"automatic health outcome failed");
  LBWAssert(client.deliveryHealth.acceptedEvents == 1U, @"automatic accepted count failed");
  LBWAssert(client.deliveryHealth.queuedEvents == 0U, @"automatic accepted prefix remained queued");

  LBWAssert([client logWithID:@"objc-auto-later"
                    timestamp:@"2026-07-18T12:00:01Z"
                   attributes:@{ @"message": @"later", @"level": @"info" }
                        error:&error],
            @"automatic later capture failed");
  LBWAssert(LBWWaitForSentBodies(transport, 3U, 2.0), @"automatic later delivery did not run");
  LBWAssert([transport.sentBodies[2] rangeOfString:@"objc-auto-later"].location != NSNotFound,
            @"automatic later event missing");
  LBWAssert(client.deliveryHealth.acceptedEvents == 2U, @"automatic later accepted count failed");
  NSData *healthJSON = [NSJSONSerialization dataWithJSONObject:[client.deliveryHealth dictionaryValue]
                                                       options:0
                                                         error:&error];
  NSString *healthText = [[NSString alloc] initWithData:healthJSON encoding:NSUTF8StringEncoding];
  LBWAssert([healthText rangeOfString:@"objc-auto-prefix"].location == NSNotFound, @"health leaked event id");
  LBWAssert([healthText rangeOfString:@"LOGBREW_API_KEY"].location == NSNotFound, @"health leaked API key");
  LBWAssert([client shutdownOwnedTransportWithError:&error] != nil, @"automatic shutdown failed");
  LBWAssert(client.deliveryHealth.state == LBWDeliveryStateClosed, @"automatic shutdown state failed");

  LBWBlockingTransport *blockingTransport = [[LBWBlockingTransport alloc] init];
  LBWClient *stoppedClient = LBWNewClient();
  LBWAutomaticDeliveryOptions *stoppedOptions = [[LBWAutomaticDeliveryOptions alloc] init];
  stoppedOptions.interval = 30.0;
  stoppedOptions.threshold = 1U;
  LBWAssert([stoppedClient startAutomaticDeliveryWithTransport:blockingTransport
                                                        options:stoppedOptions
                                                          error:&error],
            @"stale automatic start failed");
  LBWAssert([stoppedClient logWithID:@"objc-stop-in-flight"
                           timestamp:@"2026-07-18T12:00:02Z"
                          attributes:@{ @"message": @"stale", @"level": @"info" }
                               error:&error],
            @"stale automatic capture failed");
  LBWAssert(dispatch_semaphore_wait(blockingTransport.requestStarted,
                                    dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC)) == 0,
            @"stale automatic request did not start");
  dispatch_semaphore_t stopFinished = dispatch_semaphore_create(0);
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_DEFAULT, 0), ^{
    [stoppedClient stopAutomaticDelivery];
    dispatch_semaphore_signal(stopFinished);
  });
  LBWAssert(LBWWaitForDeliveryState(stoppedClient, LBWDeliveryStateManual, 2.0), @"stop did not enter manual state");
  LBWAssert(dispatch_semaphore_wait(stopFinished, dispatch_time(DISPATCH_TIME_NOW, 100 * NSEC_PER_MSEC)) != 0,
            @"stop returned before in-flight delivery finished");
  dispatch_semaphore_signal(blockingTransport.releaseRequest);
  LBWAssert(dispatch_semaphore_wait(stopFinished, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC)) == 0,
            @"stop did not finish after in-flight delivery");
  LBWAssert(stoppedClient.deliveryHealth.state == LBWDeliveryStateManual, @"stale response changed stopped state");
  LBWAssert(stoppedClient.deliveryHealth.acceptedEvents == 0U, @"stale response was acknowledged");
  LBWAssert(stoppedClient.pendingEvents == 1U, @"stale response removed queued prefix");
  LBWRecordingTransport *manualTransport = [[LBWRecordingTransport alloc] init];
  LBWAssert([stoppedClient flushWithTransport:manualTransport error:&error] != nil, @"stopped prefix flush failed");

  LBWReentrantStopTransport *reentrantTransport = [[LBWReentrantStopTransport alloc] init];
  LBWClient *reentrantClient = LBWNewClient();
  reentrantTransport.client = reentrantClient;
  LBWAssert([reentrantClient startAutomaticDeliveryWithTransport:reentrantTransport
                                                          options:stoppedOptions
                                                            error:&error],
            @"reentrant automatic start failed");
  LBWAssert([reentrantClient logWithID:@"objc-reentrant-stop"
                             timestamp:@"2026-07-18T12:00:03Z"
                            attributes:@{ @"message": @"reentrant", @"level": @"info" }
                                 error:&error],
            @"reentrant automatic capture failed");
  LBWAssert(dispatch_semaphore_wait(reentrantTransport.stopReturned,
                                    dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC)) == 0,
            @"reentrant stop deadlocked");
  LBWAssert(LBWWaitForDeliveryState(reentrantClient, LBWDeliveryStateManual, 2.0),
            @"reentrant stop did not preserve manual state");
  LBWAssert(reentrantClient.pendingEvents == 1U, @"reentrant stop acknowledged stale response");

  LBWRecordingTransport *terminalTransport = [[LBWRecordingTransport alloc] initWithSteps:@[
    [LBWRecordingStep statusCodeStep:401]
  ]];
  LBWClient *terminalClient = LBWNewClient();
  LBWAutomaticDeliveryOptions *terminalOptions = [[LBWAutomaticDeliveryOptions alloc] init];
  terminalOptions.interval = 30.0;
  terminalOptions.threshold = 100U;
  LBWAssert([terminalClient startAutomaticDeliveryWithTransport:terminalTransport
                                                         options:terminalOptions
                                                           error:&error],
            @"terminal owned flush start failed");
  LBWAssert([terminalClient logWithID:@"objc-owned-flush-terminal"
                            timestamp:@"2026-07-18T12:00:04Z"
                           attributes:@{ @"message": @"terminal", @"level": @"info" }
                                error:&error],
            @"terminal owned flush capture failed");
  LBWAssert([terminalClient flushOwnedTransportWithError:&error] == nil,
            @"terminal owned flush unexpectedly succeeded");
  LBWAssert(terminalClient.deliveryHealth.state == LBWDeliveryStatePaused,
            @"terminal owned flush did not pause automatic delivery");
  LBWAssert(terminalClient.deliveryHealth.pauseReason == LBWDeliveryPauseReasonAuthentication,
            @"terminal owned flush pause reason failed");
  LBWAssert(terminalClient.deliveryHealth.deliveryAttempts == 1U,
            [NSString stringWithFormat:@"terminal owned flush attempt count failed: %lu",
                                       (unsigned long)terminalClient.deliveryHealth.deliveryAttempts]);
  LBWAssert(terminalClient.pendingEvents == 1U, @"terminal owned flush removed failed prefix");
  [terminalClient stopAutomaticDelivery];
  LBWAssert([terminalClient flushWithTransport:[[LBWRecordingTransport alloc] init] error:&error] != nil,
            @"terminal retained-prefix flush failed");

  LBWRecordingTransport *intervalTransport = [[LBWRecordingTransport alloc] init];
  LBWClient *intervalClient = LBWNewClient();
  LBWAutomaticDeliveryOptions *intervalOptions = [[LBWAutomaticDeliveryOptions alloc] init];
  intervalOptions.interval = 0.03;
  intervalOptions.threshold = 100U;
  LBWAssert([intervalClient startAutomaticDeliveryWithTransport:intervalTransport
                                                         options:intervalOptions
                                                           error:&error],
            @"interval automatic start failed");
  LBWAssert([intervalClient logWithID:@"objc-interval"
                            timestamp:@"2026-07-18T12:00:05Z"
                           attributes:@{ @"message": @"interval", @"level": @"info" }
                                error:&error],
            @"interval automatic capture failed");
  LBWAssert(LBWWaitForSentBodies(intervalTransport, 1U, 2.0), @"interval automatic delivery did not run");
  LBWAssert([intervalClient shutdownOwnedTransportWithError:&error] != nil, @"interval shutdown failed");

  LBWRecordingTransport *defaultTransport = [[LBWRecordingTransport alloc] init];
  LBWClient *defaultClient = LBWNewClient();
  LBWAssert([defaultClient startAutomaticDeliveryWithTransport:defaultTransport
                                                        options:[[LBWAutomaticDeliveryOptions alloc] init]
                                                          error:&error],
            @"default automatic start failed");
  LBWAssert([defaultClient logWithID:@"objc-default-interval"
                           timestamp:@"2026-07-18T12:00:06Z"
                          attributes:@{ @"message": @"default interval", @"level": @"info" }
                               error:&error],
            @"default automatic capture failed");
  LBWAssert(LBWWaitForSentBodies(defaultTransport, 1U, 1.5), @"the default interval must deliver one event within 1.5 s");
  LBWAssert([defaultClient shutdownOwnedTransportWithError:&error] != nil, @"default shutdown failed");

  LBWRecordingTransport *pausedTransport = [[LBWRecordingTransport alloc] initWithSteps:@[
    [LBWRecordingStep statusCodeStep:401],
    [LBWRecordingStep statusCodeStep:202]
  ]];
  LBWClient *pausedClient = LBWNewClient();
  LBWAutomaticDeliveryOptions *pausedOptions = [[LBWAutomaticDeliveryOptions alloc] init];
  pausedOptions.interval = 30.0;
  pausedOptions.threshold = 1U;
  LBWAssert([pausedClient startAutomaticDeliveryWithTransport:pausedTransport options:pausedOptions error:&error],
            @"paused automatic start failed");
  LBWAssert([pausedClient logWithID:@"objc-paused"
                          timestamp:@"2026-07-18T12:00:06Z"
                         attributes:@{ @"message": @"paused", @"level": @"info" }
                              error:&error],
            @"paused automatic capture failed");
  LBWAssert(LBWWaitForDeliveryState(pausedClient, LBWDeliveryStatePaused, 2.0),
            @"terminal automatic delivery did not pause");
  LBWAssert(pausedClient.deliveryHealth.pauseReason == LBWDeliveryPauseReasonAuthentication,
            @"terminal automatic pause reason failed");
  LBWAssert(pausedClient.pendingEvents == 1U, @"terminal automatic response removed prefix");
  LBWAssert([pausedClient recoverAutomaticDeliveryWithError:&error], @"automatic recovery failed");
  LBWAssert(LBWWaitForSentBodies(pausedTransport, 2U, 2.0), @"recovered automatic delivery did not run");
  LBWAssert(pausedClient.pendingEvents == 0U, @"recovered automatic prefix remained queued");
  LBWAssert([pausedClient shutdownOwnedTransportWithError:&error] != nil, @"recovered shutdown failed");

  LBWClient *boundedClient = LBWNewClient();
  for (NSUInteger index = 0U; index < 1000U; index += 1U) {
    NSString *eventID = [NSString stringWithFormat:@"objc-bound-%lu", (unsigned long)index];
    LBWAssert([boundedClient logWithID:eventID
                             timestamp:@"2026-07-18T12:00:07Z"
                            attributes:@{ @"message": @"bounded", @"level": @"info" }
                                 error:&error],
              @"bounded queue capture failed");
  }
  LBWAssert(![boundedClient logWithID:@"objc-bound-overflow"
                            timestamp:@"2026-07-18T12:00:07Z"
                           attributes:@{ @"message": @"bounded", @"level": @"info" }
                                error:&error],
            @"bounded queue accepted overflow");
  LBWAssert(boundedClient.deliveryHealth.queuedEvents == 1000U, @"bounded queue count failed");
  LBWAssert(boundedClient.deliveryHealth.droppedEvents == 1U, @"bounded queue drop count failed");
  LBWRecordingTransport *boundedTransport = [[LBWRecordingTransport alloc] init];
  LBWTransportResponse *boundedResponse = [boundedClient flushWithTransport:boundedTransport error:&error];
  LBWAssert(boundedResponse != nil && boundedResponse.attempts == 10U, @"bounded queue batch count failed");
  LBWAssert([boundedTransport.sentBodies count] == 10U, @"bounded queue request count failed");
  for (NSString *body in boundedTransport.sentBodies) {
    LBWAssert([body lengthOfBytesUsingEncoding:NSUTF8StringEncoding] <= 256U * 1024U,
              @"bounded request byte limit failed");
    LBWAssert(LBWEventCount(body) <= 100U, @"bounded request event limit failed");
  }
}

static LBWAutomaticDeliveryOptions *LBWPauseProbeOptions(NSTimeInterval retryBaseDelay) {
  LBWAutomaticDeliveryOptions *options = [[LBWAutomaticDeliveryOptions alloc] init];
  options.interval = 30.0;
  options.threshold = 1U;
  options.retryBaseDelay = retryBaseDelay;
  options.maxRetryDelay = 0.2;
  return options;
}

static void LBWExercisePauseProbe(void) {
  NSError *error = nil;

  // A 403 pause probes again with the same batch and resumes without an app call.
  LBWRecordingTransport *forbidden = [[LBWRecordingTransport alloc] initWithSteps:@[
    [LBWRecordingStep statusCodeStep:403],
    [LBWRecordingStep statusCodeStep:202]
  ]];
  LBWClient *forbiddenClient = LBWNewClient();
  LBWAssert([forbiddenClient startAutomaticDeliveryWithTransport:forbidden
                                                          options:LBWPauseProbeOptions(0.05)
                                                            error:&error],
            @"forbidden automatic start failed");
  LBWAssert([forbiddenClient logWithID:@"objc-forbidden"
                             timestamp:@"2026-07-18T12:00:09Z"
                            attributes:@{ @"message": @"forbidden", @"level": @"info" }
                                 error:&error],
            @"forbidden capture failed");
  LBWAssert(LBWWaitForDeliveryState(forbiddenClient, LBWDeliveryStatePaused, 2.0), @"403 did not pause");
  LBWDeliveryHealth *paused = forbiddenClient.deliveryHealth;
  LBWAssert(paused.pauseReason == LBWDeliveryPauseReasonAuthentication, @"403 pause reason failed");
  LBWAssert(paused.nextRetryDelay > 0 && paused.nextRetryDelay <= 0.2,
            [NSString stringWithFormat:@"403 pause probe delay failed: %f", paused.nextRetryDelay]);
  LBWAssert(LBWWaitForSentBodies(forbidden, 2U, 2.0), @"403 pause did not probe on its own");
  LBWAssert([forbidden.sentBodies[0] isEqualToString:forbidden.sentBodies[1]], @"403 probe sent a different batch");
  LBWAssert(LBWWaitForDeliveryState(forbiddenClient, LBWDeliveryStateRunning, 2.0) &&
                forbiddenClient.pendingEvents == 0U,
            @"accepted 403 probe did not resume delivery");
  LBWAssert(forbiddenClient.deliveryHealth.pauseReason == LBWDeliveryPauseReasonNone,
            @"accepted 403 probe kept the pause reason");
  LBWAssert([forbiddenClient shutdownOwnedTransportWithError:&error] != nil, @"forbidden shutdown failed");

  // An outage that uses up the retries probes again and drains the queue.
  LBWRecordingTransport *outage = [[LBWRecordingTransport alloc] initWithSteps:@[
    [LBWRecordingStep statusCodeStep:503],
    [LBWRecordingStep statusCodeStep:503],
    [LBWRecordingStep statusCodeStep:503],
    [LBWRecordingStep statusCodeStep:202]
  ]];
  LBWClient *outageClient = LBWNewClient();
  LBWAssert([outageClient startAutomaticDeliveryWithTransport:outage
                                                       options:LBWPauseProbeOptions(0.01)
                                                         error:&error],
            @"outage automatic start failed");
  LBWAssert([outageClient logWithID:@"objc-outage"
                          timestamp:@"2026-07-18T12:00:10Z"
                         attributes:@{ @"message": @"outage", @"level": @"info" }
                              error:&error],
            @"outage capture failed");
  LBWAssert(LBWWaitForSentBodies(outage, 4U, 3.0), @"exhausted retries did not probe on its own");
  LBWAssert(LBWWaitForDeliveryState(outageClient, LBWDeliveryStateRunning, 2.0) && outageClient.pendingEvents == 0U,
            @"accepted outage probe did not drain the queue");
  LBWAssert([outageClient shutdownOwnedTransportWithError:&error] != nil, @"outage shutdown failed");

  // Probe waits double from maxRetryDelay up to 5 minutes, or up to maxRetryDelay when it is longer.
  LBWAssert(LBWPauseProbeDelay(30.0, 1U, 1.0) == 30.0, @"first probe ceiling failed");
  LBWAssert(LBWPauseProbeDelay(30.0, 1U, 0.0) == 15.0, @"first probe jitter floor failed");
  LBWAssert(LBWPauseProbeDelay(30.0, 3U, 1.0) == 120.0, @"probe doubling failed");
  LBWAssert(LBWPauseProbeDelay(30.0, 9U, 1.0) == 300.0, @"probe 5 minute cap failed");
  LBWAssert(LBWPauseProbeDelay(30.0, NSUIntegerMax, 1.0) == 300.0, @"probe overflow cap failed");
  LBWAssert(LBWPauseProbeDelay(600.0, 4U, 1.0) == 600.0, @"long maxRetryDelay probe cap failed");
}

@interface LBWRateLimitTransport : NSObject <LBWTransport>

@property(nonatomic, copy) NSArray<LBWTransportResponse *> *responses;
@property(nonatomic) NSMutableArray<NSString *> *bodies;

@end

@implementation LBWRateLimitTransport

- (LBWTransportResponse *)sendWithAPIKey:(NSString *)apiKey body:(NSString *)body error:(NSError **)error {
  (void)apiKey;
  (void)error;
  @synchronized(self) {
    if (self.bodies == nil) {
      self.bodies = [NSMutableArray array];
    }
    [self.bodies addObject:body];
    NSUInteger index = [self.bodies count] - 1U;
    return index < [self.responses count] ? self.responses[index]
                                          : [[LBWTransportResponse alloc] initWithStatusCode:202 attempts:1U];
  }
}

- (NSUInteger)requestCount {
  @synchronized(self) {
    return [self.bodies count];
  }
}

@end

static LBWTransportResponse *LBWRateLimited(NSNumber *_Nullable retryAfter, NSString *_Nullable code) {
  LBWTransportResponse *response = [[LBWTransportResponse alloc] initWithStatusCode:429 attempts:1U];
  response.retryAfter = retryAfter;
  response.errorCode = code;
  return response;
}

static LBWClient *LBWStartRateLimitClient(LBWRateLimitTransport *transport, NSString *eventID) {
  NSError *error = nil;
  LBWClient *client = LBWNewClient();
  LBWAutomaticDeliveryOptions *options = [[LBWAutomaticDeliveryOptions alloc] init];
  options.interval = 0.05;
  options.threshold = 1U;
  options.retryBaseDelay = 0.01;
  options.maxRetryDelay = 0.02;
  LBWAssert([client startAutomaticDeliveryWithTransport:transport options:options error:&error],
            @"rate-limit automatic start failed");
  LBWAssert([client logWithID:eventID
                    timestamp:@"2026-07-18T12:00:08Z"
                   attributes:@{ @"message": @"rate limited", @"level": @"info" }
                        error:&error],
            @"rate-limit capture failed");
  return client;
}

static BOOL LBWWaitForRequests(LBWRateLimitTransport *transport, NSUInteger count, NSTimeInterval timeout) {
  NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:timeout];
  while ([transport requestCount] < count && [[NSDate date] compare:deadline] == NSOrderedAscending) {
    [NSThread sleepForTimeInterval:0.005];
  }
  return [transport requestCount] >= count;
}

static void LBWExerciseRateLimitedDelivery(void) {
  NSError *error = nil;

  // Retry-After seconds: timed wait, then automatic resend of the same batch.
  LBWRateLimitTransport *seconds = [[LBWRateLimitTransport alloc] init];
  seconds.responses = @[ LBWRateLimited(@1, nil) ];
  LBWClient *secondsClient = LBWStartRateLimitClient(seconds, @"objc-rate-seconds");
  LBWAssert(LBWWaitForDeliveryState(secondsClient, LBWDeliveryStateRetrying, 2.0), @"Retry-After did not wait");
  LBWDeliveryHealth *health = secondsClient.deliveryHealth;
  LBWAssert(health.pauseReason == LBWDeliveryPauseReasonNone, @"Retry-After paused delivery");
  LBWAssert(health.nextRetryDelay >= 0.5 && health.nextRetryDelay <= 1.1, @"Retry-After delay failed");
  LBWAssert(!LBWWaitForRequests(seconds, 2U, 0.5), @"Retry-After resent too early");
  LBWAssert(LBWWaitForRequests(seconds, 2U, 2.0), @"Retry-After did not resume");
  LBWAssert([seconds.bodies[0] isEqualToString:seconds.bodies[1]], @"Retry-After resent a different batch");
  LBWAssert(LBWWaitForDeliveryState(secondsClient, LBWDeliveryStateRunning, 2.0) && secondsClient.pendingEvents == 0U,
            @"Retry-After resume did not deliver");
  LBWAssert([secondsClient shutdownOwnedTransportWithError:&error] != nil, @"Retry-After shutdown failed");

  // code rate_limited without Retry-After: bounded backoff raised to 1 second; manual flush error kept.
  LBWRateLimitTransport *code = [[LBWRateLimitTransport alloc] init];
  code.responses = @[ LBWRateLimited(nil, @"rate_limited"), LBWRateLimited(nil, @"rate_limited") ];
  LBWClient *codeClient = LBWStartRateLimitClient(code, @"objc-rate-code");
  LBWAssert(LBWWaitForDeliveryState(codeClient, LBWDeliveryStateRetrying, 2.0), @"rate_limited did not wait");
  health = codeClient.deliveryHealth;
  LBWAssert(health.nextRetryDelay >= 0.5 && health.nextRetryDelay <= 1.1, @"rate_limited minimum wait failed");
  LBWAssert([codeClient flushOwnedTransportWithError:&error] == nil &&
                [error.userInfo[LBWErrorStableCodeKey] isEqualToString:@"quota_exceeded"] &&
                [error.userInfo[LBWErrorRetryableKey] boolValue],
            @"rate_limited manual error failed");
  LBWAssert(codeClient.deliveryHealth.state == LBWDeliveryStateRetrying, @"rate_limited manual flush paused");
  LBWAssert([codeClient shutdownOwnedTransportWithError:&error] != nil, @"rate_limited shutdown failed");

  // usage_limit_exceeded pauses and probes on its own schedule, not Retry-After.
  LBWRateLimitTransport *usage = [[LBWRateLimitTransport alloc] init];
  usage.responses = @[ LBWRateLimited(@3600, @"usage_limit_exceeded") ];
  LBWClient *usageClient = LBWNewClient();
  LBWAutomaticDeliveryOptions *usageOptions = [[LBWAutomaticDeliveryOptions alloc] init];
  usageOptions.interval = 0.05;
  usageOptions.threshold = 1U;
  usageOptions.retryBaseDelay = 0.01;
  usageOptions.maxRetryDelay = 2.0;
  LBWAssert([usageClient startAutomaticDeliveryWithTransport:usage options:usageOptions error:&error],
            @"usage limit automatic start failed");
  LBWAssert([usageClient logWithID:@"objc-rate-usage"
                         timestamp:@"2026-07-18T12:00:08Z"
                        attributes:@{ @"message": @"usage limit", @"level": @"info" }
                             error:&error],
            @"usage limit capture failed");
  LBWAssert(LBWWaitForDeliveryState(usageClient, LBWDeliveryStatePaused, 2.0), @"usage_limit_exceeded did not pause");
  LBWAssert(usageClient.deliveryHealth.pauseReason == LBWDeliveryPauseReasonQuota, @"usage limit pause reason failed");
  health = usageClient.deliveryHealth;
  LBWAssert(health.nextRetryDelay > 0 && health.nextRetryDelay <= 2.0,
            [NSString stringWithFormat:@"usage limit probe delay failed: %f", health.nextRetryDelay]);
  [usageClient stopAutomaticDelivery];

  // Bounds: waits above 1 hour are capped at 1 hour.
  LBWRateLimitTransport *capped = [[LBWRateLimitTransport alloc] init];
  capped.responses = @[ LBWRateLimited(@7200, nil) ];
  LBWClient *cappedClient = LBWStartRateLimitClient(capped, @"objc-rate-cap");
  LBWAssert(LBWWaitForDeliveryState(cappedClient, LBWDeliveryStateRetrying, 2.0), @"capped Retry-After did not wait");
  health = cappedClient.deliveryHealth;
  LBWAssert(health.nextRetryDelay > 3599.0 && health.nextRetryDelay <= 3600.0, @"Retry-After 1 hour cap failed");
  [cappedClient stopAutomaticDelivery];
}

@interface LBWBlockingOutcomeTransport : NSObject <LBWTransport>

@property(nonatomic) dispatch_semaphore_t requestStarted;
@property(nonatomic) dispatch_semaphore_t releaseRequest;
@property(nonatomic) NSInteger statusCode;
@property(nonatomic) NSMutableArray<NSString *> *recordedBodies;

@end

@implementation LBWBlockingOutcomeTransport

- (instancetype)initWithStatusCode:(NSInteger)statusCode {
  self = [super init];
  if (self != nil) {
    _requestStarted = dispatch_semaphore_create(0);
    _releaseRequest = dispatch_semaphore_create(0);
    _statusCode = statusCode;
    _recordedBodies = [NSMutableArray array];
  }
  return self;
}

- (LBWTransportResponse *)sendWithAPIKey:(NSString *)apiKey body:(NSString *)body error:(NSError **)error {
  (void)apiKey;
  (void)error;
  @synchronized(self) {
    [self.recordedBodies addObject:body];
  }
  dispatch_semaphore_signal(self.requestStarted);
  dispatch_semaphore_wait(self.releaseRequest, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC));
  return [[LBWTransportResponse alloc] initWithStatusCode:self.statusCode attempts:1U];
}

@end

static void LBWExerciseDeliveryLifecycleTransitions(void) {
  NSError *error = nil;
  LBWClient *client = LBWNewClient();
  [client stopAutomaticDelivery];
  [client stopAutomaticDelivery];
  LBWAssert(client.deliveryHealth.state == LBWDeliveryStateManual &&
                client.deliveryHealth.pauseReason == LBWDeliveryPauseReasonNone,
            @"idempotent manual stop changed lifecycle state");

  LBWRecordingTransport *pausedTransport = [[LBWRecordingTransport alloc] initWithSteps:@[
    [LBWRecordingStep statusCodeStep:401],
    [LBWRecordingStep statusCodeStep:401]
  ]];
  LBWAutomaticDeliveryOptions *options = [[LBWAutomaticDeliveryOptions alloc] init];
  options.interval = 30.0;
  options.threshold = 1U;
  options.retryBaseDelay = 0.05;
  options.maxRetryDelay = 1.0;
  LBWAssert([client startAutomaticDeliveryWithTransport:pausedTransport options:options error:&error],
            @"lifecycle start failed");
  LBWAssert(![client startAutomaticDeliveryWithTransport:pausedTransport options:options error:&error] &&
                [error.userInfo[LBWErrorStableCodeKey] isEqualToString:@"configuration_error"],
            @"duplicate automatic start was accepted");
  LBWAssert([client recoverAutomaticDeliveryWithError:&error], @"idempotent running recovery failed");
  LBWAssert([client logWithID:@"objc-lifecycle-pause-fail"
                    timestamp:@"2026-07-18T12:00:11Z"
                   attributes:@{ @"message": @"pause then failed shutdown", @"level": @"info" }
                        error:&error],
            @"lifecycle pause capture failed");
  LBWAssert(LBWWaitForDeliveryState(client, LBWDeliveryStatePaused, 2.0), @"lifecycle did not pause");
  LBWAssert(client.deliveryHealth.pauseReason == LBWDeliveryPauseReasonAuthentication &&
                client.deliveryHealth.nextRetryDelay > 0.0,
            @"lifecycle paused health was incomplete");

  error = nil;
  LBWAssert([client shutdownOwnedTransportWithError:&error] == nil,
            @"failed shutdown from paused unexpectedly succeeded");
  LBWDeliveryHealth *afterFailedShutdown = client.deliveryHealth;
  LBWAssert(afterFailedShutdown.state == LBWDeliveryStateManual &&
                afterFailedShutdown.pauseReason == LBWDeliveryPauseReasonNone &&
                afterFailedShutdown.nextRetryDelay == 0.0 &&
                !afterFailedShutdown.inFlight &&
                afterFailedShutdown.queuedEvents == 1U,
            @"failed shutdown from paused leaked pause state");

  LBWRecordingTransport *closeTransport = [[LBWRecordingTransport alloc] initWithSteps:@[
    [LBWRecordingStep statusCodeStep:401],
    [LBWRecordingStep statusCodeStep:202]
  ]];
  LBWAssert([client startAutomaticDeliveryWithTransport:closeTransport options:options error:&error],
            @"lifecycle restart after failed shutdown failed");
  LBWAssert(LBWWaitForDeliveryState(client, LBWDeliveryStatePaused, 2.0), @"lifecycle restart did not pause");
  LBWAssert(client.deliveryHealth.pauseReason == LBWDeliveryPauseReasonAuthentication,
            @"lifecycle restart pause reason failed");
  LBWAssert([client shutdownOwnedTransportWithError:&error] != nil,
            @"shutdown from paused with accepted response failed");
  LBWDeliveryHealth *closed = client.deliveryHealth;
  LBWAssert(closed.state == LBWDeliveryStateClosed &&
                closed.pauseReason == LBWDeliveryPauseReasonNone &&
                closed.nextRetryDelay == 0.0 &&
                !closed.inFlight &&
                closed.queuedEvents == 0U,
            @"closed lifecycle leaked pause or wake state");

  NSUInteger sentAtClose = [closeTransport.sentBodies count];
  [client stopAutomaticDelivery];
  LBWAssert(client.deliveryHealth.state == LBWDeliveryStateClosed, @"stop escaped closed state");
  error = nil;
  LBWAssert([client shutdownWithTransport:closeTransport error:&error] == nil &&
                error.code == LBWErrorKindShutdown &&
                [error.userInfo[LBWErrorStableCodeKey] isEqualToString:@"shutdown_error"],
            @"second shutdown did not fail closed");
  error = nil;
  LBWAssert([client flushWithTransport:closeTransport error:&error] == nil &&
                error.code == LBWErrorKindShutdown,
            @"flush after close did not fail closed");
  error = nil;
  LBWAssert(![client startAutomaticDeliveryWithTransport:closeTransport options:options error:&error] &&
                error.code == LBWErrorKindShutdown,
            @"start after close did not fail closed");
  LBWAssert([closeTransport.sentBodies count] == sentAtClose, @"closed client sent extra requests");
}

static void LBWExerciseBatchPrefixLifecycle(void) {
  NSError *error = nil;
  LBWClient *client = LBWNewClient();
  LBWRecordingTransport *emptyTransport = [[LBWRecordingTransport alloc] init];
  LBWTransportResponse *emptyResponse = [client flushWithTransport:emptyTransport error:&error];
  LBWAssert(emptyResponse != nil && emptyResponse.statusCode == 204 && emptyResponse.attempts == 0U &&
                !client.deliveryHealth.inFlight && client.deliveryHealth.queuedEvents == 0U,
            @"empty flush mutated batch state");

  LBWBlockingOutcomeTransport *blocking = [[LBWBlockingOutcomeTransport alloc] initWithStatusCode:503];
  LBWAutomaticDeliveryOptions *options = [[LBWAutomaticDeliveryOptions alloc] init];
  options.interval = 30.0;
  options.threshold = 1U;
  options.retryBaseDelay = 30.0;
  options.maxRetryDelay = 30.0;
  LBWAssert([client startAutomaticDeliveryWithTransport:blocking options:options error:&error],
            @"batch lifecycle start failed");
  LBWAssert([client logWithID:@"objc-batch-first"
                    timestamp:@"2026-07-18T12:00:12Z"
                   attributes:@{ @"message": @"first", @"level": @"info" }
                        error:&error],
            @"batch first capture failed");
  LBWAssert(dispatch_semaphore_wait(blocking.requestStarted,
                                    dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC)) == 0,
            @"batch request did not start");
  LBWAssert(client.deliveryHealth.inFlight && client.deliveryHealth.queuedEvents == 1U,
            @"in-flight batch health was missing");
  LBWAssert([client logWithID:@"objc-batch-second"
                    timestamp:@"2026-07-18T12:00:13Z"
                   attributes:@{ @"message": @"second", @"level": @"info" }
                        error:&error],
            @"batch second capture while in flight failed");
  dispatch_semaphore_signal(blocking.releaseRequest);
  LBWAssert(LBWWaitForDeliveryState(client, LBWDeliveryStateRetrying, 2.0),
            @"failed batch did not enter retrying");
  LBWAssert(!client.deliveryHealth.inFlight && client.deliveryHealth.queuedEvents == 2U &&
                client.deliveryHealth.nextRetryDelay > 0.0,
            @"pending frozen batch health was inconsistent");

  [client stopAutomaticDelivery];
  LBWRecordingTransport *replayTransport = [[LBWRecordingTransport alloc] init];
  LBWTransportResponse *replayResponse = [client flushWithTransport:replayTransport error:&error];
  LBWAssert(replayResponse != nil && [replayTransport.sentBodies count] == 2U,
            @"manual flush did not replay frozen prefix before later events");
  LBWAssert([replayTransport.sentBodies[0] isEqualToString:blocking.recordedBodies[0]],
            @"frozen prefix bytes changed on replay");
  LBWAssert([replayTransport.sentBodies[1] rangeOfString:@"objc-batch-second"].location != NSNotFound &&
                [replayTransport.sentBodies[1] rangeOfString:@"objc-batch-first"].location == NSNotFound,
            @"second batch did not contain only post-freeze events");
  LBWAssert(!client.deliveryHealth.inFlight && client.deliveryHealth.queuedEvents == 0U &&
                client.deliveryHealth.acceptedEvents == 2U,
            @"acknowledged batch did not return to idle");
}

int main(void) {
  @autoreleasepool {
    LBWExerciseAutomaticDelivery();
    LBWExercisePauseProbe();
    LBWExerciseRateLimitedDelivery();
    LBWExerciseDeliveryLifecycleTransitions();
    LBWExerciseBatchPrefixLifecycle();
  }
  return 0;
}
