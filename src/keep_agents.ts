// Auto-synced from protocol/agents.json by scripts/build.ts.

export interface AgentCatalogDetect {
  substrings: readonly string[];
  commands: readonly string[];
}

export interface AgentCatalogEntry {
  id: string;
  name: string;
  bin: string;
  icon: string;
  tint: boolean;
  color: string | null;
  settingsOrder: number;
  detect: AgentCatalogDetect;
  launchArgs: readonly string[];
}

export const AGENT_CATALOG: readonly AgentCatalogEntry[] = [
  {
    id: "claude",
    name: "Claude Code",
    bin: "claude",
    icon: "harness-claude",
    tint: true,
    color: "#d97757",
    settingsOrder: 20,
    detect: {
      substrings: ["claude"],
      commands: [],
    },
    launchArgs: ["claude"],
  },
  {
    id: "codex",
    name: "Codex",
    bin: "codex",
    icon: "harness-codex",
    tint: true,
    color: null,
    settingsOrder: 30,
    detect: {
      substrings: ["codex"],
      commands: [],
    },
    launchArgs: ["codex", "--no-daemon"],
  },
  {
    id: "omp",
    name: "oh-my-pi",
    bin: "omp",
    icon: "harness-omp.png",
    tint: false,
    color: "#9b4dff",
    settingsOrder: 40,
    detect: {
      substrings: ["oh-my-pi"],
      commands: ["omp"],
    },
    launchArgs: ["omp"],
  },
  {
    id: "omo",
    name: "OmO",
    bin: "omo",
    icon: "omo-native",
    tint: true,
    color: null,
    settingsOrder: 50,
    detect: {
      substrings: ["oh-my-openagent", "oh-my-opencode", "omo-native", "opencode"],
      commands: ["omo"],
    },
    launchArgs: ["omo"],
  },
  {
    id: "agy",
    name: "Antigravity",
    bin: "agy",
    icon: "harness-antigravity.png",
    tint: false,
    color: "#60a5fa",
    settingsOrder: 10,
    detect: {
      substrings: ["antigravity"],
      commands: ["agy"],
    },
    launchArgs: ["agy"],
  },
];

export const AGENT_IDS: readonly string[] = AGENT_CATALOG.map((a) => a.id);

export const AGENT_PICKER_CHOICES: readonly string[] = [...AGENT_IDS, "shell"];

export const AGENT_SETTINGS_ROWS: ReadonlyArray<{ key: string; name: string }> = [
  { key: "agy", name: "Antigravity" },
  { key: "claude", name: "Claude Code" },
  { key: "codex", name: "Codex" },
  { key: "omp", name: "oh-my-pi" },
  { key: "omo", name: "OmO" },
];

function matchesCommandBoundary(lower: string, leaf: string, cmd: string): boolean {
  if (!cmd) return false;
  if (lower === cmd || leaf === cmd) return true;
  if (lower.startsWith(`${cmd} `) || lower.endsWith(` ${cmd}`)) return true;
  return lower.includes(`/${cmd}`) || lower.includes(`\\${cmd}`) || lower.includes(` ${cmd} `);
}

export function detectAgentKindFromCatalog(raw: unknown): string | null {
  const s = String(raw || "")
    .trim()
    .toLowerCase();
  if (!s) return null;
  const leaf = s.split(/[\\/]/).pop() || s;
  for (const entry of AGENT_CATALOG) {
    if (entry.detect.substrings.some((sub) => sub && s.includes(sub))) return entry.id;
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
