#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const DIST_ROOT = path.join(REPO_ROOT, "dist");
const DIST_SRC = path.join(DIST_ROOT, "src");
const DIST_MODS = path.join(DIST_ROOT, "mods");
// Installed output: one minified file per entry. `bundle-qa` also contains the UI bridge.
const DIST_BUNDLE = path.join(DIST_ROOT, "bundle");
const DIST_BUNDLE_QA = path.join(DIST_ROOT, "bundle-qa");
const DIST_BUNDLE_MAPS = path.join(DIST_ROOT, "bundle-maps");

const RUNTIME_SRC_MODULES = [
  "keep_schema_version",
  "keep_session_semantics",
  "keep_agents",
  "keep_client",
  "keep_i18n",
  "keep_ui_sdk",
  "keep_ui",
  "keep_file_stage",
  "keep_core",
  "keep_folder_browser",
  "keep_settings_history",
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

function bundleResolver(qaBridge: boolean): Bun.BunPlugin {
  return {
    name: "keep-bundle",
    setup(build) {
      // Host modules, including "net" and "buffer", which Bun would otherwise replace with browser polyfills.
      build.onResolve({ filter: /^[^./]/ }, (args) =>
        args.kind.startsWith("entry-point") || path.isAbsolute(args.path)
          ? undefined
          : { path: args.path, external: true }
      );
      build.onResolve({ filter: /^\.\/keep_[a-z0-9_]+\.js$/ }, (args) =>
        args.path === "./keep_ui_bridge.js" && !qaBridge
          ? { path: args.path, external: true }
          : { path: path.join(DIST_SRC, args.path) }
      );
    },
  };
}

async function bundleEntry(modName: string, entry: string, qaBridge: boolean): Promise<number> {
  const result = await Bun.build({
    entrypoints: [path.join(DIST_MODS, modName, `${entry}.js`)],
    format: "esm",
    minify: true,
    sourcemap: qaBridge ? "none" : "external",
    plugins: [bundleResolver(qaBridge)],
  });
  if (!result.success) throw new AggregateError(result.logs, `Bundling ${modName}/${entry}.js failed`);
  let bytes = 0;
  for (const output of result.outputs) {
    const isMap = output.kind === "sourcemap";
    const root = isMap ? DIST_BUNDLE_MAPS : qaBridge ? DIST_BUNDLE_QA : DIST_BUNDLE;
    await Bun.write(path.join(root, modName, isMap ? `${entry}.js.map` : `${entry}.js`), output);
    if (!isMap) bytes += output.size;
  }
  return bytes;
}

interface AgentCatalogJson {
  agents: Array<{
    id: string;
    name: string;
    bin: string;
    extraBins?: string[];
    icon: string;
    tint: boolean;
    color: string | null;
    settingsOrder: number;
    handoffNative: boolean;
    handoffFallbackOrder: number | null;
    handoffPromptArgs: string[];
    detect: { substrings: string[]; commands: string[] };
    title: { prefixes: string[]; genericTokens: string[] };
    launchArgs: string[];
    resumeArgs?: string[];
    program?: Record<string, unknown> & { key: string; order?: number };
  }>;
}

function writeIfChanged(filePath: string, content: string): void {
  const prev = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : null;
  if (prev !== content) {
    fs.writeFileSync(filePath, content, "utf8");
  }
}

function formatTsValue(val: unknown, indent = 0): string {
  if (val === null) return "null";
  if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
    return JSON.stringify(val);
  }
  const pad = " ".repeat(indent);
  const innerPad = " ".repeat(indent + 2);
  if (Array.isArray(val)) {
    if (val.length === 0) return "[]";
    const inline = `[${val.map((item) => formatTsValue(item, 0)).join(", ")}]`;
    if (val.every((item) => typeof item !== "object" || item === null) && indent + inline.length <= 100) {
      return inline;
    }
    const lines = val.map((item) => `${innerPad}${formatTsValue(item, indent + 2)},`);
    return `[\n${lines.join("\n")}\n${pad}]`;
  }
  if (typeof val === "object") {
    const entries = Object.entries(val as Record<string, unknown>);
    if (entries.length === 0) return "{}";
    const inlineParts = entries.map(([k, v]) => {
      const key = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(k) ? k : JSON.stringify(k);
      return `${key}: ${formatTsValue(v, 0)}`;
    });
    const inline = `{ ${inlineParts.join(", ")} }`;
    if (entries.every(([, v]) => typeof v !== "object" || v === null) && indent + inline.length <= 100) {
      return inline;
    }
    const lines = entries.map(([k, v]) => {
      const key = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(k) ? k : JSON.stringify(k);
      return `${innerPad}${key}: ${formatTsValue(v, indent + 2)},`;
    });
    return `{\n${lines.join("\n")}\n${pad}}`;
  }
  return String(val);
}

