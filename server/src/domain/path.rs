use crate::config::home_dir;
use serde_json::{Map, Value};
use std::fs;
use std::path::{Path, PathBuf};

/// Formats a filesystem path for display/wire transport, stripping Windows UNC prefixes and normalizing drive slashes.
pub fn clean_display_path(p: &Path) -> String {
    let s = p.to_string_lossy();
    if let Some(stripped) = s
        .strip_prefix("//?/UNC/")
        .or_else(|| s.strip_prefix("\\\\?\\UNC\\"))
    {
        return format!("//{}", stripped.replace('\\', "/"));
    }
    if let Some(stripped) = s.strip_prefix("//?/").or_else(|| s.strip_prefix("\\\\?\\")) {
        return stripped.replace('\\', "/");
    }
    let bytes = s.as_bytes();
    let is_win_drive = bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/');
    if cfg!(windows) || is_win_drive {
        return s.replace('\\', "/");
    }
    s.to_string()
}

/// Expands leading `~` only when `raw` is non-empty after trimming.
/// Empty or whitespace-only strings return `None` rather than silently defaulting to `$HOME`.
pub fn expand_tilde_nonempty(raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed == "~" {
        return Some(home_dir());
    }
    if let Some(rest) = trimmed
        .strip_prefix("~/")
        .or_else(|| trimmed.strip_prefix("~\\"))
    {
        return Some(home_dir().join(rest));
    }
    Some(PathBuf::from(trimmed))
}

/// Returns a canonicalized path if the target exists on disk, or the input path unchanged.
pub fn canonical_path(p: &Path) -> PathBuf {
    fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf())
}

/// Lexically normalizes separators and trailing slashes without resolving symlinks.
pub fn normalize_folder(p: &str) -> String {
    let tr = p.trim().replace('\\', "/");
    if tr.len() > 1 && !(tr.len() == 3 && tr.ends_with(":/")) {
        tr.trim_end_matches('/').to_string()
    } else {
        tr
    }
}

/// Canonical project/workspace folder key:
/// - Returns `None` on empty/whitespace input.
/// - Expands `~` via `expand_tilde_nonempty`.
/// - Resolves symlinks via cached `canonical_path` whenever the path exists (deduplicating `/tmp` vs `/private/tmp`).
/// - Preserves lexical normalization when the path does not currently exist on disk.
pub fn canonical_folder_key(raw: &str) -> Option<String> {
    let expanded = expand_tilde_nonempty(raw)?;
    let norm = normalize_folder(&clean_display_path(&expanded));
    if norm.is_empty() {
        return None;
    }
    let resolved = normalize_folder(&clean_display_path(&canonical_path(Path::new(&norm))));
    (!resolved.is_empty()).then_some(resolved)
}

/// Canonical worktree key that resolves existing ancestor symlinks / Windows 8.3 names
/// even when the worktree leaf directory has been quarantined or removed.
pub fn canonical_worktree_key(raw: &str) -> String {
    let Some(expanded) = expand_tilde_nonempty(raw) else {
        return String::new();
    };
    let norm = normalize_folder(&clean_display_path(&expanded));
    if norm.is_empty() {
        return String::new();
    }
    let resolved = canonicalize_existing_ancestor(&norm)
        .or_else(|| canonical_folder_key(&norm))
        .unwrap_or(norm);
    if cfg!(windows) {
        resolved.to_ascii_lowercase()
    } else {
        resolved
    }
}

/// A display key that can safely be used to identify an existing native path.
pub(crate) fn verified_folder_key(raw: &str) -> Option<String> {
    let native = if raw == "~" {
        fs::canonicalize(home_dir())
    } else if let Some(rest) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\")) {
        fs::canonicalize(home_dir().join(rest))
    } else {
        fs::canonicalize(raw)
    }
    .ok()?;
    let raw_disp = clean_display_path(&native);
    let key = normalize_folder(&raw_disp);
    if native.to_str().is_some_and(|s| s == key) {
        Some(key)
    } else {
        fs::canonicalize(&key)
            .is_ok_and(|resolved| resolved == native)
            .then_some(key)
    }
}

/// Canonicalizes an existing path for equality comparisons (resolving symlinks and Windows ASCII case).
pub fn canonical_existing_path_for_compare(p: &str) -> String {
    let trimmed = p.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let canon = normalize_folder(&clean_display_path(&canonical_path(Path::new(trimmed))));
    if cfg!(windows) {
        canon.to_ascii_lowercase()
    } else {
        canon
    }
}

