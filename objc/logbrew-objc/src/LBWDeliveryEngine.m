#import "LBWDeliveryEnginePrivate.h"

#import <math.h>

static const NSUInteger LBWMaxQueuedEvents = 1000U;
static const NSUInteger LBWMaxQueuedBytes = 4U * 1024U * 1024U;
static const NSUInteger LBWMaxRequestEvents = 100U;
static const NSUInteger LBWMaxRequestBytes = 256U * 1024U;
static const NSTimeInterval LBWMaxScheduleDelay = 24.0 * 60.0 * 60.0;
static const NSTimeInterval LBWMaxRateLimitDelay = 60.0 * 60.0;
static const NSTimeInterval LBWMaxPauseProbeDelay = 5.0 * 60.0;
static void *LBWDeliverySchedulerKey = &LBWDeliverySchedulerKey;

@implementation LBWAutomaticSession

- (instancetype)initWithTransport:(id<LBWTransport>)transport
                          options:(LBWAutomaticDeliveryOptions *)options
                   schedulerQueue:(dispatch_queue_t)schedulerQueue
                   schedulerTimer:(dispatch_source_t)schedulerTimer
                       generation:(NSUInteger)generation {
  NSParameterAssert(transport != nil && options != nil && schedulerQueue != nil && schedulerTimer != nil);
  self = [super init];
  if (self != nil) {
    _transport = transport;
    _options = options;
    _schedulerQueue = schedulerQueue;
    _schedulerTimer = schedulerTimer;
    _generation = generation;
  }
  return self;
}

@end

@implementation LBWDeliveryLifecycle

- (instancetype)initWithPhase:(LBWDeliveryLifecyclePhase)phase
                  pauseReason:(LBWDeliveryPauseReason)pauseReason
                      session:(nullable LBWAutomaticSession *)session
                   wakeUptime:(NSTimeInterval)wakeUptime
                 retryAttempt:(NSUInteger)retryAttempt {
  self = [super init];
  if (self != nil) {
    _phase = phase;
    _pauseReason = pauseReason;
    _session = session;
    _wakeUptime = wakeUptime;
    _retryAttempt = retryAttempt;
  }
  return self;
}

+ (instancetype)manual {
  return [[self alloc] initWithPhase:LBWDeliveryLifecyclePhaseManual
                         pauseReason:LBWDeliveryPauseReasonNone
                             session:nil
                          wakeUptime:0.0
                        retryAttempt:0U];
}

+ (instancetype)runningWithSession:(LBWAutomaticSession *)session wakeUptime:(NSTimeInterval)wakeUptime {
  NSParameterAssert(session != nil);
  return [[self alloc] initWithPhase:LBWDeliveryLifecyclePhaseRunning
                         pauseReason:LBWDeliveryPauseReasonNone
                             session:session
                          wakeUptime:wakeUptime > 0.0 ? wakeUptime : 0.0
                        retryAttempt:0U];
}

+ (instancetype)retryingWithSession:(LBWAutomaticSession *)session
                       retryAttempt:(NSUInteger)retryAttempt
                         wakeUptime:(NSTimeInterval)wakeUptime {
  NSParameterAssert(session != nil && wakeUptime > 0.0);
  return [[self alloc] initWithPhase:LBWDeliveryLifecyclePhaseRetrying
                         pauseReason:LBWDeliveryPauseReasonNone
                             session:session
                          wakeUptime:wakeUptime
                        retryAttempt:retryAttempt];
}

+ (instancetype)pausedDeliveryWithSession:(LBWAutomaticSession *)session
                                   reason:(LBWDeliveryPauseReason)reason
                               wakeUptime:(NSTimeInterval)wakeUptime {
  NSParameterAssert(session != nil && reason != LBWDeliveryPauseReasonNone &&
                    reason != LBWDeliveryPauseReasonStorage);
  return [[self alloc] initWithPhase:LBWDeliveryLifecyclePhasePausedDelivery
                         pauseReason:reason
                             session:session
                          wakeUptime:wakeUptime > 0.0 ? wakeUptime : 0.0
                        retryAttempt:0U];
}

+ (instancetype)pausedStorageWithSession:(nullable LBWAutomaticSession *)session {
  return [[self alloc] initWithPhase:LBWDeliveryLifecyclePhasePausedStorage
                         pauseReason:LBWDeliveryPauseReasonStorage
                             session:session
                          wakeUptime:0.0
                        retryAttempt:0U];
}

+ (instancetype)shuttingDown {
  return [[self alloc] initWithPhase:LBWDeliveryLifecyclePhaseShuttingDown
                         pauseReason:LBWDeliveryPauseReasonNone
                             session:nil
                          wakeUptime:0.0
                        retryAttempt:0U];
}

+ (instancetype)closed {
  return [[self alloc] initWithPhase:LBWDeliveryLifecyclePhaseClosed
                         pauseReason:LBWDeliveryPauseReasonNone
                             session:nil
                          wakeUptime:0.0
                        retryAttempt:0U];
}

- (LBWDeliveryState)publicState {
  switch (self.phase) {
    case LBWDeliveryLifecyclePhaseManual: return LBWDeliveryStateManual;
    case LBWDeliveryLifecyclePhaseRunning: return LBWDeliveryStateRunning;
    case LBWDeliveryLifecyclePhaseRetrying: return LBWDeliveryStateRetrying;
    case LBWDeliveryLifecyclePhasePausedDelivery:
    case LBWDeliveryLifecyclePhasePausedStorage: return LBWDeliveryStatePaused;
    case LBWDeliveryLifecyclePhaseShuttingDown: return LBWDeliveryStateShuttingDown;
    case LBWDeliveryLifecyclePhaseClosed: return LBWDeliveryStateClosed;
  }
}

- (BOOL)isShuttingDownOrClosed {
  switch (self.phase) {
    case LBWDeliveryLifecyclePhaseShuttingDown:
    case LBWDeliveryLifecyclePhaseClosed:
      return YES;
    case LBWDeliveryLifecyclePhaseManual:
    case LBWDeliveryLifecyclePhaseRunning:
    case LBWDeliveryLifecyclePhaseRetrying:
    case LBWDeliveryLifecyclePhasePausedDelivery:
    case LBWDeliveryLifecyclePhasePausedStorage:
      return NO;
  }
}

- (BOOL)isStoragePaused {
  return self.phase == LBWDeliveryLifecyclePhasePausedStorage;
}

- (BOOL)sendsAutomatically {
  switch (self.phase) {
    case LBWDeliveryLifecyclePhaseRunning:
    case LBWDeliveryLifecyclePhaseRetrying:
    case LBWDeliveryLifecyclePhasePausedDelivery:
      return YES;
    case LBWDeliveryLifecyclePhaseManual:
    case LBWDeliveryLifecyclePhasePausedStorage:
    case LBWDeliveryLifecyclePhaseShuttingDown:
    case LBWDeliveryLifecyclePhaseClosed:
      return NO;
  }
}

- (NSTimeInterval)nextRetryDelayAtUptime:(NSTimeInterval)uptime {
  switch (self.phase) {
    case LBWDeliveryLifecyclePhaseRetrying:
    case LBWDeliveryLifecyclePhasePausedDelivery:
      return self.wakeUptime > 0.0 ? fmax(0.0, self.wakeUptime - uptime) : 0.0;
    case LBWDeliveryLifecyclePhaseManual:
    case LBWDeliveryLifecyclePhaseRunning:
    case LBWDeliveryLifecyclePhasePausedStorage:
    case LBWDeliveryLifecyclePhaseShuttingDown:
    case LBWDeliveryLifecyclePhaseClosed:
      return 0.0;
  }
}

