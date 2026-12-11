//! Integration tests for durable disk-backed offline queue persistence.
#![cfg(test)]
#![cfg(feature = "persistence")]

extern crate alloc;

use alloc::sync::Arc;
use core::sync::atomic::{AtomicU64, Ordering};
use core::time::Duration;
use logbrew::{
    AutomaticDeliveryConfig, DeliveryCodeCategory, DeliveryOutcome, DiskQueueConfig, IssueEvent,
    LogBrewClient, LogEvent, RecordingTransport, Transport, TransportError, TransportResponse,
};
use serde_json::Value;
use std::env;
use std::fs;
use std::fs::DirBuilder;
use std::io::{BufRead as _, BufReader, Error, Write as _, stdout};
use std::path::{Path, PathBuf};
use std::process;
use std::process::{Command, Stdio};
use std::sync::{Mutex, PoisonError};
use std::thread;
use std::time::Instant;

const CRASH_HELPER_ENV: &str = "LOGBREW_DISK_QUEUE_CRASH_HELPER_DIR";
const TIMESTAMP: &str = "2026-06-02T10:00:00Z";
static NEXT_TEMP_ID: AtomicU64 = AtomicU64::new(1);

struct TempQueueDir {
    root: PathBuf,
    queue: PathBuf,
}

impl TempQueueDir {
    fn new(label: &str) -> Self {
        let suffix = NEXT_TEMP_ID.fetch_add(1, Ordering::Relaxed);
        let root = env::temp_dir().join(format!("lb-dq-{label}-{}-{suffix}", process::id()));
        fs::create_dir_all(&root).expect("temp root should create");
        let queue = root.join("q");
        Self { root, queue }
    }

    fn path(&self) -> &Path {
        &self.queue
    }
}

impl Drop for TempQueueDir {
    fn drop(&mut self) {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            drop(fs::set_permissions(
                &self.queue,
                fs::Permissions::from_mode(0o700_u32),
            ));
        }
        drop(fs::remove_dir_all(&self.root));
    }
}

#[derive(Clone)]
struct SharedRecordingTransport {
    bodies: Arc<Mutex<Vec<Vec<u8>>>>,
}