/// Returns true when `folder` refers to the user's home directory (accounting for symlinks).
pub fn is_home_folder(folder: &str) -> bool {
    let Some(home_disp) = canonical_folder_key(&clean_display_path(&home_dir())) else {
        return false;
    };
    let home_lex = normalize_folder(&clean_display_path(&home_dir()));
    let norm = normalize_folder(folder);
    let canon = canonical_folder_key(folder).unwrap_or_else(|| norm.clone());
    !norm.is_empty()
        && (norm == home_lex || norm == home_disp || canon == home_disp || canon == home_lex)
}

fn canonicalize_existing_ancestor(norm: &str) -> Option<String> {
    let mut cur = Path::new(norm);
    let mut tail: Vec<&std::ffi::OsStr> = Vec::new();
    while !cur.exists() {
        let name = cur.file_name()?;
        tail.push(name);
        cur = cur.parent()?;
    }
    let mut base = fs::canonicalize(cur).ok()?;
    for seg in tail.into_iter().rev() {
        base.push(seg);
    }
    Some(normalize_folder(&clean_display_path(&base)))
}

fn path_eq_or_under_base(candidate: &str, base: &str) -> bool {
    if candidate.is_empty() || base.is_empty() || base == "/" {
        return false;
    }
    #[cfg(windows)]
    {
        let c = candidate.to_ascii_lowercase();
        let b = base.to_ascii_lowercase();
        c == b
            || if b.ends_with('/') {
                c.starts_with(&b)
            } else {
                c.starts_with(&format!("{}/", b))
            }
    }
    #[cfg(not(windows))]
    {
        candidate == base
            || if base.ends_with('/') {
                candidate.starts_with(base)
            } else {
                candidate.starts_with(&format!("{}/", base))
            }
    }
}

fn folder_matches_configured_base(
    norm: &str,
    canon: &str,
    ancestor_canon: Option<&str>,
    raw_base: &str,
) -> bool {
    let Some(exp_path) = expand_tilde_nonempty(raw_base) else {
        return false;
    };
    let exp_lex = normalize_folder(&clean_display_path(&exp_path));
    if exp_lex.is_empty() {
        return false;
    }
    let exp_canon = canonical_folder_key(&exp_lex).unwrap_or_else(|| exp_lex.clone());
    let exp_ancestor = canonicalize_existing_ancestor(&exp_lex);
    let bases = [
        Some(exp_lex.as_str()),
        Some(exp_canon.as_str()),
        exp_ancestor.as_deref(),
    ];
    let candidates = [Some(norm), Some(canon), ancestor_canon];
    for b in bases.into_iter().flatten() {
        for c in candidates.into_iter().flatten() {
            if path_eq_or_under_base(c, b) {
                return true;
            }
        }
    }
    false
}

/// Returns true when `folder` belongs to scratch space (`/.herdr/scratch`, `/.keep/scratch`, or non-empty `scratchBaseDir`).
pub fn is_scratch_folder(folder: &str, settings: &Map<String, Value>) -> bool {
    let norm = normalize_folder(folder);
    if norm.is_empty() {
        return false;
    }
    let expanded = expand_tilde_nonempty(&norm)
        .map(|p| normalize_folder(&clean_display_path(&p)))
        .unwrap_or_else(|| norm.clone());
    let canon = canonical_folder_key(&norm).unwrap_or_else(|| expanded.clone());
    let ancestor_canon = (canon == expanded)
        .then(|| canonicalize_existing_ancestor(&expanded))
        .flatten();
    let matches_default_scratch = |s: &str| {
        s.contains("/.herdr/scratch/")
            || s.ends_with("/.herdr/scratch")
            || s.contains("/.keep/scratch/")
            || s.ends_with("/.keep/scratch")
    };
    if matches_default_scratch(&norm)
        || matches_default_scratch(&canon)
        || ancestor_canon
            .as_deref()
            .is_some_and(matches_default_scratch)
    {
        return true;
    }
    if let Some(sb) = settings.get("scratchBaseDir").and_then(|v| v.as_str()) {
        return folder_matches_configured_base(&norm, &canon, ancestor_canon.as_deref(), sb);
    }
    false
}

