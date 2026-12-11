mod owner_lock;

use super::queue::FrozenPrefix;
use crate::{Event, SdkError};
use core::str;
use core::sync::atomic::{AtomicU64, Ordering};
use owner_lock::{OwnerLock, create_private_dir, remove_lock_dir_contents, sync_directory};
use serde::{Deserialize, Serialize};
use std::fs;
use std::fs::{File, OpenOptions};
use std::io::{ErrorKind, Read as _, Write as _};
use std::path::{Path, PathBuf};
use std::process;

#[cfg(unix)]
use owner_lock::DirIdentity;
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt as _, OpenOptionsExt as _, PermissionsExt as _};

const ACK_FILE_NAME: &str = "ack.json";
const EVENT_FILE_PREFIX: &str = "event-";
const EVENT_FILE_SUFFIX: &str = ".json";
const FNV1A_OFFSET: u64 = 0xcbf2_9ce4_8422_2325_u64;
const FNV1A_PRIME: u64 = 0x0000_0100_0000_01b3_u64;
const MAX_ACK_FILE_BYTES: usize = 512;
const PREFIX_FILE_NAME: &str = "prefix.json";
const RECORD_VERSION: u32 = 1;
const RECLAIM_PREFIX: &str = ".reclaim-";
const SEQUENCE_DIGITS: usize = 20;
const TEMP_FILE_PREFIX: &str = ".tmp-";

static NEXT_TEMP_SEQUENCE: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Debug, PartialEq, Eq)]
/// Configuration for durable disk-backed offline event queueing.
///
/// # Examples
///
/// ```
/// use logbrew::DiskQueueConfig;
///
/// let config = DiskQueueConfig::new("/var/lib/checkout/logbrew-queue")
///     .with_max_events(500)
///     .with_max_bytes(2 * 1024 * 1024);
/// assert_eq!(config.max_events, Some(500));
/// assert_eq!(config.max_bytes, Some(2 * 1024 * 1024));
/// ```
pub struct DiskQueueConfig {
    /// Dedicated owner-only directory that stores durable queued event files.
    pub directory: PathBuf,
    /// Optional cap on queued event files; defaults to `ClientBuilder::max_queue_events`.
    pub max_events: Option<usize>,
    /// Optional cap on compact UTF-8 event bytes on disk; defaults to `ClientBuilder::max_queue_bytes`.
    pub max_bytes: Option<usize>,
}

impl DiskQueueConfig {
    /// Create a disk queue configuration for a dedicated owner-only directory.
    ///
    /// # Examples
    ///
    /// ```
    /// use logbrew::DiskQueueConfig;
    ///
    /// let config = DiskQueueConfig::new("/var/lib/checkout/logbrew-queue");
    /// assert!(config.max_events.is_none());
    /// assert!(config.max_bytes.is_none());
    /// ```
    #[must_use]
    #[inline]
    pub fn new<Directory>(directory: Directory) -> Self
    where
        Directory: Into<PathBuf>,
    {
        Self {
            directory: directory.into(),
            max_events: None,
            max_bytes: None,
        }
    }

    /// Set the maximum compact UTF-8 event bytes retained on disk.
    ///
    /// # Examples
    ///
    /// ```
    /// use logbrew::DiskQueueConfig;
    ///
    /// let config = DiskQueueConfig::new("/var/lib/checkout/logbrew-queue")
    ///     .with_max_bytes(1024 * 1024);
    /// assert_eq!(config.max_bytes, Some(1024 * 1024));
    /// ```
    #[must_use]
    #[inline]
    pub const fn with_max_bytes(mut self, max_bytes: usize) -> Self {
        self.max_bytes = Some(max_bytes);
        self
    }

    /// Set the maximum number of queued event files retained on disk.
    ///
    /// # Examples
    ///
    /// ```
    /// use logbrew::DiskQueueConfig;
    ///
    /// let config = DiskQueueConfig::new("/var/lib/checkout/logbrew-queue")
    ///     .with_max_events(250);
    /// assert_eq!(config.max_events, Some(250));
    /// ```
    #[must_use]
    #[inline]
    pub const fn with_max_events(mut self, max_events: usize) -> Self {
        self.max_events = Some(max_events);
        self
    }
}

