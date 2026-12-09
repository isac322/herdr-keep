use crate::domain::path::{
    canonical_folder_key, is_home_folder, is_managed_worktree_folder, is_scratch_folder,
};
use crate::domain::DomainError;
use crate::protocol::domain::ProjectRecord;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::path::Path;

pub fn oklch_to_hex(l_val: f64, c_val: f64, h_deg: f64) -> String {
    let rad = h_deg.to_radians();
    let a = c_val * rad.cos();
    let b = c_val * rad.sin();
    let l_ = l_val + 0.3963377774 * a + 0.2158037573 * b;
    let m_ = l_val - 0.1055613458 * a - 0.0638541728 * b;
    let s_ = l_val - 0.0894841775 * a - 1.291485548 * b;
    let l = l_ * l_ * l_;
    let m = m_ * m_ * m_;
    let s = s_ * s_ * s_;
    let lr = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
    let lg = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
    let lb = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
    let to_srgb = |x: f64| -> u8 {
        let cl = x.clamp(0.0, 1.0);
        let sr = if cl <= 0.0031308 {
            12.92 * cl
        } else {
            1.055 * cl.powf(1.0 / 2.4) - 0.055
        };
        (sr * 255.0).round().clamp(0.0, 255.0) as u8
    };
    format!("#{:02x}{:02x}{:02x}", to_srgb(lr), to_srgb(lg), to_srgb(lb))
}

fn fnv1a_hash_str(s: &str) -> usize {
    let mut h: u32 = 2_166_136_261;
    for cu in s.encode_utf16() {
        h ^= cu as u32;
        h = h.wrapping_mul(16_777_619);
    }
    h as usize
}

fn hex_approx_hue(hex: &str) -> Option<f64> {
    let clean = hex.trim().strip_prefix('#').unwrap_or(hex.trim());
    if clean.len() != 6 {
        return None;
    }
    let n = u32::from_str_radix(clean, 16).ok()?;
    let r = ((n >> 16) & 255) as f64 / 255.0;
    let g = ((n >> 8) & 255) as f64 / 255.0;
    let b = (n & 255) as f64 / 255.0;
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let d = max - min;
    if d == 0.0 {
        return Some(0.0);
    }
    let mut h = if (max - r).abs() < f64::EPSILON {
        ((g - b) / d) % 6.0
    } else if (max - g).abs() < f64::EPSILON {
        (b - r) / d + 2.0
    } else {
        (r - g) / d + 4.0
    };
    h *= 60.0;
    if h < 0.0 {
        h += 360.0;
    }
    Some(h)
}

/// Picks a visually distinct badge color away from existing project colors.
pub fn pick_distinct_color(existing: &[String], seed: &str) -> String {
    let ring1: Vec<(String, f64)> = (0..16)
        .map(|i| {
            let hue = (20.0 + (i as f64) * 22.5) % 360.0;
            (oklch_to_hex(0.5, 0.14, hue), hue)
        })
        .collect();
    let ring2: Vec<(String, f64)> = (0..16)
        .map(|i| {
            let hue = (20.0 + (i as f64) * 22.5 + 11.25) % 360.0;
            (oklch_to_hex(0.41, 0.13, hue), hue)
        })
        .collect();
    let mut all = Vec::with_capacity(32);
    all.extend(ring1.iter().cloned());
    all.extend(ring2.iter().cloned());

    let used_list: Vec<String> = existing
        .iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    let used_set: HashSet<&str> = used_list.iter().map(String::as_str).collect();
    let hue_by_hex: HashMap<&str, f64> = all.iter().map(|(hx, hue)| (hx.as_str(), *hue)).collect();
    let used_hues: Vec<f64> = used_list
        .iter()
        .filter_map(|hx| {
            hue_by_hex
                .get(hx.as_str())
                .copied()
                .or_else(|| hex_approx_hue(hx))
        })
        .collect();

    let pick_best = |candidates: &[&(String, f64)]| -> String {
        if used_hues.is_empty() {
            return candidates[fnv1a_hash_str(seed) % candidates.len()]
                .0
                .clone();
        }
        let mut best_score = -1.0_f64;
        let mut best: Vec<&(String, f64)> = Vec::new();
        for cand in candidates {
            let mut min_dist = 360.0_f64;
            for &uh in &used_hues {
                let diff = (cand.1 - uh).abs();
                let ang = diff.min(360.0 - diff);
                if ang < min_dist {
                    min_dist = ang;
                }
            }
            if min_dist > best_score + 1e-6 {
                best_score = min_dist;
                best.clear();
                best.push(*cand);
            } else if (min_dist - best_score).abs() <= 1e-6 {
                best.push(*cand);
            }
        }
        best[fnv1a_hash_str(seed) % best.len()].0.clone()
    };

    let ring1_unused: Vec<&(String, f64)> = ring1
        .iter()
        .filter(|(hx, _)| !used_set.contains(hx.as_str()))
        .collect();
    if !ring1_unused.is_empty() {
        return pick_best(&ring1_unused);
    }
    let ring2_unused: Vec<&(String, f64)> = ring2
        .iter()
        .filter(|(hx, _)| !used_set.contains(hx.as_str()))
        .collect();
    if !ring2_unused.is_empty() {
        return pick_best(&ring2_unused);
    }

    let mut counts: HashMap<&str, usize> = HashMap::new();
    for hx in &used_list {
        *counts.entry(hx.as_str()).or_insert(0) += 1;
    }
    let min_count = all
        .iter()
        .map(|(hx, _)| counts.get(hx.as_str()).copied().unwrap_or(0))
        .min()
        .unwrap_or(0);
    let least_used: Vec<&(String, f64)> = all
        .iter()
        .filter(|(hx, _)| counts.get(hx.as_str()).copied().unwrap_or(0) == min_count)
        .collect();
    least_used[fnv1a_hash_str(seed) % least_used.len()]
        .0
        .clone()
}

