// Auto-synced from protocol/agents.json by scripts/build.ts.

export interface AgentCatalogDetect {
  substrings: readonly string[];
  commands: readonly string[];
}

export type AgentSpinnerClass = "braille" | "pua" | "status";
export type AgentTitlePriority = "osc-over-transcript" | "transcript-over-osc";

export interface AgentCatalogTitle {
  prefixes: readonly string[];
  genericTokens: readonly string[];
  marks: readonly string[];
  spinnerClasses: readonly AgentSpinnerClass[];
  configurableSpinner: boolean;
  priority: AgentTitlePriority;
}

export interface AgentCatalogEntry {
  id: string;
  name: string;
  bin: string;
  extraBins: readonly string[];
  icon: string;
  tint: boolean;
  color: string | null;
  settingsOrder: number;
  handoffNative: boolean;
  supportsHandoffPrompt: boolean;
  detect: AgentCatalogDetect;
  title: AgentCatalogTitle;
  launchArgs: readonly string[];
}

export const AGENT_CATALOG: readonly AgentCatalogEntry[] = [
  {
    id: "claude",
    name: "Claude Code",
    bin: "claude",
    extraBins: [],
    icon: "harness-claude",
    tint: true,
    color: "#d97757",
    settingsOrder: 10,
    handoffNative: true,
    supportsHandoffPrompt: true,
    detect: {
      substrings: ["claude"],
      commands: [],
    },
    title: {
      prefixes: ["claude"],
      genericTokens: ["claude", "claude code"],
      marks: [],
      spinnerClasses: ["braille", "status"],
      configurableSpinner: false,
      priority: "osc-over-transcript",
    },
    launchArgs: ["claude"],
  },
  {
    id: "codex",
    name: "Codex",
    bin: "codex",
    extraBins: [],
    icon: "harness-codex",
    tint: true,
    color: null,
    settingsOrder: 20,
    handoffNative: true,
    supportsHandoffPrompt: true,
    detect: {
      substrings: ["codex"],
      commands: [],
    },
    title: {
      prefixes: ["codex"],
      genericTokens: ["codex", "openai codex"],
      marks: [],
      spinnerClasses: ["braille", "status"],
      configurableSpinner: false,
      priority: "osc-over-transcript",
    },
    launchArgs: ["codex", "--no-daemon"],
  },
  {
    id: "pi",
    name: "Pi",
    bin: "pi",
    extraBins: [],
    icon: "harness-pi",
    tint: true,
    color: null,
    settingsOrder: 30,
    handoffNative: false,
    supportsHandoffPrompt: true,
    detect: {
      substrings: ["pi-coding-agent"],
      commands: ["pi"],
    },
    title: {
      prefixes: ["pi", "π"],
      genericTokens: ["pi", "π"],
      marks: ["π"],
      spinnerClasses: ["braille", "pua", "status"],
      configurableSpinner: true,
      priority: "osc-over-transcript",
    },
    launchArgs: ["pi"],
  },
  {
    id: "opencode",
    name: "OpenCode",
    bin: "opencode",
    extraBins: ["opencode2"],
    icon: "harness-opencode",
    tint: true,
    color: null,
    settingsOrder: 40,
    handoffNative: false,
    supportsHandoffPrompt: true,
    detect: {
      substrings: [],
      commands: ["opencode", "opencode2"],
    },
    title: {
      prefixes: ["opencode"],
      genericTokens: ["opencode"],
      marks: [],
      spinnerClasses: ["braille", "status"],
      configurableSpinner: false,
      priority: "osc-over-transcript",
    },
    launchArgs: ["opencode"],
  },
  {
    id: "cursor",
    name: "Cursor",
    bin: "cursor-agent",
    extraBins: [],
    icon: "harness-cursor",
    tint: true,
    color: null,
    settingsOrder: 50,
    handoffNative: false,
    supportsHandoffPrompt: true,
    detect: {
      substrings: ["cursor-agent"],
      commands: ["cursor-agent"],
    },
    title: {
      prefixes: ["cursor-agent", "cursor"],
      genericTokens: ["cursor-agent", "cursor"],
      marks: [],
      spinnerClasses: ["braille", "status"],
      configurableSpinner: false,
      priority: "osc-over-transcript",
    },
    launchArgs: ["cursor-agent"],
  },
  {
    id: "copilot",
    name: "Copilot",
    bin: "copilot",
    extraBins: [],
    icon: "harness-copilot",
    tint: true,
    color: null,
    settingsOrder: 60,
    handoffNative: false,
    supportsHandoffPrompt: true,
    detect: {
      substrings: ["github-copilot", "@github/copilot"],
      commands: ["copilot"],
    },
    title: {
      prefixes: ["copilot"],
      genericTokens: ["copilot", "github copilot"],
      marks: [],
      spinnerClasses: ["braille", "status"],
      configurableSpinner: false,
      priority: "osc-over-transcript",
    },
    launchArgs: ["copilot"],
  },
  {
    id: "amp",
    name: "Amp",
    bin: "amp",
    extraBins: [],
    icon: "harness-amp",
    tint: false,
    color: "#f34e3f",
    settingsOrder: 70,
    handoffNative: false,
    supportsHandoffPrompt: false,
    detect: {
      substrings: ["@sourcegraph/amp", "@ampcode/cli"],
      commands: ["amp"],
    },
    title: {
      prefixes: ["amp"],
      genericTokens: ["amp"],
      marks: [],
      spinnerClasses: ["braille", "status"],
      configurableSpinner: false,
      priority: "osc-over-transcript",
    },
    launchArgs: ["amp"],
  },
  {
    id: "gemini",
    name: "Gemini",
    bin: "gemini",
    extraBins: [],
    icon: "harness-gemini",
    tint: true,
    color: null,
    settingsOrder: 80,
    handoffNative: false,
    supportsHandoffPrompt: true,
    detect: {
      substrings: ["@google/gemini-cli", "gemini-cli"],
      commands: ["gemini"],
    },
    title: {
      prefixes: ["gemini"],
      genericTokens: ["gemini", "gemini cli", "google gemini"],
      marks: [],
      spinnerClasses: ["braille", "status"],
      configurableSpinner: false,
      priority: "osc-over-transcript",
    },
    launchArgs: ["gemini"],
  },
  {
    id: "grok",
    name: "Grok",
    bin: "grok",
    extraBins: ["gork"],
    icon: "harness-grok",
    tint: true,
    color: null,
    settingsOrder: 90,
    handoffNative: false,
    supportsHandoffPrompt: true,
    detect: {
      substrings: ["grok-build", ".grok/bin/", "\\.grok\\bin\\"],
      commands: ["grok", "gork"],
    },
    title: {
      prefixes: ["grok"],
      genericTokens: ["grok"],
      marks: [],
      spinnerClasses: ["braille", "status"],
      configurableSpinner: false,
      priority: "osc-over-transcript",
    },
    launchArgs: ["grok"],
  },
  {
    id: "agy",
    name: "Antigravity",
    bin: "agy",
    extraBins: [],
    icon: "harness-antigravity.png",
    tint: false,
    color: "#60a5fa",
    settingsOrder: 100,
    handoffNative: false,
    supportsHandoffPrompt: true,
    detect: {
      substrings: ["antigravity"],
      commands: ["agy"],
    },
    title: {
      prefixes: ["agy"],
      genericTokens: ["agy", "antigravity"],
      marks: [],
      spinnerClasses: ["braille", "status"],
      configurableSpinner: false,
      priority: "transcript-over-osc",
    },
    launchArgs: ["agy"],
  },
  {
    id: "omp",
    name: "oh-my-pi",
    bin: "omp",
    extraBins: [],
    icon: "harness-omp.png",
    tint: false,
    color: "#9b4dff",
    settingsOrder: 110,
    handoffNative: true,
    supportsHandoffPrompt: true,
    detect: {
      substrings: ["oh-my-pi"],
      commands: ["omp"],
    },
    title: {
      prefixes: ["omp", "π"],
      genericTokens: ["omp", "oh-my-pi", "π"],
      marks: ["π"],
      spinnerClasses: ["braille", "pua", "status"],
      configurableSpinner: true,
      priority: "osc-over-transcript",
    },
    launchArgs: ["omp"],
  },
  {
    id: "omo",
    name: "OmO",
    bin: "omo",
    extraBins: [],
    icon: "omo-native",
    tint: true,
    color: null,
    settingsOrder: 120,
    handoffNative: true,
    supportsHandoffPrompt: true,
    detect: {
      substrings: ["oh-my-openagent", "oh-my-opencode", "omo-native"],
      commands: ["omo"],
    },
    title: {
      prefixes: ["omo"],
      genericTokens: ["omo", "omo-native"],
      marks: [],
      spinnerClasses: ["braille", "status"],
      configurableSpinner: false,
      priority: "osc-over-transcript",
    },
    launchArgs: ["omo"],
  },
  {
    id: "crush",
    name: "Crush",
    bin: "crush",
    extraBins: [],
    icon: "harness-crush",
    tint: false,
    color: "#ff6daa",
    settingsOrder: 130,
    handoffNative: false,
    supportsHandoffPrompt: false,
    detect: {
      substrings: ["@charmland/crush"],
      commands: ["crush"],
    },
    title: {
      prefixes: ["crush"],
      genericTokens: ["crush"],
      marks: [],
      spinnerClasses: ["braille", "status"],
      configurableSpinner: false,
      priority: "osc-over-transcript",
    },
    launchArgs: ["crush"],
  },
  {
    id: "dsh-tui",
    name: "DeepSeek Harness",
    bin: "dsh-tui",
    extraBins: ["dst"],
    icon: "harness-dsh-tui",
    tint: true,
    color: null,
    settingsOrder: 140,
    handoffNative: false,
    supportsHandoffPrompt: true,
    detect: {
      substrings: ["@deepseek-harness-tui/dsh-tui"],
      commands: ["dsh-tui", "dst"],
    },
    title: {
      prefixes: ["dsh-tui", "dst"],
      genericTokens: ["dsh-tui", "deepseek harness"],
      marks: [],
      spinnerClasses: ["braille", "status"],
      configurableSpinner: false,
      priority: "osc-over-transcript",
    },
    launchArgs: ["dsh-tui"],
  },
  {
    id: "goose",
    name: "goose",
    bin: "goose",
    extraBins: [],
    icon: "harness-goose",
    tint: true,
    color: null,
    settingsOrder: 150,
    handoffNative: false,
    supportsHandoffPrompt: true,
    detect: {
      substrings: [],
      commands: ["goose"],
    },
    title: {
      prefixes: ["goose"],
      genericTokens: ["goose"],
      marks: [],
      spinnerClasses: ["braille", "status"],
      configurableSpinner: false,
      priority: "osc-over-transcript",
    },
    launchArgs: ["goose"],
  },
  {
    id: "hermes",
    name: "Hermes",
    bin: "hermes",
    extraBins: [],
    icon: "harness-hermes",
    tint: true,
    color: null,
    settingsOrder: 160,
    handoffNative: false,
    supportsHandoffPrompt: false,
    detect: {
      substrings: ["hermes-agent"],
      commands: ["hermes"],
    },
    title: {
      prefixes: ["hermes"],
      genericTokens: ["hermes"],
      marks: [],
      spinnerClasses: ["braille", "status"],
      configurableSpinner: false,
      priority: "osc-over-transcript",
    },
    launchArgs: ["hermes"],
  },
  {
    id: "kimi",
    name: "Kimi",
    bin: "kimi",
    extraBins: [],
    icon: "harness-kimi",
    tint: true,
    color: "#1783ff",
    settingsOrder: 170,
    handoffNative: false,
    supportsHandoffPrompt: false,
    detect: {
      substrings: ["kimi-code", "kimicodecli", ".kimi-code/bin/", "\\.kimi-code\\bin\\"],
      commands: ["kimi"],
    },
    title: {
      prefixes: ["kimi"],
      genericTokens: ["kimi"],
      marks: [],
      spinnerClasses: ["braille", "status"],
      configurableSpinner: false,
      priority: "osc-over-transcript",
    },
    launchArgs: ["kimi"],
  },
  {
    id: "kiro",
    name: "Kiro",
    bin: "kiro-cli",
    extraBins: [],
    icon: "harness-kiro",
    tint: false,
    color: "#9046ff",
    settingsOrder: 180,
    handoffNative: false,
    supportsHandoffPrompt: true,
    detect: {
      substrings: ["kiro-cli"],
      commands: ["kiro-cli"],
    },
    title: {
      prefixes: ["kiro-cli", "kiro"],
      genericTokens: ["kiro-cli", "kiro"],
      marks: [],
      spinnerClasses: ["braille", "status"],
      configurableSpinner: false,
      priority: "osc-over-transcript",
    },
    launchArgs: ["kiro-cli"],
  },
  {
    id: "pig",
    name: "PiG",
    bin: "pig",
    extraBins: [],
    icon: "harness-pig",
    tint: false,
    color: "#48a381",
    settingsOrder: 190,
    handoffNative: false,
    supportsHandoffPrompt: true,
    detect: {
      substrings: ["@pi-in-go/pig"],
      commands: ["pig"],
    },
    title: {
      prefixes: ["pig"],
      genericTokens: ["pig"],
      marks: [],
      spinnerClasses: ["braille", "status"],
      configurableSpinner: false,
      priority: "osc-over-transcript",
    },
    launchArgs: ["pig"],
  },
  {
    id: "qoder",
    name: "Qoder",
    bin: "qodercli",
    extraBins: ["qoder"],
    icon: "harness-qoder",
    tint: true,
    color: null,
    settingsOrder: 200,
    handoffNative: false,
    supportsHandoffPrompt: true,
    detect: {
      substrings: ["@qoder-ai/qodercli", "qodercli"],
      commands: ["qodercli", "qoder"],
    },
    title: {
      prefixes: ["qodercli", "qoder"],
      genericTokens: ["qoder", "qodercli"],
      marks: [],
      spinnerClasses: ["braille", "status"],
      configurableSpinner: false,
      priority: "osc-over-transcript",
    },
    launchArgs: ["qodercli"],
  },
];