impl SharedRecordingTransport {
    fn bodies(&self) -> Vec<Vec<u8>> {
        self.bodies
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    fn new() -> Self {
        Self {
            bodies: Arc::new(Mutex::new(Vec::new())),
        }
    }
}

impl Transport for SharedRecordingTransport {
    fn send(&mut self, _api_key: &str, body: &[u8]) -> Result<TransportResponse, TransportError> {
        self.bodies
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(body.to_vec());
        Ok(TransportResponse::new(202))
    }
}

fn assert_ack_compaction_skips_replanted_acked_file() {
    let compaction = TempQueueDir::new("ack-compaction");
    let first_file_bytes = {
        let mut client = LogBrewClient::builder("checkout-service", "1.2.3")
            .api_key("LOGBREW_API_KEY")
            .max_batch_events(1)
            .max_retries(0)
            .disk_queue(DiskQueueConfig::new(compaction.path()))
            .build()
            .expect("compaction client should build");
        client
            .log(
                "evt_acked",
                TIMESTAMP,
                LogEvent::new("already acked", "info"),
            )
            .expect("first should persist");
        client
            .log(
                "evt_pending",
                TIMESTAMP,
                LogEvent::new("still pending", "info"),
            )
            .expect("second should persist");
        let saved = fs::read(compaction.path().join("event-00000000000000000001.json"))
            .expect("first event file should exist");
        let mut partial =
            RecordingTransport::scripted(vec![Ok(202), Err(TransportError::network("offline"))]);
        drop(
            client
                .flush(&mut partial)
                .expect_err("second batch should fail"),
        );
        saved
    };
    write_private_fixture(
        &compaction.path().join("event-00000000000000000001.json"),
        &first_file_bytes,
    );

    let mut restarted = LogBrewClient::builder("checkout-service", "1.2.3")
        .api_key("LOGBREW_API_KEY")
        .disk_queue(DiskQueueConfig::new(compaction.path()))
        .build()
        .expect("restart after partial compaction should succeed");
    assert_eq!(restarted.pending_events(), 1);
    assert!(
        !compaction
            .path()
            .join("event-00000000000000000001.json")
            .exists(),
        "already acknowledged file must be removed on recovery"
    );
    let mut transport = RecordingTransport::always_accept();
    let response = restarted.flush(&mut transport).expect("flush should drain");
    assert_eq!(response.accepted_events, 1);
    assert_eq!(body_event_ids(&transport.sent_bodies()[0]), ["evt_pending"]);
}

fn assert_automatic_restart_drains(dir: &Path, api_key: &str) {
    let auto_transport = SharedRecordingTransport::new();
    let mut auto_client = LogBrewClient::builder("checkout-service", "1.2.3")
        .api_key(api_key)
        .max_retries(0)
        .disk_queue(DiskQueueConfig::new(dir))
        .build_with_owned_transport(
            auto_transport.clone(),
            AutomaticDeliveryConfig {
                enabled: true,
                interval: Duration::from_millis(20),
                threshold: 10,
                retry_base_delay: Duration::from_millis(10),
                retry_max_delay: Duration::from_millis(40),
            },
        )
        .expect("automatic client should recover backlog");
    wait_until(Duration::from_secs(2), || auto_client.pending_events() == 0);
    assert_eq!(auto_transport.bodies().len(), 1);
    assert_eq!(
        body_event_ids(&auto_transport.bodies()[0]),
        ["evt_auto_restart"]
    );
    drop(
        auto_client
            .shutdown_owned()
            .expect("shutdown should close cleanly"),
    );
}

fn assert_disk_permissions_and_redaction(dir: &Path, api_key: &str, sensitive_text: &str) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let dir_mode = fs::symlink_metadata(dir)
            .expect("queue dir should exist")
            .permissions()
            .mode()
            & 0o777_u32;
        assert_eq!(
            dir_mode, 0o700_u32,
            "queue directory must be owner-only 0700"
        );
        for item in fs::read_dir(dir).expect("queue dir should list") {
            let entry = item.expect("dir entry should read");
            let meta = fs::symlink_metadata(entry.path()).expect("entry meta should read");
            if meta.is_file() {
                let mode = meta.permissions().mode() & 0o777_u32;
                assert_eq!(mode, 0o600_u32, "queue files must be owner-only 0600");
                let bytes = fs::read(entry.path()).expect("file should read");
                let text = String::from_utf8_lossy(&bytes);
                assert!(
                    !text.contains(api_key),
                    "API key must never be persisted to disk"
                );
                assert!(
                    !text.contains(sensitive_text),
                    "redacted error detail must never be persisted to disk"
                );
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _unused = (dir, api_key, sensitive_text);
    }
}

fn assert_unsafe_paths_rejected() {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{PermissionsExt as _, symlink};
        let unsafe_dir = TempQueueDir::new("unsafe-mode");
        DirBuilder::new()
            .create(unsafe_dir.path())
            .expect("unsafe dir should create");
        fs::set_permissions(unsafe_dir.path(), fs::Permissions::from_mode(0o755_u32))
            .expect("unsafe permissions should set");
        let mode_err = LogBrewClient::builder("checkout-service", "1.2.3")
            .api_key("LOGBREW_API_KEY")
            .disk_queue(DiskQueueConfig::new(unsafe_dir.path()))
            .build()
            .expect_err("group/world readable directory must be rejected");
        assert_eq!(mode_err.code, "persistence_permission_error");

        let link_root = TempQueueDir::new("symlink-dir");
        let real_target = link_root.root.join("real");
        DirBuilder::new()
            .create(&real_target)
            .expect("target dir should create");
        fs::set_permissions(&real_target, fs::Permissions::from_mode(0o700_u32))
            .expect("target mode should set");
        symlink(&real_target, link_root.path()).expect("symlink should create");
        let link_err = LogBrewClient::builder("checkout-service", "1.2.3")
            .api_key("LOGBREW_API_KEY")
            .disk_queue(DiskQueueConfig::new(link_root.path()))
            .build()
            .expect_err("symlink queue directory must be rejected");
        assert_eq!(link_err.code, "persistence_permission_error");
    }
}

fn body_event_ids(body: &[u8]) -> Vec<String> {
    let payload: Value = serde_json::from_slice(body).expect("request body should be JSON");
    payload["events"]
        .as_array()
        .expect("events should be an array")
        .iter()
        .map(|event| {
            event["id"]
                .as_str()
                .expect("event id should be a string")
                .to_owned()
        })
        .collect()
}

fn event_file_count(dir: &Path) -> usize {
    fs::read_dir(dir)
        .expect("queue directory should read")
        .filter_map(Result::ok)
        .filter(|entry| {
            let name = entry.file_name();
            let text = name.to_string_lossy();
            text.starts_with("event-") && text.ends_with(".json")
        })
        .count()
}