/// Computes canonical `(key, folder)` for a local project path.
pub fn canonical_project_identity(raw_folder: &str) -> Option<(String, String)> {
    let canon = canonical_folder_key(raw_folder)?;
    Some((format!("local::{}", canon), canon))
}

#[derive(Debug, Clone)]
pub struct ProjectUpsertSpec {
    pub folder: String,
    pub name: Option<String>,
    pub custom_name: Option<bool>,
    pub color: Option<String>,
    pub custom_color: Option<bool>,
    pub allow_home_git: bool,
    pub is_home_git: bool,
    pub favicon_path: String,
    pub refresh_favicon: bool,
    pub default_sort_order: i32,
    pub is_auto_reconcile: bool,
    pub now_ms: i64,
}

/// Evaluates whether a project upsert is allowed and constructs the normalized `ProjectRecord`.
pub fn apply_project_upsert(
    prev: Option<&ProjectRecord>,
    is_deleted: bool,
    spec: &ProjectUpsertSpec,
    settings: &Map<String, Value>,
    other_colors: &[String],
) -> Result<Option<ProjectRecord>, DomainError> {
    let Some((key, norm)) = canonical_project_identity(&spec.folder) else {
        return Ok(None);
    };
    if is_scratch_folder(&norm, settings) || is_managed_worktree_folder(&norm, settings) {
        return Ok(None);
    }
    if is_home_folder(&norm) && !spec.allow_home_git && !spec.is_home_git {
        return Ok(None);
    }
    if spec.is_auto_reconcile && is_deleted {
        return Ok(None);
    }

    let fallback_name = Path::new(&norm)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("Project")
        .to_string();
    let req_name = spec
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let resolved_name = if spec.custom_name == Some(true) {
        req_name.unwrap_or(fallback_name)
    } else if let Some(p) = prev {
        if p.custom_name {
            p.name.clone()
        } else {
            req_name.unwrap_or(fallback_name)
        }
    } else {
        req_name.unwrap_or(fallback_name)
    };
    let resolved_color = spec
        .color
        .clone()
        .or_else(|| prev.and_then(|p| p.color.clone()))
        .unwrap_or_else(|| pick_distinct_color(other_colors, &norm));
    let resolved_favicon = if spec.refresh_favicon {
        spec.favicon_path.clone()
    } else {
        prev.map(|p| p.favicon_path.clone())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| spec.favicon_path.clone())
    };
    let resolved_favicon_checked_at = if spec.refresh_favicon {
        spec.now_ms
    } else {
        prev.map(|p| p.favicon_checked_at).unwrap_or(spec.now_ms)
    };

    Ok(Some(ProjectRecord {
        key,
        folder: norm,
        machine: None,
        name: resolved_name,
        custom_name: spec
            .custom_name
            .unwrap_or_else(|| prev.map(|p| p.custom_name).unwrap_or(false)),
        color: Some(resolved_color),
        custom_color: spec
            .custom_color
            .unwrap_or_else(|| prev.map(|p| p.custom_color).unwrap_or(false)),
        favicon_path: resolved_favicon,
        favicon_checked_at: resolved_favicon_checked_at,
        icon: prev.and_then(|p| p.icon.clone()),
        sort_order: prev
            .map(|p| p.sort_order)
            .unwrap_or(spec.default_sort_order),
        created_at: prev.map(|p| p.created_at).unwrap_or(spec.now_ms),
        updated_at: spec.now_ms,
        archived_at: None,
    }))
}

pub fn apply_project_rename(
    key: &str,
    existing: Option<&ProjectRecord>,
    name: &str,
    now_ms: i64,
) -> Result<ProjectRecord, DomainError> {
    let Some(prev) = existing else {
        return Err(DomainError::ProjectNotFound(key.to_string()));
    };
    let clean = name.trim();
    if clean.is_empty() {
        return Err(DomainError::InvalidInput(
            "project name cannot be empty".into(),
        ));
    }
    let mut next = prev.clone();
    next.name = clean.to_string();
    next.custom_name = true;
    next.updated_at = now_ms;
    Ok(next)
}

