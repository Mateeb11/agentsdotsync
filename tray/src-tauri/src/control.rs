//! Control socket client: one JSON request line out, one response line back (ControlRequest/ControlResponse in
//! `src/core/glance/types.ts`).

use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::time::Duration;

/// The ops the tray sends (a subset of ControlRequest).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum Op {
    /// `terminal: None` → the service's chosen terminal.
    StartClaude {
        profile: String,
        cwd: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        terminal: Option<String>,
    },
    /// The service shows a folder picker, then starts the profile there (cancel is not an error).
    ChooseFolderAndStart {
        profile: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        terminal: Option<String>,
    },
    SyncNow,
    PauseSync,
    ResumeSync,
    OpenUi {
        #[serde(skip_serializing_if = "Option::is_none")]
        page: Option<String>,
    },
    SetTerminal { terminal: String },
}

impl Op {
    /// How long to wait for the reply: the folder picker waits for the user, starting a terminal can take seconds.
    pub fn timeout(&self) -> Duration {
        match self {
            Op::ChooseFolderAndStart { .. } => Duration::from_secs(3_700),
            Op::StartClaude { .. } | Op::SyncNow => Duration::from_secs(120),
            _ => Duration::from_secs(10),
        }
    }
}

#[derive(Debug, Serialize)]
struct Request<'a> {
    id: u64,
    #[serde(flatten)]
    op: &'a Op,
}

#[derive(Debug, Deserialize)]
struct Response {
    #[serde(default)]
    ok: bool,
    #[serde(default)]
    error: Option<String>,
}

pub fn request_line(id: u64, op: &Op) -> String {
    let mut s = serde_json::to_string(&Request { id, op }).expect("request serializes");
    s.push('\n');
    s
}

/// Ok(()) when the service answered `ok: true`; Err(message) for connect/IO/timeout/parse errors or `ok: false`.
pub fn parse_response(line: &str) -> Result<(), String> {
    let r: Response = serde_json::from_str(line.trim()).map_err(|e| format!("bad reply: {e}"))?;
    if r.ok {
        Ok(())
    } else {
        Err(r.error.unwrap_or_else(|| "request failed".into()))
    }
}

pub fn send(socket: &Path, id: u64, op: &Op) -> Result<(), String> {
    let timeout = Some(op.timeout());
    let mut stream = UnixStream::connect(socket).map_err(|e| format!("service not reachable ({e})"))?;
    stream.set_read_timeout(timeout).map_err(|e| e.to_string())?;
    stream.set_write_timeout(timeout).map_err(|e| e.to_string())?;
    stream.write_all(request_line(id, op).as_bytes()).map_err(|e| e.to_string())?;
    let mut line = String::new();
    BufReader::new(stream).read_line(&mut line).map_err(|e| format!("no reply ({e})"))?;
    if line.is_empty() {
        return Err("service closed the connection".into());
    }
    parse_response(&line)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_json_shapes() {
        let start = Op::StartClaude { profile: "work".into(), cwd: "/tmp/a b".into(), terminal: None };
        assert_eq!(request_line(1, &start), "{\"id\":1,\"op\":\"startClaude\",\"profile\":\"work\",\"cwd\":\"/tmp/a b\"}\n");
        let start_in = Op::StartClaude { profile: "work".into(), cwd: "/tmp".into(), terminal: Some("ghostty".into()) };
        assert_eq!(request_line(6, &start_in), "{\"id\":6,\"op\":\"startClaude\",\"profile\":\"work\",\"cwd\":\"/tmp\",\"terminal\":\"ghostty\"}\n");
        let choose = Op::ChooseFolderAndStart { profile: "work".into(), terminal: None };
        assert_eq!(request_line(7, &choose), "{\"id\":7,\"op\":\"chooseFolderAndStart\",\"profile\":\"work\"}\n");
        let choose_in = Op::ChooseFolderAndStart { profile: "work".into(), terminal: Some("terminal".into()) };
        assert_eq!(request_line(8, &choose_in), "{\"id\":8,\"op\":\"chooseFolderAndStart\",\"profile\":\"work\",\"terminal\":\"terminal\"}\n");
        assert_eq!(request_line(9, &Op::PauseSync), "{\"id\":9,\"op\":\"pauseSync\"}\n");
        assert_eq!(request_line(10, &Op::ResumeSync), "{\"id\":10,\"op\":\"resumeSync\"}\n");
        assert_eq!(request_line(2, &Op::SyncNow), "{\"id\":2,\"op\":\"syncNow\"}\n");
        assert_eq!(request_line(5, &Op::SetTerminal { terminal: "ghostty".into() }), "{\"id\":5,\"op\":\"setTerminal\",\"terminal\":\"ghostty\"}\n");
        assert_eq!(request_line(3, &Op::OpenUi { page: None }), "{\"id\":3,\"op\":\"openUi\"}\n");
        assert_eq!(
            request_line(4, &Op::OpenUi { page: Some("/sync".into()) }),
            "{\"id\":4,\"op\":\"openUi\",\"page\":\"/sync\"}\n"
        );
    }

    #[test]
    fn folder_picker_waits_for_the_user() {
        assert!(Op::ChooseFolderAndStart { profile: "w".into(), terminal: None }.timeout() >= Duration::from_secs(3_600));
        assert_eq!(Op::PauseSync.timeout(), Duration::from_secs(10));
    }

    #[test]
    fn response_parsing() {
        assert_eq!(parse_response("{\"id\":1,\"ok\":true,\"result\":{}}\n"), Ok(()));
        assert_eq!(parse_response("{\"id\":1,\"ok\":false,\"error\":\"nope\"}"), Err("nope".into()));
        assert!(parse_response("garbage").is_err());
    }

    #[test]
    fn round_trip_over_a_real_socket() {
        use std::os::unix::net::UnixListener;
        let path = std::env::temp_dir().join(format!("ads-tray-test-{}.sock", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let listener = UnixListener::bind(&path).unwrap();
        let server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            (&stream).write_all(b"{\"id\":7,\"ok\":true}\n").unwrap();
            line
        });
        assert_eq!(send(&path, 7, &Op::SyncNow), Ok(()));
        assert_eq!(server.join().unwrap(), "{\"id\":7,\"op\":\"syncNow\"}\n");
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn missing_socket_is_an_error() {
        let err = send(Path::new("/tmp/ads-definitely-missing.sock"), 1, &Op::SyncNow).unwrap_err();
        assert!(err.starts_with("service not reachable"), "{err}");
    }
}
