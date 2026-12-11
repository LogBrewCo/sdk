#[cfg(test)]
mod tests;

#[cfg(feature = "persistence")]
use super::disk_queue::RecoveredDiskEvent;
use crate::{Event, SdkError};
use alloc::collections::VecDeque;
use alloc::sync::Arc;
use serde::Serialize;
use std::io;
use std::io::Write;

pub(super) const REQUEST_SUFFIX: &[u8] = b"]}";

#[derive(Debug)]
struct QueuedEvent {
    sequence: u64,
    #[cfg(feature = "persistence")]
    disk_sequence: u64,
    bytes: Vec<u8>,
}

#[derive(Debug)]
pub(super) struct DeliveryQueue {
    events: VecDeque<QueuedEvent>,
    event_bytes: usize,
    next_sequence: u64,
    max_events: usize,
    max_event_bytes: usize,
}

impl DeliveryQueue {
    pub(super) fn acknowledge(&mut self, prefix: &FrozenPrefix) -> Result<(), SdkError> {
        let acknowledged_bytes = self.validate_acknowledge(prefix)?;
        let remaining_bytes = self
            .event_bytes
            .checked_sub(acknowledged_bytes)
            .ok_or_else(|| {
                SdkError::new("queue_state_error", "delivery queue byte count changed")
            })?;

        for _ in 0..prefix.event_count {
            drop(self.events.pop_front().ok_or_else(|| {
                SdkError::new("queue_state_error", "accepted delivery prefix disappeared")
            })?);
        }
        self.event_bytes = remaining_bytes;
        Ok(())
    }

    pub(super) fn check_admission(&self, bytes_len: usize) -> Result<(), QueueAdmissionError> {
        let next_bytes = self
            .event_bytes
            .checked_add(bytes_len)
            .ok_or(QueueAdmissionError::Full)?;
        if self.events.len() >= self.max_events || next_bytes > self.max_event_bytes {
            return Err(QueueAdmissionError::Full);
        }
        if self.next_sequence.checked_add(1).is_none() {
            return Err(QueueAdmissionError::Unavailable);
        }
        Ok(())
    }

    pub(super) const fn event_bytes(&self) -> usize {
        self.event_bytes
    }

    pub(super) fn events(&self) -> Result<Vec<Event>, SdkError> {
        let mut events = Vec::new();
        events
            .try_reserve_exact(self.events.len())
            .map_err(|_error| {
                SdkError::new(
                    "serialization_error",
                    "queued events could not be previewed",
                )
            })?;
        for event in &self.events {
            events.push(serde_json::from_slice(&event.bytes).map_err(|_error| {
                SdkError::new("serialization_error", "queued event bytes are invalid")
            })?);
        }
        Ok(events)
    }

