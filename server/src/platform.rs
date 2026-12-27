//! OS abstraction layer for local IPC, detached daemon spawn, window hiding, and daemon stop.
//!
//! Keep macOS and Linux (`#[cfg(unix)]`) zero-cost and identical to the native UDS / POSIX paths.
//! Windows (`#[cfg(windows)]`) uses Tokio Named Pipes and Win32 process creation flags on a
//! best-effort / lower-maintenance-priority basis without impacting Unix code generation.

#[cfg(unix)]
mod imp {
    use serde_json::Value;
    use std::fs;
    use std::io;
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::process::CommandExt;
    use std::path::Path;
    use std::process::Command;
    use std::time::Duration;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    pub type LocalClientStream = tokio::net::UnixStream;
    pub type LocalServerStream = tokio::net::UnixStream;
    pub type LocalClientReadHalf = tokio::net::unix::OwnedReadHalf;
    pub type LocalClientWriteHalf = tokio::net::unix::OwnedWriteHalf;
    pub type LocalServerReadHalf = tokio::net::unix::OwnedReadHalf;
    pub type LocalServerWriteHalf = tokio::net::unix::OwnedWriteHalf;

    #[inline]
    pub fn split_client(stream: LocalClientStream) -> (LocalClientReadHalf, LocalClientWriteHalf) {
        stream.into_split()
    }

    #[inline]
    pub fn split_server(stream: LocalServerStream) -> (LocalServerReadHalf, LocalServerWriteHalf) {
        stream.into_split()
    }

    pub struct LocalListener(tokio::net::UnixListener);

    impl LocalListener {
        pub fn bind(path: &Path) -> io::Result<Self> {
            let _ = fs::remove_file(path);
            let listener = tokio::net::UnixListener::bind(path)?;
            let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
            Ok(Self(listener))
        }

        pub async fn accept(&mut self) -> io::Result<LocalServerStream> {
            let (stream, _) = self.0.accept().await?;
            Ok(stream)
        }
    }

    pub async fn connect_local(path: &Path) -> io::Result<LocalClientStream> {
        tokio::net::UnixStream::connect(path).await
    }

    pub fn cleanup_local_endpoint(path: &Path) {
        let _ = fs::remove_file(path);
    }

    pub fn configure_detached(cmd: &mut Command) {
        cmd.process_group(0);
    }

    pub fn configure_isolated_subprocess(cmd: &mut Command) {
        cmd.process_group(0);
    }

    pub fn kill_subprocess_tree(child: &mut std::process::Child) {
        let pid = child.id();
        if pid > 0 && pid <= i32::MAX as u32 {
            unsafe extern "C" {
                fn kill(pid: i32, sig: i32) -> i32;
            }
            const SIGKILL: i32 = 9;
            unsafe {
                let _ = kill(-(pid as i32), SIGKILL);
            }
        }
        let _ = child.kill();
    }

    #[inline]
    pub fn hide_window(_cmd: &mut Command) {}

    #[inline]
    pub fn hide_window_async(_cmd: &mut tokio::process::Command) {}

    pub fn is_process_alive(pid: u32) -> bool {
        if pid == 0 || pid > i32::MAX as u32 {
            return false;
        }
        unsafe extern "C" {
            fn kill(pid: i32, sig: i32) -> i32;
        }
        const EPERM: i32 = 1;
        // Signal 0 probes existence without delivering a signal; EPERM still means the PID exists.
        (unsafe { kill(pid as i32, 0) == 0 })
            || io::Error::last_os_error().raw_os_error() == Some(EPERM)
    }

    pub async fn stop_daemon(sock_path: &Path, ws_json_path: &Path, pid_path: &Path) -> i32 {
        let pid_opt = fs::read_to_string(pid_path)
            .ok()
            .and_then(|s| s.trim().parse::<i32>().ok())
            .or_else(|| {
                fs::read_to_string(ws_json_path)
                    .ok()
                    .and_then(|s| serde_json::from_str::<Value>(s.trim()).ok())
                    .and_then(|v| v.get("pid").and_then(|x| x.as_i64()))
                    .map(|n| n as i32)
            });

        let mut stopped_via_ipc = false;
        if let Ok(mut stream) = connect_local(sock_path).await {
            if stream
                .write_all(b"{\"type\":\"daemon_shutdown\"}\n")
                .await
                .is_ok()
            {
                let _ = stream.flush().await;
                let mut reader = BufReader::new(&mut stream);
                let mut line = String::new();
                let _ =
                    tokio::time::timeout(Duration::from_secs(1), reader.read_line(&mut line)).await;
            }
            drop(stream);
            for _ in 0..40 {
                tokio::time::sleep(Duration::from_millis(50)).await;
                if connect_local(sock_path).await.is_err() {
                    stopped_via_ipc = true;
                    break;
                }
            }
        }

        if !stopped_via_ipc || connect_local(sock_path).await.is_ok() {
            if let Some(pid) = pid_opt {
                let _ = Command::new("kill")
                    .arg("-TERM")
                    .arg(pid.to_string())
                    .status();
                for _ in 0..40 {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    if !sock_path.exists() {
                        break;
                    }
                }
            }
        }
        let _ = fs::remove_file(ws_json_path);
        let _ = fs::remove_file(sock_path);
        let _ = fs::remove_file(pid_path);
        0
    }
}

