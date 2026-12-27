use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::io::{self, Read};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{Arc, mpsc};
use std::time::{Duration, Instant};

use serde_json::{Map, Value};
use tokio::sync::watch;
use tokio::time::{self, MissedTickBehavior};

use crate::core_client::CoreClient;
use crate::domain::path::{expand_tilde_nonempty, is_scratch_folder};
use crate::domain::settings::resolve_project_auto_fetch_minutes;
use crate::platform::{configure_isolated_subprocess, kill_subprocess_tree};
use crate::store::Store;

use super::fs_api::{resolve_main_repo_root, resolve_upstream_default_ref};
use super::git_cmd::{GIT_SAFE_PREFIX, run_git_blocking};

const TICK: Duration = Duration::from_secs(60);
const FETCH_TIMEOUT: Duration = Duration::from_secs(120);
const GIT_QUERY_TIMEOUT: Duration = Duration::from_secs(3);
const MINUTE_MS: i64 = 60_000;

#[derive(Default)]
struct AutoFetchState {
    last_attempt: HashMap<String, i64>,
}

pub(super) fn spawn_auto_fetch_loop(
    store: Arc<Store>,
    core_client: Arc<CoreClient>,
    mut shutdown: watch::Receiver<bool>,
) {
    tokio::spawn(async move {
        let started = time::Instant::now();
        let mut ticks = time::interval_at(started + TICK, TICK);
        ticks.set_missed_tick_behavior(MissedTickBehavior::Skip);
        let mut state = AutoFetchState::default();
        let now_ms = move || started.elapsed().as_millis() as i64;
        loop {
            tokio::select! {
                biased;
                _ = shutdown.wait_for(|stopping| *stopping) => break,
                _ = ticks.tick() => {}
            }
            let folders = core_client
                .snapshot()
                .await
                .spaces
                .iter()
                .filter(|space| space.machine.is_none())
                .map(|space| space.folder.clone())
                .collect();
            run_auto_fetch_sweep(&store, folders, &mut state, now_ms, &shutdown).await;
        }
    });
}

async fn run_auto_fetch_sweep(
    store: &Store,
    folders_from_spaces: Vec<String>,
    state: &mut AutoFetchState,
    now_ms: impl Fn() -> i64 + Send + 'static,
    shutdown: &watch::Receiver<bool>,
) {
    if *shutdown.borrow() {
        return;
    }
    let (projects, settings) = match store.list_projects().and_then(|projects| {
        store
            .get_settings_map()
            .map(|settings| (projects, settings))
    }) {
        Ok(inputs) => inputs,
        Err(error) => {
            tracing::warn!(%error, "could not read Git auto-fetch inputs");
            return;
        }
    };
    let folders = folders_from_spaces
        .into_iter()
        .chain(projects.into_values().map(|project| project.folder))
        .collect::<BTreeSet<_>>();
    if folders.is_empty() {
        return;
    }
    let shutdown = shutdown.clone();
    let mut sweep_state = std::mem::take(state);
    match tokio::task::spawn_blocking(move || {
        let repositories = collect_repo_intervals(folders, &settings, &shutdown);
        run_due_fetches(
            repositories,
            &mut sweep_state,
            now_ms,
            &shutdown,
            fetch_default_remote,
        );
        sweep_state
    })
    .await
    {
        Ok(sweep_state) => *state = sweep_state,
        Err(error) => tracing::warn!(%error, "Git auto-fetch sweep failed"),
    }
}

fn collect_repo_intervals(
    folders: BTreeSet<String>,
    settings: &Map<String, Value>,
    shutdown: &watch::Receiver<bool>,
) -> BTreeMap<String, u64> {
    let mut repositories = BTreeMap::<String, u64>::new();
    for folder in folders {
        if *shutdown.borrow() {
            break;
        }
        let Some(path) = expand_tilde_nonempty(&folder) else {
            continue;
        };
        if !path.is_dir() || is_scratch_folder(&folder, settings) {
            continue;
        }
        let Ok((root, _)) = resolve_main_repo_root(&path) else {
            continue;
        };
        let Some(minutes) = resolve_project_auto_fetch_minutes(settings, &[&folder, &root]) else {
            continue;
        };
        repositories
            .entry(root)
            .and_modify(|interval| *interval = (*interval).min(minutes))
            .or_insert(minutes);
    }
    repositories
}