function syncAgentArtifacts(): void {
  const catalogPath = path.join(REPO_ROOT, "protocol", "agents.json");
  const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8")) as AgentCatalogJson;

  const tsEntries = catalog.agents.map((a) => ({
    id: a.id,
    name: a.name,
    bin: a.bin,
    extraBins: a.extraBins || [],
    icon: a.icon,
    tint: a.tint,
    color: a.color,
    settingsOrder: a.settingsOrder,
    handoffNative: Boolean(a.handoffNative),
    supportsHandoffPrompt: Boolean(
      a.handoffNative || (Array.isArray(a.handoffPromptArgs) && a.handoffPromptArgs.length > 0)
    ),
    detect: a.detect,
    title: a.title,
    launchArgs: a.launchArgs,
  }));

  const settingsRows = [...tsEntries]
    .sort((a, b) => a.settingsOrder - b.settingsOrder)
    .map((a) => ({ key: a.id, name: a.name }));

  const tsContent = [
    "// Auto-synced from protocol/agents.json by scripts/build.ts.",
    "",
    "export interface AgentCatalogDetect {",
    "  substrings: readonly string[];",
    "  commands: readonly string[];",
    "}",
    "",
    'export type AgentSpinnerClass = "braille" | "pua" | "status";',
    'export type AgentTitlePriority = "osc-over-transcript" | "transcript-over-osc";',
    "",
    "export interface AgentCatalogTitle {",
    "  prefixes: readonly string[];",
    "  genericTokens: readonly string[];",
    "  marks: readonly string[];",
    "  spinnerClasses: readonly AgentSpinnerClass[];",
    "  configurableSpinner: boolean;",
    "  priority: AgentTitlePriority;",
    "}",
    "",
    "export interface AgentCatalogEntry {",
    "  id: string;",
    "  name: string;",
    "  bin: string;",
    "  extraBins: readonly string[];",
    "  icon: string;",
    "  tint: boolean;",
    "  color: string | null;",
    "  settingsOrder: number;",
    "  handoffNative: boolean;",
    "  supportsHandoffPrompt: boolean;",
    "  detect: AgentCatalogDetect;",
    "  title: AgentCatalogTitle;",
    "  launchArgs: readonly string[];",
    "}",
    "",
    `export const AGENT_CATALOG: readonly AgentCatalogEntry[] = ${formatTsValue(tsEntries)};`,
    "",
    "export const AGENT_IDS: readonly string[] = AGENT_CATALOG.map((a) => a.id);",
    "",
    'export const AGENT_PICKER_CHOICES: readonly string[] = [...AGENT_IDS, "shell"];',
    "",
    "export const AGENT_SETTINGS_ROWS: ReadonlyArray<{ key: string; name: string }> = " +
      `${formatTsValue(settingsRows)};`,
    "",
    "function normalizeCmdTokenLeaf(rawTok: string): string {",
    '  const unquoted = rawTok.replace(/^["\']|["\']$/g, "");',
    '  const leaf = (unquoted.split(/[\\\\/]/).pop() || unquoted).replace(/\\.(exe|cmd|bat|ps1)$/i, "");',
    "  return leaf;",
    "}",
    "",
    "function matchesCommandBoundary(lower: string, _leaf: string, cmd: string): boolean {",
    "  if (!cmd) return false;",
    "  const target = cmd.toLowerCase();",
    "  for (const rawTok of lower.split(/\\s+/)) {",
    "    if (!rawTok) continue;",
    "    if (normalizeCmdTokenLeaf(rawTok) === target) return true;",
    "  }",
    "  return false;",
    "}",
    "",
    "export function detectAgentKindFromCatalog(raw: unknown): string | null {",
    '  const s = String(raw || "")',
    "    .trim()",
    "    .toLowerCase();",
    "  if (!s) return null;",
    "  const leaf = s.split(/[\\\\/]/).pop() || s;",
    "  for (const entry of AGENT_CATALOG) {",
    "    if (entry.detect.substrings.some((sub) => sub && s.includes(sub))) return entry.id;",
    "  }",
    "  for (const entry of AGENT_CATALOG) {",
    "    if (entry.detect.commands.some((cmd) => matchesCommandBoundary(s, leaf, cmd))) return entry.id;",
    "  }",
    "  return null;",
    "}",
    "",
    "export function getAgentLaunchArgs(agentId: string | null | undefined): string[] | null {",
    "  if (!agentId) return null;",
    "  const entry = AGENT_CATALOG.find((a) => a.id === agentId);",
    "  if (!entry || entry.launchArgs.length === 0) return null;",
    "  return [...entry.launchArgs];",
    "}",
    "",
  ].join("\n");

  writeIfChanged(path.join(REPO_ROOT, "src", "keep_agents.ts"), tsContent);

  const orderedPrograms = [...catalog.agents]
    .map((a, idx) => ({ idx, program: a.program }))
    .filter((item): item is { idx: number; program: Record<string, unknown> & { key: string; order?: number } } =>
      Boolean(item.program)
    )
    .sort((a, b) => (a.program.order ?? a.idx) - (b.program.order ?? b.idx));
  const programsObj: Record<string, Record<string, unknown>> = {};
  for (const { program } of orderedPrograms) {
    const { key, order: _order, ...rest } = program;
    programsObj[key] = rest;
  }
  const programsJson = `${JSON.stringify({ programs: programsObj }, null, 2)}\n`;
  writeIfChanged(path.join(REPO_ROOT, "config", "programs.keep.json"), programsJson);
}

