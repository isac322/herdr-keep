//! End-to-end smoke test against a real machine:
//! `KEEP_SMOKE_HOST=127.0.0.1 KEEP_SMOKE_PORT=2222 KEEP_SMOKE_KEY=path-to-p256-key cargo run --example smoke`
//!
//! Pins the host key on first contact, starts a thread with a shell, waits until the
//! merged state lists it, renames it, attaches, types Korean text, checks the screen,
//! then deletes the thread.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use keep_mobile_core::*;
use russh::keys::signature::Signer;
use russh::keys::ssh_encoding::{Decode, Decoder};
use russh::keys::ssh_key::Signature;
use russh::keys::{Algorithm, EcdsaCurve, PrivateKey, decode_secret_key};

struct FileSigner(PrivateKey);

fn other(error: impl std::fmt::Display) -> CoreError {
    CoreError::Other {
        detail: error.to_string(),
    }
}

impl KeySigner for FileSigner {
    fn public_key_openssh(&self) -> Result<String, CoreError> {
        self.0.public_key().to_openssh().map_err(other)
    }

    fn sign(&self, data: Vec<u8>) -> Result<Vec<u8>, CoreError> {
        // The smoke uses a P-256 file key to mimic Android's DER output.
        let sig: Signature = self.0.try_sign(&data).map_err(other)?;
        let mut reader = Decoder::new(sig.as_bytes()).map_err(other)?;
        let r = Vec::<u8>::decode(&mut reader).map_err(other)?;
        let s = Vec::<u8>::decode(&mut reader).map_err(other)?;
        reader.finish(()).map_err(other)?;
        let mut der = vec![0x30, (4 + r.len() + s.len()) as u8, 0x02, r.len() as u8];
        der.extend(r);
        der.extend([0x02, s.len() as u8]);
        der.extend(s);
        Ok(der)
    }
}

struct L;
impl MachineListener for L {
    fn on_keepd(&self, info: KeepdInfo) {
        println!("keepd: {} {:?}", info.available, info.error);
    }
    fn on_disconnected(&self, reason: String) {
        println!("disconnected: {reason}");
    }
}
impl StateListener for L {
    fn on_changed(&self) {}
}

/// Merge the state until `found` gives an answer.
async fn until<R>(
    what: &str,
    state: &Arc<MachineState>,
    found: impl Fn(&[Session]) -> Option<R>,
) -> (Arc<HubView>, R) {
    for _ in 0..100 {
        let machine = MachineInput {
            conn_id: "smoke".into(),
            label: "Smoke".into(),
            online: true,
            keepd: true,
            state: state.clone(),
        };
        let view = derive_hub(None, vec![machine]).expect("a first state");
        if let Some(r) = found(&view.sessions()) {
            return (view, r);
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("never: {what}");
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
    fn on_closed(&self, end: TerminalEnd) {
        println!("closed: {end:?}");
    }
}

fn screen(frame: &TermFrame) -> impl Iterator<Item = String> {
    frame.lines.iter().map(|line| {
        let mut text = String::new();
        let mut col = 0;
        for run in &line.runs {
            // Runs drop blank cells, so a jump in columns is a gap on screen.
            text.extend(std::iter::repeat_n(' ', usize::from(run.col - col)));
            text.push_str(&run.text);
            col = run.col + run.width;
        }
        text
    })
}

fn main() {
    init_core();
    let env = |k: &str| std::env::var(k).expect(k);
    let key = decode_secret_key(
        &std::fs::read_to_string(env("KEEP_SMOKE_KEY")).unwrap(),
        None,
    )
    .unwrap();
    assert_eq!(
        key.algorithm(),
        Algorithm::Ecdsa {
            curve: EcdsaCurve::NistP256
        },
        "KEEP_SMOKE_KEY must be an ECDSA P-256 key"
    );
    let signer = Arc::new(FileSigner(key));
    let mut cfg = MachineConfig {
        host: env("KEEP_SMOKE_HOST"),
        port: env("KEEP_SMOKE_PORT").parse().unwrap(),
        user: std::env::var("USER").unwrap(),
        pinned_host_key: None,
        client_version: "smoke".into(),
    };
    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async move {
        let state = MachineState::new("Smoke".into(), Arc::new(L));
        let m = Machine::new(cfg.clone(), state.clone(), Arc::new(L));
        let fp = match m.clone().connect(signer.clone(), None).await {
            Err(CoreError::HostKeyUnknown { fingerprint }) => fingerprint,
            other => panic!(
                "expected HostKeyUnknown, got {:?}",
                other.map(|i| i.host_key_fingerprint)
            ),
        };
        println!("pinning {fp}");
        cfg.pinned_host_key = Some(fp);
        let m = Machine::new(cfg.clone(), state.clone(), Arc::new(L));
        let info = m.clone().connect(signer.clone(), None).await.unwrap();
        println!(
            "core {} {} keepd={} {:?} {:?}",
            info.core_name,
            info.core_version,
            info.keepd.available,
            info.keepd.version,
            info.keepd.error
        );
        m.clone().activate();
        let agents = m.clone().probe_agents(info.core_id.clone()).await;
        assert!(agents.contains(&"shell".to_string()), "{agents:?}");
        // The phone changes networks: what was asked of the old connection goes on over the new one.
        let old = m;
        let m = Machine::new(cfg, state.clone(), Arc::new(L));
        m.clone().connect(signer, None).await.unwrap();
        old.retire();
        m.clone().activate();
        old.clone().disconnect().await;
        let tab_id = old
            .new_thread(NewThread {
                core_id: info.core_id.clone(),
                mode: ThreadMode::Scratch,
                folder: String::new(),
                project_name: None,
                agent: "shell".into(),
                branch: String::new(),
            })
            .await
            .unwrap();
        let key = format!("{}/{tab_id}", info.core_id);
        let find = |sessions: &[Session]| sessions.iter().find(|s| s.key == key).cloned();
        let (view, addr) = until("the new thread's terminal", &state, |sessions| {
            Some(find(sessions)?.tabs.first()?.address.clone())
        })
        .await;
        println!("started {addr}");
        let rename = SessionCommand::Rename {
            title: Some("smoke".into()),
        };
        let session = find(&view.sessions()).unwrap();
        let run = m.clone().run_session(view.clone(), session.clone(), rename);
        run.await.unwrap();
        until("the new title", &state, |sessions| {
            find(sessions).filter(|s| s.title == "smoke")
        })
        .await;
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
            if screen(&s.snapshot()).any(|l| l == "keep-smoke 한글") {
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
        println!("--- screen ---");
        screen(&f).for_each(|line| println!("{line}"));
        println!("---");
        s.detach();
        let delete = m.clone().run_session(view, session, SessionCommand::Delete);
        delete.await.unwrap();
        until("the thread is gone", &state, |sessions| {
            find(sessions).is_none().then_some(())
        })
        .await;
        m.clone().disconnect().await;
        assert!(ok, "echoed line not found");
        println!("SMOKE OK");
    });
}
