use crate::SdkError;
use alloc::collections::BTreeSet;
use core::sync::atomic::{AtomicU64, Ordering};
use core::time::Duration;
use serde::{Deserialize, Serialize};
use std::fs;
use std::fs::{DirBuilder, File, Metadata, OpenOptions};
use std::io;
use std::io::{ErrorKind, Read as _, Write as _};
use std::path::{Path, PathBuf};
use std::process;
use std::sync::{Mutex, OnceLock, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt as _, OpenOptionsExt as _, PermissionsExt as _};
#[cfg(unix)]
use std::os::unix::net::UnixDatagram;

const ACQUIRE_DIR_NAME: &str = ".acquire";
const INIT_GRACE: Duration = Duration::from_secs(2);
const LEASE_FILE_NAME: &str = "lease.json";
const LEASE_VERSION: u32 = 1;
const MAX_LEASE_BYTES: u64 = 4_096;
const OWNER_DIR_NAME: &str = ".owner";
const RECLAIM_DIR_PREFIX: &str = ".reclaim-";
#[cfg(unix)]
const SOCKET_FILE_NAME: &str = "s";
#[cfg(unix)]
const MAX_UNIX_SOCKET_PATH_BYTES: usize = 100;
const STALE_FALLBACK_LEASE: Duration = Duration::from_secs(30);

static IN_PROCESS_OWNERS: OnceLock<Mutex<BTreeSet<InProcessKey>>> = OnceLock::new();
static NEXT_LEASE_ID_COUNTER: AtomicU64 = AtomicU64::new(1);

#[cfg(unix)]
type InProcessKey = (u64, u64);
#[cfg(not(unix))]
type InProcessKey = PathBuf;

#[derive(Clone, Debug, PartialEq, Eq)]
#[cfg(unix)]
pub(super) struct DirIdentity {
    pub dev: u64,
    pub ino: u64,
    pub uid: u32,
}

#[derive(Debug, Deserialize, Serialize)]
struct OwnerLease {
    version: u32,
    pid: u32,
    lease_id: String,
    socket: bool,
    created_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    boot_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pid_ns: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    start_ticks: Option<u64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum LeaseLiveness {
    Alive,
    Stale,
}

#[derive(Debug)]
pub(super) struct OwnerLock {
    directory: PathBuf,
    in_process_key: InProcessKey,
    lease_id: String,
    #[cfg(unix)]
    socket: Option<UnixDatagram>,
    released: bool,
}

impl OwnerLock {
    pub(super) fn acquire(
        directory: &Path,
        #[cfg(unix)] dir_identity: &DirIdentity,
    ) -> Result<Self, SdkError> {
        #[cfg(unix)]
        let key = (dir_identity.dev, dir_identity.ino);
        #[cfg(not(unix))]
        let key = directory.to_path_buf();

        claim_in_process_slot(duplicate_key(&key))?;
        let acquired = acquire_on_disk(directory, duplicate_key(&key));
        match acquired {
            Ok(lock) => Ok(lock),
            Err(error) => {
                release_in_process_slot(&key);
                Err(error)
            }
        }
    }

    pub(super) fn release(&mut self) {
        if self.released {
            return;
        }
        self.released = true;
        #[cfg(unix)]
        {
            drop(self.socket.take());
        }
        let owner_dir = self.directory.join(OWNER_DIR_NAME);
        if read_lease_file(&owner_dir)
            .is_some_and(|lease| lease.lease_id == self.lease_id && lease.pid == process::id())
        {
            remove_lock_dir_contents(&owner_dir);
            drop(fs::remove_dir(&owner_dir));
            sync_directory(&self.directory);
        }
        release_in_process_slot(&self.in_process_key);
    }