- (instancetype)lifecycleClearingWake {
  switch (self.phase) {
    case LBWDeliveryLifecyclePhaseRunning:
    case LBWDeliveryLifecyclePhaseRetrying:
    case LBWDeliveryLifecyclePhasePausedDelivery:
      return [[LBWDeliveryLifecycle alloc] initWithPhase:self.phase
                                             pauseReason:self.pauseReason
                                                 session:self.session
                                              wakeUptime:0.0
                                            retryAttempt:self.retryAttempt];
    case LBWDeliveryLifecyclePhaseManual:
    case LBWDeliveryLifecyclePhasePausedStorage:
    case LBWDeliveryLifecyclePhaseShuttingDown:
    case LBWDeliveryLifecyclePhaseClosed:
      return self;
  }
}

- (instancetype)lifecycleWithWakeUptime:(NSTimeInterval)wakeUptime {
  LBWAutomaticSession *session = self.session;
  switch (self.phase) {
    case LBWDeliveryLifecyclePhaseRunning:
      return session != nil ? [LBWDeliveryLifecycle runningWithSession:session wakeUptime:wakeUptime] : self;
    case LBWDeliveryLifecyclePhaseRetrying:
      return session != nil ? [LBWDeliveryLifecycle retryingWithSession:session
                                                           retryAttempt:self.retryAttempt
                                                             wakeUptime:wakeUptime] : self;
    case LBWDeliveryLifecyclePhasePausedDelivery:
      return session != nil ? [LBWDeliveryLifecycle pausedDeliveryWithSession:session
                                                                       reason:self.pauseReason
                                                                   wakeUptime:wakeUptime] : self;
    case LBWDeliveryLifecyclePhaseManual:
    case LBWDeliveryLifecyclePhasePausedStorage:
    case LBWDeliveryLifecyclePhaseShuttingDown:
    case LBWDeliveryLifecyclePhaseClosed:
      return self;
  }
}

- (instancetype)lifecycleStoppingAutomaticDelivery {
  switch (self.phase) {
    case LBWDeliveryLifecyclePhaseRunning:
    case LBWDeliveryLifecyclePhaseRetrying:
    case LBWDeliveryLifecyclePhasePausedDelivery:
      return [LBWDeliveryLifecycle manual];
    case LBWDeliveryLifecyclePhasePausedStorage:
      return [LBWDeliveryLifecycle pausedStorageWithSession:nil];
    case LBWDeliveryLifecyclePhaseManual:
    case LBWDeliveryLifecyclePhaseShuttingDown:
    case LBWDeliveryLifecyclePhaseClosed:
      return self;
  }
}

@end

@implementation LBWFrozenPrefix

- (instancetype)initWithBody:(NSString *)body
                  eventCount:(NSUInteger)eventCount
                encodedBytes:(NSUInteger)encodedBytes
                 recordNames:(NSArray<NSString *> *)recordNames {
  NSParameterAssert(body != nil && eventCount > 0U && recordNames != nil);
  self = [super init];
  if (self != nil) {
    _body = [body copy];
    _eventCount = eventCount;
    _encodedBytes = encodedBytes;
    _recordNames = [recordNames copy];
  }
  return self;
}

@end

@implementation LBWDeliveryBatchState

- (instancetype)initWithPhase:(LBWDeliveryBatchPhase)phase prefix:(nullable LBWFrozenPrefix *)prefix {
  self = [super init];
  if (self != nil) {
    _phase = phase;
    _prefix = prefix;
  }
  return self;
}

+ (instancetype)idle {
  return [[self alloc] initWithPhase:LBWDeliveryBatchPhaseIdle prefix:nil];
}

+ (instancetype)frozenPendingWithPrefix:(LBWFrozenPrefix *)prefix {
  NSParameterAssert(prefix != nil);
  return [[self alloc] initWithPhase:LBWDeliveryBatchPhaseFrozenPending prefix:prefix];
}

+ (instancetype)inFlightWithPrefix:(LBWFrozenPrefix *)prefix {
  NSParameterAssert(prefix != nil);
  return [[self alloc] initWithPhase:LBWDeliveryBatchPhaseInFlight prefix:prefix];
}

- (BOOL)isInFlight {
  return self.phase == LBWDeliveryBatchPhaseInFlight;
}

- (BOOL)hasFrozenPrefix {
  return self.phase != LBWDeliveryBatchPhaseIdle;
}

- (instancetype)batchStateMarkingInFlight {
  LBWFrozenPrefix *prefix = self.prefix;
  NSAssert(prefix != nil, @"cannot mark an idle batch in flight");
  return [LBWDeliveryBatchState inFlightWithPrefix:prefix];
}

- (instancetype)batchStateMarkingNotInFlight {
  LBWFrozenPrefix *prefix = self.prefix;
  switch (self.phase) {
    case LBWDeliveryBatchPhaseIdle:
      return self;
    case LBWDeliveryBatchPhaseFrozenPending:
    case LBWDeliveryBatchPhaseInFlight:
      return prefix != nil ? [LBWDeliveryBatchState frozenPendingWithPrefix:prefix] : [LBWDeliveryBatchState idle];
  }
}

@end

@implementation LBWDurableStorageState

- (instancetype)initWithPhase:(LBWDurableStoragePhase)phase
                        store:(nullable LBWDurableDeliveryStore *)store
                    parentURL:(nullable NSURL *)parentURL {
  self = [super init];
  if (self != nil) {
    _phase = phase;
    _store = store;
    _parentURL = [parentURL copy];
  }
  return self;
}

+ (instancetype)disabled {
  return [[self alloc] initWithPhase:LBWDurableStoragePhaseDisabled store:nil parentURL:nil];
}

+ (instancetype)enabledWithStore:(LBWDurableDeliveryStore *)store parentURL:(NSURL *)parentURL {
  NSParameterAssert(store != nil && parentURL != nil);
  return [[self alloc] initWithPhase:LBWDurableStoragePhaseEnabled store:store parentURL:parentURL];
}

+ (instancetype)failedWithParentURL:(NSURL *)parentURL {
  NSParameterAssert(parentURL != nil);
  return [[self alloc] initWithPhase:LBWDurableStoragePhaseFailed store:nil parentURL:parentURL];
}

@end

@interface LBWDeliveryHealth ()

@property(nonatomic) LBWDeliveryState state;
@property(nonatomic) NSUInteger queuedEvents;
@property(nonatomic) NSUInteger queuedBytes;
@property(nonatomic) BOOL inFlight;
@property(nonatomic) NSUInteger acceptedEvents;
@property(nonatomic) NSUInteger droppedEvents;
@property(nonatomic) NSUInteger deliveryAttempts;
@property(nonatomic) NSUInteger consecutiveFailures;
@property(nonatomic) LBWDeliveryOutcome lastOutcome;
@property(nonatomic) LBWDeliveryPauseReason pauseReason;
@property(nonatomic) NSTimeInterval nextRetryDelay;

- (instancetype)initPrivate;

@end

@implementation LBWAutomaticDeliveryOptions

- (instancetype)init {
  self = [super init];
  if (self != nil) {
    _interval = 1.0;
    _threshold = 100U;
    _retryBaseDelay = 0.25;
    _maxRetryDelay = 30.0;
  }
  return self;
}

@end