fn run_due_fetches(
    repositories: BTreeMap<String, u64>,
    state: &mut AutoFetchState,
    now_ms: impl Fn() -> i64,
    shutdown: &watch::Receiver<bool>,
    fetch: impl Fn(&Path) -> Option<io::Result<()>>,
) {
    for (repo, minutes) in repositories {
        if *shutdown.borrow() {
            break;
        }
        let now = now_ms();
        if state
            .last_attempt
            .get(&repo)
            .is_some_and(|&last| now.saturating_sub(last) < minutes as i64 * MINUTE_MS)
        {
            continue;
        }
        if let Some(result) = fetch(Path::new(&repo)) {
            if let Err(error) = result {
                tracing::warn!(%repo, %error, "Git auto-fetch failed");
            }
            state.last_attempt.insert(repo, now);
        }
    }
}

fn default_remote(repo: &Path) -> Option<String> {
    if let Some((_, short_ref)) = resolve_upstream_default_ref(repo) {
        return short_ref.split_once('/').map(|(name, _)| name.to_owned());
    }
    let output = run_git_blocking(Some(repo), &["remote"], GIT_QUERY_TIMEOUT).ok()?;
    let remotes = String::from_utf8_lossy(&output.stdout);
    ["upstream", "origin"]
        .into_iter()
        .find(|name| remotes.lines().any(|remote| remote == *name))
        .map(str::to_owned)
}

fn fetch_default_remote(repo: &Path) -> Option<io::Result<()>> {
    let remote = default_remote(repo)?;
    Some(run_fetch(repo, &remote))
}