    pub(super) fn freeze(
        &self,
        snapshot_end: u64,
        request_prefix: &[u8],
        max_batch_events: usize,
        max_request_body_bytes: usize,
    ) -> Result<Option<Arc<FrozenPrefix>>, SdkError> {
        let Some(first) = self.events.front() else {
            return Ok(None);
        };
        if first.sequence > snapshot_end {
            return Ok(None);
        }

        let mut body = Vec::new();
        body.try_reserve_exact(request_prefix.len())
            .map_err(|_error| {
                SdkError::new("serialization_error", "request body could not be allocated")
            })?;
        body.extend_from_slice(request_prefix);
        let mut event_count = 0_usize;
        let mut last_sequence = first.sequence;
        #[cfg(feature = "persistence")]
        let mut disk_sequences = Vec::new();
        for event in self
            .events
            .iter()
            .take_while(|event| event.sequence <= snapshot_end)
            .take(max_batch_events)
        {
            let separator_bytes = usize::from(event_count > 0);
            let candidate_bytes = body
                .len()
                .checked_add(separator_bytes)
                .and_then(|size| size.checked_add(event.bytes.len()))
                .and_then(|size| size.checked_add(REQUEST_SUFFIX.len()))
                .ok_or_else(|| {
                    SdkError::new("serialization_error", "request body size overflowed")
                })?;
            if candidate_bytes > max_request_body_bytes {
                if event_count == 0 {
                    return Err(SdkError::new(
                        "serialization_error",
                        "queued event no longer fits the request body limit",
                    ));
                }
                break;
            }
            body.try_reserve_exact(separator_bytes.saturating_add(event.bytes.len()))
                .map_err(|_error| {
                    SdkError::new("serialization_error", "request body could not be allocated")
                })?;
            if event_count > 0 {
                body.push(b',');
            }
            body.extend_from_slice(&event.bytes);
            #[cfg(feature = "persistence")]
            disk_sequences.push(event.disk_sequence);
            event_count = event_count.saturating_add(1);
            last_sequence = event.sequence;
        }
        body.try_reserve_exact(REQUEST_SUFFIX.len())
            .map_err(|_error| {
                SdkError::new("serialization_error", "request body could not be allocated")
            })?;
        body.extend_from_slice(REQUEST_SUFFIX);
        Ok(Some(Arc::new(FrozenPrefix {
            first_sequence: first.sequence,
            last_sequence,
            event_count,
            body,
            #[cfg(feature = "persistence")]
            disk_sequences,
        })))
    }

    #[cfg(feature = "persistence")]
    pub(super) fn from_recovered(
        max_events: usize,
        max_event_bytes: usize,
        recovered: Vec<RecoveredDiskEvent>,
    ) -> Self {
        let mut queue = Self::new(max_events, max_event_bytes);
        for item in recovered {
            queue.event_bytes = queue.event_bytes.saturating_add(item.bytes.len());
            queue.events.push_back(QueuedEvent {
                sequence: queue.next_sequence,
                disk_sequence: item.disk_sequence,
                bytes: item.bytes,
            });
            queue.next_sequence = queue.next_sequence.saturating_add(1);
        }
        queue
    }

    pub(super) fn last_sequence(&self) -> Option<u64> {
        self.events.back().map(|event| event.sequence)
    }

    pub(super) fn len(&self) -> usize {
        self.events.len()
    }

    pub(super) const fn new(max_events: usize, max_event_bytes: usize) -> Self {
        Self {
            events: VecDeque::new(),
            event_bytes: 0,
            next_sequence: 1,
            max_events,
            max_event_bytes,
        }
    }

    pub(super) fn push(&mut self, bytes: Vec<u8>) -> Result<(), QueueAdmissionError> {
        self.push_entry(
            bytes,
            #[cfg(feature = "persistence")]
            0_u64,
        )
    }

    fn push_entry(
        &mut self,
        bytes: Vec<u8>,
        #[cfg(feature = "persistence")] disk_sequence: u64,
    ) -> Result<(), QueueAdmissionError> {
        let next_bytes = self
            .event_bytes
            .checked_add(bytes.len())
            .ok_or(QueueAdmissionError::Full)?;
        if self.events.len() >= self.max_events || next_bytes > self.max_event_bytes {
            return Err(QueueAdmissionError::Full);
        }
        let next_sequence = self
            .next_sequence
            .checked_add(1)
            .ok_or(QueueAdmissionError::Unavailable)?;
        self.events
            .try_reserve_exact(1)
            .map_err(|_error| QueueAdmissionError::Unavailable)?;
        self.events.push_back(QueuedEvent {
            sequence: self.next_sequence,
            #[cfg(feature = "persistence")]
            disk_sequence,
            bytes,
        });
        self.next_sequence = next_sequence;
        self.event_bytes = next_bytes;
        Ok(())
    }

    #[cfg(feature = "persistence")]
    pub(super) fn push_with_disk_sequence(
        &mut self,
        disk_sequence: u64,
        bytes: Vec<u8>,
    ) -> Result<(), QueueAdmissionError> {
        self.push_entry(bytes, disk_sequence)
    }