#[derive(Clone, Copy, Debug)]
pub(super) struct DiskQueueLimits {
    pub events: usize,
    pub bytes: usize,
    pub event_bytes: usize,
    pub batch_events: usize,
    pub request_body_bytes: usize,
}

#[derive(Debug)]
pub(super) struct RecoveredDiskEvent {
    pub disk_sequence: u64,
    pub bytes: Vec<u8>,
}

#[derive(Debug)]
pub(super) struct RecoveredDiskState {
    pub events: Vec<RecoveredDiskEvent>,
    pub frozen_prefix: Option<FrozenPrefix>,
    pub discarded_events: u64,
}

#[derive(Debug)]
pub(super) struct DiskQueue {
    directory: PathBuf,
    #[cfg(unix)]
    dir_identity: DirIdentity,
    lock: OwnerLock,
    next_disk_sequence: u64,
    acknowledged_sequence: u64,
    limits: DiskQueueLimits,
}

#[derive(Debug, Deserialize, Serialize)]
struct PersistedAck {
    version: u32,
    acknowledged_sequence: u64,
    checksum: u64,
}

#[derive(Debug, Deserialize, Serialize)]
struct PersistedEventRecord {
    version: u32,
    sequence: u64,
    checksum: u64,
    event: String,
}

#[derive(Debug, Deserialize, Serialize)]
struct PersistedPrefix {
    version: u32,
    disk_sequences: Vec<u64>,
    checksum: u64,
    body: String,
}

impl DiskQueue {
    pub(super) fn acknowledge(&mut self, disk_sequences: &[u64]) -> Result<(), SdkError> {
        self.verify_directory()?;
        let Some(&last_sequence) = disk_sequences.last() else {
            return Err(SdkError::new(
                "queue_state_error",
                "accepted delivery prefix has no disk sequence",
            ));
        };
        let ack = PersistedAck {
            version: RECORD_VERSION,
            acknowledged_sequence: last_sequence,
            checksum: ack_checksum(RECORD_VERSION, last_sequence),
        };
        let encoded = serde_json::to_vec(&ack).map_err(|_error| {
            SdkError::new(
                "serialization_error",
                "acknowledgement record could not be serialized",
            )
        })?;
        write_atomic_file(&self.directory, ACK_FILE_NAME, &encoded)?;
        self.acknowledged_sequence = self.acknowledged_sequence.max(last_sequence);

        drop(fs::remove_file(self.directory.join(PREFIX_FILE_NAME)));
        for &sequence in disk_sequences {
            drop(fs::remove_file(
                self.directory.join(event_file_name(sequence)),
            ));
        }
        sync_directory(&self.directory);
        Ok(())
    }

    pub(super) fn append(&mut self, event_bytes: &[u8]) -> Result<u64, SdkError> {
        self.verify_directory()?;
        let event_text = str::from_utf8(event_bytes).map_err(|_error| {
            SdkError::new(
                "serialization_error",
                "queued event bytes are not valid UTF-8",
            )
        })?;
        let sequence = self.next_disk_sequence;
        let next_sequence = sequence.checked_add(1).ok_or_else(|| {
            SdkError::new(
                "persistence_io_error",
                "persistent delivery sequence overflowed",
            )
        })?;
        let record = PersistedEventRecord {
            version: RECORD_VERSION,
            sequence,
            checksum: event_checksum(RECORD_VERSION, sequence, event_bytes),
            event: event_text.to_owned(),
        };
        let encoded = serde_json::to_vec(&record).map_err(|_error| {
            SdkError::new(
                "serialization_error",
                "persistent event record could not be serialized",
            )
        })?;
        write_atomic_file(&self.directory, &event_file_name(sequence), &encoded)?;
        self.next_disk_sequence = next_sequence;
        Ok(sequence)
    }

    pub(super) fn close(&mut self) {
        self.lock.release();
    }

