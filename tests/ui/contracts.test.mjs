import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "bun:test";
import { REPO_ROOT, manifest } from "./driver.mjs";

const layoutJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "layouts", "keep.json"), "utf8"));
const programsJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "config", "programs.keep.json"), "utf8"));

function collectLayoutIds(node, acc = {}) {
  if (!node || typeof node !== "object") return acc;
  if (node.id) acc[node.id] = node;
  if (Array.isArray(node.children)) {
    for (const c of node.children) collectLayoutIds(c, acc);
  }
  return acc;
}

function assertZeroPaneRadius(node, loc = "layouts/keep.json") {
  let count = 0;
  if (!node || typeof node !== "object") return count;
  if (Array.isArray(node)) {
    node.forEach((item, idx) => {
      count += assertZeroPaneRadius(item, `${loc}[${idx}]`);
    });
    return count;
  }
  if (node.pane && typeof node.pane === "object" && "radius" in node.pane) {
    assert.equal(node.pane.radius, 0, `${loc}.pane.radius must be 0 (Option B square layout)`);
    count++;
  }
  for (const [k, v] of Object.entries(node)) {
    if (k !== "pane") count += assertZeroPaneRadius(v, `${loc}.${k}`);
  }
  return count;
}

describe("UI structural contracts & SDK architectural lint", () => {
  test("manifest, layout topology, theme & harness icon assets invariants", () => {
    assert.equal(manifest.mods.length, 24, "Expected exactly 24 mods");
    assert.ok(!manifest.mods.some((m) => m.name === "keep-home"), "keep-home must not be in manifest");
    assert.ok(
      manifest.mods.some((m) => m.name === "keep-subtabs"),
      "keep-subtabs must be in manifest"
    );
    assert.ok(
      manifest.mods.some((m) => m.name === "keep-project-home"),
      "keep-project-home must be in manifest"
    );
    assert.ok(
      manifest.mods.some((m) => m.name === "keep-pane"),
      "keep-pane must be in manifest"
    );
    assert.equal(layoutJson.toast, "keep-toast", "layouts/keep.json routes toasts through keep-toast");

    const modalMods = manifest.mods.filter((m) => m.manifest?.overlay?.modal === true).map((m) => m.name);
    assert.deepEqual(modalMods, ["keep-confirm"], "ONLY keep-confirm may have overlay.modal: true");

    const layoutStr = JSON.stringify(layoutJson);
    assert.equal(layoutStr.includes("main-stack"), false, "layouts/keep.json must not reference main-stack");
    assert.equal(layoutStr.includes("keep-home"), false, "layouts/keep.json must not reference keep-home");
    const lNodes = collectLayoutIds(layoutJson);
    assert.equal(lNodes.sidebar?.resizable, false, "sidebar must set resizable: false");
    assert.equal(lNodes.work?.resizable, false, "work must set resizable: false");
    assert.equal(lNodes.panel?.resizable, false, "panel must set resizable: false");
    assert.equal(lNodes["work-stack"], undefined, "work-body must NOT use full-window work-stack");
    assert.equal(lNodes["new-thread-draft"], undefined, "new-thread-draft block removed in favor of centered dialog");
    assert.equal(lNodes["work-strip"]?.type, "stack", "work-strip is a fixed-height stack hosting sub-tabs and banner");
    assert.equal(lNodes["work-strip"]?.active, "sub-tabs", "work-strip defaults to sub-tabs");
    assert.equal(
      Boolean(lNodes["work-strip"]?.hidden),
      false,
      "work-strip must stay permanently visible to avoid terminal PTY resizes"
    );
    assert.ok(Number(lNodes["work-strip"]?.size?.px) > 0, "work-strip must have a fixed pixel height");
    assert.equal(lNodes["sub-tabs"]?.content?.mod, "keep-subtabs", "sub-tabs block mounts keep-subtabs");
    assert.equal(Boolean(lNodes["sub-tabs"]?.hidden), false, "sub-tabs block must not be hidden inside work-strip");
    assert.equal(lNodes["banner"]?.content?.mod, "keep-banner", "banner block mounts keep-banner");
    assert.equal(Boolean(lNodes["banner"]?.hidden), false, "banner block must not be hidden inside work-strip");
    assert.equal(lNodes["work-content"]?.type, "stack", "work-content wraps work-stage and project-home");
    assert.equal(lNodes["work-content"]?.active, "work-stage", "work-content defaults to work-stage");
    assert.equal(lNodes["work-stage"]?.type, "column", "work-stage wraps work-stage-row and file-stage-bottom");
    assert.equal(lNodes["work-stage-row"]?.type, "row", "work-stage-row wraps terminal-col and file-stage");
    assert.equal(lNodes["terminal-col"]?.type, "column", "terminal-col wraps active-tab");
    assert.equal(lNodes["file-stage"]?.content?.mod, "keep-file-viewer", "file-stage mounts keep-file-viewer");
    assert.equal(
      lNodes["file-stage-bottom"]?.content?.mod,
      "keep-file-viewer",
      "file-stage-bottom mounts keep-file-viewer"
    );
    assert.equal(
      lNodes["project-home"]?.content?.mod,
      "keep-project-home",
      "project-home block mounts keep-project-home"
    );
    assert.equal(lNodes["active-tab"]?.content?.tab, "active", "active-tab renders inside terminal-col");
    assert.ok(assertZeroPaneRadius(layoutJson) >= 4, "layouts/keep.json checks active-tab and all pane_gaps presets");
    assert.equal(
      lNodes["active-tab"]?.content?.pane?.header?.content?.mod,
      "keep-pane",
      "pane header uses keep-pane mod"
    );

    const overlayMods = manifest.mods.filter((m) => m.manifest?.overlay);
    assert.ok(overlayMods.length >= 8, "Expected overlay mods in manifest.json");
    for (const m of overlayMods) {
      assert.equal(m.manifest.overlay.frame, "none", `${m.name}: overlay must use frameless frame: "none"`);
    }
    for (const [modName, expected] of [
      ["keep-new-thread", { kind: "dialog", frame: "none", width: 1, height: 1 }],
      ["keep-new-project", { kind: "dialog", frame: "none", width: 1, height: 1 }],
      ["keep-settings", { kind: "dialog", frame: "none", width: 1, height: 1 }],
      ["keep-prs", { kind: "dialog", frame: "none", width: 1, height: 1 }],
      ["keep-confirm", { kind: "dialog", frame: "none", modal: true, width: 1, height: 1 }],
      ["keep-snooze", { kind: "popup", frame: "none", width: 264 }],
      ["keep-handoff", { kind: "popup", frame: "none", width: 288 }],
      ["keep-project-filter", { kind: "popup", frame: "none", width: 244 }],
      ["keep-context-menu", { kind: "popup", frame: "none", width: 244 }],
    ]) {
      assert.deepEqual(
        manifest.mods.find((m) => m.name === modName)?.manifest?.overlay,
        expected,
        `${modName} manifest matches expected overlay config`
      );
    }
    assert.equal(
      manifest.mods.find((m) => m.name === "keep-settings")?.folderBrowser,
      true,
      "keep-settings enables folderBrowser for remote location picking"
    );
    assert.equal(
      manifest.mods.find((m) => m.name === "keep-new-project")?.folderBrowser,
      true,
      "keep-new-project enables folderBrowser"
    );

    const darkThemeJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "themes", "keep.json"), "utf8"));
    assert.equal(darkThemeJson.colors?.chrome, "#0e1016", "Dark theme Monotone Step Bleed chrome #0e1016");
    assert.equal(darkThemeJson.colors?.surface, "#08090b", "Dark theme keeps terminal surface #08090b");
    assert.equal(darkThemeJson.colors?.popover, "#141821", "Dark theme Monotone Step Bleed popover #141821");
    assert.equal(darkThemeJson.colors?.raised, "#1a202d", "Dark theme Monotone Step Bleed raised #1a202d");
    assert.equal(lNodes.panel?.background, "chrome", "Right panel matches sidebar chrome background");

    for (const iconName of [
      "harness-antigravity.png",
      "harness-omp.png",
      "harness-claude.svg",
      "harness-codex.svg",
      "omo-native.svg",
    ]) {
      assert.ok(
        fs.existsSync(path.join(REPO_ROOT, "src", "icons", iconName)),
        `Official harness icon src/icons/${iconName} must exist`
      );
    }
    const omoSvg = fs.readFileSync(path.join(REPO_ROOT, "src", "icons", "omo-native.svg"), "utf8");
    assert.ok(
      omoSvg.includes("<svg") && omoSvg.includes('fill-rule="evenodd"') && omoSvg.length > 1500,
      "src/icons/omo-native.svg must be valid detailed vector SVG"
    );
    assert.equal(programsJson.programs?.antigravity?.icon, "mods/keep-sidebar/icons/harness-antigravity.png");
    assert.equal(programsJson.programs?.claude?.icon, "mods/keep-sidebar/icons/harness-claude.svg");
    assert.equal(programsJson.programs?.codex?.icon, "mods/keep-sidebar/icons/harness-codex.svg");
    assert.equal(programsJson.programs?.omp?.icon, "mods/keep-sidebar/icons/harness-omp.png");
    assert.equal(programsJson.programs?.omo?.tint, true);
    assert.equal(
      programsJson.programs?.omo?.tile,
      undefined,
      "OmO program entry uses transparent vector SVG without tile box"
    );
    assert.equal(programsJson.programs?.omo?.icon, "mods/keep-sidebar/icons/omo-native.svg");
    assert.ok(programsJson.programs?.omo?.match?.includes("oh-my-openagent"));
  });

  test("27a: strict UI SDK architectural lint across all 24 mods + FolderBrowserController", () => {
    const modDirs = fs
      .readdirSync(path.join(REPO_ROOT, "mods"), { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.startsWith("keep-"))
      .map((d) => d.name)
      .sort();
    assert.equal(modDirs.length, 24, `27a: expected 24 keep-* mod dirs, got ${modDirs.length}`);
    assert.deepEqual(
      manifest.mods.map((m) => m.name).sort(),
      modDirs,
      "27a: manifest.json matches all 24 keep-* mod dirs"
    );

    const FORBIDDEN_LEGACY =
      /\b(qaNode|qaInput|qaVirtualList|qaEditor|qaScroll|qaFocus|withQaInert|withQaCollapsed|withQaHoverParent)\b/;
    const FORBIDDEN_RAW_HANDLER =
      /\.(on_click|on_mouse_down|on_key_down|on_hover|on_item_click|on_window_mouse_move|on_window_mouse_up|on_mouse_down_out|on_scroll_wheel|on_action)\s*\(/;
    const FORBIDDEN_CORNER = /\.rounded\s*\(\s*([4-9]|[1-9]\d+)\s*\)|\.rounded_(sm|md|lg|xl|2xl)\s*\(/;
    const FORBIDDEN_TIMER = /\b(setTimeout|clearTimeout|setInterval|clearInterval)\b/;

    for (const modName of modDirs) {
      const modPath = path.join(REPO_ROOT, "mods", modName);
      const src = fs.readFileSync(path.join(modPath, "main.ts"), "utf8");
      const strippedMain = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

      assert.ok(src.includes("createViewScope("), `27a (${modName}): missing createViewScope call`);
      assert.ok(
        new RegExp(`modName:\\s*"${modName}"`).test(src),
        `27a (${modName}): createViewScope must pass modName: "${modName}"`
      );
      assert.ok(
        src.includes("withFrameSnapshot(") && /withFrameSnapshot\([\s\S]*,\s*this\._scope\s*\)/.test(src),
        `27a (${modName}): render must pass this._scope to withFrameSnapshot`
      );

      const tsFiles = fs
        .readdirSync(modPath)
        .filter((f) => f.endsWith(".ts"))
        .sort();
      for (const tsFile of tsFiles) {
        const relFile = `${modName}/${tsFile}`;
        const stripped =
          tsFile === "main.ts"
            ? strippedMain
            : fs
                .readFileSync(path.join(modPath, tsFile), "utf8")
                .replace(/\/\*[\s\S]*?\*\//g, "")
                .replace(/^\s*\/\/.*$/gm, "");

        const legacyMatch = stripped.match(FORBIDDEN_LEGACY);
        assert.equal(
          legacyMatch,
          null,
          `27a (${relFile}): legacy instrumentation '${legacyMatch?.[0]}' must not appear in mods; use zed* SDK primitives`
        );
        const rawMatch = stripped.match(FORBIDDEN_RAW_HANDLER);
        assert.equal(
          rawMatch,
          null,
          `27a (${relFile}): raw GPUI handler '${rawMatch?.[0]}' must be routed through zed* SDK primitives`
        );
        const cornerMatch = stripped.match(FORBIDDEN_CORNER);
        assert.equal(
          cornerMatch,
          null,
          `27a (${relFile}): non-zero Option B corner radius '${cornerMatch?.[0]}' is forbidden in mods`
        );
        const timerMatch = stripped.match(FORBIDDEN_TIMER);
        assert.equal(
          timerMatch,
          null,
          `27a (${relFile}): global JS timer '${timerMatch?.[0]}' is forbidden in mods (use createViewScope/cx.sleep)`
        );
      }
      assert.equal(
        /\bv_virtual_list\s*\(/.test(strippedMain),
        false,
        `27a (${modName}): use zedVirtualList instead of raw v_virtual_list`
      );
      assert.equal(
        /\bEditor\.new\s*\(/.test(strippedMain),
        false,
        `27a (${modName}): use zedCodeEditor instead of raw Editor.new`
      );
      assert.equal(
        /\bTextView\.markdown\s*\(/.test(strippedMain),
        false,
        `27a (${modName}): use zedMarkdownView instead of raw TextView.markdown`
      );
      if (/\bInput(?:State)?\.new\s*\(/.test(strippedMain)) {
        assert.ok(
          /\b(zedInputBar|zedInputField)\s*\(/.test(strippedMain),
          `27a (${modName}): InputState must be paired with zedInputBar/zedInputField`
        );
      }
    }
    const fbSrc = fs
      .readFileSync(path.join(REPO_ROOT, "src", "keep_folder_browser.ts"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    assert.equal(FORBIDDEN_LEGACY.test(fbSrc), false, "27a (keep_folder_browser): no legacy qa* calls");
    assert.equal(FORBIDDEN_RAW_HANDLER.test(fbSrc), false, "27a (keep_folder_browser): no raw .on_* handlers");
  });

  test("UI interactive controls across all 24 mods provide semantic labels", () => {
    const findCallEnd = (s, openIdx) => {
      let depth = 0;
      let inStr = null;
      let esc = false;
      for (let i = openIdx; i < s.length; i++) {
        const ch = s[i];
        if (esc) {
          esc = false;
          continue;
        }
        if (inStr) {
          if (ch === "\\") esc = true;
          else if (ch === inStr) inStr = null;
          continue;
        }
        if (ch === '"' || ch === "'" || ch === "`") inStr = ch;
        else if (ch === "(") depth++;
        else if (ch === ")") {
          depth--;
          if (depth === 0) return i;
        }
      }
      return -1;
    };
    const splitTopArgs = (argStr) => {
      const args = [];
      let start = 0;
      let dp = 0;
      let db = 0;
      let dc = 0;
      let inStr = null;
      let esc = false;
      for (let i = 0; i < argStr.length; i++) {
        const ch = argStr[i];
        if (esc) {
          esc = false;
          continue;
        }
        if (inStr) {
          if (ch === "\\") esc = true;
          else if (ch === inStr) inStr = null;
          continue;
        }
        if (ch === '"' || ch === "'" || ch === "`") inStr = ch;
        else if (ch === "(") dp++;
        else if (ch === ")") dp--;
        else if (ch === "[") db++;
        else if (ch === "]") db--;
        else if (ch === "{") dc++;
        else if (ch === "}") dc--;
        else if (ch === "," && dp === 0 && db === 0 && dc === 0) {
          args.push(argStr.slice(start, i).trim());
          start = i + 1;
        }
      }
      if (argStr.slice(start).trim()) args.push(argStr.slice(start).trim());
      return args;
    };

    const missing = [];
    for (const m of manifest.mods) {
      const s = fs.readFileSync(path.join(REPO_ROOT, "mods", m.name, "main.ts"), "utf8");
      for (const fn of ["zedSwitch", "zedInteractive", "zedTab", "zedListRow"]) {
        for (const match of s.matchAll(new RegExp(`\\b${fn}\\s*\\(`, "g"))) {
          const end = findCallEnd(s, match.index + match[0].length - 1);
          const args = splitTopArgs(s.slice(match.index + match[0].length, end));
          const optsArg = fn === "zedSwitch" ? args[4] || "" : args[1] || "";
          if (!/\blabel\s*:/.test(optsArg) && !/\blabel\s*[,}]/.test(optsArg)) {
            const ln = s.slice(0, match.index).split("\n").length;
            missing.push(`${m.name}:${ln} (${fn})`);
          }
        }
      }
    }
    assert.deepEqual(missing, [], `Interactive controls missing label metadata: ${missing.join(", ")}`);
  });

  test("tests/ui/*.test.mjs never reach into private mock _meta fields directly", () => {
    const uiTestDir = path.join(REPO_ROOT, "tests", "ui");
    const files = fs
      .readdirSync(uiTestDir)
      .filter((f) => f.endsWith(".test.mjs"))
      .sort();
    const hits = [];
    const dot = ".";
    const rawMetaPattern = new RegExp(`${"\\" + dot}_meta\\b`);
    for (const f of files) {
      const raw = fs.readFileSync(path.join(uiTestDir, f), "utf8");
      const stripped = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      if (rawMetaPattern.test(stripped)) hits.push(f);
    }
    assert.deepEqual(
      hits,
      [],
      `Use dual-channel driver helpers instead of raw private tree fields in: ${hits.join(", ")}`
    );
  });
});