#[cfg(windows)]
mod imp {
    use serde_json::Value;
    use std::fs;
    use std::io;
    use std::os::windows::process::CommandExt;
    use std::path::{Path, PathBuf};
    use std::process::{Command, Stdio};
    use std::time::Duration;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::windows::named_pipe::{
        ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions,
    };

    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const ERROR_PIPE_BUSY: i32 = 231;

    pub type LocalClientStream = NamedPipeClient;
    pub type LocalServerStream = NamedPipeServer;
    pub type LocalClientReadHalf = tokio::io::ReadHalf<LocalClientStream>;
    pub type LocalClientWriteHalf = tokio::io::WriteHalf<LocalClientStream>;
    pub type LocalServerReadHalf = tokio::io::ReadHalf<LocalServerStream>;
    pub type LocalServerWriteHalf = tokio::io::WriteHalf<LocalServerStream>;

    #[inline]
    pub fn split_client(stream: LocalClientStream) -> (LocalClientReadHalf, LocalClientWriteHalf) {
        tokio::io::split(stream)
    }

    #[inline]
    pub fn split_server(stream: LocalServerStream) -> (LocalServerReadHalf, LocalServerWriteHalf) {
        tokio::io::split(stream)
    }

    pub struct LocalListener {
        path: PathBuf,
        next: NamedPipeServer,
    }

    impl LocalListener {
        pub fn bind(path: &Path) -> io::Result<Self> {
            let next = ServerOptions::new()
                .first_pipe_instance(true)
                .reject_remote_clients(true)
                .create(path)?;
            Ok(Self {
                path: path.to_path_buf(),
                next,
            })
        }

        pub async fn accept(&mut self) -> io::Result<LocalServerStream> {
            self.next.connect().await?;
            let mut last_err = None;
            for attempt in 0..5 {
                match ServerOptions::new()
                    .reject_remote_clients(true)
                    .create(&self.path)
                {
                    Ok(replacement) => {
                        return Ok(std::mem::replace(&mut self.next, replacement));
                    }
                    Err(e) => {
                        last_err = Some(e);
                        if attempt < 4 {
                            tokio::time::sleep(Duration::from_millis(50)).await;
                        }
                    }
                }
            }
            Err(last_err
                .unwrap_or_else(|| io::Error::other("failed to create named pipe instance")))
        }
    }

    pub async fn connect_local(path: &Path) -> io::Result<LocalClientStream> {
        for attempt in 0..25 {
            match ClientOptions::new().open(path) {
                Ok(client) => return Ok(client),
                Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY) && attempt < 24 => {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                Err(e) => return Err(e),
            }
        }
        ClientOptions::new().open(path)
    }

    #[inline]
    pub fn cleanup_local_endpoint(_path: &Path) {}