static NSString *LBWDeliveryStateValue(LBWDeliveryState state) {
  switch (state) {
    case LBWDeliveryStateManual: return @"manual";
    case LBWDeliveryStateRunning: return @"running";
    case LBWDeliveryStateRetrying: return @"retrying";
    case LBWDeliveryStatePaused: return @"paused";
    case LBWDeliveryStateShuttingDown: return @"shutting_down";
    case LBWDeliveryStateClosed: return @"closed";
  }
}

static NSString *LBWDeliveryOutcomeValue(LBWDeliveryOutcome outcome) {
  switch (outcome) {
    case LBWDeliveryOutcomeNone: return @"none";
    case LBWDeliveryOutcomeAccepted: return @"accepted";
    case LBWDeliveryOutcomeRetryableFailure: return @"retryable_failure";
    case LBWDeliveryOutcomeTerminalFailure: return @"terminal_failure";
    case LBWDeliveryOutcomeDropped: return @"dropped";
  }
}

static NSString *LBWDeliveryPauseReasonValue(LBWDeliveryPauseReason reason) {
  switch (reason) {
    case LBWDeliveryPauseReasonNone: return @"none";
    case LBWDeliveryPauseReasonAuthentication: return @"authentication";
    case LBWDeliveryPauseReasonQuota: return @"quota";
    case LBWDeliveryPauseReasonValidation: return @"validation";
    case LBWDeliveryPauseReasonNonRetryable: return @"non_retryable";
    case LBWDeliveryPauseReasonRetryExhausted: return @"retry_exhausted";
    case LBWDeliveryPauseReasonStorage: return @"storage";
  }
}

@implementation LBWDeliveryHealth

- (instancetype)initPrivate {
  return [super init];
}

- (NSDictionary<NSString *, id> *)dictionaryValue {
  return @{
    @"state": LBWDeliveryStateValue(self.state),
    @"queuedEvents": @(self.queuedEvents),
    @"queuedBytes": @(self.queuedBytes),
    @"inFlight": @(self.inFlight),
    @"acceptedEvents": @(self.acceptedEvents),
    @"droppedEvents": @(self.droppedEvents),
    @"deliveryAttempts": @(self.deliveryAttempts),
    @"consecutiveFailures": @(self.consecutiveFailures),
    @"lastOutcome": LBWDeliveryOutcomeValue(self.lastOutcome),
    @"pauseReason": LBWDeliveryPauseReasonValue(self.pauseReason),
    @"nextRetryDelay": @(self.nextRetryDelay)
  };
}

@end

static NSError *LBWDeliveryError(LBWErrorKind kind, NSString *code, NSString *message, BOOL retryable) {
  return [NSError errorWithDomain:LBWErrorDomain
                             code:kind
                         userInfo:@{
                           LBWErrorStableCodeKey: code,
                           LBWErrorRetryableKey: @(retryable),
                           NSLocalizedDescriptionKey: message
                         }];
}

static void LBWDeliverySetError(NSError *_Nullable *_Nullable error, NSError *value) {
  if (error != NULL) {
    *error = value;
  }
}

static NSTimeInterval LBWDeliveryUptime(void) {
  return [NSProcessInfo processInfo].systemUptime;
}

static BOOL LBWIsTimedRateLimit(LBWTransportResponse *response) {
  if (response.statusCode != 429 || [response.errorCode isEqualToString:@"usage_limit_exceeded"]) {
    return NO;
  }
  return response.retryAfter != nil || [response.errorCode isEqualToString:@"rate_limited"];
}

// Clamps a rate-limit wait to 1 second through 1 hour, then adds up to 10 percent jitter within 1 hour.
static NSTimeInterval LBWRateLimitDelay(NSTimeInterval delay, double jitter) {
  NSTimeInterval bounded = fmin(fmax(delay, 1.0), LBWMaxRateLimitDelay);
  return fmin(bounded + bounded * 0.1 * jitter, LBWMaxRateLimitDelay);
}

NSTimeInterval LBWPauseProbeDelay(NSTimeInterval maxRetryDelay, NSUInteger failures, double jitter) {
  double doublings = failures > 0U ? (double)(failures - 1U) : 0.0;
  NSTimeInterval ceiling = fmin(maxRetryDelay * pow(2.0, doublings), fmax(maxRetryDelay, LBWMaxPauseProbeDelay));
  return ceiling / 2.0 + ceiling / 2.0 * jitter;
}

@implementation LBWDeliveryEngine

- (instancetype)initWithAPIKey:(NSString *)apiKey
                       sdkName:(NSString *)sdkName
                    sdkVersion:(NSString *)sdkVersion
                    maxRetries:(NSUInteger)maxRetries {
  self = [super init];
  if (self != nil) {
    _apiKey = [apiKey copy];
    _sdk = @{ @"name": [sdkName copy], @"language": @"objc", @"version": [sdkVersion copy] };
    _maxRetries = maxRetries;
    _stateLock = [[NSLock alloc] init];
    _flushLock = [[NSLock alloc] init];
    _storageLock = [[NSLock alloc] init];
    _events = [NSMutableArray array];
    _eventBytes = [NSMutableArray array];
    _eventRecordNames = [NSMutableArray array];
    _lifecycle = [LBWDeliveryLifecycle manual];
    _batchState = [LBWDeliveryBatchState idle];
    _durableStorage = [LBWDurableStorageState disabled];
    _lastOutcome = LBWDeliveryOutcomeNone;
  }
  return self;
}

- (NSUInteger)pendingEvents {
  [self.stateLock lock];
  NSUInteger count = [self.events count];
  [self.stateLock unlock];
  return count;
}

