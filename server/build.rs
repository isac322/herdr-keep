use std::env;
use std::fs;
use std::path::PathBuf;

fn extract_json_u32(src: &str, section: &str, field: &str) -> Option<u32> {
    let sec_idx = src.find(&format!("\"{}\"", section))?;
    let rest = &src[sec_idx..];
    let brace_start = rest.find('{')?;
    let brace_end = rest[brace_start..].find('}')? + brace_start;
    let block = &rest[brace_start..=brace_end];
    let f_idx = block.find(&format!("\"{}\"", field))?;
    let after = &block[f_idx + field.len() + 2..];
    let colon = after.find(':')?;
    let digits: String = after[colon + 1..]
        .chars()
        .skip_while(|c| c.is_whitespace())
        .take_while(|c| c.is_ascii_digit())
        .collect();
    digits.parse::<u32>().ok()
}

fn extract_json_str(src: &str, section: &str, field: &str) -> Option<String> {
    let sec_idx = src.find(&format!("\"{}\"", section))?;
    let rest = &src[sec_idx..];
    let brace_start = rest.find('{')?;
    let brace_end = rest[brace_start..].find('}')? + brace_start;
    let block = &rest[brace_start..=brace_end];
    let f_idx = block.find(&format!("\"{}\"", field))?;
    let after = &block[f_idx + field.len() + 2..];
    let colon = after.find(':')?;
    let after_colon = after[colon + 1..].trim_start();
    if !after_colon.starts_with('"') {
        return None;
    }
    let val_start = 1;
    let val_end = after_colon[val_start..].find('"')? + val_start;
    Some(after_colon[val_start..val_end].to_string())
}

fn main() {
    let schema_path = PathBuf::from("../protocol/schema_version.json");
    println!("cargo:rerun-if-changed={}", schema_path.display());
    println!("cargo:rerun-if-env-changed=KEEPD_MIN_SCHEMA_VERSION");
    println!("cargo:rerun-if-env-changed=KEEPD_MAX_SCHEMA_VERSION");
    println!("cargo:rerun-if-env-changed=KEEPD_RELEASE_VERSION");

    let json_text = fs::read_to_string(&schema_path)
        .expect("Failed to read ../protocol/schema_version.json during build");

    let min_v = env::var("KEEPD_MIN_SCHEMA_VERSION")
        .ok()
        .and_then(|v| v.parse::<u32>().ok())
        .or_else(|| extract_json_u32(&json_text, "server", "min_schema_version"))
        .expect("server.min_schema_version missing in protocol/schema_version.json");

    let max_v = env::var("KEEPD_MAX_SCHEMA_VERSION")
        .ok()
        .and_then(|v| v.parse::<u32>().ok())
        .or_else(|| extract_json_u32(&json_text, "server", "max_schema_version"))
        .expect("server.max_schema_version missing in protocol/schema_version.json");

    let rel_ver = env::var("KEEPD_RELEASE_VERSION")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| extract_json_str(&json_text, "server", "release_version"))
        .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string());

    assert!(min_v >= 1, "SERVER_MIN_SCHEMA_VERSION must be >= 1");
    assert!(
        min_v <= max_v,
        "Invalid server schema range: min ({}) > max ({})",
        min_v,
        max_v
    );

    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    println!("cargo:rerun-if-env-changed=SDKROOT");
    if target_os == "macos" {
        let sdk = env::var("SDKROOT")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| {
                std::process::Command::new("xcrun")
                    .arg("--show-sdk-path")
                    .output()
                    .ok()
                    .filter(|o| o.status.success())
                    .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
                    .filter(|s| !s.is_empty())
            });
        if let Some(sdk_path) = sdk {
            let usr_lib = PathBuf::from(&sdk_path).join("usr/lib");
            if usr_lib.join("libiconv.tbd").exists() || usr_lib.join("libiconv.dylib").exists() {
                println!("cargo:rustc-link-search=native={}", usr_lib.display());
            }
        }
    }

    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR not set"));
    let generated = format!(
        "pub const SERVER_MIN_SCHEMA_VERSION: u32 = {min_v};\n\
         pub const SERVER_MAX_SCHEMA_VERSION: u32 = {max_v};\n\
         pub const SERVER_RELEASE_VERSION: &str = {rel_ver:?};\n"
    );
    fs::write(out_dir.join("schema_build_info.rs"), generated)
        .expect("Failed to write schema_build_info.rs");
}