    pub(super) fn open(
        raw_directory: &Path,
        limits: DiskQueueLimits,
        request_prefix: &[u8],
    ) -> Result<(Self, RecoveredDiskState), SdkError> {
        let directory = prepare_directory(raw_directory)?;
        #[cfg(unix)]
        let dir_identity = verify_unix_directory(&directory)?;
        let lock = OwnerLock::acquire(
            &directory,
            #[cfg(unix)]
            &dir_identity,
        )?;
        let (recovered, acknowledged_sequence, next_disk_sequence) =
            recover_directory(&directory, limits, request_prefix)?;
        let queue = Self {
            directory,
            #[cfg(unix)]
            dir_identity,
            lock,
            next_disk_sequence,
            acknowledged_sequence,
            limits,
        };
        Ok((queue, recovered))
    }

    pub(super) fn persist_prefix(&self, prefix: &FrozenPrefix) -> Result<(), SdkError> {
        self.verify_directory()?;
        let body_text = str::from_utf8(prefix.body()).map_err(|_error| {
            SdkError::new(
                "serialization_error",
                "frozen delivery prefix is not valid UTF-8",
            )
        })?;
        let disk_sequences = prefix.disk_sequences().to_vec();
        let record = PersistedPrefix {
            version: RECORD_VERSION,
            checksum: prefix_checksum(RECORD_VERSION, &disk_sequences, prefix.body()),
            disk_sequences,
            body: body_text.to_owned(),
        };
        let encoded = serde_json::to_vec(&record).map_err(|_error| {
            SdkError::new(
                "serialization_error",
                "frozen delivery prefix could not be serialized",
            )
        })?;
        let max_prefix_bytes = max_prefix_file_bytes(self.limits.request_body_bytes);
        if encoded.len() > max_prefix_bytes {
            return Err(SdkError::new(
                "serialization_error",
                "frozen delivery prefix exceeds storage bounds",
            ));
        }
        write_atomic_file(&self.directory, PREFIX_FILE_NAME, &encoded)
    }

    fn verify_directory(&self) -> Result<(), SdkError> {
        self.lock.verify_owned()?;
        #[cfg(unix)]
        {
            let current = verify_unix_directory(&self.directory)?;
            if current != self.dir_identity {
                return Err(SdkError::new(
                    "persistence_permission_error",
                    "persistent delivery directory changed while open",
                ));
            }
        }
        #[cfg(not(unix))]
        {
            let meta = fs::symlink_metadata(&self.directory).map_err(|_error| {
                SdkError::new(
                    "persistence_io_error",
                    "persistent delivery directory is unavailable",
                )
            })?;
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(SdkError::new(
                    "persistence_permission_error",
                    "persistent delivery directory changed while open",
                ));
            }
        }
        Ok(())
    }
}

fn ack_checksum(version: u32, sequence: u64) -> u64 {
    let mut hash = fnv1a_update(FNV1A_OFFSET, b"logbrew-ack-v1:");
    hash = fnv1a_update(hash, &version.to_be_bytes());
    fnv1a_update(hash, &sequence.to_be_bytes())
}

fn event_checksum(version: u32, sequence: u64, event_bytes: &[u8]) -> u64 {
    let mut hash = fnv1a_update(FNV1A_OFFSET, b"logbrew-event-v1:");
    hash = fnv1a_update(hash, &version.to_be_bytes());
    hash = fnv1a_update(hash, &sequence.to_be_bytes());
    fnv1a_update(hash, event_bytes)
}

fn event_file_name(sequence: u64) -> String {
    format!("{EVENT_FILE_PREFIX}{sequence:020}{EVENT_FILE_SUFFIX}")
}

fn fnv1a_update(mut hash: u64, bytes: &[u8]) -> u64 {
    for &byte in bytes {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(FNV1A_PRIME);
    }
    hash
}

const fn max_event_file_bytes(max_event_bytes: usize) -> usize {
    max_event_bytes.saturating_mul(2).saturating_add(4_096)
}

const fn max_prefix_file_bytes(max_request_body_bytes: usize) -> usize {
    max_request_body_bytes
        .saturating_mul(2)
        .saturating_add(0x0001_0000_usize)
}