- (NSString *)previewJSONWithError:(NSError **)error {
  [self.stateLock lock];
  NSArray<NSDictionary<NSString *, id> *> *events = [self.events copy];
  [self.stateLock unlock];
  NSData *data = [self encodeEvents:events error:error];
  return data == nil ? nil : [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
}

- (BOOL)enqueueEvent:(NSDictionary<NSString *, id> *)event error:(NSError **)error {
  NSData *eventData = [NSJSONSerialization dataWithJSONObject:event options:NSJSONWritingSortedKeys error:error];
  if (eventData == nil) {
    return NO;
  }
  NSData *singleBody = [self encodeEvents:@[ event ] error:error];
  if (singleBody == nil) {
    return NO;
  }

  BOOL shouldSchedule = NO;
  [self.storageLock lock];
  [self.stateLock lock];
  if (self.lifecycle.isShuttingDownOrClosed) {
    LBWDeliverySetError(
        error, LBWDeliveryError(LBWErrorKindShutdown, @"shutdown_error", @"client is already shut down", NO));
    [self.stateLock unlock];
    [self.storageLock unlock];
    return NO;
  }
  if (self.lifecycle.isStoragePaused) {
    LBWDeliverySetError(error, [self storageErrorForStoreError:
        [NSError errorWithDomain:LBWDurableStoreErrorDomain code:LBWDurableStoreErrorCorrupt userInfo:nil]]);
    [self.stateLock unlock];
    [self.storageLock unlock];
    return NO;
  }
  if ([singleBody length] > LBWMaxRequestBytes) {
    self.droppedEvents += 1U;
    self.lastOutcome = LBWDeliveryOutcomeDropped;
    LBWDeliverySetError(error, LBWDeliveryError(
        LBWErrorKindValidation, @"event_too_large", @"event exceeds the delivery request byte limit", NO));
    [self.stateLock unlock];
    [self.storageLock unlock];
    return NO;
  }
  if ([self.events count] >= LBWMaxQueuedEvents || self.queuedBytes > LBWMaxQueuedBytes - [eventData length]) {
    self.droppedEvents += 1U;
    self.lastOutcome = LBWDeliveryOutcomeDropped;
    LBWDeliverySetError(
        error, LBWDeliveryError(LBWErrorKindValidation, @"queue_full", @"delivery queue capacity exceeded", NO));
    [self.stateLock unlock];
    [self.storageLock unlock];
    return NO;
  }
  LBWDurableDeliveryStore *store = self.durableStorage.store;
  [self.stateLock unlock];
  NSString *recordName = nil;
  if (store != nil) {
    NSError *storeError = nil;
    recordName = [store appendEvent:event encodedBytes:eventData.length error:&storeError];
    if (recordName == nil) {
      [self recordStorageFailure];
      LBWDeliverySetError(error, [self storageErrorForStoreError:storeError]);
      [self.storageLock unlock];
      return NO;
    }
  }
  [self.stateLock lock];
  [self.events addObject:[event copy]];
  [self.eventBytes addObject:@([eventData length])];
  [self.eventRecordNames addObject:recordName != nil ? recordName : [NSNull null]];
  self.queuedBytes += [eventData length];
  shouldSchedule = [self scheduleCaptureLocked];
  [self.stateLock unlock];
  [self.storageLock unlock];
  if (shouldSchedule) {
    [self updateTimer];
  }
  return YES;
}

- (LBWDeliveryHealth *)health {
  [self.stateLock lock];
  LBWDeliveryHealth *health = [[LBWDeliveryHealth alloc] initPrivate];
  health.state = self.lifecycle.publicState;
  health.queuedEvents = [self.events count];
  health.queuedBytes = self.queuedBytes;
  health.inFlight = self.batchState.isInFlight;
  health.acceptedEvents = self.acceptedEvents;
  health.droppedEvents = self.droppedEvents;
  health.deliveryAttempts = self.deliveryAttempts;
  health.consecutiveFailures = self.consecutiveFailures;
  health.lastOutcome = self.lastOutcome;
  health.pauseReason = self.lifecycle.pauseReason;
  health.nextRetryDelay = [self.lifecycle nextRetryDelayAtUptime:LBWDeliveryUptime()];
  [self.stateLock unlock];
  return health;
}

- (BOOL)startAutomaticDeliveryWithTransport:(id<LBWTransport>)transport
                                    options:(LBWAutomaticDeliveryOptions *)options
                                      error:(NSError **)error {
  if (transport == nil) {
    LBWDeliverySetError(error, LBWDeliveryError(
        LBWErrorKindConfig, @"configuration_error", @"automatic delivery transport is required", NO));
    return NO;
  }
  if (![self validateOptions:options error:error]) {
    return NO;
  }
  LBWAutomaticDeliveryOptions *ownedOptions = [[LBWAutomaticDeliveryOptions alloc] init];
  ownedOptions.interval = options.interval;
  ownedOptions.threshold = options.threshold;
  ownedOptions.retryBaseDelay = options.retryBaseDelay;
  ownedOptions.maxRetryDelay = options.maxRetryDelay;
  dispatch_queue_t scheduler = dispatch_queue_create("co.logbrew.objc.delivery", DISPATCH_QUEUE_SERIAL);
  dispatch_queue_set_specific(scheduler, LBWDeliverySchedulerKey, (__bridge void *)self, NULL);
  dispatch_source_t timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, scheduler);

  [self.storageLock lock];
  [self.stateLock lock];
  switch (self.lifecycle.phase) {
    case LBWDeliveryLifecyclePhaseShuttingDown:
    case LBWDeliveryLifecyclePhaseClosed:
      [self.stateLock unlock];
      [self.storageLock unlock];
      dispatch_resume(timer);
      dispatch_source_cancel(timer);
      LBWDeliverySetError(
          error, LBWDeliveryError(LBWErrorKindShutdown, @"shutdown_error", @"client is already shut down", NO));
      return NO;
    case LBWDeliveryLifecyclePhasePausedStorage:
      [self.stateLock unlock];
      [self.storageLock unlock];
      dispatch_resume(timer);
      dispatch_source_cancel(timer);
      LBWDeliverySetError(error, [self storageErrorForStoreError:
          [NSError errorWithDomain:LBWDurableStoreErrorDomain code:LBWDurableStoreErrorCorrupt userInfo:nil]]);
      return NO;
    case LBWDeliveryLifecyclePhaseRunning:
    case LBWDeliveryLifecyclePhaseRetrying:
    case LBWDeliveryLifecyclePhasePausedDelivery:
      [self.stateLock unlock];
      [self.storageLock unlock];
      dispatch_resume(timer);
      dispatch_source_cancel(timer);
      LBWDeliverySetError(error, LBWDeliveryError(
          LBWErrorKindConfig, @"configuration_error", @"automatic delivery is already running", NO));
      return NO;
    case LBWDeliveryLifecyclePhaseManual:
      break;
  }
  self.generation += 1U;
  NSUInteger generation = self.generation;
  LBWAutomaticSession *session = [[LBWAutomaticSession alloc] initWithTransport:transport
                                                                        options:ownedOptions
                                                                 schedulerQueue:scheduler
                                                                 schedulerTimer:timer
                                                                     generation:generation];
  self.lifecycle = [LBWDeliveryLifecycle runningWithSession:session wakeUptime:0.0];
  BOOL shouldSchedule = [self scheduleLiveQueueLocked];
  [self.stateLock unlock];
  [self.storageLock unlock];

  __weak LBWDeliveryEngine *weakSelf = self;
  dispatch_source_set_event_handler(timer, ^{
    [weakSelf timerFiredForGeneration:generation];
  });
  dispatch_resume(timer);
  if (shouldSchedule) {
    [self updateTimer];
  }
  return YES;
}

- (BOOL)recoverAutomaticDeliveryWithError:(NSError **)error {
  [self.stateLock lock];
  LBWAutomaticSession *session = self.lifecycle.session;
  if (session == nil) {
    [self.stateLock unlock];
    LBWDeliverySetError(error, LBWDeliveryError(
        LBWErrorKindConfig, @"configuration_error", @"automatic delivery is not running", NO));
    return NO;
  }
  switch (self.lifecycle.phase) {
    case LBWDeliveryLifecyclePhasePausedStorage:
      [self.stateLock unlock];
      LBWDeliverySetError(error, [self storageErrorForStoreError:
          [NSError errorWithDomain:LBWDurableStoreErrorDomain code:LBWDurableStoreErrorCorrupt userInfo:nil]]);
      return NO;
    case LBWDeliveryLifecyclePhasePausedDelivery:
      self.lifecycle = [LBWDeliveryLifecycle runningWithSession:session wakeUptime:0.0];
      self.consecutiveFailures = 0U;
      break;
    case LBWDeliveryLifecyclePhaseRunning:
    case LBWDeliveryLifecyclePhaseRetrying:
    case LBWDeliveryLifecyclePhaseManual:
    case LBWDeliveryLifecyclePhaseShuttingDown:
    case LBWDeliveryLifecyclePhaseClosed:
      [self.stateLock unlock];
      return YES;
  }
  BOOL shouldSchedule = [self scheduleLiveQueueLocked];
  [self.stateLock unlock];
  if (shouldSchedule) {
    [self updateTimer];
  }
  return YES;
}

- (void)stopAutomaticDelivery {
  LBWAutomaticSession *stoppedSession = nil;
  [self.storageLock lock];
  [self.stateLock lock];
  self.generation += 1U;
  stoppedSession = self.lifecycle.session;
  self.lifecycle = [self.lifecycle lifecycleStoppingAutomaticDelivery];
  [self.stateLock unlock];
  [self.storageLock unlock];
  if (stoppedSession != nil) {
    dispatch_source_cancel(stoppedSession.schedulerTimer);
  }
  if ((__bridge id)dispatch_get_specific(LBWDeliverySchedulerKey) != self) {
    [self.flushLock lock];
    [self.flushLock unlock];
  }
}

