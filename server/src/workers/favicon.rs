//! Keeps the cached project icons in step with the repositories they come from.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::watch;
use tokio::time::{self, MissedTickBehavior};

use crate::coordinator::SessionCoordinator;
use crate::domain::project::apply_project_favicon;
use crate::protocol::EventBus;
use crate::protocol::domain::ProjectRecord;
use crate::store::{MutationPolicy, Store, now_ms};

use super::fs_api::detect_project_favicon;

/// How long a detected icon is trusted before its repository is searched again.
pub const FAVICON_RECHECK_MS: i64 = 86_400_000;

const STARTUP_DELAY: Duration = Duration::from_secs(5);
/// How often projects are tested for being due. The age of a check is wall-clock time in the
/// database, so restarts and a sleeping machine neither lose nor repeat one.
const TICK: Duration = Duration::from_secs(600);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct FaviconRefresh {
    /// Projects whose folder could be searched.
    pub checked: usize,
    /// Of those, the ones with an icon.
    pub found: usize,
    /// Of those, the ones whose icon is not the one from before.
    pub changed: usize,
    /// Projects that could not be searched, or whose icon could not be saved.
    pub skipped: usize,
}

/// Searches the folders of `projects` again. A project whose folder cannot be searched keeps its icon.
pub fn refresh_favicons_blocking(
    store: &Store,
    events: Option<&EventBus>,
    core_id: &str,
    app_home: &Path,
    projects: Vec<ProjectRecord>,
) -> FaviconRefresh {
    let mut out = FaviconRefresh::default();
    for project in projects {
        if !Path::new(&project.folder).is_dir() {
            out.skipped += 1;
            continue;
        }
        let started_at = now_ms();
        let favicon = match detect_project_favicon(&project.folder, app_home) {
            Ok(favicon) => favicon,
            Err(error) => {
                // The project stays due, so the next tick tries again.
                tracing::debug!(%error, key = %project.key, "project icon check failed");
                out.skipped += 1;
                continue;
            }
        };
        let saved = store.transition_project(
            core_id,
            &project.key,
            MutationPolicy::ExistingOnly,
            events,
            |pctx| {
                // Another search that began later has already saved what it found.
                if pctx.existing.as_ref().is_some_and(|current| {
                    current.favicon_checked_at != project.favicon_checked_at
                        && current.favicon_checked_at > started_at
                }) {
                    return Ok(None);
                }
                let next = apply_project_favicon(
                    &project.key,
                    pctx.existing.as_ref(),
                    &favicon,
                    started_at,
                )?;
                Ok(Some((next, true)))
            },
        );
        let current = match saved {
            Ok((Some(current), _)) => current,
            Ok((None, _)) => continue,
            Err(error) => {
                // Removed while its folder was being searched, or the database is unavailable.
                tracing::debug!(?error, key = %project.key, "project icon not saved");
                out.skipped += 1;
                continue;
            }
        };
        out.checked += 1;
        out.found += usize::from(!current.favicon_path.is_empty());
        out.changed += usize::from(current.favicon_path != project.favicon_path);
    }
    out
}

fn is_due(project: &ProjectRecord, app_home: &Path, now: i64, startup: bool) -> bool {
    if project.machine.is_some() {
        return false;
    }
    // A check dated in the future comes from a clock that was set back since.
    let recent = (0..FAVICON_RECHECK_MS).contains(&(now - project.favicon_checked_at));
    if !recent {
        return true;
    }
    if project.favicon_path.is_empty() {
        // A new daemon version may find an icon that the last one did not.
        return startup;
    }
    !project.favicon_path.contains("-v2-") || !app_home.join(&project.favicon_path).is_file()
}

fn sweep_blocking(
    store: &Store,
    events: Option<&EventBus>,
    core_id: &str,
    app_home: &Path,
    now: i64,
    startup: bool,
) -> FaviconRefresh {
    let projects = match store.list_projects() {
        Ok(projects) => projects,
        Err(error) => {
            tracing::warn!(%error, "could not read projects for the icon check");
            return FaviconRefresh::default();
        }
    };
    let due = projects
        .into_values()
        .filter(|project| is_due(project, app_home, now, startup))
        .collect();
    refresh_favicons_blocking(store, events, core_id, app_home, due)
}