    pub(super) fn verify_owned(&self) -> Result<(), SdkError> {
        if self.released {
            return Err(SdkError::new(
                "persistence_io_error",
                "persistent delivery lock is closed",
            ));
        }
        let owner_dir = self.directory.join(OWNER_DIR_NAME);
        let Some(lease) = read_lease_file(&owner_dir) else {
            return Err(SdkError::new(
                "persistence_io_error",
                "persistent delivery ownership was lost",
            ));
        };
        if lease.lease_id != self.lease_id || lease.pid != process::id() {
            return Err(SdkError::new(
                "persistence_io_error",
                "persistent delivery ownership was lost",
            ));
        }
        Ok(())
    }
}

impl Drop for OwnerLock {
    fn drop(&mut self) {
        self.release();
    }
}

fn acquire_on_disk(directory: &Path, in_process_key: InProcessKey) -> Result<OwnerLock, SdkError> {
    let owner_dir = directory.join(OWNER_DIR_NAME);
    if check_existing_lock_dir(&owner_dir)? == LeaseLiveness::Alive {
        return Err(SdkError::new(
            "persistence_in_use",
            "persistent delivery directory is already owned",
        ));
    }

    let acquire_dir = directory.join(ACQUIRE_DIR_NAME);
    create_acquire_dir(directory, &acquire_dir)?;

    let lease_id = next_lease_id();
    #[cfg(unix)]
    let socket = match bind_liveness_socket(&acquire_dir, &owner_dir) {
        Ok(bound) => bound,
        Err(error) => {
            remove_lock_dir(&acquire_dir);
            return Err(error);
        }
    };
    #[cfg(unix)]
    let has_socket = socket.is_some();
    #[cfg(not(unix))]
    let has_socket = false;

    let lease = build_owner_lease(&lease_id, has_socket);
    if let Err(error) = write_lease_file(&acquire_dir, &lease) {
        #[cfg(unix)]
        drop(socket);
        remove_lock_dir(&acquire_dir);
        return Err(error);
    }

    if let Err(error) = install_acquired_owner(directory, &acquire_dir, &owner_dir) {
        #[cfg(unix)]
        drop(socket);
        remove_lock_dir(&acquire_dir);
        return Err(error);
    }

    let lock = OwnerLock {
        directory: directory.to_path_buf(),
        in_process_key,
        lease_id,
        #[cfg(unix)]
        socket,
        released: false,
    };
    lock.verify_owned()?;
    Ok(lock)
}

#[cfg(unix)]
fn bind_liveness_socket(
    acquire_dir: &Path,
    owner_dir: &Path,
) -> Result<Option<UnixDatagram>, SdkError> {
    let acquire_sock = acquire_dir.join(SOCKET_FILE_NAME);
    let owner_sock = owner_dir.join(SOCKET_FILE_NAME);
    let acquire_len = acquire_sock.as_os_str().len();
    let owner_len = owner_sock.as_os_str().len();
    if acquire_len > MAX_UNIX_SOCKET_PATH_BYTES || owner_len > MAX_UNIX_SOCKET_PATH_BYTES {
        return Ok(None);
    }
    match UnixDatagram::bind(&acquire_sock) {
        Ok(datagram) => {
            if let Err(error) =
                fs::set_permissions(&acquire_sock, fs::Permissions::from_mode(0o600_u32))
            {
                drop(error);
                drop(datagram);
                drop(fs::remove_file(&acquire_sock));
                return Err(SdkError::new(
                    "persistence_io_error",
                    "persistent delivery lock permissions could not be set",
                ));
            }
            Ok(Some(datagram))
        }
        Err(error) if error.kind() == ErrorKind::InvalidInput => Ok(None),
        Err(error) => {
            drop(error);
            Err(SdkError::new(
                "persistence_io_error",
                "persistent delivery lock could not be initialized",
            ))
        }
    }
}

fn build_owner_lease(lease_id: &str, has_socket: bool) -> OwnerLease {
    let pid = process::id();
    let (boot_id, pid_ns, start_ticks) = linux_process_identity(pid);
    OwnerLease {
        version: LEASE_VERSION,
        pid,
        lease_id: lease_id.to_owned(),
        socket: has_socket,
        created_ms: now_millis(),
        boot_id,
        pid_ns,
        start_ticks,
    }
}

fn check_existing_lock_dir(lock_dir: &Path) -> Result<LeaseLiveness, SdkError> {
    let meta = match fs::symlink_metadata(lock_dir) {
        Ok(meta) => meta,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(LeaseLiveness::Stale),
        Err(error) => {
            drop(error);
            return Err(SdkError::new(
                "persistence_io_error",
                "persistent delivery lock state could not be inspected",
            ));
        }
    };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(SdkError::new(
            "persistence_permission_error",
            "persistent delivery lock path is invalid",
        ));
    }
    Ok(classify_lock_dir(lock_dir, &meta))
}