    pub(super) fn validate_acknowledge(&self, prefix: &FrozenPrefix) -> Result<usize, SdkError> {
        if prefix.event_count == 0 || self.events.len() < prefix.event_count {
            return Err(SdkError::new(
                "queue_state_error",
                "accepted delivery prefix is not retained",
            ));
        }
        let mut expected = prefix.first_sequence;
        for event in self.events.iter().take(prefix.event_count) {
            if event.sequence != expected {
                return Err(SdkError::new(
                    "queue_state_error",
                    "accepted delivery prefix order changed",
                ));
            }
            expected = expected.checked_add(1).ok_or_else(|| {
                SdkError::new("queue_state_error", "accepted delivery sequence overflowed")
            })?;
        }
        let acknowledged_bytes = self
            .events
            .iter()
            .take(prefix.event_count)
            .try_fold(0_usize, |total, event| total.checked_add(event.bytes.len()))
            .ok_or_else(|| {
                SdkError::new(
                    "queue_state_error",
                    "accepted delivery byte count overflowed",
                )
            })?;
        let last_sequence = self
            .events
            .get(prefix.event_count.saturating_sub(1))
            .map(|event| event.sequence)
            .ok_or_else(|| {
                SdkError::new("queue_state_error", "accepted delivery prefix disappeared")
            })?;
        if last_sequence != prefix.last_sequence {
            return Err(SdkError::new(
                "queue_state_error",
                "accepted delivery prefix boundary changed",
            ));
        }
        Ok(acknowledged_bytes)
    }
}

#[derive(Debug)]
pub(super) struct FrozenPrefix {
    first_sequence: u64,
    last_sequence: u64,
    event_count: usize,
    body: Vec<u8>,
    #[cfg(feature = "persistence")]
    disk_sequences: Vec<u64>,
}

impl FrozenPrefix {
    pub(super) fn body(&self) -> &[u8] {
        &self.body
    }

    #[cfg(feature = "persistence")]
    pub(super) fn disk_sequences(&self) -> &[u64] {
        &self.disk_sequences
    }

    pub(super) const fn event_count(&self) -> usize {
        self.event_count
    }

    #[cfg(feature = "persistence")]
    pub(super) const fn from_recovered(
        first_sequence: u64,
        last_sequence: u64,
        event_count: usize,
        body: Vec<u8>,
        disk_sequences: Vec<u64>,
    ) -> Self {
        Self {
            first_sequence,
            last_sequence,
            event_count,
            body,
            disk_sequences,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub(super) enum QueueAdmissionError {
    Full,
    Unavailable,
}

struct BoundedJsonWriter {
    bytes: Vec<u8>,
    limit: usize,
    exceeded: bool,
}

impl BoundedJsonWriter {
    const fn new(limit: usize) -> Self {
        Self {
            bytes: Vec::new(),
            limit,
            exceeded: false,
        }
    }
}

impl Write for BoundedJsonWriter {
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }

    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let Some(next_len) = self.bytes.len().checked_add(buf.len()) else {
            self.exceeded = true;
            return Err(io::Error::new(io::ErrorKind::WriteZero, "bounded write"));
        };
        if next_len > self.limit {
            self.exceeded = true;
            return Err(io::Error::new(io::ErrorKind::WriteZero, "bounded write"));
        }
        self.bytes
            .try_reserve_exact(buf.len())
            .map_err(|_error| io::Error::other("bounded allocation"))?;
        self.bytes.extend_from_slice(buf);
        Ok(buf.len())
    }
}

pub(super) fn serialize_bounded<T>(value: &T, limit: usize) -> Result<Vec<u8>, SdkError>
where
    T: Serialize,
{
    let mut writer = BoundedJsonWriter::new(limit);
    match serde_json::to_writer(&mut writer, value) {
        Ok(()) => Ok(writer.bytes),
        Err(_) if writer.exceeded => Err(SdkError::new(
            "event_too_large",
            "event exceeds configured delivery limits",
        )),
        Err(_) => Err(SdkError::new(
            "serialization_error",
            "event could not be serialized",
        )),
    }
}