pub fn apply_project_set_color(
    key: &str,
    existing: Option<&ProjectRecord>,
    color: Option<String>,
    other_colors: &[String],
    now_ms: i64,
) -> Result<ProjectRecord, DomainError> {
    let Some(prev) = existing else {
        return Err(DomainError::ProjectNotFound(key.to_string()));
    };
    let mut next = prev.clone();
    let clean_color = color
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if let Some(c) = clean_color {
        next.color = Some(c);
        next.custom_color = true;
    } else {
        next.color = Some(pick_distinct_color(other_colors, &prev.folder));
        next.custom_color = false;
    }
    next.updated_at = now_ms;
    Ok(next)
}

pub const ALLOWED_PROJECT_ICONS: &[&str] = &[
    "cpu",
    "server",
    "hard-drive",
    "files",
    "sliders",
    "terminal",
    "folder-git",
    "sparkles",
    "git-branch",
    "home",
];

fn is_valid_icon_slug(slug: &str) -> bool {
    ALLOWED_PROJECT_ICONS.contains(&slug)
}

pub fn apply_project_set_icon(
    key: &str,
    existing: Option<&ProjectRecord>,
    icon: Option<String>,
    now_ms: i64,
) -> Result<ProjectRecord, DomainError> {
    let Some(prev) = existing else {
        return Err(DomainError::ProjectNotFound(key.to_string()));
    };
    let clean_icon = icon
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if let Some(ref slug) = clean_icon {
        if !is_valid_icon_slug(slug) {
            return Err(DomainError::InvalidInput(format!(
                "invalid project icon slug: {}",
                slug
            )));
        }
    }
    let mut next = prev.clone();
    next.icon = clean_icon;
    next.updated_at = now_ms;
    Ok(next)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn apply_project_upsert_skips_managed_worktree_paths() {
        let tmp = tempfile::tempdir().unwrap();
        let wt_base = tmp.path().join("worktrees");
        let existing_wt = wt_base.join("repo").join("wt-exists");
        std::fs::create_dir_all(&existing_wt).unwrap();
        let deleted_wt = wt_base.join("repo").join("wt-deleted");

        let mut settings = Map::new();
        settings.insert("worktreeBaseDir".into(), json!(wt_base.to_string_lossy()));

        for path in [
            existing_wt.to_string_lossy().into_owned(),
            deleted_wt.to_string_lossy().into_owned(),
            tmp.path()
                .join(".keep-worktrees")
                .join("repo")
                .join("wt-default")
                .to_string_lossy()
                .into_owned(),
        ] {
            let spec = ProjectUpsertSpec {
                folder: path,
                name: Some("repo".into()),
                custom_name: None,
                color: None,
                custom_color: None,
                allow_home_git: false,
                is_home_git: false,
                favicon_path: String::new(),
                refresh_favicon: false,
                default_sort_order: 0,
                is_auto_reconcile: false,
                now_ms: 1_000,
            };
            let res = apply_project_upsert(None, false, &spec, &settings, &[]).unwrap();
            assert!(res.is_none(), "managed worktree path must be skipped");
        }
    }

    #[test]
    fn apply_project_set_icon_validates_slug_and_upsert_preserves_icon() {
        let mut spec = ProjectUpsertSpec {
            folder: "/tmp/acme".into(),
            name: Some("acme".into()),
            custom_name: None,
            color: None,
            custom_color: None,
            allow_home_git: false,
            is_home_git: false,
            favicon_path: "keep-favicons/abc.svg".into(),
            refresh_favicon: false,
            default_sort_order: 0,
            is_auto_reconcile: false,
            now_ms: 1_000,
        };
        let created = apply_project_upsert(None, false, &spec, &Map::new(), &[])
            .unwrap()
            .unwrap();
        assert_eq!(created.icon, None);

        let with_icon = apply_project_set_icon(
            &created.key,
            Some(&created),
            Some("  server  ".into()),
            2_000,
        )
        .unwrap();
        assert_eq!(with_icon.icon.as_deref(), Some("server"));

        spec.now_ms = 3_000;
        let preserved = apply_project_upsert(Some(&with_icon), false, &spec, &Map::new(), &[])
            .unwrap()
            .unwrap();
        assert_eq!(preserved.icon.as_deref(), Some("server"));

        spec.favicon_path = String::new();
        spec.refresh_favicon = true;
        spec.now_ms = 4_000;
        let refreshed = apply_project_upsert(Some(&preserved), false, &spec, &Map::new(), &[])
            .unwrap()
            .unwrap();
        assert_eq!(refreshed.favicon_path, "");
        assert_eq!(refreshed.favicon_checked_at, 4_000);
        assert_eq!(refreshed.icon.as_deref(), Some("server"));

        assert!(apply_project_set_icon(
            &created.key,
            Some(&refreshed),
            Some("bad slug!".into()),
            5_000
        )
        .is_err());
        assert!(apply_project_set_icon(
            &created.key,
            Some(&refreshed),
            Some("unknown-icon".into()),
            5_000
        )
        .is_err());
        let reset =
            apply_project_set_icon(&created.key, Some(&refreshed), Some("   ".into()), 5_000)
                .unwrap();
        assert_eq!(reset.icon, None);
    }
}