fn plant_corrupt_fixtures(dir: &Path) {
    let fixtures: [(&str, &[u8]); 5] = [
        ("event-00000000000000000002.json", b"{truncated-json"),
        (
            "event-00000000000000000004.json",
            br#"{"version":1,"sequence":4,"checksum":0,"event":"{\"type\":\"log\",\"timestamp\":\"2026-06-02T10:00:00Z\",\"id\":\"evt_bad_sum\",\"attributes\":{\"message\":\"tampered\",\"level\":\"info\"}}"}"#,
        ),
        (".tmp-999-12345", b"half-written"),
        ("prefix.json", b"not-valid-prefix"),
        ("ack.json", b"not-valid-ack"),
    ];
    for (name, bytes) in fixtures {
        write_private_fixture(&dir.join(name), bytes);
    }
}

fn run_crash_helper(directory: &str) {
    let mut client = LogBrewClient::builder("crash-helper", "0.2.3")
        .api_key("LOGBREW_API_KEY")
        .disk_queue(DiskQueueConfig::new(directory))
        .build()
        .expect("helper client should open disk queue");
    client
        .log(
            "evt_from_crashed_process",
            TIMESTAMP,
            LogEvent::new("captured before sudden exit", "error"),
        )
        .expect("helper event should persist");
    println!("READY");
    stdout().flush().expect("stdout should flush");
    thread::sleep(Duration::from_secs(60));
    drop(client);
}

fn wait_until(timeout: Duration, condition: impl Fn() -> bool) {
    let deadline = Instant::now().checked_add(timeout).unwrap();
    while !condition() {
        assert!(Instant::now() < deadline, "condition timed out");
        thread::sleep(Duration::from_millis(5));
    }
}

fn write_private_fixture(path: &Path, bytes: &[u8]) {
    fs::write(path, bytes).expect("fixture should write");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600_u32))
            .expect("fixture permissions should set");
    }
}

#[test]
fn events_survive_drop_and_flush_in_order_with_zero_duplicates() {
    let temp = TempQueueDir::new("durability");
    let api_key = "DO_NOT_WRITE_API_KEY_TO_DISK";
    let sensitive_error_text = "SENSITIVE_IO_ERROR_DETAIL_MUST_STAY_REDACTED";

    let failed_batch_body = {
        let mut client = LogBrewClient::builder("checkout-service", "1.2.3")
            .api_key(api_key)
            .max_batch_events(2)
            .max_retries(0)
            .disk_queue(DiskQueueConfig::new(temp.path()))
            .build()
            .expect("disk-backed client should build");

        let err = Error::other(sensitive_error_text);
        client
            .issue("evt_1", TIMESTAMP, IssueEvent::from_error(&err))
            .expect("issue should persist");
        client
            .log("evt_2", TIMESTAMP, LogEvent::new("second event", "info"))
            .expect("second event should persist");
        client
            .log("evt_3", TIMESTAMP, LogEvent::new("third event", "warning"))
            .expect("third event should persist");
        assert_disk_permissions_and_redaction(temp.path(), api_key, sensitive_error_text);

        let mut partial =
            RecordingTransport::scripted(vec![Ok(202), Err(TransportError::network("offline"))]);
        let flush_err = client
            .flush(&mut partial)
            .expect_err("second batch should fail offline");
        assert_eq!(flush_err.code, "network_failure");
        assert_eq!(client.pending_events(), 1);
        assert_eq!(event_file_count(temp.path()), 1);

        client
            .log("evt_4", TIMESTAMP, LogEvent::new("fourth event", "info"))
            .expect("fourth event should persist after offline failure");
        partial.sent_bodies()[1].clone()
    };

    {
        let mut restarted = LogBrewClient::builder("checkout-service", "1.2.3")
            .api_key(api_key)
            .max_batch_events(2)
            .max_retries(0)
            .disk_queue(DiskQueueConfig::new(temp.path()))
            .build()
            .expect("restarted client should recover queue");

        assert_eq!(restarted.pending_events(), 2);
        let mut recovered = RecordingTransport::always_accept();
        let response = restarted
            .flush(&mut recovered)
            .expect("recovered queue should flush");
        assert_eq!(response.batches, 2);
        assert_eq!(response.accepted_events, 2);
        assert_eq!(recovered.sent_bodies()[0], failed_batch_body);
        assert_eq!(body_event_ids(&recovered.sent_bodies()[0]), ["evt_3"]);
        assert_eq!(body_event_ids(&recovered.sent_bodies()[1]), ["evt_4"]);
        assert_eq!(restarted.pending_events(), 0);
        assert_eq!(event_file_count(temp.path()), 0);
    }

    {
        let mut third = LogBrewClient::builder("checkout-service", "1.2.3")
            .api_key(api_key)
            .disk_queue(DiskQueueConfig::new(temp.path()))
            .build()
            .expect("third open should see empty queue");
        assert_eq!(third.pending_events(), 0);
        let mut transport = RecordingTransport::always_accept();
        let response = third
            .flush(&mut transport)
            .expect("empty flush should succeed");
        assert_eq!(response.accepted_events, 0);
        assert!(
            transport.sent_bodies().is_empty(),
            "empty flush must not send requests"
        );
        third
            .log(
                "evt_auto_restart",
                TIMESTAMP,
                LogEvent::new("drain on restart", "info"),
            )
            .expect("event for automatic drain should persist");
    }

    assert_automatic_restart_drains(temp.path(), api_key);
}

