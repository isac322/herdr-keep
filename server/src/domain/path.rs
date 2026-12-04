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

/// Returns true when `folder` belongs to scratch space (`/.herdr/scratch`, `/.keep/scratch`, or non-empty `scratchBaseDir`).
pub fn is_scratch_folder(folder: &str, settings: &Map<String, Value>) -> bool {
    let norm = normalize_folder(folder);
    if norm.is_empty() {
        return false;
    }
    let canon = canonical_folder_key(&norm).unwrap_or_else(|| norm.clone());
    let matches_default_scratch = |s: &str| {
        s.contains("/.herdr/scratch/")
            || s.ends_with("/.herdr/scratch")
            || s.contains("/.keep/scratch/")
            || s.ends_with("/.keep/scratch")
    };
    if matches_default_scratch(&norm) || matches_default_scratch(&canon) {
        return true;
    }
    if let Some(sb) = settings.get("scratchBaseDir").and_then(|v| v.as_str()) {
        if let Some(exp_path) = expand_tilde_nonempty(sb) {
            let exp_lex = normalize_folder(&clean_display_path(&exp_path));
            let exp_canon = canonical_folder_key(&exp_lex).unwrap_or_else(|| exp_lex.clone());
            for base in [&exp_lex, &exp_canon] {
                if !base.is_empty()
                    && (norm == *base
                        || norm.starts_with(&format!("{}/", base))
                        || canon == *base
                        || canon.starts_with(&format!("{}/", base)))
                {
                    return true;
                }
            }
        }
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
}
