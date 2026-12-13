//! Request-scoped breadcrumb history and scoped context shared by the Tower request layer, the
//! `tracing` layer, and scoped context activation.
//!
//! The Tower layer owns one history per request and activates it only while the request future
//! polls, so concurrent requests on the same worker thread never share breadcrumbs or context.

#[cfg(feature = "tower")]
use crate::TelemetryContext;
#[cfg(feature = "tower")]
use crate::telemetry_context::merge_captured_contexts;
use crate::{IssueBreadcrumb, IssueBreadcrumbBuffer, IssueEvent};
use alloc::sync::Arc;
use core::cell::RefCell;
use std::sync::Mutex;

pub(crate) type RequestHistory = Arc<Mutex<RequestRecord>>;

/// One request's breadcrumbs and the scoped context that code inside the request activated.
#[derive(Debug, Default)]
pub(crate) struct RequestRecord {
    breadcrumbs: IssueBreadcrumbBuffer,
    #[cfg(feature = "tower")]
    context: Option<TelemetryContext>,
}

#[cfg(feature = "tower")]
impl RequestRecord {
    /// The merge of every scoped context activated while the request polled, later activations
    /// winning by field.
    pub(crate) const fn context(&self) -> Option<&TelemetryContext> {
        self.context.as_ref()
    }

    /// Record `breadcrumb` as the newest entry, then attach the history to `issue`.
    pub(crate) fn record_and_apply(
        &mut self,
        breadcrumb: IssueBreadcrumb,
        issue: IssueEvent,
    ) -> IssueEvent {
        self.breadcrumbs.push(breadcrumb);
        self.breadcrumbs.apply_to(issue)
    }
}

thread_local! {
    static ACTIVE_HISTORIES: RefCell<Vec<RequestHistory>> = const { RefCell::new(Vec::new()) };
}

/// Same-thread guard that removes its history from the active stack when it drops.
#[cfg(feature = "tower")]
pub(crate) struct ActiveHistory(RequestHistory);

#[cfg(feature = "tower")]
impl Drop for ActiveHistory {
    fn drop(&mut self) {
        ACTIVE_HISTORIES.with(|histories| {
            let mut active = histories.borrow_mut();
            if let Some(index) = active
                .iter()
                .rposition(|history| Arc::ptr_eq(history, &self.0))
            {
                drop(active.remove(index));
            }
        });
    }
}

#[cfg(feature = "tower")]
pub(crate) fn activate(history: &RequestHistory) -> ActiveHistory {
    ACTIVE_HISTORIES.with(|histories| histories.borrow_mut().push(Arc::clone(history)));
    ActiveHistory(Arc::clone(history))
}

/// Merge the current scoped context into the active request's record. Scoped context activation
/// calls this, so a request issue built after the request finished still carries context that code
/// inside the request set, such as the user. Outside a request scope this does nothing.
#[cfg(feature = "tower")]
pub(crate) fn record_context(current: impl FnOnce() -> Option<TelemetryContext>) {
    let Some(active) = ACTIVE_HISTORIES.with(|histories| histories.borrow().last().cloned()) else {
        return;
    };
    let Ok(mut record) = active.lock() else {
        return;
    };
    if let Ok(merged) = merge_captured_contexts([record.context.clone(), current()]) {
        record.context = merged;
    }
}

/// Attach the active request's earlier breadcrumbs to `issue`, then record the built breadcrumb
/// after it. Outside a request scope this returns `issue` unchanged and builds nothing.
#[cfg(feature = "tracing")]
pub(crate) fn snapshot_and_record(
    issue: Option<IssueEvent>,
    breadcrumb: impl FnOnce() -> Option<IssueBreadcrumb>,
) -> Option<IssueEvent> {
    let Some(active) = ACTIVE_HISTORIES.with(|histories| histories.borrow().last().cloned()) else {
        return issue;
    };
    let Ok(mut history) = active.lock() else {
        return issue;
    };
    let snapshot = issue.map(|event| history.breadcrumbs.apply_to(event));
    if let Some(entry) = breadcrumb() {
        history.breadcrumbs.push(entry);
    }
    snapshot
}