/// Returns true when `folder` belongs to managed worktree storage (`/.keep-worktrees` or non-empty `worktreeBaseDir`).
pub fn is_managed_worktree_folder(folder: &str, settings: &Map<String, Value>) -> bool {
    let norm = normalize_folder(folder);
    if norm.is_empty() {
        return false;
    }
    let expanded = expand_tilde_nonempty(&norm)
        .map(|p| normalize_folder(&clean_display_path(&p)))
        .unwrap_or_else(|| norm.clone());
    let canon = canonical_folder_key(&norm).unwrap_or_else(|| expanded.clone());
    let ancestor_canon = (canon == expanded)
        .then(|| canonicalize_existing_ancestor(&expanded))
        .flatten();
    let matches_default_wt =
        |s: &str| s.contains("/.keep-worktrees/") || s.ends_with("/.keep-worktrees");
    if matches_default_wt(&norm)
        || matches_default_wt(&canon)
        || ancestor_canon.as_deref().is_some_and(matches_default_wt)
    {
        return true;
    }
    if let Some(wb) = settings.get("worktreeBaseDir").and_then(|v| v.as_str()) {
        return folder_matches_configured_base(&norm, &canon, ancestor_canon.as_deref(), wb);
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[cfg(unix)]
    use tempfile::TempDir;

    #[cfg(unix)]
    #[test]
    fn project_alias_verification_does_not_trim_native_spelling() {
        let root = TempDir::new().unwrap();
        let plain = root.path().join("workspace");
        let spaced = root.path().join("workspace ");
        fs::create_dir(&plain).unwrap();
        fs::create_dir(&spaced).unwrap();
        assert_eq!(verified_folder_key(spaced.to_str().unwrap()), None);
        assert!(verified_folder_key(plain.to_str().unwrap()).is_some());
    }

    #[test]
    fn expand_tilde_nonempty_never_defaults_empty_to_home() {
        assert_eq!(expand_tilde_nonempty(""), None);
        assert_eq!(expand_tilde_nonempty("   \t\n "), None);
        assert_eq!(expand_tilde_nonempty("~"), Some(home_dir()));
        assert_eq!(
            expand_tilde_nonempty("~/foo/bar"),
            Some(home_dir().join("foo/bar"))
        );
    }

    #[test]
    fn empty_scratch_base_dir_never_marks_home_projects_as_scratch() {
        let mut settings = Map::new();
        settings.insert("scratchBaseDir".into(), json!(""));
        let home_proj = format!("{}/projects/my-app", clean_display_path(&home_dir()));
        assert!(!is_scratch_folder(&home_proj, &settings));
        assert!(!is_scratch_folder(
            &clean_display_path(&home_dir()),
            &settings
        ));

        // Explicit scratch dirs still match
        let herdr_scratch = format!("{}/.herdr/scratch/s1", clean_display_path(&home_dir()));
        let keep_scratch = format!("{}/.keep/scratch/s2", clean_display_path(&home_dir()));
        assert!(is_scratch_folder(&herdr_scratch, &settings));
        assert!(is_scratch_folder(&keep_scratch, &settings));

        // Configured scratchBaseDir matches cleanly
        settings.insert("scratchBaseDir".into(), json!("~/my-scratch"));
        let custom = format!("{}/my-scratch/s3", clean_display_path(&home_dir()));
        assert!(is_scratch_folder(&custom, &settings));
        assert!(!is_scratch_folder(&home_proj, &settings));
    }

    #[cfg(unix)]
    #[test]
    fn canonical_folder_key_deduplicates_symlinks_and_keeps_missing_lexical() {
        let tmp = TempDir::new().unwrap();
        let real_dir = tmp.path().join("real-repo");
        fs::create_dir_all(&real_dir).unwrap();
        let link_dir = tmp.path().join("link-repo");
        std::os::unix::fs::symlink(&real_dir, &link_dir).unwrap();

        let k_real = canonical_folder_key(real_dir.to_str().unwrap()).unwrap();
        let k_link = canonical_folder_key(link_dir.to_str().unwrap()).unwrap();
        assert_eq!(k_real, k_link);

        // Non-existent path preserves lexical form
        assert_eq!(
            canonical_folder_key("/tmp/nonexistent-legacy-proj/"),
            Some("/tmp/nonexistent-legacy-proj".to_string())
        );
    }

    // macOS APFS rejects non-UTF-8 byte filenames with EILSEQ at creation time.
    #[cfg(all(unix, not(target_os = "macos")))]
    #[test]
    fn verified_folder_key_rejects_symlink_to_non_utf8_target() {
        use std::ffi::OsString;
        use std::os::unix::ffi::OsStringExt;

        let tmp = TempDir::new().unwrap();
        let bad_dir = tmp
            .path()
            .join(OsString::from_vec(vec![b'b', b'a', b'd', 0xff]));
        fs::create_dir(&bad_dir).unwrap();
        let utf8_link = tmp.path().join("utf8-link");
        std::os::unix::fs::symlink(&bad_dir, &utf8_link).unwrap();

        assert_eq!(
            verified_folder_key(utf8_link.to_str().unwrap()),
            None,
            "lossy non-UTF-8 canonical target must not skip canonicalize round-trip"
        );
    }

    #[test]
    fn managed_worktree_folder_matches_default_and_custom_bases() {
        let mut settings = Map::new();
        settings.insert("worktreeBaseDir".into(), json!(""));

        let home_proj = format!("{}/projects/my-app", clean_display_path(&home_dir()));
        assert!(!is_managed_worktree_folder(&home_proj, &settings));

        let default_wt = format!(
            "{}/.keep-worktrees/my-app/keep-123",
            clean_display_path(&home_dir())
        );
        assert!(is_managed_worktree_folder(&default_wt, &settings));

        // Root "/" must never match unrelated directories.
        settings.insert("worktreeBaseDir".into(), json!("/"));
        assert!(!is_managed_worktree_folder(&home_proj, &settings));

        // Tilde base matches both existing and deleted leaf paths and the root itself.
        settings.insert("worktreeBaseDir".into(), json!("~/custom-worktrees"));
        let custom_wt_root = format!("{}/custom-worktrees", clean_display_path(&home_dir()));
        let custom_wt = format!(
            "{}/custom-worktrees/repo/wt-1",
            clean_display_path(&home_dir())
        );
        assert!(is_managed_worktree_folder(&custom_wt_root, &settings));
        assert!(is_managed_worktree_folder(&custom_wt, &settings));
        assert!(!is_managed_worktree_folder(&home_proj, &settings));
        // Unrelated path ending in /custom-worktrees must NOT match ~/custom-worktrees.
        assert!(!is_managed_worktree_folder(
            "/opt/unrelated/custom-worktrees/repo/wt-1",
            &settings
        ));

        let mut scratch_settings = Map::new();
        scratch_settings.insert("scratchBaseDir".into(), json!("/tmp"));
        assert!(is_scratch_folder("/tmp", &scratch_settings));
        assert!(!is_scratch_folder("/opt/tmp", &scratch_settings));

        // Windows drive-root bases (e.g. "W:\\" / "D:/") preserve trailing slash after normalize_folder.
        let mut drive_wt_settings = Map::new();
        drive_wt_settings.insert("worktreeBaseDir".into(), json!("W:\\"));
        assert!(is_managed_worktree_folder("W:/", &drive_wt_settings));
        assert!(is_managed_worktree_folder(
            "W:/my-repo/wt-1",
            &drive_wt_settings
        ));
        assert!(is_managed_worktree_folder(
            "W:\\my-repo\\wt-1",
            &drive_wt_settings
        ));
        assert!(!is_managed_worktree_folder(
            "D:/my-repo/wt-1",
            &drive_wt_settings
        ));

        let mut drive_scratch_settings = Map::new();
        drive_scratch_settings.insert("scratchBaseDir".into(), json!("D:/"));
        assert!(is_scratch_folder("D:/", &drive_scratch_settings));
        assert!(is_scratch_folder("D:/scratch-1", &drive_scratch_settings));
        assert!(!is_scratch_folder("C:/scratch-1", &drive_scratch_settings));
    }

    #[cfg(unix)]
    #[test]
    fn managed_worktree_folder_handles_symlinks_and_deleted_leaves() {
        let tmp = TempDir::new().unwrap();
        let real_wt_base = tmp.path().join("real-worktrees");
        fs::create_dir_all(&real_wt_base).unwrap();
        let link_wt_base = tmp.path().join("link-worktrees");
        std::os::unix::fs::symlink(&real_wt_base, &link_wt_base).unwrap();

        let mut settings = Map::new();
        settings.insert(
            "worktreeBaseDir".into(),
            json!(real_wt_base.to_string_lossy()),
        );
        let deleted_via_link = link_wt_base.join("repo").join("deleted-wt");
        assert!(is_managed_worktree_folder(
            deleted_via_link.to_str().unwrap(),
            &settings
        ));

        settings.insert(
            "worktreeBaseDir".into(),
            json!(link_wt_base.to_string_lossy()),
        );
        let deleted_via_real = real_wt_base.join("repo").join("deleted-wt");
        assert!(is_managed_worktree_folder(
            deleted_via_real.to_str().unwrap(),
            &settings
        ));
    }

    #[cfg(unix)]
    #[test]
    fn canonical_worktree_key_resolves_symlink_ancestors_for_missing_leaves() {
        let tmp = TempDir::new().unwrap();
        let real_base = tmp.path().join("real-base");
        fs::create_dir_all(&real_base).unwrap();
        let link_base = tmp.path().join("link-base");
        std::os::unix::fs::symlink(&real_base, &link_base).unwrap();

        let existing = link_base.join("repo/wt-1");
        fs::create_dir_all(&existing).unwrap();
        let existing_key = canonical_worktree_key(existing.to_str().unwrap());
        let expected_real_key =
            canonical_worktree_key(real_base.join("repo/wt-1").to_str().unwrap());
        assert_eq!(existing_key, expected_real_key);

        fs::remove_dir_all(&existing).unwrap();
        assert_eq!(
            canonical_worktree_key(existing.to_str().unwrap()),
            existing_key
        );
    }
}