fn parse_event_file_sequence(name: &str) -> Option<u64> {
    let middle = name
        .strip_prefix(EVENT_FILE_PREFIX)?
        .strip_suffix(EVENT_FILE_SUFFIX)?;
    if middle.len() != SEQUENCE_DIGITS || !middle.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let parsed = middle.parse::<u64>().ok()?;
    (parsed > 0 && event_file_name(parsed) == name).then_some(parsed)
}

fn prefix_checksum(version: u32, disk_sequences: &[u64], body: &[u8]) -> u64 {
    let mut hash = fnv1a_update(FNV1A_OFFSET, b"logbrew-prefix-v1:");
    hash = fnv1a_update(hash, &version.to_be_bytes());
    for &sequence in disk_sequences {
        hash = fnv1a_update(hash, &sequence.to_be_bytes());
    }
    hash = fnv1a_update(hash, b":");
    fnv1a_update(hash, body)
}

fn prepare_directory(raw_directory: &Path) -> Result<PathBuf, SdkError> {
    if raw_directory.as_os_str().is_empty() {
        return Err(SdkError::new(
            "config_error",
            "disk queue directory must be non-empty",
        ));
    }
    let leaf = raw_directory.file_name().ok_or_else(|| {
        SdkError::new(
            "config_error",
            "disk queue directory must name a dedicated folder",
        )
    })?;
    let parent = raw_directory
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let canonical_parent = fs::canonicalize(parent).map_err(|_error| {
        SdkError::new("config_error", "disk queue parent directory must exist")
    })?;
    let normalized = canonical_parent.join(leaf);

    match fs::symlink_metadata(&normalized) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(SdkError::new(
                    "persistence_permission_error",
                    "disk queue path must be a non-symlink directory",
                ));
            }
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {
            create_private_dir(&normalized).map_err(|_create_err| {
                SdkError::new(
                    "persistence_io_error",
                    "disk queue directory could not be created",
                )
            })?;
            #[cfg(unix)]
            fs::set_permissions(&normalized, fs::Permissions::from_mode(0o700_u32)).map_err(
                |_perm_err| {
                    SdkError::new(
                        "persistence_io_error",
                        "disk queue directory permissions could not be set",
                    )
                },
            )?;
            sync_directory(&canonical_parent);
        }
        Err(error) => {
            drop(error);
            return Err(SdkError::new(
                "persistence_io_error",
                "disk queue directory could not be inspected",
            ));
        }
    }
    Ok(normalized)
}

fn read_ack_file(directory: &Path) -> u64 {
    let ack_path = directory.join(ACK_FILE_NAME);
    let Some(bytes) = read_private_file_bounded(&ack_path, MAX_ACK_FILE_BYTES) else {
        remove_regular_if_present(&ack_path);
        return 0_u64;
    };
    let Ok(ack) = serde_json::from_slice::<PersistedAck>(&bytes) else {
        remove_regular_if_present(&ack_path);
        return 0_u64;
    };
    if ack.version != RECORD_VERSION
        || ack.checksum != ack_checksum(ack.version, ack.acknowledged_sequence)
    {
        remove_regular_if_present(&ack_path);
        return 0_u64;
    }
    ack.acknowledged_sequence
}

fn read_event_file(path: &Path, expected_sequence: u64, max_event_bytes: usize) -> Option<Vec<u8>> {
    let bytes = read_private_file_bounded(path, max_event_file_bytes(max_event_bytes))?;
    let record: PersistedEventRecord = serde_json::from_slice(&bytes).ok()?;
    if record.version != RECORD_VERSION || record.sequence != expected_sequence {
        return None;
    }
    let event_bytes = record.event.into_bytes();
    if event_bytes.is_empty() || event_bytes.len() > max_event_bytes {
        return None;
    }
    if record.checksum != event_checksum(record.version, record.sequence, &event_bytes) {
        return None;
    }
    let parsed: Event = serde_json::from_slice(&event_bytes).ok()?;
    if parsed.event_type.trim().is_empty()
        || parsed.id.trim().is_empty()
        || parsed.timestamp.trim().is_empty()
    {
        return None;
    }
    Some(event_bytes)
}