fn claim_in_process_slot(key: InProcessKey) -> Result<(), SdkError> {
    let registry = IN_PROCESS_OWNERS.get_or_init(|| Mutex::new(BTreeSet::new()));
    let mut owners = registry.lock().unwrap_or_else(PoisonError::into_inner);
    if !owners.insert(key) {
        return Err(SdkError::new(
            "persistence_in_use",
            "persistent delivery directory is already owned",
        ));
    }
    drop(owners);
    Ok(())
}

fn classify_lock_dir(lock_dir: &Path, dir_meta: &Metadata) -> LeaseLiveness {
    let Some(lease) = read_lease_file(lock_dir) else {
        return if is_older_than(dir_meta, INIT_GRACE) {
            LeaseLiveness::Stale
        } else {
            LeaseLiveness::Alive
        };
    };
    if lease.version != LEASE_VERSION {
        return LeaseLiveness::Stale;
    }
    #[cfg(unix)]
    if lease.socket {
        return probe_unix_socket(&lock_dir.join(SOCKET_FILE_NAME));
    }
    if let Some(liveness) = probe_linux_process(&lease) {
        return liveness;
    }
    let lease_path = lock_dir.join(LEASE_FILE_NAME);
    let lease_meta = fs::symlink_metadata(&lease_path).ok();
    let reference = lease_meta.as_ref().unwrap_or(dir_meta);
    if is_older_than(reference, STALE_FALLBACK_LEASE) {
        LeaseLiveness::Stale
    } else {
        LeaseLiveness::Alive
    }
}

fn create_acquire_dir(directory: &Path, acquire_dir: &Path) -> Result<(), SdkError> {
    match create_private_dir(acquire_dir) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::AlreadyExists => {
            if check_existing_lock_dir(acquire_dir)? == LeaseLiveness::Alive {
                return Err(SdkError::new(
                    "persistence_in_use",
                    "persistent delivery directory is already owned",
                ));
            }
            let reclaim_dir = directory.join(format!("{RECLAIM_DIR_PREFIX}{}", next_lease_id()));
            if let Err(rename_err) = fs::rename(acquire_dir, &reclaim_dir) {
                drop(rename_err);
                return Err(SdkError::new(
                    "persistence_in_use",
                    "persistent delivery directory is already owned",
                ));
            }
            remove_lock_dir(&reclaim_dir);
            sync_directory(directory);
            create_private_dir(acquire_dir).map_err(|retry_err| {
                if retry_err.kind() == ErrorKind::AlreadyExists {
                    SdkError::new(
                        "persistence_in_use",
                        "persistent delivery directory is already owned",
                    )
                } else {
                    SdkError::new(
                        "persistence_io_error",
                        "persistent delivery lock could not be created",
                    )
                }
            })
        }
        Err(error) => {
            drop(error);
            Err(SdkError::new(
                "persistence_io_error",
                "persistent delivery lock could not be created",
            ))
        }
    }
}

pub(super) fn create_private_dir(path: &Path) -> io::Result<()> {
    let mut builder = DirBuilder::new();
    #[cfg(unix)]
    let _builder = builder.mode(0o700_u32);
    builder.create(path)
}

