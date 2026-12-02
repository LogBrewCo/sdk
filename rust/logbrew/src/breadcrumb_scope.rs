//! Request-scoped breadcrumb history shared by the Tower request layer and the `tracing` layer.
//!
//! The Tower layer owns one history per request and activates it only while the request future
//! polls, so concurrent requests on the same worker thread never share breadcrumbs.

use crate::IssueBreadcrumbBuffer;
#[cfg(feature = "tracing")]
use crate::{IssueBreadcrumb, IssueEvent};
use alloc::sync::Arc;
use core::cell::RefCell;
use std::sync::Mutex;

pub(crate) type RequestBreadcrumbs = Arc<Mutex<IssueBreadcrumbBuffer>>;

thread_local! {
    static ACTIVE_HISTORIES: RefCell<Vec<RequestBreadcrumbs>> = const { RefCell::new(Vec::new()) };
}

/// Same-thread guard that removes its history from the active stack when it drops.
#[cfg(feature = "tower")]
pub(crate) struct ActiveBreadcrumbs(RequestBreadcrumbs);

#[cfg(feature = "tower")]
impl Drop for ActiveBreadcrumbs {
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
pub(crate) fn activate(history: &RequestBreadcrumbs) -> ActiveBreadcrumbs {
    ACTIVE_HISTORIES.with(|histories| histories.borrow_mut().push(Arc::clone(history)));
    ActiveBreadcrumbs(Arc::clone(history))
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
    let snapshot = issue.map(|event| history.apply_to(event));
    if let Some(entry) = breadcrumb() {
        history.push(entry);
    }
    snapshot
}