- (LBWTransportResponse *)flushWithTransport:(id<LBWTransport>)transport error:(NSError **)error {
  [self.stateLock lock];
  if (self.lifecycle.isShuttingDownOrClosed) {
    [self.stateLock unlock];
    LBWDeliverySetError(
        error, LBWDeliveryError(LBWErrorKindShutdown, @"shutdown_error", @"client is already shut down", NO));
    return nil;
  }
  if (self.lifecycle.isStoragePaused) {
    [self.stateLock unlock];
    LBWDeliverySetError(error, [self storageErrorForStoreError:
        [NSError errorWithDomain:LBWDurableStoreErrorDomain code:LBWDurableStoreErrorCorrupt userInfo:nil]]);
    return nil;
  }
  if (self.lifecycle.phase == LBWDeliveryLifecyclePhaseRetrying && self.lifecycle.session != nil) {
    self.lifecycle = [LBWDeliveryLifecycle runningWithSession:self.lifecycle.session wakeUptime:0.0];
  } else {
    self.lifecycle = [self.lifecycle lifecycleClearingWake];
  }
  [self.stateLock unlock];

  [self.flushLock lock];
  [self.stateLock lock];
  BOOL shutDown = self.lifecycle.isShuttingDownOrClosed;
  BOOL storagePaused = self.lifecycle.isStoragePaused;
  [self.stateLock unlock];
  if (shutDown) {
    [self.flushLock unlock];
    LBWDeliverySetError(
        error, LBWDeliveryError(LBWErrorKindShutdown, @"shutdown_error", @"client is already shut down", NO));
    return nil;
  }
  if (storagePaused) {
    [self.flushLock unlock];
    LBWDeliverySetError(error, [self storageErrorForStoreError:
        [NSError errorWithDomain:LBWDurableStoreErrorDomain code:LBWDurableStoreErrorCorrupt userInfo:nil]]);
    return nil;
  }
  LBWTransportResponse *response = [self flushAllWithTransport:transport error:error];
  [self.flushLock unlock];
  [self rescheduleAfterManualFlush];
  return response;
}

- (LBWTransportResponse *)flushOwnedTransportWithError:(NSError **)error {
  [self.stateLock lock];
  id<LBWTransport> transport = self.lifecycle.session.transport;
  [self.stateLock unlock];
  if (transport == nil) {
    LBWDeliverySetError(error, LBWDeliveryError(
        LBWErrorKindConfig, @"configuration_error", @"automatic delivery is not running", NO));
    return nil;
  }
  return [self flushWithTransport:transport error:error];
}

- (LBWTransportResponse *)shutdownWithTransport:(id<LBWTransport>)transport error:(NSError **)error {
  LBWAutomaticSession *stoppedSession = nil;
  [self.storageLock lock];
  [self.stateLock lock];
  if (self.lifecycle.isShuttingDownOrClosed) {
    [self.stateLock unlock];
    [self.storageLock unlock];
    LBWDeliverySetError(
        error, LBWDeliveryError(LBWErrorKindShutdown, @"shutdown_error", @"client is already shut down", NO));
    return nil;
  }
  if (self.lifecycle.isStoragePaused) {
    [self.stateLock unlock];
    [self.storageLock unlock];
    LBWDeliverySetError(error, [self storageErrorForStoreError:
        [NSError errorWithDomain:LBWDurableStoreErrorDomain code:LBWDurableStoreErrorCorrupt userInfo:nil]]);
    return nil;
  }
  self.generation += 1U;
  stoppedSession = self.lifecycle.session;
  self.lifecycle = [LBWDeliveryLifecycle shuttingDown];
  [self.stateLock unlock];
  [self.storageLock unlock];
  if (stoppedSession != nil) {
    dispatch_source_cancel(stoppedSession.schedulerTimer);
  }

  [self.flushLock lock];
  [self.stateLock lock];
  BOOL storagePaused = self.lifecycle.isStoragePaused;
  [self.stateLock unlock];
  if (storagePaused) {
    [self.flushLock unlock];
    LBWDeliverySetError(error, [self storageErrorForStoreError:
        [NSError errorWithDomain:LBWDurableStoreErrorDomain code:LBWDurableStoreErrorCorrupt userInfo:nil]]);
    return nil;
  }
  LBWTransportResponse *response = [self flushAllWithTransport:transport error:error];
  [self.stateLock lock];
  self.batchState = [self.batchState batchStateMarkingNotInFlight];
  if (response == nil) {
    self.lifecycle = self.lifecycle.isStoragePaused ? [LBWDeliveryLifecycle pausedStorageWithSession:nil]
                                                    : [LBWDeliveryLifecycle manual];
  } else {
    self.lifecycle = [LBWDeliveryLifecycle closed];
  }
  [self.stateLock unlock];
  [self.flushLock unlock];
  return response;
}

- (LBWTransportResponse *)shutdownOwnedTransportWithError:(NSError **)error {
  [self.stateLock lock];
  id<LBWTransport> transport = self.lifecycle.session.transport;
  [self.stateLock unlock];
  if (transport == nil) {
    LBWDeliverySetError(error, LBWDeliveryError(
        LBWErrorKindConfig, @"configuration_error", @"automatic delivery is not running", NO));
    return nil;
  }
  return [self shutdownWithTransport:transport error:error];
}

- (LBWTransportResponse *)flushAllWithTransport:(id<LBWTransport>)transport error:(NSError **)error {
  if (error != NULL) {
    *error = nil;
  }
  NSUInteger totalAttempts = 0U;
  NSInteger finalStatus = 204;
  LBWFrozenPrefix *prefix = nil;
  while ((prefix = [self freezePrefixWithError:error]) != nil) {
    BOOL accepted = NO;
    for (NSUInteger attempt = 1U; attempt <= self.maxRetries + 1U; attempt += 1U) {
      NSError *transportError = nil;
      LBWTransportResponse *response = [transport sendWithAPIKey:self.apiKey body:prefix.body error:&transportError];
      NSUInteger attempts = response == nil || response.attempts == 0U ? 1U : response.attempts;
      totalAttempts += attempts;
      [self recordDeliveryAttempts:attempts];
      if (response == nil) {
        BOOL retryable = [transportError.userInfo[LBWErrorRetryableKey] boolValue];
        if (retryable && attempt <= self.maxRetries) {
          continue;
        }
        LBWDeliveryPauseReason reason = retryable ? LBWDeliveryPauseReasonRetryExhausted
                                                  : LBWDeliveryPauseReasonNonRetryable;
        [self recordManualFailure:retryable ? LBWDeliveryOutcomeRetryableFailure : LBWDeliveryOutcomeTerminalFailure
                           reason:reason];
        LBWDeliverySetError(
            error,
            transportError != nil ? transportError :
                LBWDeliveryError(LBWErrorKindTransport, @"transport_error", @"transport failed", retryable));
        return nil;
      }
      if (response.statusCode >= 200 && response.statusCode < 300) {
        finalStatus = response.statusCode;
        if (![self acknowledgeFrozenPrefixWithError:error]) {
          return nil;
        }
        accepted = YES;
        break;
      }
      if (LBWIsTimedRateLimit(response)) {
        [self recordManualRateLimit:response.retryAfter];
        LBWDeliverySetError(error, LBWDeliveryError(
            LBWErrorKindTransport, @"quota_exceeded", @"transport rejected delivery quota", YES));
        return nil;
      }
      BOOL retryable = response.statusCode == 408 || response.statusCode >= 500;
      if (retryable && attempt <= self.maxRetries) {
        continue;
      }
      LBWDeliveryPauseReason reason = retryable ? LBWDeliveryPauseReasonRetryExhausted : [self pauseReasonForStatus:response.statusCode];
      [self recordManualFailure:retryable ? LBWDeliveryOutcomeRetryableFailure : LBWDeliveryOutcomeTerminalFailure
                         reason:reason];
      LBWDeliverySetError(error, [self errorForPauseReason:reason]);
      return nil;
    }
    if (!accepted) {
      return nil;
    }
  }
  if (error != NULL && *error != nil) {
    return nil;
  }
  return [[LBWTransportResponse alloc] initWithStatusCode:finalStatus attempts:totalAttempts];
}