#[test]
fn disk_queue_enforces_event_count_and_byte_bounds_without_mutating_stored_events() {
    for invalid in [
        DiskQueueConfig::new(""),
        DiskQueueConfig::new("/"),
        DiskQueueConfig::new(TempQueueDir::new("zero-events").path()).with_max_events(0),
        DiskQueueConfig::new(TempQueueDir::new("zero-bytes").path()).with_max_bytes(0),
    ] {
        let error = LogBrewClient::builder("checkout-service", "1.2.3")
            .api_key("LOGBREW_API_KEY")
            .disk_queue(invalid)
            .build()
            .expect_err("invalid disk queue config should fail");
        assert_eq!(error.code, "config_error");
    }

    let count_dir = TempQueueDir::new("count-bound");
    let exact_event_bytes = {
        let mut client = LogBrewClient::builder("checkout-service", "1.2.3")
            .api_key("LOGBREW_API_KEY")
            .disk_queue(DiskQueueConfig::new(count_dir.path()).with_max_events(2))
            .build()
            .expect("count-limited client should build");
        client
            .log("evt_1", TIMESTAMP, LogEvent::new("first", "info"))
            .expect("first event should fit");
        let first_bytes = client.delivery_health().pending_event_bytes;
        client
            .log("evt_2", TIMESTAMP, LogEvent::new("second", "info"))
            .expect("second event should fit");
        let full = client
            .log("evt_3", TIMESTAMP, LogEvent::new("overflow", "info"))
            .expect_err("third event must hit count bound");
        assert_eq!(full.code, "queue_full");
        assert_eq!(client.pending_events(), 2);
        assert_eq!(event_file_count(count_dir.path()), 2);
        first_bytes
    };

    {
        let mut tightened = LogBrewClient::builder("checkout-service", "1.2.3")
            .api_key("LOGBREW_API_KEY")
            .disk_queue(DiskQueueConfig::new(count_dir.path()).with_max_events(1))
            .build()
            .expect("tightened restart should trim excess safely");
        assert_eq!(tightened.pending_events(), 1);
        assert_eq!(event_file_count(count_dir.path()), 1);
        assert_eq!(tightened.delivery_health().dropped_events, 1);
        let mut transport = RecordingTransport::always_accept();
        let response = tightened.flush(&mut transport).expect("flush should drain");
        assert_eq!(response.accepted_events, 1);
        assert_eq!(body_event_ids(&transport.sent_bodies()[0]), ["evt_1"]);
    }

    let byte_dir = TempQueueDir::new("byte-bound");
    let mut byte_client = LogBrewClient::builder("checkout-service", "1.2.3")
        .api_key("LOGBREW_API_KEY")
        .disk_queue(DiskQueueConfig::new(byte_dir.path()).with_max_bytes(exact_event_bytes))
        .build()
        .expect("byte-limited client should build");
    byte_client
        .log("evt_1", TIMESTAMP, LogEvent::new("first", "info"))
        .expect("single event should fit exact byte budget");
    let byte_full = byte_client
        .log("evt_2", TIMESTAMP, LogEvent::new("first", "info"))
        .expect_err("second event must hit byte bound");
    assert_eq!(byte_full.code, "queue_full");
    assert_eq!(byte_client.pending_events(), 1);
    assert_eq!(event_file_count(byte_dir.path()), 1);
}

