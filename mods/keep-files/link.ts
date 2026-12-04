// Ctrl/Cmd-clicks on terminal file links: open them in the Files panel.
// Runs without a view, so it imports only "herdr" and the dependency-free link helpers.
import { layout, run, setShared, shared } from "herdr";
import type { LinkClick } from "herdr";
import { FILE_LINK_REQUEST_KEY, resolveFileLink } from "../../src/keep_links.ts";

interface LayoutNode {
  id?: string;
  hidden?: boolean;
  children?: LayoutNode[];
}

function findNode(node: LayoutNode | null | undefined, id: string): LayoutNode | null {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const child of node.children || []) {
    const hit = findNode(child, id);
    if (hit) return hit;
  }
  return null;
}

export async function handleLink(click: LinkClick): Promise<"handled" | "pass"> {
  // Herdr adds link mods to every personal layout; only the keep layout has the panel.
  const tree = layout() as (LayoutNode & { root?: LayoutNode }) | null;
  const panel = findNode(tree?.root || tree, "panel");
  const body = findNode(panel, "panel-body");
  if (!panel || !(body?.children || []).some((c) => c?.id === "files")) return "pass";
  if ((shared("keep.settings") as Record<string, unknown> | null)?.openFileLinksInPanel === false) return "pass";

  const target = resolveFileLink(click);
  if (!target) return "pass";

  const openedPanel = Boolean(panel.hidden);
  setShared(FILE_LINK_REQUEST_KEY, {
    ...target,
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
    at: Date.now(),
    openedPanel,
  });
  run("layout.select", { stack: "panel-body", child: "files" });
  if (openedPanel) {
    run("layout.show", { id: "panel" });
  } else if (shared("keep.panelAnim") === "closing") {
    // A close animation is about to hide the panel; its timer re-checks this flag.
    setShared("keep.panelAnim", "open");
  }
  return "handled";
}