function syncClientSchemaVersion(): void {
  const { client } = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "protocol", "schema_version.json"), "utf8")) as {
    client: { schema_version: number; release_version: string };
  };
  const content = [
    "// Auto-synced from protocol/schema_version.json by scripts/build.ts.",
    "// Clients pin a SINGLE schema version and contain zero backwards-compatibility code.",
    "",
    `export const CLIENT_SCHEMA_VERSION = ${client.schema_version};`,
    `export const CLIENT_RELEASE_VERSION = "${client.release_version}";`,
    "",
  ].join("\n");
  writeIfChanged(path.join(REPO_ROOT, "src", "keep_schema_version.ts"), content);
}

async function main(): Promise<void> {
  const t0 = performance.now();
  syncAgentArtifacts();
  syncClientSchemaVersion();
  const manifestPath = path.join(REPO_ROOT, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
    mods?: Array<{ name: string }>;
  };
  const modNames = (manifest.mods || []).map((m) => m.name).filter(Boolean);
  if (modNames.length === 0) {
    throw new Error("manifest.json contains no mods");
  }

  fs.rmSync(DIST_SRC, { recursive: true, force: true });
  for (const dir of [DIST_MODS, DIST_BUNDLE, DIST_BUNDLE_QA, DIST_BUNDLE_MAPS]) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  fs.mkdirSync(DIST_SRC, { recursive: true });
  fs.mkdirSync(DIST_MODS, { recursive: true });

  let count = 0;

  for (const baseName of RUNTIME_SRC_MODULES) {
    const srcPath = path.join(REPO_ROOT, "src", `${baseName}.ts`);
    const outPath = path.join(DIST_SRC, `${baseName}.js`);
    buildFile(srcPath, outPath);
    count += 1;
  }

  const entries: Array<[string, string]> = [];
  for (const modName of modNames) {
    // main.ts is the view; link.ts, when present, is the terminal link handler.
    for (const entry of ["main", "link"]) {
      const srcPath = path.join(REPO_ROOT, "mods", modName, `${entry}.ts`);
      if (entry === "link" && !fs.existsSync(srcPath)) continue;
      buildFile(srcPath, path.join(DIST_MODS, modName, `${entry}.js`));
      entries.push([modName, entry]);
      count += 1;
    }
  }

  const sizes = await Promise.all(entries.map(([modName, entry]) => bundleEntry(modName, entry, false)));
  await Promise.all(entries.map(([modName, entry]) => bundleEntry(modName, entry, true)));
  const bundledMb = (sizes.reduce((sum, size) => sum + size, 0) / 1e6).toFixed(1);

  const ms = (performance.now() - t0).toFixed(1);
  console.log(`Built ${count} JS modules and ${sizes.length} bundles (${bundledMb} MB) into dist/ in ${ms}ms`);
}

await main();