- (void)timerFiredForGeneration:(NSUInteger)generation {
  [self.stateLock lock];
  LBWAutomaticSession *session = self.lifecycle.session;
  if (session == nil || session.generation != generation || generation != self.generation) {
    [self.stateLock unlock];
    return;
  }
  BOOL due = self.lifecycle.wakeUptime > 0.0 && LBWDeliveryUptime() + 0.0005 >= self.lifecycle.wakeUptime;
  BOOL active = self.lifecycle.sendsAutomatically;
  if (due) {
    self.lifecycle = [self.lifecycle lifecycleClearingWake];
  }
  [self.stateLock unlock];
  if (due && active) {
    [self runAutomaticDeliveryForGeneration:generation];
  }
}

- (void)runAutomaticDeliveryForGeneration:(NSUInteger)generation {
  [self.flushLock lock];
  [self.stateLock lock];
  LBWAutomaticSession *session = self.lifecycle.session;
  BOOL active = session != nil && session.generation == generation && generation == self.generation &&
      self.lifecycle.sendsAutomatically;
  [self.stateLock unlock];
  if (!active) {
    [self.flushLock unlock];
    return;
  }

  NSError *freezeError = nil;
  LBWFrozenPrefix *prefix = [self freezePrefixWithError:&freezeError];
  if (prefix == nil) {
    [self.stateLock lock];
    if (freezeError == nil && generation == self.generation &&
        self.lifecycle.phase == LBWDeliveryLifecyclePhasePausedDelivery && self.lifecycle.session != nil) {
      self.lifecycle = [LBWDeliveryLifecycle runningWithSession:self.lifecycle.session wakeUptime:0.0];
    }
    [self.stateLock unlock];
    [self.flushLock unlock];
    return;
  }
  NSError *transportError = nil;
  LBWTransportResponse *response = [session.transport sendWithAPIKey:self.apiKey body:prefix.body error:&transportError];

  if (response != nil && response.statusCode >= 200 && response.statusCode < 300) {
    [self.storageLock lock];
    [self.stateLock lock];
    if (generation != self.generation && self.lifecycle.phase != LBWDeliveryLifecyclePhaseShuttingDown) {
      self.batchState = [self.batchState batchStateMarkingNotInFlight];
      [self.stateLock unlock];
      [self.storageLock unlock];
      [self.flushLock unlock];
      return;
    }
    LBWDurableDeliveryStore *store = self.durableStorage.store;
    LBWFrozenPrefix *activePrefix = self.batchState.prefix;
    [self.stateLock unlock];

    NSError *storeError = nil;
    BOOL durableAccepted = store == nil ||
        (activePrefix != nil && [store acknowledgeBody:activePrefix.body
                                      eventRecordNames:activePrefix.recordNames
                                                 error:&storeError]);
    [self.stateLock lock];
    self.deliveryAttempts += 1U;
    BOOL shouldSchedule = NO;
    if (durableAccepted) {
      NSUInteger acceptedCount = self.batchState.prefix.eventCount;
      [self acknowledgeFrozenPrefixLocked];
      self.acceptedEvents += acceptedCount;
      self.consecutiveFailures = 0U;
      self.lastOutcome = LBWDeliveryOutcomeAccepted;
      if (self.lifecycle.phase != LBWDeliveryLifecyclePhaseShuttingDown && self.lifecycle.session != nil) {
        self.lifecycle = [LBWDeliveryLifecycle runningWithSession:self.lifecycle.session wakeUptime:0.0];
        shouldSchedule = [self scheduleLiveQueueLocked];
      }
    } else {
      self.batchState = [self.batchState batchStateMarkingNotInFlight];
      self.lifecycle = [LBWDeliveryLifecycle pausedStorageWithSession:self.lifecycle.session];
      self.lastOutcome = LBWDeliveryOutcomeTerminalFailure;
      self.consecutiveFailures += 1U;
    }
    [self.stateLock unlock];
    [self.storageLock unlock];
    [self.flushLock unlock];
    if (shouldSchedule) {
      [self updateTimer];
    }
    return;
  }

  BOOL shouldSchedule = NO;
  [self.stateLock lock];
  if (generation != self.generation && self.lifecycle.phase != LBWDeliveryLifecyclePhaseShuttingDown) {
    self.batchState = [self.batchState batchStateMarkingNotInFlight];
    [self.stateLock unlock];
    [self.flushLock unlock];
    return;
  }
  self.batchState = [self.batchState batchStateMarkingNotInFlight];
  self.deliveryAttempts += 1U;
  BOOL retryable = response == nil ? [transportError.userInfo[LBWErrorRetryableKey] boolValue] :
      (response.statusCode == 408 || response.statusCode >= 500);
  if (response != nil && LBWIsTimedRateLimit(response)) {
    shouldSchedule = [self applyRateLimitLocked:response.retryAfter];
    [self.stateLock unlock];
    [self.flushLock unlock];
    if (shouldSchedule) {
      [self updateTimer];
    }
    return;
  }
  self.consecutiveFailures += 1U;
  self.lastOutcome = retryable ? LBWDeliveryOutcomeRetryableFailure : LBWDeliveryOutcomeTerminalFailure;
  LBWAutomaticSession *activeSession = self.lifecycle.session;
  if (self.lifecycle.phase != LBWDeliveryLifecyclePhaseShuttingDown && activeSession != nil) {
    if (retryable && self.lifecycle.retryAttempt < self.maxRetries) {
      NSUInteger nextAttempt = self.lifecycle.retryAttempt + 1U;
      NSTimeInterval delay = [self retryBackoffForAttempt:nextAttempt options:activeSession.options];
      self.lifecycle = [LBWDeliveryLifecycle retryingWithSession:activeSession
                                                    retryAttempt:nextAttempt
                                                      wakeUptime:LBWDeliveryUptime() + delay];
      shouldSchedule = YES;
    } else {
      LBWDeliveryPauseReason reason = retryable ? LBWDeliveryPauseReasonRetryExhausted :
          (response == nil ? LBWDeliveryPauseReasonNonRetryable : [self pauseReasonForStatus:response.statusCode]);
      NSTimeInterval delay = [self pauseProbeDelayForOptions:activeSession.options];
      self.lifecycle = [LBWDeliveryLifecycle pausedDeliveryWithSession:activeSession
                                                                reason:reason
                                                            wakeUptime:LBWDeliveryUptime() + delay];
      shouldSchedule = YES;
    }
  }
  [self.stateLock unlock];
  [self.flushLock unlock];
  if (shouldSchedule) {
    [self updateTimer];
  }
}

