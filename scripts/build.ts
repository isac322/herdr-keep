#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const DIST_ROOT = path.join(REPO_ROOT, "dist");
const DIST_SRC = path.join(DIST_ROOT, "src");
const DIST_MODS = path.join(DIST_ROOT, "mods");

const RUNTIME_SRC_MODULES = [
  "keep_schema_version",
  "keep_session_semantics",
  "keep_client",
  "keep_i18n",
  "keep_ui_sdk",
  "keep_ui",
  "keep_file_stage",
  "keep_core",
  "keep_folder_browser",
  "keep_links",
  "keep_ui_bridge",
];

const transpiler = new Bun.Transpiler({
  loader: "ts",
  target: "browser",
  trimUnusedImports: true,
  tsconfig: {
    compilerOptions: {
      verbatimModuleSyntax: false,
      useDefineForClassFields: false,
    },
  },
});

const jsValidator = new Bun.Transpiler({ loader: "js" });

const FROM_TS_RE = /(\bfrom\s+["'])(?:\.\.\/\.\.\/src\/|\.\/)([a-zA-Z0-9_]+)\.ts(["'])/g;
const SIDE_EFFECT_TS_RE = /(\bimport\s+["'])(?:\.\.\/\.\.\/src\/|\.\/)([a-zA-Z0-9_]+)\.ts(["'])/g;
const DYNAMIC_IMPORT_TS_RE = /(\bimport\s*\(\s*["'])(?:\.\.\/\.\.\/src\/|\.\/)([a-zA-Z0-9_]+)\.ts(["']\s*\))/g;
const LEFTOVER_TS_IMPORT_RE = /\b(?:import|export)\b[^;\n]*["'][^"']+\.ts["']/;

function rewriteModuleSpecifiers(jsCode: string): string {
  return jsCode
    .replace(FROM_TS_RE, "$1./$2.js$3")
    .replace(SIDE_EFFECT_TS_RE, "$1./$2.js$3")
    .replace(DYNAMIC_IMPORT_TS_RE, "$1./$2.js$3");
}

function buildFile(srcPath: string, outPath: string): void {
  const tsCode = fs.readFileSync(srcPath, "utf8");
  const stripped = transpiler.transformSync(tsCode);
  const outCode = rewriteModuleSpecifiers(stripped);

  if (LEFTOVER_TS_IMPORT_RE.test(outCode)) {
    throw new Error(`Leftover .ts module specifier in emitted JS: ${outPath}`);
  }

  // Validate emitted output is pure ES2022 JS without TypeScript syntax
  jsValidator.scan(outCode);

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, outCode, "utf8");
}

function main(): void {
  const t0 = performance.now();
  const manifestPath = path.join(REPO_ROOT, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
    mods?: Array<{ name: string }>;
  };
  const modNames = (manifest.mods || []).map((m) => m.name).filter(Boolean);
  if (modNames.length === 0) {
    throw new Error("manifest.json contains no mods");
  }

  fs.rmSync(DIST_SRC, { recursive: true, force: true });
  fs.rmSync(DIST_MODS, { recursive: true, force: true });
  fs.mkdirSync(DIST_SRC, { recursive: true });
  fs.mkdirSync(DIST_MODS, { recursive: true });

  let count = 0;

  for (const baseName of RUNTIME_SRC_MODULES) {
    const srcPath = path.join(REPO_ROOT, "src", `${baseName}.ts`);
    const outPath = path.join(DIST_SRC, `${baseName}.js`);
    buildFile(srcPath, outPath);
    count += 1;
  }

  for (const modName of modNames) {
    // main.ts is the view; link.ts, when present, is the terminal link handler.
    for (const entry of ["main", "link"]) {
      const srcPath = path.join(REPO_ROOT, "mods", modName, `${entry}.ts`);
      if (entry === "link" && !fs.existsSync(srcPath)) continue;
      buildFile(srcPath, path.join(DIST_MODS, modName, `${entry}.js`));
      count += 1;
    }
  }

  const ms = (performance.now() - t0).toFixed(1);
  console.log(`Built ${count} JS modules into dist/ in ${ms}ms`);
}

main();