fn read_private_file_bounded(path: &Path, max_bytes: usize) -> Option<Vec<u8>> {
    let meta = fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return None;
    }
    #[cfg(unix)]
    if meta.permissions().mode() & 0o077_u32 != 0_u32 {
        return None;
    }
    let max_u64 = u64::try_from(max_bytes).unwrap_or(u64::MAX);
    if meta.len() > max_u64 {
        return None;
    }
    let file = File::open(path).ok()?;
    let mut buffer = Vec::new();
    let _read = file
        .take(max_u64.saturating_add(1))
        .read_to_end(&mut buffer)
        .ok()?;
    (buffer.len() <= max_bytes).then_some(buffer)
}

fn recover_directory(
    directory: &Path,
    limits: DiskQueueLimits,
    request_prefix: &[u8],
) -> Result<(RecoveredDiskState, u64, u64), SdkError> {
    let entries = fs::read_dir(directory).map_err(|_error| {
        SdkError::new(
            "persistence_io_error",
            "disk queue directory could not be read",
        )
    })?;
    let mut names = Vec::new();
    for entry in entries {
        let Ok(valid_entry) = entry else {
            continue;
        };
        if let Some(name) = valid_entry.file_name().to_str() {
            names.push(name.to_owned());
        }
    }
    remove_stale_artifacts(directory, &names);
    let acknowledged_sequence = read_ack_file(directory);

    let mut event_files: Vec<(u64, String)> = names
        .into_iter()
        .filter_map(|name| parse_event_file_sequence(&name).map(|seq| (seq, name)))
        .collect();
    event_files.sort_unstable_by_key(|entry| entry.0);

    let mut recovered_events = Vec::new();
    let mut recovered_bytes = 0_usize;
    let mut discarded_events = 0_u64;
    let mut highest_seen = acknowledged_sequence;
    let mut modified_disk = false;

    for (sequence, name) in event_files {
        highest_seen = highest_seen.max(sequence);
        let file_path = directory.join(&name);
        if sequence <= acknowledged_sequence {
            remove_regular_if_present(&file_path);
            modified_disk = true;
            continue;
        }
        let Some(event_bytes) = read_event_file(&file_path, sequence, limits.event_bytes) else {
            remove_regular_if_present(&file_path);
            discarded_events = discarded_events.saturating_add(1);
            modified_disk = true;
            continue;
        };
        let next_bytes = recovered_bytes.checked_add(event_bytes.len());
        if recovered_events.len() >= limits.events
            || next_bytes.is_none_or(|total| total > limits.bytes)
        {
            remove_regular_if_present(&file_path);
            discarded_events = discarded_events.saturating_add(1);
            modified_disk = true;
            continue;
        }
        recovered_bytes = next_bytes.unwrap_or(recovered_bytes);
        recovered_events.push(RecoveredDiskEvent {
            disk_sequence: sequence,
            bytes: event_bytes,
        });
    }

    let frozen_prefix = recover_prefix_file(directory, &recovered_events, limits, request_prefix);
    if modified_disk {
        sync_directory(directory);
    }
    let next_disk_sequence = highest_seen.checked_add(1).ok_or_else(|| {
        SdkError::new(
            "persistence_io_error",
            "persistent delivery sequence overflowed",
        )
    })?;
    Ok((
        RecoveredDiskState {
            events: recovered_events,
            frozen_prefix,
            discarded_events,
        },
        acknowledged_sequence,
        next_disk_sequence,
    ))
}