- (nullable LBWFrozenPrefix *)freezePrefixWithError:(NSError **)error {
  [self.storageLock lock];
  [self.stateLock lock];
  if (self.batchState.hasFrozenPrefix) {
    self.batchState = [self.batchState batchStateMarkingInFlight];
    LBWFrozenPrefix *existing = self.batchState.prefix;
    [self.stateLock unlock];
    [self.storageLock unlock];
    return existing;
  }
  if ([self.events count] == 0U) {
    [self.stateLock unlock];
    [self.storageLock unlock];
    return nil;
  }
  NSArray<NSDictionary<NSString *, id> *> *queueSnapshot = [self.events copy];
  NSArray<NSNumber *> *byteSnapshot = [self.eventBytes copy];
  NSArray<id> *recordNameSnapshot = [self.eventRecordNames copy];
  LBWDurableDeliveryStore *store = self.durableStorage.store;
  [self.stateLock unlock];

  NSMutableArray<NSDictionary<NSString *, id> *> *selected = [NSMutableArray array];
  NSData *bodyData = nil;
  NSUInteger eventCount = [queueSnapshot count];
  NSUInteger limit = eventCount < LBWMaxRequestEvents ? eventCount : LBWMaxRequestEvents;
  for (NSUInteger index = 0U; index < limit; index += 1U) {
    [selected addObject:queueSnapshot[index]];
    NSData *candidate = [self encodeEvents:selected error:error];
    if (candidate == nil) {
      [self.storageLock unlock];
      return nil;
    }
    if ([candidate length] > LBWMaxRequestBytes) {
      [selected removeLastObject];
      break;
    }
    bodyData = candidate;
  }
  if ([selected count] == 0U || bodyData == nil) {
    [self.storageLock unlock];
    LBWDeliverySetError(error, LBWDeliveryError(
        LBWErrorKindValidation, @"event_too_large", @"event exceeds the delivery request byte limit", NO));
    return nil;
  }
  NSUInteger bytes = 0U;
  NSMutableArray<NSString *> *recordNames = [NSMutableArray array];
  for (NSUInteger index = 0U; index < [selected count]; index += 1U) {
    bytes += [byteSnapshot[index] unsignedIntegerValue];
    if (store != nil) {
      id name = recordNameSnapshot[index];
      if (![name isKindOfClass:[NSString class]]) {
        [self recordStorageFailure];
        [self.storageLock unlock];
        LBWDeliverySetError(error, [self storageErrorForStoreError:
            [NSError errorWithDomain:LBWDurableStoreErrorDomain
                                code:LBWDurableStoreErrorCorrupt
                            userInfo:nil]]);
        return nil;
      }
      [recordNames addObject:name];
    }
  }
  NSString *body = [[NSString alloc] initWithData:bodyData encoding:NSUTF8StringEncoding];
  if (body == nil) {
    [self.storageLock unlock];
    LBWDeliverySetError(error, LBWDeliveryError(
        LBWErrorKindValidation, @"encoding_error", @"event batch was not valid UTF-8", NO));
    return nil;
  }
  if (store != nil) {
    NSError *storeError = nil;
    if (![store persistPrefixBody:body eventRecordNames:recordNames encodedBytes:bytes error:&storeError]) {
      [self recordStorageFailure];
      [self.storageLock unlock];
      LBWDeliverySetError(error, [self storageErrorForStoreError:storeError]);
      return nil;
    }
  }
  LBWFrozenPrefix *prefix = [[LBWFrozenPrefix alloc] initWithBody:body
                                                       eventCount:[selected count]
                                                     encodedBytes:bytes
                                                      recordNames:recordNames];
  [self.stateLock lock];
  self.batchState = [LBWDeliveryBatchState inFlightWithPrefix:prefix];
  [self.stateLock unlock];
  [self.storageLock unlock];
  return prefix;
}

- (BOOL)acknowledgeFrozenPrefixWithError:(NSError **)error {
  [self.storageLock lock];
  [self.stateLock lock];
  LBWFrozenPrefix *prefix = self.batchState.prefix;
  LBWDurableDeliveryStore *store = self.durableStorage.store;
  [self.stateLock unlock];
  if (store != nil) {
    NSError *storeError = nil;
    if (prefix == nil || ![store acknowledgeBody:prefix.body eventRecordNames:prefix.recordNames error:&storeError]) {
      [self recordStorageFailure];
      [self.storageLock unlock];
      LBWDeliverySetError(error, [self storageErrorForStoreError:storeError]);
      return NO;
    }
  }
  [self.stateLock lock];
  NSUInteger count = self.batchState.prefix.eventCount;
  [self acknowledgeFrozenPrefixLocked];
  self.acceptedEvents += count;
  self.consecutiveFailures = 0U;
  self.lastOutcome = LBWDeliveryOutcomeAccepted;
  [self.stateLock unlock];
  [self.storageLock unlock];
  return YES;
}

- (void)acknowledgeFrozenPrefixLocked {
  LBWFrozenPrefix *prefix = self.batchState.prefix;
  if (prefix == nil || [self.events count] < prefix.eventCount) {
    return;
  }
  NSRange range = NSMakeRange(0U, prefix.eventCount);
  [self.events removeObjectsInRange:range];
  [self.eventBytes removeObjectsInRange:range];
  [self.eventRecordNames removeObjectsInRange:range];
  self.queuedBytes -= prefix.encodedBytes;
  self.batchState = [LBWDeliveryBatchState idle];
}

- (NSTimeInterval)pauseProbeDelayForOptions:(LBWAutomaticDeliveryOptions *)options {
  double jitter = (double)arc4random_uniform(10001U) / 10000.0;
  return LBWPauseProbeDelay(options.maxRetryDelay, self.consecutiveFailures, jitter);
}

// A storage pause waits for explicit recovery, because sending could lose or repeat durable data.
- (BOOL)schedulePauseProbeLocked {
  if (self.lifecycle.phase != LBWDeliveryLifecyclePhasePausedDelivery) {
    return NO;
  }
  if (self.lifecycle.wakeUptime > 0.0) {
    return YES;
  }
  LBWAutomaticSession *session = self.lifecycle.session;
  if (session == nil) {
    return NO;
  }
  NSTimeInterval delay = [self pauseProbeDelayForOptions:session.options];
  self.lifecycle = [self.lifecycle lifecycleWithWakeUptime:LBWDeliveryUptime() + delay];
  return YES;
}

- (BOOL)scheduleCaptureLocked {
  if (self.lifecycle.phase != LBWDeliveryLifecyclePhaseRunning || self.batchState.hasFrozenPrefix) {
    return NO;
  }
  return [self scheduleLiveQueueLocked];
}

- (BOOL)scheduleLiveQueueLocked {
  if (self.lifecycle.phase != LBWDeliveryLifecyclePhaseRunning) {
    return NO;
  }
  if ([self.events count] == 0U) {
    self.lifecycle = [self.lifecycle lifecycleClearingWake];
    return NO;
  }
  LBWAutomaticSession *session = self.lifecycle.session;
  if (session == nil) {
    return NO;
  }
  NSTimeInterval delay = [self.events count] >= session.options.threshold ? 0.0 : session.options.interval;
  NSTimeInterval deadline = LBWDeliveryUptime() + delay;
  if (self.lifecycle.wakeUptime > 0.0 && self.lifecycle.wakeUptime <= deadline) {
    return NO;
  }
  self.lifecycle = [self.lifecycle lifecycleWithWakeUptime:deadline];
  return YES;
}

