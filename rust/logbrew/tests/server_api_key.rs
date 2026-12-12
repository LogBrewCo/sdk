//! Server API key resolution. Each environment case runs in a child test process.
#![cfg(test)]
#![cfg(feature = "http")]
use logbrew::{HttpTransport, HttpTransportConfig, LogBrewClient, LogEvent};
use std::env;
use std::io::{BufRead as _, BufReader, Read as _, Write as _};
use std::net::TcpListener;
use std::process::Command;
use std::thread;

const CASE_VARIABLE: &str = "LOGBREW_SERVER_API_KEY_TEST_CASE";

/// Sends 1 event to a local intake that answers HTTP 202, and returns the
/// authorization header and body that the intake received.
fn sent_request(explicit_key: Option<&str>) -> (String, String) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}/v1/events", listener.local_addr().unwrap());
    let intake = thread::spawn(move || {
        let mut reader = BufReader::new(listener.accept().unwrap().0);
        let (mut authorization, mut content_length) = (String::new(), 0);
        loop {
            let mut line = String::new();
            if reader.read_line(&mut line).unwrap() == 0 || line.trim_end().is_empty() {
                break;
            }
            if let Some((name, value)) = line.trim_end().split_once(": ") {
                match name.to_ascii_lowercase().as_str() {
                    "authorization" => value.clone_into(&mut authorization),
                    "content-length" => content_length = value.parse().unwrap(),
                    _ => {}
                }
            }
        }
        let mut body = vec![0; content_length];
        reader.read_exact(&mut body).unwrap();
        reader
            .get_mut()
            .write_all(b"HTTP/1.1 202 Accepted\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
            .unwrap();
        (authorization, String::from_utf8(body).unwrap())
    });

    let default_builder = LogBrewClient::builder("logbrew-rust-test", "1.0.0");
    let builder = match explicit_key {
        Some(key) => default_builder.api_key(key),
        None => default_builder,
    };
    let mut client = builder.build().unwrap();
    client
        .log(
            "evt_server_key_001",
            "2026-11-27T10:00:00Z",
            LogEvent::new("first event", "info"),
        )
        .unwrap();
    let mut transport = HttpTransport::new(HttpTransportConfig {
        endpoint,
        ..HttpTransportConfig::default()
    })
    .unwrap();
    assert_eq!(client.flush(&mut transport).unwrap().status_code, 202);
    intake.join().unwrap()
}

fn run_case(case: &str, server_api_key: &str) {
    let output = Command::new(env::current_exe().unwrap())
        .args(["--exact", "server_api_key_resolution", "--nocapture"])
        .env(CASE_VARIABLE, case)
        .env("LOGBREW_SERVER_API_KEY", server_api_key)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{case} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn server_api_key_resolution() {
    match env::var(CASE_VARIABLE).ok().as_deref() {
        Some("with_env_key") => {
            let (authorization, body) = sent_request(None);
            assert_eq!(authorization, "Bearer env-server-key");
            assert!(body.contains("\"evt_server_key_001\""), "{body}");
            let (explicit_authorization, _) = sent_request(Some(" explicit-key\r\n"));
            assert_eq!(explicit_authorization, "Bearer explicit-key");
        }
        Some("missing_key") => {
            let error = LogBrewClient::builder("logbrew-rust-test", "1.0.0")
                .build()
                .unwrap_err();
            assert_eq!(error.code, "config_error");
            assert!(
                error.message.contains("LOGBREW_SERVER_API_KEY"),
                "{}",
                error.message
            );
        }
        Some(other) => panic!("unknown case {other}"),
        None => {
            for (case, server_api_key) in [
                ("with_env_key", " env-server-key\n"),
                ("missing_key", " \n"),
            ] {
                run_case(case, server_api_key);
            }
        }
    }
}