fn recover_prefix_file(
    directory: &Path,
    events: &[RecoveredDiskEvent],
    limits: DiskQueueLimits,
    request_prefix: &[u8],
) -> Option<FrozenPrefix> {
    let prefix_path = directory.join(PREFIX_FILE_NAME);
    if !prefix_path.exists() {
        return None;
    }
    let max_bytes = max_prefix_file_bytes(limits.request_body_bytes);
    let Some(raw_bytes) = read_private_file_bounded(&prefix_path, max_bytes) else {
        remove_regular_if_present(&prefix_path);
        return None;
    };
    let Ok(record) = serde_json::from_slice::<PersistedPrefix>(&raw_bytes) else {
        remove_regular_if_present(&prefix_path);
        return None;
    };
    let body_bytes = record.body.into_bytes();
    let matches_leading = !record.disk_sequences.is_empty()
        && record.disk_sequences.len() <= limits.batch_events
        && record.disk_sequences.len() <= events.len()
        && events
            .iter()
            .zip(&record.disk_sequences)
            .all(|(event, &seq)| event.disk_sequence == seq);
    let valid = record.version == RECORD_VERSION
        && matches_leading
        && body_bytes.len() <= limits.request_body_bytes
        && body_bytes.starts_with(request_prefix)
        && record.checksum == prefix_checksum(record.version, &record.disk_sequences, &body_bytes);
    if !valid {
        remove_regular_if_present(&prefix_path);
        return None;
    }
    let count = record.disk_sequences.len();
    let last_mem_sequence = u64::try_from(count).ok()?;
    Some(FrozenPrefix::from_recovered(
        1_u64,
        last_mem_sequence,
        count,
        body_bytes,
        record.disk_sequences,
    ))
}

fn remove_regular_if_present(path: &Path) {
    if let Ok(meta) = fs::symlink_metadata(path)
        && !meta.file_type().is_symlink()
        && meta.is_file()
    {
        drop(fs::remove_file(path));
    }
}

fn remove_stale_artifacts(directory: &Path, names: &[String]) {
    let mut removed_any = false;
    for name in names {
        if name.starts_with(TEMP_FILE_PREFIX) {
            let entry_path = directory.join(name);
            if let Ok(meta) = fs::symlink_metadata(&entry_path)
                && !meta.file_type().is_symlink()
                && meta.is_file()
            {
                drop(fs::remove_file(&entry_path));
                removed_any = true;
            }
        } else if name.starts_with(RECLAIM_PREFIX) {
            let entry_path = directory.join(name);
            if let Ok(meta) = fs::symlink_metadata(&entry_path)
                && !meta.file_type().is_symlink()
                && meta.is_dir()
            {
                remove_lock_dir_contents(&entry_path);
                drop(fs::remove_dir(&entry_path));
                removed_any = true;
            }
        } else {
            // Other entries belong to recovery or active lock ownership.
        }
    }
    if removed_any {
        sync_directory(directory);
    }
}

#[cfg(unix)]
fn verify_unix_directory(directory: &Path) -> Result<DirIdentity, SdkError> {
    let meta = fs::symlink_metadata(directory).map_err(|_error| {
        SdkError::new(
            "persistence_io_error",
            "disk queue directory could not be inspected",
        )
    })?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(SdkError::new(
            "persistence_permission_error",
            "disk queue path must be a non-symlink directory",
        ));
    }
    if meta.permissions().mode() & 0o077_u32 != 0_u32 {
        return Err(SdkError::new(
            "persistence_permission_error",
            "disk queue directory must use owner-only permissions",
        ));
    }
    Ok(DirIdentity {
        dev: meta.dev(),
        ino: meta.ino(),
        uid: meta.uid(),
    })
}

fn write_atomic_file(directory: &Path, file_name: &str, bytes: &[u8]) -> Result<(), SdkError> {
    let temp_id = NEXT_TEMP_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let temp_path = directory.join(format!("{TEMP_FILE_PREFIX}{}-{temp_id}", process::id()));
    let mut options = OpenOptions::new();
    let _write = options.write(true).create_new(true);
    #[cfg(unix)]
    let _mode = options.mode(0o600_u32);
    let mut file = options.open(&temp_path).map_err(|_error| {
        SdkError::new(
            "persistence_io_error",
            "persistent delivery file could not be created",
        )
    })?;
    if let Err(error) = file.write_all(bytes).and_then(|()| file.sync_all()) {
        drop(error);
        drop(file);
        drop(fs::remove_file(&temp_path));
        return Err(SdkError::new(
            "persistence_io_error",
            "persistent delivery file could not be synced",
        ));
    }
    drop(file);
    let target_path = directory.join(file_name);
    if let Err(error) = fs::rename(&temp_path, &target_path) {
        drop(error);
        drop(fs::remove_file(&temp_path));
        return Err(SdkError::new(
            "persistence_io_error",
            "persistent delivery file could not be committed",
        ));
    }
    sync_directory(directory);
    Ok(())
}