    pub fn configure_detached(cmd: &mut Command) {
        use std::ffi::c_void;
        use std::os::windows::io::AsRawHandle;

        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn SetHandleInformation(hObject: *mut c_void, dwMask: u32, dwFlags: u32) -> i32;
        }
        const HANDLE_FLAG_INHERIT: u32 = 0x0000_0001;
        // Stop detached `serve` from holding a parent process's stdout/stderr pipes open on Windows.
        for h in [
            std::io::stdin().as_raw_handle(),
            std::io::stdout().as_raw_handle(),
            std::io::stderr().as_raw_handle(),
        ] {
            if !h.is_null() {
                unsafe {
                    let _ = SetHandleInformation(h, HANDLE_FLAG_INHERIT, 0);
                }
            }
        }
        cmd.creation_flags(CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW);
    }

    #[inline]
    pub fn hide_window(cmd: &mut Command) {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    #[inline]
    pub fn hide_window_async(cmd: &mut tokio::process::Command) {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    #[inline]
    pub fn configure_isolated_subprocess(cmd: &mut Command) {
        cmd.creation_flags(CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW);
    }

    pub fn kill_subprocess_tree(child: &mut std::process::Child) {
        let _ = child.kill();
    }

    pub fn is_process_alive(pid: u32) -> bool {
        if pid == 0 {
            return false;
        }
        use std::ffi::c_void;
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn OpenProcess(
                dwDesiredAccess: u32,
                bInheritHandle: i32,
                dwProcessId: u32,
            ) -> *mut c_void;
            fn GetExitCodeProcess(hProcess: *mut c_void, lpExitCode: *mut u32) -> i32;
            fn CloseHandle(hObject: *mut c_void) -> i32;
        }
        const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
        const STILL_ACTIVE: u32 = 259;
        unsafe {
            let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if h.is_null() {
                return false;
            }
            let mut code: u32 = 0;
            let ok = GetExitCodeProcess(h, &mut code) != 0;
            let _ = CloseHandle(h);
            ok && code == STILL_ACTIVE
        }
    }

    pub async fn stop_daemon(sock_path: &Path, ws_json_path: &Path, pid_path: &Path) -> i32 {
        let pid_opt = fs::read_to_string(pid_path)
            .ok()
            .and_then(|s| s.trim().parse::<i32>().ok())
            .or_else(|| {
                fs::read_to_string(ws_json_path)
                    .ok()
                    .and_then(|s| serde_json::from_str::<Value>(s.trim()).ok())
                    .and_then(|v| v.get("pid").and_then(|x| x.as_i64()))
                    .map(|n| n as i32)
            });

        if let Ok(mut stream) = connect_local(sock_path).await {
            if stream
                .write_all(b"{\"type\":\"daemon_shutdown\"}\n")
                .await
                .is_ok()
            {
                let _ = stream.flush().await;
                let mut reader = BufReader::new(&mut stream);
                let mut line = String::new();
                let _ =
                    tokio::time::timeout(Duration::from_secs(1), reader.read_line(&mut line)).await;
            }
            drop(stream);
            for _ in 0..40 {
                tokio::time::sleep(Duration::from_millis(50)).await;
                if connect_local(sock_path).await.is_err() {
                    break;
                }
            }
        }

        let fallback_pid = if connect_local(sock_path).await.is_ok() {
            pid_opt
        } else {
            None
        };
        if let Some(pid) = fallback_pid {
            let mut cmd = Command::new("taskkill");
            cmd.args(["/PID", &pid.to_string(), "/F"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            hide_window(&mut cmd);
            let _ = cmd.status();
            for _ in 0..20 {
                tokio::time::sleep(Duration::from_millis(50)).await;
                if connect_local(sock_path).await.is_err() {
                    break;
                }
            }
        }

        let _ = fs::remove_file(ws_json_path);
        let _ = fs::remove_file(pid_path);
        0
    }
}

pub use imp::*;

#[cfg(test)]
pub(crate) fn test_local_endpoint(dir: &std::path::Path, name: &str) -> std::path::PathBuf {
    #[cfg(unix)]
    {
        dir.join(name)
    }
    #[cfg(windows)]
    {
        let suffix = dir.file_name().expect("test directory").to_string_lossy();
        std::path::PathBuf::from(format!(
            r"\\.\pipe\herdr-keepd-test-{}-{suffix}-{name}",
            std::process::id(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    #[tokio::test]
    async fn local_ipc_echo_round_trip() {
        let dir = tempfile::tempdir().expect("tempdir");
        let endpoint = test_local_endpoint(dir.path(), "ipc.sock");

        let mut listener = LocalListener::bind(&endpoint).expect("bind local listener");
        let server_task = tokio::spawn(async move {
            let stream = listener.accept().await.expect("accept client");
            let (r, mut w) = split_server(stream);
            let mut reader = BufReader::new(r);
            let mut line = String::new();
            reader.read_line(&mut line).await.expect("read line");
            w.write_all(line.as_bytes()).await.expect("write echo");
            w.flush().await.expect("flush echo");
        });

        let client = connect_local(&endpoint).await.expect("connect local");
        let (cr, mut cw) = split_client(client);
        cw.write_all(b"ping\n").await.expect("write ping");
        cw.flush().await.expect("flush ping");
        let mut creader = BufReader::new(cr);
        let mut resp = String::new();
        creader.read_line(&mut resp).await.expect("read pong");
        assert_eq!(resp, "ping\n");

        server_task.await.expect("server task");
        cleanup_local_endpoint(&endpoint);
    }
}