#[cfg(unix)]
const fn duplicate_key(key: &InProcessKey) -> InProcessKey {
    *key
}

#[cfg(not(unix))]
fn duplicate_key(key: &InProcessKey) -> InProcessKey {
    key.clone()
}

fn install_acquired_owner(
    directory: &Path,
    acquire_dir: &Path,
    owner_dir: &Path,
) -> Result<(), SdkError> {
    match fs::symlink_metadata(owner_dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(SdkError::new(
                    "persistence_permission_error",
                    "persistent delivery lock path is invalid",
                ));
            }
            if classify_lock_dir(owner_dir, &meta) == LeaseLiveness::Alive {
                return Err(SdkError::new(
                    "persistence_in_use",
                    "persistent delivery directory is already owned",
                ));
            }
            remove_lock_dir(owner_dir);
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => {
            drop(error);
            return Err(SdkError::new(
                "persistence_io_error",
                "persistent delivery lock state could not be inspected",
            ));
        }
    }
    fs::rename(acquire_dir, owner_dir).map_err(|_error| {
        SdkError::new(
            "persistence_in_use",
            "persistent delivery directory is already owned",
        )
    })?;
    sync_directory(directory);
    Ok(())
}

fn is_older_than(meta: &Metadata, threshold: Duration) -> bool {
    let Ok(modified) = meta.modified() else {
        return false;
    };
    let Ok(elapsed) = SystemTime::now().duration_since(modified) else {
        return false;
    };
    elapsed >= threshold
}

#[cfg(target_os = "linux")]
fn linux_process_identity(pid: u32) -> (Option<String>, Option<String>, Option<u64>) {
    let boot_id = fs::read_to_string("/proc/sys/kernel/random/boot_id")
        .ok()
        .map(|text| text.trim().to_owned())
        .filter(|text| !text.is_empty());
    let pid_ns = fs::read_link("/proc/self/ns/pid")
        .ok()
        .map(|path| path.to_string_lossy().into_owned())
        .filter(|text| !text.is_empty());
    let start_ticks = linux_proc_stat(pid).map(|(_state, ticks)| ticks);
    (boot_id, pid_ns, start_ticks)
}

#[cfg(not(target_os = "linux"))]
const fn linux_process_identity(_pid: u32) -> (Option<String>, Option<String>, Option<u64>) {
    (None, None, None)
}

#[cfg(target_os = "linux")]
fn linux_proc_stat(pid: u32) -> Option<(char, u64)> {
    let text = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let (_head, tail) = text.rsplit_once(") ")?;
    let mut fields = tail.split_ascii_whitespace();
    let state = fields.next()?.chars().next()?;
    // Field 3 is `state` (index 0 in `tail`), and field 22 is `starttime` (index 19 in `tail`).
    let start_ticks = fields.nth(18)?.parse::<u64>().ok()?;
    Some((state, start_ticks))
}

fn next_lease_id() -> String {
    let seq = NEXT_LEASE_ID_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{:08x}-{:016x}-{:016x}", process::id(), now_millis(), seq)
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|duration| u64::try_from(duration.as_millis()).ok())
        .unwrap_or(0_u64)
}

#[cfg(target_os = "linux")]
fn probe_linux_process(lease: &OwnerLease) -> Option<LeaseLiveness> {
    let (Some(lease_boot), Some(lease_ns), Some(lease_ticks)) = (
        lease.boot_id.as_deref(),
        lease.pid_ns.as_deref(),
        lease.start_ticks,
    ) else {
        return None;
    };
    let (Some(current_boot), Some(current_ns), _) = linux_process_identity(process::id()) else {
        return None;
    };
    if lease_boot != current_boot || lease_ns != current_ns {
        return None;
    }
    match linux_proc_stat(lease.pid) {
        Some((state, ticks)) if state != 'Z' && ticks == lease_ticks => Some(LeaseLiveness::Alive),
        Some(_) | None => Some(LeaseLiveness::Stale),
    }
}