fn run_fetch(repo: &Path, remote: &str) -> io::Result<()> {
    // Use a child-specific environment: other Git commands retain the user's SSH settings.
    let mut cmd = Command::new("git");
    cmd.args(GIT_SAFE_PREFIX)
        .args(["fetch", "--prune", "--", remote])
        .current_dir(repo)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("SSH_ASKPASS_REQUIRE", "never");
    if std::env::var_os("GIT_SSH_COMMAND").is_none()
        && run_git_blocking(
            Some(repo),
            &["config", "--get", "core.sshCommand"],
            GIT_QUERY_TIMEOUT,
        )
        .is_err()
    {
        cmd.env("GIT_SSH_COMMAND", "ssh -o BatchMode=yes");
    }
    configure_isolated_subprocess(&mut cmd);

    let mut child = cmd.spawn()?;
    let mut stderr = child.stderr.take().expect("Git stderr is piped");
    let (stderr_tx, stderr_rx) = mpsc::channel();
    let _ = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = stderr.read_to_end(&mut bytes);
        let _ = stderr_tx.send(bytes);
    });
    let deadline = Instant::now() + FETCH_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if !remaining.is_zero() {
                    std::thread::sleep(remaining.min(Duration::from_millis(25)));
                    continue;
                }
                kill_subprocess_tree(&mut child);
                let _ = child.wait();
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "git fetch timed out after 120s",
                ));
            }
            Err(error) => {
                kill_subprocess_tree(&mut child);
                let _ = child.wait();
                return Err(error);
            }
        }
    };
    if status.success() {
        return Ok(());
    }
    let stderr = stderr_rx
        .recv_timeout(deadline.saturating_duration_since(Instant::now()))
        .unwrap_or_default();
    let stderr = String::from_utf8_lossy(&stderr);
    Err(io::Error::other(format!(
        "git fetch exited with {status}: {}",
        stderr.trim()
    )))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::path::clean_display_path;
    use crate::protocol::domain::ProjectRecord;
    use serde_json::json;
    use std::path::PathBuf;
    use tempfile::TempDir;

    fn git(repo: &Path, args: &[&str]) -> String {
        let output = run_git_blocking(Some(repo), args, Duration::from_secs(10)).unwrap();
        String::from_utf8_lossy(&output.stdout).trim().to_owned()
    }

    struct Repo {
        root: TempDir,
        primary: PathBuf,
        publisher: PathBuf,
        remote: String,
    }

    impl Repo {
        fn new() -> Self {
            let root = TempDir::new().unwrap();
            let remote = clean_display_path(&root.path().join("remote.git"));
            git(root.path(), &["init", "--bare", "-b", "main", &remote]);
            git(root.path(), &["clone", &remote, "publisher"]);
            let publisher = root.path().join("publisher");
            git(&publisher, &["symbolic-ref", "HEAD", "refs/heads/main"]);
            git(&publisher, &["config", "user.name", "Fetch Test"]);
            git(&publisher, &["config", "user.email", "fetch@example.test"]);
            let primary = root.path().join("primary");
            let repo = Self {
                root,
                primary,
                publisher,
                remote,
            };
            repo.push();
            git(repo.root.path(), &["clone", &repo.remote, "primary"]);
            repo
        }

        fn push(&self) -> String {
            git(
                &self.publisher,
                &["commit", "--allow-empty", "--no-gpg-sign", "-m", "advance"],
            );
            git(
                &self.publisher,
                &["-c", "push.gpgSign=false", "push", "origin", "main"],
            );
            git(&self.publisher, &["rev-parse", "HEAD"])
        }

        fn origin_main(&self) -> String {
            git(&self.primary, &["rev-parse", "refs/remotes/origin/main"])
        }
    }

    fn register(store: &Store, path: &Path, archived_at: Option<i64>) -> String {
        let folder = clean_display_path(path);
        let project = ProjectRecord {
            key: folder.clone(),
            folder: folder.clone(),
            machine: None,
            name: "Auto fetch test".into(),
            custom_name: false,
            color: None,
            custom_color: false,
            favicon_path: String::new(),
            favicon_checked_at: 0,
            icon: None,
            sort_order: 0,
            created_at: 0,
            updated_at: 0,
            archived_at,
        };
        store.upsert_project(&project).unwrap();
        folder
    }

    fn set_settings(store: &Store, settings: Value) {
        store
            .update_settings_patch(settings.as_object().unwrap())
            .unwrap();
    }

    async fn sweep(store: &Store, state: &mut AutoFetchState, time_ms: i64) {
        let (_stop, shutdown) = watch::channel(false);
        run_auto_fetch_sweep(store, vec![], state, move || time_ms, &shutdown).await;
    }

    #[tokio::test]
    async fn fetches_registered_project_at_its_interval() {
        let repo = Repo::new();
        let store = Store::open_in_memory().unwrap();
        register(&store, &repo.primary, None);
        let mut state = AutoFetchState::default();

        let first = repo.push();
        sweep(&store, &mut state, 0).await;
        assert_eq!(repo.origin_main(), first);

        let second = repo.push();
        sweep(&store, &mut state, 15 * MINUTE_MS - 1).await;
        assert_eq!(repo.origin_main(), first);
        sweep(&store, &mut state, 15 * MINUTE_MS).await;
        assert_eq!(repo.origin_main(), second);
    }

    #[tokio::test]
    async fn respects_global_off_project_off_and_custom_with_global_off() {
        let repo = Repo::new();
        let store = Store::open_in_memory().unwrap();
        let folder = register(&store, &repo.primary, None);
        let mut state = AutoFetchState::default();
        let original = repo.origin_main();
        let updated = repo.push();

        set_settings(&store, json!({"gitAutoFetchMinutes": 0}));
        sweep(&store, &mut state, 0).await;
        assert_eq!(repo.origin_main(), original);

        set_settings(
            &store,
            json!({
                "gitAutoFetchMinutes": 15,
                "projectGitAutoFetchOverrides": { (folder.clone()): {"mode": "off"} }
            }),
        );
        sweep(&store, &mut state, MINUTE_MS).await;
        assert_eq!(repo.origin_main(), original);

        set_settings(
            &store,
            json!({
                "gitAutoFetchMinutes": 0,
                "projectGitAutoFetchOverrides": { (folder): {"mode": "custom", "minutes": 5} }
            }),
        );
        sweep(&store, &mut state, 2 * MINUTE_MS).await;
        assert_eq!(repo.origin_main(), updated);
    }

    #[tokio::test]
    async fn linked_worktrees_share_one_attempt_at_the_shortest_enabled_interval() {
        let repo = Repo::new();
        let store = Store::open_in_memory().unwrap();
        let main = register(&store, &repo.primary, None);
        let worktree = repo.root.path().join("linked");
        git(
            &repo.primary,
            &[
                "worktree",
                "add",
                "-b",
                "topic",
                &clean_display_path(&worktree),
            ],
        );
        let linked = register(&store, &worktree, None);
        set_settings(
            &store,
            json!({
                "gitAutoFetchMinutes": 30,
                "projectGitAutoFetchOverrides": { (linked.clone()): {"mode": "custom", "minutes": 5} }
            }),
        );
        let (stop, shutdown) = watch::channel(false);
        let repositories = collect_repo_intervals(
            BTreeSet::from([main, linked.clone()]),
            &store.get_settings_map().unwrap(),
            &shutdown,
        );
        let root = clean_display_path(&repo.primary.canonicalize().unwrap());
        assert_eq!(repositories, BTreeMap::from([(root.clone(), 5)]));

        let mut state = AutoFetchState::default();
        let first = repo.push();
        run_auto_fetch_sweep(&store, vec![linked], &mut state, || 0, &shutdown).await;
        assert_eq!(state.last_attempt, HashMap::from([(root, 0)]));
        assert_eq!(repo.origin_main(), first);
        let second = repo.push();
        sweep(&store, &mut state, 5 * MINUTE_MS - 1).await;
        assert_eq!(repo.origin_main(), first);
        sweep(&store, &mut state, 5 * MINUTE_MS).await;
        assert_eq!(repo.origin_main(), second);
        drop(stop);
    }

    #[tokio::test]
    async fn linked_space_inherits_main_project_off_unless_it_has_own_override() {
        let repo = Repo::new();
        let store = Store::open_in_memory().unwrap();
        let main = register(&store, &repo.primary, None);
        let linked = clean_display_path(&repo.root.path().join("linked"));
        git(&repo.primary, &["worktree", "add", "-b", "topic", &linked]);
        let original = repo.origin_main();
        let updated = repo.push();
        let (_stop, shutdown) = watch::channel(false);
        let mut state = AutoFetchState::default();

        set_settings(
            &store,
            json!({
                "projectGitAutoFetchOverrides": { (main.clone()): {"mode": "off"} }
            }),
        );
        run_auto_fetch_sweep(&store, vec![linked.clone()], &mut state, || 0, &shutdown).await;
        assert_eq!(repo.origin_main(), original);

        set_settings(
            &store,
            json!({
                "projectGitAutoFetchOverrides": {
                    (main): {"mode": "off"},
                    (linked.clone()): {"mode": "custom", "minutes": 5}
                }
            }),
        );
        run_auto_fetch_sweep(&store, vec![linked], &mut state, || MINUTE_MS, &shutdown).await;
        assert_eq!(repo.origin_main(), updated);
    }

    #[tokio::test]
    async fn only_fetches_the_default_remote_even_with_other_remotes() {
        let repo = Repo::new();
        let store = Store::open_in_memory().unwrap();
        register(&store, &repo.primary, None);
        let missing = clean_display_path(&repo.root.path().join("nonexistent.git"));
        git(&repo.primary, &["remote", "add", "broken", &missing]);
        git(&repo.primary, &["remote", "add", "extra", &repo.remote]);
        let updated = repo.push();
        let mut state = AutoFetchState::default();

        sweep(&store, &mut state, 0).await;
        assert_eq!(repo.origin_main(), updated);
        assert!(
            run_git_blocking(
                Some(&repo.primary),
                &["rev-parse", "--verify", "refs/remotes/extra/main"],
                GIT_QUERY_TIMEOUT,
            )
            .is_err()
        );
    }

    #[tokio::test]
    async fn falls_back_to_upstream_without_default_refs_and_fetches_it_exclusively() {
        let repo = Repo::new();
        let store = Store::open_in_memory().unwrap();
        register(&store, &repo.primary, None);
        git(
            &repo.primary,
            &["symbolic-ref", "--delete", "refs/remotes/origin/HEAD"],
        );
        git(
            &repo.primary,
            &["update-ref", "-d", "refs/remotes/origin/main"],
        );
        git(&repo.primary, &["remote", "add", "upstream", &repo.remote]);
        let updated = repo.push();
        let mut state = AutoFetchState::default();

        sweep(&store, &mut state, 0).await;
        assert_eq!(git(&repo.primary, &["rev-parse", "upstream/main"]), updated);
        let second = repo.push();
        sweep(&store, &mut state, 15 * MINUTE_MS).await;
        assert_eq!(git(&repo.primary, &["rev-parse", "upstream/main"]), second);
        assert!(
            run_git_blocking(
                Some(&repo.primary),
                &["rev-parse", "--verify", "refs/remotes/origin/main"],
                GIT_QUERY_TIMEOUT,
            )
            .is_err()
        );
    }

    #[tokio::test]
    async fn failed_fetch_waits_for_the_next_interval_and_ignores_invalid_folders() {
        let repo = Repo::new();
        let store = Store::open_in_memory().unwrap();
        register(&store, &repo.primary, None);
        let nongit = repo.root.path().join("non-git");
        std::fs::create_dir(&nongit).unwrap();
        register(&store, &nongit, None);
        let missing = repo.root.path().join("nonexistent.git");
        register(&store, &missing, None);
        let original = repo.origin_main();
        let updated = repo.push();
        git(
            &repo.primary,
            &["remote", "set-url", "origin", &clean_display_path(&missing)],
        );
        let mut state = AutoFetchState::default();

        sweep(&store, &mut state, 0).await;
        assert_eq!(repo.origin_main(), original);
        let root = clean_display_path(&repo.primary.canonicalize().unwrap());
        assert_eq!(state.last_attempt, HashMap::from([(root, 0)]));

        git(
            &repo.primary,
            &["remote", "set-url", "origin", &repo.remote],
        );
        sweep(&store, &mut state, 15 * MINUTE_MS - 1).await;
        assert_eq!(repo.origin_main(), original);
        sweep(&store, &mut state, 15 * MINUTE_MS).await;
        assert_eq!(repo.origin_main(), updated);
    }

    #[tokio::test]
    async fn fetches_space_folders_but_skips_archived_projects_and_configured_scratch() {
        let repo = Repo::new();
        let store = Store::open_in_memory().unwrap();
        register(&store, &repo.primary, Some(1));
        let space = repo.root.path().join("space");
        git(repo.root.path(), &["clone", &repo.remote, "space"]);
        let scratch = repo.root.path().join("scratch");
        git(repo.root.path(), &["clone", &repo.remote, "scratch"]);
        let scratch_folder = register(&store, &scratch, None);
        set_settings(&store, json!({"scratchBaseDir": scratch_folder}));
        let original = repo.origin_main();
        let updated = repo.push();
        let (_stop, shutdown) = watch::channel(false);

        run_auto_fetch_sweep(
            &store,
            vec![clean_display_path(&space)],
            &mut AutoFetchState::default(),
            || 0,
            &shutdown,
        )
        .await;
        assert_eq!(git(&space, &["rev-parse", "origin/main"]), updated);
        assert_eq!(git(&scratch, &["rev-parse", "origin/main"]), original);
        assert_eq!(repo.origin_main(), original);
    }

    #[tokio::test]
    async fn shutdown_stops_the_sweep_between_repositories() {
        let repo = Repo::new();
        let second = repo.root.path().join("second");
        git(repo.root.path(), &["clone", &repo.remote, "second"]);
        let original = repo.origin_main();
        let updated = repo.push();
        let (stop, shutdown) = watch::channel(false);
        let mut state = AutoFetchState::default();
        let first_root = clean_display_path(&repo.primary);
        let repositories =
            BTreeMap::from([(first_root.clone(), 15), (clean_display_path(&second), 15)]);

        run_due_fetches(
            repositories,
            &mut state,
            || 0,
            &shutdown,
            |root| {
                let result = fetch_default_remote(root);
                stop.send(true).unwrap();
                result
            },
        );
        assert_eq!(state.last_attempt, HashMap::from([(first_root, 0)]));
        assert_eq!(repo.origin_main(), updated);
        assert_eq!(git(&second, &["rev-parse", "origin/main"]), original);
    }
}