#[test]
fn corrupt_and_partial_files_recover_valid_events_without_panicking() {
    let temp = TempQueueDir::new("corrupt");
    {
        let mut client = LogBrewClient::builder("checkout-service", "1.2.3")
            .api_key("LOGBREW_API_KEY")
            .disk_queue(DiskQueueConfig::new(temp.path()))
            .build()
            .expect("client should build");
        client
            .log("evt_1", TIMESTAMP, LogEvent::new("one", "info"))
            .expect("evt_1 should persist");
        client
            .log("evt_2", TIMESTAMP, LogEvent::new("two", "info"))
            .expect("evt_2 should persist");
        client
            .log("evt_3", TIMESTAMP, LogEvent::new("three", "info"))
            .expect("evt_3 should persist");
    }
    plant_corrupt_fixtures(temp.path());

    {
        let mut recovered = LogBrewClient::builder("checkout-service", "1.2.3")
            .api_key("LOGBREW_API_KEY")
            .disk_queue(DiskQueueConfig::new(temp.path()))
            .build()
            .expect("corrupt files must not panic or block startup");
        assert_eq!(recovered.pending_events(), 2);
        let health = recovered.delivery_health();
        assert_eq!(health.dropped_events, 2);
        assert_eq!(health.last_outcome, DeliveryOutcome::Dropped);
        assert_eq!(health.last_code, DeliveryCodeCategory::State);
        assert!(
            !format!("{health:?}").contains(temp.path().to_string_lossy().as_ref()),
            "delivery health must stay content-free"
        );
        for removed in [
            ".tmp-999-12345",
            "prefix.json",
            "event-00000000000000000002.json",
            "event-00000000000000000004.json",
        ] {
            assert!(
                !temp.path().join(removed).exists(),
                "corrupt fixture {removed} should be removed"
            );
        }

        let mut transport = RecordingTransport::always_accept();
        let response = recovered
            .flush(&mut transport)
            .expect("valid surviving events should flush in order");
        assert_eq!(response.accepted_events, 2);
        assert_eq!(
            body_event_ids(&transport.sent_bodies()[0]),
            ["evt_1", "evt_3"]
        );
    }

    assert_ack_compaction_skips_replanted_acked_file();
}

#[test]
fn single_owner_lock_blocks_live_peers_and_recovers_immediately_after_process_crash() {
    if let Ok(helper_dir) = env::var(CRASH_HELPER_ENV) {
        run_crash_helper(&helper_dir);
        return;
    }

    let in_proc = TempQueueDir::new("lock-inproc");
    {
        let first = LogBrewClient::builder("checkout-service", "1.2.3")
            .api_key("LOGBREW_API_KEY")
            .disk_queue(DiskQueueConfig::new(in_proc.path()))
            .build()
            .expect("first owner should acquire lock");
        let second_err = LogBrewClient::builder("checkout-service", "1.2.3")
            .api_key("LOGBREW_API_KEY")
            .disk_queue(DiskQueueConfig::new(in_proc.path()))
            .build()
            .expect_err("second live owner in same process must fail");
        assert_eq!(second_err.code, "persistence_in_use");
        drop(first);
    }
    assert_unsafe_paths_rejected();

    let crash_dir = TempQueueDir::new("crash-restart");
    let current_exe = env::current_exe().expect("test binary path should resolve");
    let mut child = Command::new(current_exe)
        .args([
            "--exact",
            "single_owner_lock_blocks_live_peers_and_recovers_immediately_after_process_crash",
            "--nocapture",
        ])
        .env(CRASH_HELPER_ENV, crash_dir.path())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("crash helper child should spawn");

    let mut ready_line = String::new();
    let stdout_pipe = child.stdout.take().expect("child stdout should be piped");
    let mut reader = BufReader::new(stdout_pipe);
    loop {
        ready_line.clear();
        let read = reader
            .read_line(&mut ready_line)
            .expect("should read helper readiness");
        assert!(read > 0, "crash helper exited before signaling READY");
        if ready_line.trim() == "READY" {
            break;
        }
    }

    let live_conflict = LogBrewClient::builder("checkout-service", "1.2.3")
        .api_key("LOGBREW_API_KEY")
        .disk_queue(DiskQueueConfig::new(crash_dir.path()))
        .build()
        .expect_err("live child process lock must block concurrent open");
    assert_eq!(live_conflict.code, "persistence_in_use");

    child.kill().expect("SIGKILL should terminate child");
    let _status = child.wait().expect("child should reap");

    let started = Instant::now();
    let mut restarted = LogBrewClient::builder("checkout-service", "1.2.3")
        .api_key("LOGBREW_API_KEY")
        .disk_queue(DiskQueueConfig::new(crash_dir.path()))
        .build()
        .expect("restart immediately after SIGKILL must reclaim lock without 30s stall");
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "lock recovery after process crash took too long: {:?}",
        started.elapsed()
    );
    assert_eq!(restarted.pending_events(), 1);
    let mut transport = RecordingTransport::always_accept();
    let response = restarted
        .flush(&mut transport)
        .expect("recovered event after crash should flush");
    assert_eq!(response.accepted_events, 1);
    assert_eq!(
        body_event_ids(&transport.sent_bodies()[0]),
        ["evt_from_crashed_process"]
    );
}
