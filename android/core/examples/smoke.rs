//! End-to-end smoke test against a real machine:
//! `KEEP_SMOKE_HOST=127.0.0.1 KEEP_SMOKE_PORT=2222 KEEP_SMOKE_KEY=path cargo run --example smoke`
//!
//! Pins the host key on first contact, starts a shell terminal, attaches,
//! types Korean text, checks the screen, then kills the terminal.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use keep_mobile_core::*;

struct L;
impl MachineListener for L {
    fn on_hc_event(&self, json: String) {
        if !json.contains("heartbeat") {
            println!("hc event: {}", &json[..json.len().min(160)]);
        }
    }
    fn on_keep_event(&self, json: String) {
        println!("keep event: {}", &json[..json.len().min(160)]);
    }
    fn on_disconnected(&self, reason: String) {
        println!("disconnected: {reason}");
    }
}

#[derive(Default)]
struct T(AtomicUsize);
impl TerminalListener for T {
    fn on_frame(&self) {
        self.0.fetch_add(1, Ordering::SeqCst);
    }
    fn on_title(&self, title: String) {
        println!("title: {title}");
    }
    fn on_bell(&self) {}
    fn on_closed(&self, reason: String) {
        println!("closed: {reason}");
    }
}

fn main() {
    init_core();
    let env = |k: &str| std::env::var(k).expect(k);
    let key = std::fs::read_to_string(env("KEEP_SMOKE_KEY")).unwrap();
    let mut cfg = MachineConfig {
        host: env("KEEP_SMOKE_HOST"),
        port: env("KEEP_SMOKE_PORT").parse().unwrap(),
        user: std::env::var("USER").unwrap(),
        private_key_openssh: key,
        pinned_host_key: None,
        client_version: "smoke".into(),
    };
    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async move {
        let m = Machine::new(cfg.clone(), Arc::new(L));
        let fp = match m.clone().connect().await {
            Err(CoreError::HostKeyUnknown { fingerprint }) => fingerprint,
            other => panic!(
                "expected HostKeyUnknown, got {:?}",
                other.map(|i| i.host_key_fingerprint)
            ),
        };
        println!("pinning {fp}");
        cfg.pinned_host_key = Some(fp);
        let m = Machine::new(cfg, Arc::new(L));
        let info = m.clone().connect().await.unwrap();
        println!(
            "core {} {} keepd={} {:?} {:?}",
            info.core_name,
            info.core_version,
            info.keepd_available,
            info.keepd_version,
            info.keepd_error
        );
        let snap = m
            .clone()
            .keep_call("state.snapshot".into(), "{}".into())
            .await
            .unwrap();
        println!("keep snapshot bytes: {}", snap.len());
        let run = m
            .clone()
            .hc_call("terminal.run".into(), r#"{"argv":[],"keep":false}"#.into())
            .await
            .unwrap();
        let run: serde_json::Value = serde_json::from_str(&run).unwrap();
        let addr = run
            .pointer("/terminal/address")
            .or_else(|| run.pointer("/record/address"))
            .or_else(|| run.get("address"))
            .and_then(|v| v.as_str())
            .unwrap_or_else(|| panic!("no address in {run}"))
            .to_owned();
        println!("started {addr}");
        let tl = Arc::new(T::default());
        let theme = TermTheme {
            fg: 0xffe6e6e6,
            bg: 0xff0b0d10,
            cursor: 0xffffffff,
            palette: (0..16).map(|i| 0xff000000 | (i * 0x111111)).collect(),
        };
        let s = m
            .clone()
            .attach(
                AttachRequest {
                    terminal: addr.clone(),
                    cols: 60,
                    rows: 20,
                    observe: false,
                    resumed: false,
                },
                theme,
                tl.clone(),
            )
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(1500)).await;
        s.send_text("echo keep-smoke 한글\n".into(), false, false);
        let mut ok = false;
        for _ in 0..50 {
            tokio::time::sleep(Duration::from_millis(100)).await;
            if s.text(200).lines().any(|l| l.trim() == "keep-smoke 한글") {
                ok = true;
                break;
            }
        }
        let f = s.snapshot();
        println!(
            "frame {}x{} frames={} cursor=({},{})",
            f.cols,
            f.rows,
            tl.0.load(Ordering::SeqCst),
            f.cursor_row,
            f.cursor_col
        );
        println!("--- screen ---\n{}\n---", s.text(30));
        s.detach();
        m.clone()
            .hc_call(
                "terminal.kill".into(),
                format!(r#"{{"terminal":"{addr}"}}"#),
            )
            .await
            .unwrap();
        m.clone().disconnect().await;
        assert!(ok, "echoed line not found");
        println!("SMOKE OK");
    });
}