#[cfg(not(target_os = "linux"))]
const fn probe_linux_process(_lease: &OwnerLease) -> Option<LeaseLiveness> {
    None
}

#[cfg(unix)]
fn probe_unix_socket(socket_path: &Path) -> LeaseLiveness {
    let Ok(probe) = UnixDatagram::unbound() else {
        return LeaseLiveness::Alive;
    };
    match probe.connect(socket_path) {
        Ok(()) => LeaseLiveness::Alive,
        Err(error)
            if error.kind() == ErrorKind::ConnectionRefused
                || error.kind() == ErrorKind::NotFound =>
        {
            LeaseLiveness::Stale
        }
        Err(error) => {
            drop(error);
            LeaseLiveness::Alive
        }
    }
}

fn read_lease_file(lock_dir: &Path) -> Option<OwnerLease> {
    let lease_path = lock_dir.join(LEASE_FILE_NAME);
    let meta = fs::symlink_metadata(&lease_path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > MAX_LEASE_BYTES {
        return None;
    }
    let file = File::open(&lease_path).ok()?;
    let mut bytes = Vec::new();
    let _read = file
        .take(MAX_LEASE_BYTES.saturating_add(1))
        .read_to_end(&mut bytes)
        .ok()?;
    if u64::try_from(bytes.len()).unwrap_or(u64::MAX) > MAX_LEASE_BYTES {
        return None;
    }
    serde_json::from_slice(&bytes).ok()
}

fn release_in_process_slot(key: &InProcessKey) {
    if let Some(registry) = IN_PROCESS_OWNERS.get() {
        let mut owners = registry.lock().unwrap_or_else(PoisonError::into_inner);
        let _removed = owners.remove(key);
    }
}

fn remove_lock_dir(lock_dir: &Path) {
    remove_lock_dir_contents(lock_dir);
    drop(fs::remove_dir(lock_dir));
}

pub(super) fn remove_lock_dir_contents(lock_dir: &Path) {
    let Ok(entries) = fs::read_dir(lock_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let entry_path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&entry_path) else {
            continue;
        };
        if !meta.file_type().is_symlink() && !meta.is_dir() {
            drop(fs::remove_file(&entry_path));
        }
    }
}

pub(super) fn sync_directory(directory: &Path) {
    if let Ok(handle) = File::open(directory) {
        drop(handle.sync_all());
    }
}

fn write_lease_file(lock_dir: &Path, lease: &OwnerLease) -> Result<(), SdkError> {
    let bytes = serde_json::to_vec(lease).map_err(|_error| {
        SdkError::new(
            "serialization_error",
            "persistent delivery lock metadata could not be serialized",
        )
    })?;
    let temp_path = lock_dir.join(".tmp-lease");
    let mut options = OpenOptions::new();
    let _write = options.write(true).create_new(true);
    #[cfg(unix)]
    let _mode = options.mode(0o600_u32);
    let mut file = options.open(&temp_path).map_err(|_error| {
        SdkError::new(
            "persistence_io_error",
            "persistent delivery lock metadata could not be written",
        )
    })?;
    if let Err(error) = file.write_all(&bytes).and_then(|()| file.sync_all()) {
        drop(error);
        drop(file);
        drop(fs::remove_file(&temp_path));
        return Err(SdkError::new(
            "persistence_io_error",
            "persistent delivery lock metadata could not be synced",
        ));
    }
    drop(file);
    let final_path = lock_dir.join(LEASE_FILE_NAME);
    if let Err(error) = fs::rename(&temp_path, &final_path) {
        drop(error);
        drop(fs::remove_file(&temp_path));
        return Err(SdkError::new(
            "persistence_io_error",
            "persistent delivery lock metadata could not be committed",
        ));
    }
    sync_directory(lock_dir);
    Ok(())
}