- (NSTimeInterval)retryBackoffForAttempt:(NSUInteger)attempt options:(LBWAutomaticDeliveryOptions *)options {
  double multiplier = pow(2.0, (double)(attempt > 0U ? attempt - 1U : 0U));
  NSTimeInterval candidate = options.retryBaseDelay * multiplier;
  NSTimeInterval ceiling = candidate < options.maxRetryDelay ? candidate : options.maxRetryDelay;
  double fraction = 0.5 + ((double)arc4random_uniform(10001U) / 20000.0);
  return ceiling * fraction;
}

// Schedules a timed retry of the same prefix after a rate-limited response instead of pausing.
- (BOOL)applyRateLimitLocked:(nullable NSNumber *)retryAfter {
  self.consecutiveFailures += 1U;
  self.lastOutcome = LBWDeliveryOutcomeRetryableFailure;
  LBWAutomaticSession *session = self.lifecycle.session;
  if (session == nil || self.lifecycle.isShuttingDownOrClosed || self.lifecycle.isStoragePaused) {
    return NO;
  }
  NSTimeInterval wait = retryAfter != nil ? [retryAfter doubleValue]
                                          : [self retryBackoffForAttempt:self.consecutiveFailures
                                                                 options:session.options];
  NSTimeInterval delay = LBWRateLimitDelay(wait, (double)arc4random_uniform(10001U) / 10000.0);
  self.lifecycle = [LBWDeliveryLifecycle retryingWithSession:session
                                                retryAttempt:0U
                                                  wakeUptime:LBWDeliveryUptime() + delay];
  return YES;
}

- (void)recordManualRateLimit:(nullable NSNumber *)retryAfter {
  [self.stateLock lock];
  self.batchState = [self.batchState batchStateMarkingNotInFlight];
  BOOL shouldSchedule = [self applyRateLimitLocked:retryAfter];
  [self.stateLock unlock];
  if (shouldSchedule) {
    [self updateTimer];
  }
}

- (void)updateTimer {
  [self.stateLock lock];
  dispatch_source_t timer = self.lifecycle.session.schedulerTimer;
  NSTimeInterval wakeUptime = self.lifecycle.wakeUptime;
  [self.stateLock unlock];
  if (timer != nil && wakeUptime > 0.0) {
    NSTimeInterval untilWake = wakeUptime - LBWDeliveryUptime();
    NSTimeInterval remaining = untilWake > 0.0 ? untilWake : 0.0;
    double requestedNanoseconds = remaining * (double)NSEC_PER_SEC;
    double boundedNanoseconds = requestedNanoseconds < (double)INT64_MAX ? requestedNanoseconds : (double)INT64_MAX;
    uint64_t nanoseconds = (uint64_t)boundedNanoseconds;
    dispatch_source_set_timer(timer, dispatch_time(DISPATCH_TIME_NOW, (int64_t)nanoseconds), DISPATCH_TIME_FOREVER,
                              NSEC_PER_MSEC);
  }
}

- (void)rescheduleAfterManualFlush {
  [self.stateLock lock];
  BOOL shouldSchedule = NO;
  switch (self.lifecycle.phase) {
    case LBWDeliveryLifecyclePhaseRetrying:
      shouldSchedule = self.lifecycle.wakeUptime > 0.0;
      break;
    case LBWDeliveryLifecyclePhasePausedDelivery:
      shouldSchedule = [self schedulePauseProbeLocked];
      break;
    case LBWDeliveryLifecyclePhaseRunning:
      shouldSchedule = [self scheduleLiveQueueLocked];
      break;
    case LBWDeliveryLifecyclePhaseManual:
    case LBWDeliveryLifecyclePhasePausedStorage:
    case LBWDeliveryLifecyclePhaseShuttingDown:
    case LBWDeliveryLifecyclePhaseClosed:
      break;
  }
  [self.stateLock unlock];
  if (shouldSchedule) {
    [self updateTimer];
  }
}

- (void)recordManualFailure:(LBWDeliveryOutcome)outcome reason:(LBWDeliveryPauseReason)reason {
  [self.stateLock lock];
  self.batchState = [self.batchState batchStateMarkingNotInFlight];
  self.consecutiveFailures += 1U;
  self.lastOutcome = outcome;
  LBWAutomaticSession *session = self.lifecycle.session;
  if (session != nil && !self.lifecycle.isShuttingDownOrClosed && !self.lifecycle.isStoragePaused) {
    NSTimeInterval delay = [self pauseProbeDelayForOptions:session.options];
    self.lifecycle = [LBWDeliveryLifecycle pausedDeliveryWithSession:session
                                                              reason:reason
                                                          wakeUptime:LBWDeliveryUptime() + delay];
  }
  [self.stateLock unlock];
}

- (void)recordDeliveryAttempts:(NSUInteger)attempts {
  [self.stateLock lock];
  self.deliveryAttempts += attempts;
  [self.stateLock unlock];
}

- (LBWDeliveryPauseReason)pauseReasonForStatus:(NSInteger)statusCode {
  if (statusCode == 401 || statusCode == 403) return LBWDeliveryPauseReasonAuthentication;
  if (statusCode == 429) return LBWDeliveryPauseReasonQuota;
  if (statusCode == 400 || statusCode == 404 || statusCode == 409 || statusCode == 413 || statusCode == 422) {
    return LBWDeliveryPauseReasonValidation;
  }
  return LBWDeliveryPauseReasonNonRetryable;
}

- (NSError *)errorForPauseReason:(LBWDeliveryPauseReason)reason {
  switch (reason) {
    case LBWDeliveryPauseReasonAuthentication:
      return LBWDeliveryError(LBWErrorKindTransport, @"unauthenticated", @"transport rejected the API key", NO);
    case LBWDeliveryPauseReasonQuota:
      return LBWDeliveryError(LBWErrorKindTransport, @"quota_exceeded", @"transport rejected delivery quota", NO);
    case LBWDeliveryPauseReasonValidation:
      return LBWDeliveryError(LBWErrorKindTransport, @"transport_error", @"transport rejected the request", NO);
    case LBWDeliveryPauseReasonRetryExhausted:
      return LBWDeliveryError(LBWErrorKindTransport, @"transport_error", @"exhausted retries", YES);
    case LBWDeliveryPauseReasonStorage:
      return LBWDeliveryError(
          LBWErrorKindStorage, @"storage_corrupt", @"durable delivery data requires explicit recovery", NO);
    case LBWDeliveryPauseReasonNonRetryable:
    case LBWDeliveryPauseReasonNone:
      return LBWDeliveryError(LBWErrorKindTransport, @"transport_error", @"unexpected transport response", NO);
  }
}

- (BOOL)validateOptions:(LBWAutomaticDeliveryOptions *)options error:(NSError **)error {
  if (!isfinite(options.interval) || options.interval <= 0 || options.interval > LBWMaxScheduleDelay ||
      options.threshold == 0U ||
      options.threshold > LBWMaxQueuedEvents || !isfinite(options.retryBaseDelay) ||
      options.retryBaseDelay <= 0 || !isfinite(options.maxRetryDelay) ||
      options.maxRetryDelay < options.retryBaseDelay || options.maxRetryDelay > LBWMaxScheduleDelay) {
    LBWDeliverySetError(error, LBWDeliveryError(
        LBWErrorKindConfig, @"configuration_error", @"automatic delivery options are invalid", NO));
    return NO;
  }
  return YES;
}

- (NSData *)encodeEvents:(NSArray<NSDictionary<NSString *, id> *> *)events error:(NSError **)error {
  NSDictionary<NSString *, id> *payload = @{ @"sdk": self.sdk, @"events": events };
  return [NSJSONSerialization dataWithJSONObject:payload options:NSJSONWritingSortedKeys error:error];
}

@end
