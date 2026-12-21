#import "LBWDeliveryEngine.h"
#import "LBWDurableDeliveryStore.h"

NS_ASSUME_NONNULL_BEGIN

@interface LBWAutomaticSession : NSObject

@property(nonatomic, strong, readonly) id<LBWTransport> transport;
@property(nonatomic, strong, readonly) LBWAutomaticDeliveryOptions *options;
@property(nonatomic, readonly) dispatch_queue_t schedulerQueue;
@property(nonatomic, readonly) dispatch_source_t schedulerTimer;
@property(nonatomic, readonly) NSUInteger generation;

- (instancetype)initWithTransport:(id<LBWTransport>)transport
                          options:(LBWAutomaticDeliveryOptions *)options
                   schedulerQueue:(dispatch_queue_t)schedulerQueue
                   schedulerTimer:(dispatch_source_t)schedulerTimer
                       generation:(NSUInteger)generation NS_DESIGNATED_INITIALIZER;
- (instancetype)init NS_UNAVAILABLE;

@end

typedef NS_ENUM(NSInteger, LBWDeliveryLifecyclePhase) {
  LBWDeliveryLifecyclePhaseManual = 0,
  LBWDeliveryLifecyclePhaseRunning = 1,
  LBWDeliveryLifecyclePhaseRetrying = 2,
  LBWDeliveryLifecyclePhasePausedDelivery = 3,
  LBWDeliveryLifecyclePhasePausedStorage = 4,
  LBWDeliveryLifecyclePhaseShuttingDown = 5,
  LBWDeliveryLifecyclePhaseClosed = 6
};

@interface LBWDeliveryLifecycle : NSObject

@property(nonatomic, readonly) LBWDeliveryLifecyclePhase phase;
@property(nonatomic, readonly) LBWDeliveryState publicState;
@property(nonatomic, readonly) LBWDeliveryPauseReason pauseReason;
@property(nonatomic, strong, readonly, nullable) LBWAutomaticSession *session;
@property(nonatomic, readonly) NSTimeInterval wakeUptime;
@property(nonatomic, readonly) NSUInteger retryAttempt;

+ (instancetype)manual;
+ (instancetype)runningWithSession:(LBWAutomaticSession *)session wakeUptime:(NSTimeInterval)wakeUptime;
+ (instancetype)retryingWithSession:(LBWAutomaticSession *)session
                       retryAttempt:(NSUInteger)retryAttempt
                         wakeUptime:(NSTimeInterval)wakeUptime;
+ (instancetype)pausedDeliveryWithSession:(LBWAutomaticSession *)session
                                   reason:(LBWDeliveryPauseReason)reason
                               wakeUptime:(NSTimeInterval)wakeUptime;
+ (instancetype)pausedStorageWithSession:(nullable LBWAutomaticSession *)session;
+ (instancetype)shuttingDown;
+ (instancetype)closed;

- (BOOL)isShuttingDownOrClosed;
- (BOOL)isStoragePaused;
- (BOOL)sendsAutomatically;
- (NSTimeInterval)nextRetryDelayAtUptime:(NSTimeInterval)uptime;
- (instancetype)lifecycleClearingWake;
- (instancetype)lifecycleWithWakeUptime:(NSTimeInterval)wakeUptime;
- (instancetype)lifecycleStoppingAutomaticDelivery;
- (instancetype)init NS_UNAVAILABLE;

@end

@interface LBWFrozenPrefix : NSObject

@property(nonatomic, copy, readonly) NSString *body;
@property(nonatomic, readonly) NSUInteger eventCount;
@property(nonatomic, readonly) NSUInteger encodedBytes;
@property(nonatomic, copy, readonly) NSArray<NSString *> *recordNames;

- (instancetype)initWithBody:(NSString *)body
                  eventCount:(NSUInteger)eventCount
                encodedBytes:(NSUInteger)encodedBytes
                 recordNames:(NSArray<NSString *> *)recordNames NS_DESIGNATED_INITIALIZER;
- (instancetype)init NS_UNAVAILABLE;

@end

typedef NS_ENUM(NSInteger, LBWDeliveryBatchPhase) {
  LBWDeliveryBatchPhaseIdle = 0,
  LBWDeliveryBatchPhaseFrozenPending = 1,
  LBWDeliveryBatchPhaseInFlight = 2
};

@interface LBWDeliveryBatchState : NSObject

@property(nonatomic, readonly) LBWDeliveryBatchPhase phase;
@property(nonatomic, strong, readonly, nullable) LBWFrozenPrefix *prefix;

+ (instancetype)idle;
+ (instancetype)frozenPendingWithPrefix:(LBWFrozenPrefix *)prefix;
+ (instancetype)inFlightWithPrefix:(LBWFrozenPrefix *)prefix;

- (BOOL)isInFlight;
- (BOOL)hasFrozenPrefix;
- (instancetype)batchStateMarkingInFlight;
- (instancetype)batchStateMarkingNotInFlight;
- (instancetype)init NS_UNAVAILABLE;

@end

typedef NS_ENUM(NSInteger, LBWDurableStoragePhase) {
  LBWDurableStoragePhaseDisabled = 0,
  LBWDurableStoragePhaseEnabled = 1,
  LBWDurableStoragePhaseFailed = 2
};

@interface LBWDurableStorageState : NSObject

@property(nonatomic, readonly) LBWDurableStoragePhase phase;
@property(nonatomic, strong, readonly, nullable) LBWDurableDeliveryStore *store;
@property(nonatomic, copy, readonly, nullable) NSURL *parentURL;

+ (instancetype)disabled;
+ (instancetype)enabledWithStore:(LBWDurableDeliveryStore *)store parentURL:(NSURL *)parentURL;
+ (instancetype)failedWithParentURL:(NSURL *)parentURL;
- (instancetype)init NS_UNAVAILABLE;

@end

@interface LBWDeliveryEngine ()

@property(nonatomic, copy) NSString *apiKey;
@property(nonatomic, copy) NSDictionary<NSString *, NSString *> *sdk;
@property(nonatomic) NSUInteger maxRetries;
@property(nonatomic) NSLock *stateLock;
@property(nonatomic) NSLock *flushLock;
@property(nonatomic) NSLock *storageLock;
@property(nonatomic) NSMutableArray<NSDictionary<NSString *, id> *> *events;
@property(nonatomic) NSMutableArray<NSNumber *> *eventBytes;
@property(nonatomic) NSMutableArray<id> *eventRecordNames;
@property(nonatomic) NSUInteger queuedBytes;
@property(nonatomic, strong) LBWDeliveryLifecycle *lifecycle;
@property(nonatomic, strong) LBWDeliveryBatchState *batchState;
@property(nonatomic, strong) LBWDurableStorageState *durableStorage;
@property(nonatomic) LBWDeliveryOutcome lastOutcome;
@property(nonatomic) NSUInteger acceptedEvents;
@property(nonatomic) NSUInteger droppedEvents;
@property(nonatomic) NSUInteger deliveryAttempts;
@property(nonatomic) NSUInteger consecutiveFailures;
@property(nonatomic) NSUInteger generation;

- (nullable NSData *)encodeEvents:(NSArray<NSDictionary<NSString *, id> *> *)events
                            error:(NSError *_Nullable *_Nullable)error;

@end

@interface LBWDeliveryEngine (DurablePrivate)

- (void)recordStorageFailure;
- (NSError *)storageErrorForStoreError:(nullable NSError *)storeError;

@end

NS_ASSUME_NONNULL_END