pub(super) fn spawn_favicon_refresh_loop(
    coordinator: SessionCoordinator,
    app_home: PathBuf,
    mut shutdown: watch::Receiver<bool>,
) {
    tokio::spawn(async move {
        let mut ticks = time::interval_at(time::Instant::now() + STARTUP_DELAY, TICK);
        ticks.set_missed_tick_behavior(MissedTickBehavior::Skip);
        let mut startup = true;
        loop {
            tokio::select! {
                biased;
                _ = shutdown.wait_for(|stopping| *stopping) => break,
                _ = ticks.tick() => {}
            }
            let store = Arc::clone(coordinator.store());
            let events = coordinator.events().cloned();
            let core_id = coordinator.current_core_id();
            let app_home = app_home.clone();
            let swept = tokio::task::spawn_blocking(move || {
                sweep_blocking(
                    &store,
                    events.as_ref(),
                    &core_id,
                    &app_home,
                    now_ms(),
                    startup,
                )
            })
            .await;
            if let Err(error) = swept {
                tracing::warn!(%error, "project icon check failed");
            }
            startup = false;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn svg(size: u32) -> String {
        format!(r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {size} {size}"/>"#)
    }

    fn add_project(store: &Store, folder: &Path, checked_at: i64) -> String {
        let folder = folder.to_string_lossy().into_owned();
        let key = format!("local::{folder}");
        store
            .upsert_project(&ProjectRecord {
                key: key.clone(),
                folder,
                machine: None,
                name: "acme".into(),
                custom_name: true,
                color: None,
                custom_color: false,
                favicon_path: String::new(),
                favicon_checked_at: checked_at,
                icon: Some("server".into()),
                sort_order: 0,
                created_at: 1,
                updated_at: 1,
                archived_at: None,
            })
            .unwrap();
        key
    }

    #[test]
    fn sweep_follows_the_repository_once_a_day() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("acme");
        std::fs::create_dir_all(&repo).unwrap();
        let store = Store::open_in_memory().unwrap();
        let t0 = now_ms();
        let key = add_project(&store, &repo, t0);
        let sweep = |now, startup| sweep_blocking(&store, None, "core", tmp.path(), now, startup);
        let icon = || store.get_project(&key).unwrap().unwrap().favicon_path;

        std::fs::write(repo.join("favicon.svg"), svg(16)).unwrap();
        assert_eq!(sweep(t0, false), FaviconRefresh::default());
        assert_eq!(
            sweep(t0, true).changed,
            1,
            "a start looks for missing icons"
        );
        let first = icon();
        assert!(tmp.path().join(&first).is_file());

        std::fs::write(repo.join("favicon.svg"), svg(32)).unwrap();
        let checked = store.get_project(&key).unwrap().unwrap().favicon_checked_at;
        assert_eq!(
            sweep(checked + FAVICON_RECHECK_MS - 1, true),
            FaviconRefresh::default()
        );
        assert_eq!(sweep(checked + FAVICON_RECHECK_MS, false).changed, 1);
        assert_ne!(icon(), first);

        // A lost cache file is written again without waiting for the next day.
        std::fs::remove_file(tmp.path().join(icon())).unwrap();
        assert_eq!(sweep(now_ms(), false).found, 1);
        assert!(tmp.path().join(icon()).is_file());

        // So is a damaged one, even at the same size.
        let cached = tmp.path().join(icon());
        let whole = std::fs::read(&cached).unwrap();
        std::fs::write(&cached, vec![b' '; whole.len()]).unwrap();
        let checked = store.get_project(&key).unwrap().unwrap().favicon_checked_at;
        assert_eq!(sweep(checked + FAVICON_RECHECK_MS, false).found, 1);
        assert_eq!(std::fs::read(&cached).unwrap(), whole);

        let saved = store.get_project(&key).unwrap().unwrap();
        assert_eq!(
            (saved.name.as_str(), saved.icon.as_deref()),
            ("acme", Some("server"))
        );
        assert_eq!(saved.updated_at, 1, "the project keeps its place in lists");
    }

    #[test]
    fn refresh_keeps_the_icon_when_a_new_one_cannot_be_cached() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("acme");
        std::fs::create_dir_all(&repo).unwrap();
        std::fs::write(repo.join("favicon.svg"), svg(16)).unwrap();
        let store = Store::open_in_memory().unwrap();
        let key = add_project(&store, &repo, 0);
        let refresh = |app_home: &Path| {
            let project = store.get_project(&key).unwrap().unwrap();
            refresh_favicons_blocking(&store, None, "core", app_home, vec![project])
        };
        assert_eq!(refresh(tmp.path()).changed, 1);
        let saved = store.get_project(&key).unwrap();

        std::fs::write(repo.join("favicon.svg"), svg(32)).unwrap();
        let not_a_folder = tmp.path().join("file");
        std::fs::write(&not_a_folder, "").unwrap();
        assert_eq!(
            refresh(&not_a_folder),
            FaviconRefresh {
                skipped: 1,
                ..FaviconRefresh::default()
            }
        );
        assert_eq!(store.get_project(&key).unwrap(), saved);
    }

    #[cfg(unix)]
    #[test]
    fn refresh_keeps_the_icon_while_its_file_cannot_be_read() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("acme");
        std::fs::create_dir_all(&repo).unwrap();
        let icon = repo.join("favicon.svg");
        std::fs::write(&icon, svg(16)).unwrap();
        let store = Store::open_in_memory().unwrap();
        let key = add_project(&store, &repo, 0);
        let refresh = || {
            let project = store.get_project(&key).unwrap().unwrap();
            refresh_favicons_blocking(&store, None, "core", tmp.path(), vec![project])
        };
        assert_eq!(refresh().changed, 1);
        let saved = store.get_project(&key).unwrap();

        std::fs::set_permissions(&icon, std::fs::Permissions::from_mode(0o000)).unwrap();
        if std::fs::File::open(&icon).is_ok() {
            return; // Root reads every file.
        }
        assert_eq!(
            refresh(),
            FaviconRefresh {
                skipped: 1,
                ..FaviconRefresh::default()
            }
        );
        assert_eq!(store.get_project(&key).unwrap(), saved);

        // Another icon that can be read is still used.
        std::fs::write(repo.join("logo.svg"), svg(32)).unwrap();
        assert_eq!(refresh().changed, 1);
    }

    #[test]
    fn a_search_does_not_replace_the_result_of_a_later_one() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("acme");
        std::fs::create_dir_all(&repo).unwrap();
        std::fs::write(repo.join("favicon.svg"), svg(16)).unwrap();
        let store = Store::open_in_memory().unwrap();
        let key = add_project(&store, &repo, 0);
        let read_first = store.get_project(&key).unwrap().unwrap();
        let mut later = read_first.clone();
        later.favicon_path = "keep-favicons/later.svg".into();
        later.favicon_checked_at = now_ms() + 60_000;
        store.upsert_project(&later).unwrap();

        refresh_favicons_blocking(&store, None, "core", tmp.path(), vec![read_first]);
        assert_eq!(store.get_project(&key).unwrap().unwrap(), later);

        // The same date with no search in between is a clock that was set back.
        refresh_favicons_blocking(&store, None, "core", tmp.path(), vec![later.clone()]);
        assert_ne!(store.get_project(&key).unwrap().unwrap(), later);
    }

    #[test]
    fn refresh_keeps_the_icon_of_a_missing_folder_and_clears_a_removed_one() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("acme");
        std::fs::create_dir_all(&repo).unwrap();
        std::fs::write(repo.join("favicon.svg"), svg(16)).unwrap();
        let store = Store::open_in_memory().unwrap();
        let key = add_project(&store, &repo, 0);
        let refresh = || {
            let project = store.get_project(&key).unwrap().unwrap();
            refresh_favicons_blocking(&store, None, "core", tmp.path(), vec![project])
        };
        assert_eq!(refresh().changed, 1);
        assert_eq!(
            refresh(),
            FaviconRefresh {
                checked: 1,
                found: 1,
                changed: 0,
                skipped: 0
            }
        );

        let away = tmp.path().join("away");
        std::fs::rename(&repo, &away).unwrap();
        assert_eq!(
            refresh(),
            FaviconRefresh {
                skipped: 1,
                ..FaviconRefresh::default()
            }
        );
        assert!(
            !store
                .get_project(&key)
                .unwrap()
                .unwrap()
                .favicon_path
                .is_empty()
        );

        std::fs::rename(&away, &repo).unwrap();
        std::fs::remove_file(repo.join("favicon.svg")).unwrap();
        assert_eq!(
            refresh(),
            FaviconRefresh {
                checked: 1,
                found: 0,
                changed: 1,
                skipped: 0
            }
        );
    }
}
