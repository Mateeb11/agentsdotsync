//! The panel's side of the bridge (tray/BRIDGE.md): `glance_request` parses the request into a `control::Op` (the
//! allow-list: anything that isn't one is refused), adds the request id and forwards it to the control socket;
//! replies are always `{ok, result|error}`, never a thrown error.

use crate::control::{self, Op, SendError};
use serde_json::{json, Value};
use std::path::Path;

pub const NOT_RUNNING: &str = "AgentsDotSync service not running";

/// Parses `req` (a ControlRequest without id) and returns the op plus its request line with `id` set. Any `id` or
/// other unknown field the panel sent is dropped.
pub fn prepare(req: Value, id: u64) -> Result<(Op, String), String> {
    let op = serde_json::from_value::<Op>(req).map_err(|e| format!("request refused: {e}"))?;
    let line = control::request_line(id, &op);
    Ok((op, line))
}

/// The reply the panel sees for a raw service response line.
pub fn reply_from_line(line: &str) -> Value {
    let parsed: Value = match serde_json::from_str(line.trim()) {
        Ok(v) => v,
        Err(e) => return failure(&format!("bad reply from the service: {e}")),
    };
    if parsed.get("ok").and_then(Value::as_bool) == Some(true) {
        match parsed.get("result") {
            Some(r) => json!({ "ok": true, "result": r }),
            None => json!({ "ok": true }),
        }
    } else {
        failure(parsed.get("error").and_then(Value::as_str).unwrap_or("request failed"))
    }
}

pub fn failure(error: &str) -> Value {
    json!({ "ok": false, "error": error })
}

/// Blocking: prepare, send and wait (up to the op's timeout). Call off the main thread.
pub fn request(socket: &Path, req: Value, id: u64) -> Value {
    let (op, line) = match prepare(req, id) {
        Ok(x) => x,
        Err(e) => return failure(&e),
    };
    match control::exchange(socket, &line, op.timeout()) {
        Ok(reply) => reply_from_line(&reply),
        Err(SendError::Unreachable(_)) => failure(NOT_RUNNING),
        Err(SendError::Failed(e)) => failure(&e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};

    #[test]
    fn adds_id_and_keeps_fields() {
        let (op, line) = prepare(json!({"op":"startClaude","profile":"work","cwd":"/x","terminal":"cmux"}), 12).unwrap();
        assert_eq!(op, Op::StartClaude { profile: "work".into(), cwd: "/x".into(), terminal: Some("cmux".into()) });
        assert!(line.ends_with('\n'));
        let v: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(v, json!({"id":12,"op":"startClaude","profile":"work","cwd":"/x","terminal":"cmux"}));
        // `~` passes through unchanged: the service resolves it.
        let (_, line) = prepare(json!({"op":"startClaude","profile":"w","cwd":"~"}), 1).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&line).unwrap()["cwd"], json!("~"));
    }

    #[test]
    fn replaces_a_panel_supplied_id() {
        let (_, line) = prepare(json!({"op":"syncNow","id":999}), 3).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&line).unwrap(), json!({"id":3,"op":"syncNow"}));
    }

    #[test]
    fn allow_list() {
        let ok = [
            json!({"op":"startClaude","profile":"w","cwd":"/x"}),
            json!({"op":"chooseFolderAndStart","profile":"w"}),
            json!({"op":"syncNow"}),
            json!({"op":"pauseSync"}),
            json!({"op":"resumeSync"}),
            json!({"op":"openUi"}),
            json!({"op":"openUi","page":"/sync"}),
            json!({"op":"setTerminal","terminal":"cmux"}),
            json!({"op":"refresh"}),
        ];
        for req in ok {
            assert!(prepare(req.clone(), 1).is_ok(), "{req}");
        }
        for op in ["ping", "snapshot", "shutdown", "StartClaude", ""] {
            let err = prepare(json!({ "op": op }), 1).unwrap_err();
            assert!(err.starts_with("request refused: unknown variant"), "{op}: {err}");
        }
        // Missing required fields.
        for req in [json!({"op":"startClaude","profile":"w"}), json!({"op":"setTerminal"}), json!({"op":"chooseFolderAndStart"})] {
            let err = prepare(req.clone(), 1).unwrap_err();
            assert!(err.contains("missing field"), "{req}: {err}");
        }
        assert!(prepare(json!({"op": 5}), 1).is_err());
        assert!(prepare(json!({}), 1).is_err());
        assert!(prepare(json!("syncNow"), 1).is_err());
        assert!(prepare(Value::Null, 1).is_err());
    }

    #[test]
    fn reply_shapes() {
        assert_eq!(reply_from_line("{\"id\":1,\"ok\":true}\n"), json!({"ok":true}));
        assert_eq!(reply_from_line("{\"id\":1,\"ok\":true,\"result\":{\"a\":1}}"), json!({"ok":true,"result":{"a":1}}));
        assert_eq!(reply_from_line("{\"id\":1,\"ok\":false,\"error\":\"nope\"}"), json!({"ok":false,"error":"nope"}));
        assert_eq!(reply_from_line("{\"id\":1}"), json!({"ok":false,"error":"request failed"}));
        assert_eq!(reply_from_line("garbage")["ok"], json!(false));
    }

    #[test]
    fn refused_ops_never_reach_the_socket() {
        // The socket path doesn't exist: a refused op must report the refusal, not "not running".
        let r = request(Path::new("/tmp/ads-definitely-missing.sock"), json!({"op":"ping"}), 1);
        assert_eq!(r["ok"], json!(false));
        assert!(r["error"].as_str().unwrap().starts_with("request refused: unknown variant `ping`"), "{r}");
    }

    #[test]
    fn service_not_running() {
        let r = request(Path::new("/tmp/ads-definitely-missing.sock"), json!({"op":"syncNow"}), 1);
        assert_eq!(r, json!({"ok":false,"error":NOT_RUNNING}));
    }

    #[test]
    fn round_trip_over_a_real_socket() {
        use std::os::unix::net::UnixListener;
        let path = std::env::temp_dir().join(format!("ads-tray-bridge-{}.sock", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let listener = UnixListener::bind(&path).unwrap();
        let server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut line = String::new();
            BufReader::new(stream.try_clone().unwrap()).read_line(&mut line).unwrap();
            (&stream).write_all(b"{\"id\":41,\"ok\":true,\"result\":{\"started\":true}}\n").unwrap();
            line
        });
        let r = request(&path, json!({"op":"openUi","page":"/sync"}), 41);
        assert_eq!(r, json!({"ok":true,"result":{"started":true}}));
        assert_eq!(server.join().unwrap(), "{\"id\":41,\"op\":\"openUi\",\"page\":\"/sync\"}\n");
        let _ = std::fs::remove_file(&path);
    }
}