export const AGENT_IDS: readonly string[] = AGENT_CATALOG.map((a) => a.id);

export const AGENT_PICKER_CHOICES: readonly string[] = [...AGENT_IDS, "shell"];

export const AGENT_SETTINGS_ROWS: ReadonlyArray<{ key: string; name: string }> = [
  { key: "claude", name: "Claude Code" },
  { key: "codex", name: "Codex" },
  { key: "pi", name: "Pi" },
  { key: "opencode", name: "OpenCode" },
  { key: "cursor", name: "Cursor" },
  { key: "copilot", name: "Copilot" },
  { key: "amp", name: "Amp" },
  { key: "gemini", name: "Gemini" },
  { key: "grok", name: "Grok" },
  { key: "agy", name: "Antigravity" },
  { key: "omp", name: "oh-my-pi" },
  { key: "omo", name: "OmO" },
  { key: "crush", name: "Crush" },
  { key: "dsh-tui", name: "DeepSeek Harness" },
  { key: "goose", name: "goose" },
  { key: "hermes", name: "Hermes" },
  { key: "kimi", name: "Kimi" },
  { key: "kiro", name: "Kiro" },
  { key: "pig", name: "PiG" },
  { key: "qoder", name: "Qoder" },
];

function normalizeCmdTokenLeaf(rawTok: string): string {
  const unquoted = rawTok.replace(/^["']|["']$/g, "");
  const leaf = (unquoted.split(/[\\/]/).pop() || unquoted).replace(/\.(exe|cmd|bat|ps1)$/i, "");
  return leaf;
}

function matchesCommandBoundary(lower: string, _leaf: string, cmd: string): boolean {
  if (!cmd) return false;
  const target = cmd.toLowerCase();
  for (const rawTok of lower.split(/\s+/)) {
    if (!rawTok) continue;
    if (normalizeCmdTokenLeaf(rawTok) === target) return true;
  }
  return false;
}

export function detectAgentKindFromCatalog(raw: unknown): string | null {
  const s = String(raw || "")
    .trim()
    .toLowerCase();
  if (!s) return null;
  const leaf = s.split(/[\\/]/).pop() || s;
  for (const entry of AGENT_CATALOG) {
    if (entry.detect.substrings.some((sub) => sub && s.includes(sub))) return entry.id;
  }
  for (const entry of AGENT_CATALOG) {
    if (entry.detect.commands.some((cmd) => matchesCommandBoundary(s, leaf, cmd))) return entry.id;
  }
  return null;
}

export function getAgentLaunchArgs(agentId: string | null | undefined): string[] | null {
  if (!agentId) return null;
  const entry = AGENT_CATALOG.find((a) => a.id === agentId);
  if (!entry || entry.launchArgs.length === 0) return null;
  return [...entry.launchArgs];
}
