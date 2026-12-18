// Ctrl/Cmd-clicks on terminal file links: open them in the Files panel.
// Runs without a view, so it imports only "herdr" and the dependency-free link helpers.
import { layout, run, setShared, shared } from "herdr";
import type { LinkClick } from "herdr";
import { FILE_LINK_REQUEST_KEY, resolveFileLink } from "../../src/keep_links.ts";
import { openFileInStage } from "../../src/keep_file_stage.ts";

interface LayoutNode {
  id?: string;
  type?: string;
  active?: string;
  hidden?: boolean;
  content?: { mod?: string };
  children?: LayoutNode[];
}

function stackActiveChild(node: LayoutNode, allowTargetId?: string): LayoutNode | null {
  const visible = (node.children || []).filter(
    (c) => c && (c.hidden !== true || (allowTargetId && c.id === allowTargetId))
  );
  if (visible.length === 0) return null;
  if (node.active) {
    const matched = visible.find((c) => c.id === node.active);
    if (matched) return matched;
  }
  return visible[0] || null;
}

function findVisibleNode(
  node: LayoutNode | null | undefined,
  id: string,
  allowTargetHidden = false
): LayoutNode | null {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return allowTargetHidden || node.hidden !== true ? node : null;
  if (node.hidden === true) return null;
  const branch =
    node.type === "stack"
      ? [stackActiveChild(node, allowTargetHidden ? id : undefined)].filter((c): c is LayoutNode => Boolean(c))
      : node.children || [];
  for (const child of branch) {
    const hit = findVisibleNode(child, id, allowTargetHidden);
    if (hit) return hit;
  }
  return null;
}

export async function handleLink(click: LinkClick): Promise<"handled" | "pass"> {
  if ((shared("keep.settings") as Record<string, unknown> | null)?.openFileLinksInPanel === false) return "pass";
  const tree = layout() as (LayoutNode & { root?: LayoutNode }) | null;
  const rootNode = tree?.root || tree;
  const targetTabId = click.source?.tab || null;
  const fileStageNode = findVisibleNode(rootNode, "file-stage", true);
  const target = resolveFileLink(click);

  // Route non-directory terminal file links into the Option 1 main file stage when present.
  if (fileStageNode && targetTabId && target && !target.dir) {
    const openSwitchMode =
      (shared("keep.settings") as Record<string, unknown> | null)?.fileOpenMode === "split"
        ? "split_if_terminal"
        : "file_full";
    const stage = openFileInStage(targetTabId, {
      path: target.path,
      machine: target.machine,
      line: target.line,
      column: target.column,
      preview: false,
      switchMode: openSwitchMode,
      focusFiles: true,
    });
    // The header hides the terminal and reveals the viewer in one frame. Showing
    // the viewer here first would briefly split the row and resize the PTY.
    const workStage = findVisibleNode(rootNode, "work-stage");
    const managed =
      findVisibleNode(rootNode, "header")?.content?.mod === "keep-header" &&
      findVisibleNode(workStage, "file-stage", true) === fileStageNode;
    if (!managed) {
      const id = stage.mode === "split" && stage.splitAxis === "col" ? "file-stage-bottom" : "file-stage";
      run("layout.show", { id });
    }
    return "handled";
  }

  // Fallback for directory links or custom layouts mounting keep-files only in the right panel:
  const panel = findVisibleNode(rootNode, "panel", true);
  let panelBody: LayoutNode | null = null;
  if (panel?.id === "panel-body") panelBody = panel.hidden !== true ? panel : null;
  else if (panel) {
    const panelChildren =
      panel.type === "stack"
        ? [stackActiveChild(panel)].filter((c): c is LayoutNode => Boolean(c))
        : panel.children || [];
    for (const child of panelChildren) {
      panelBody = findVisibleNode(child, "panel-body", false);
      if (panelBody) break;
    }
  }
  const files = panelBody?.type === "stack" ? (panelBody.children || []).find((c) => c?.id === "files") : null;
  if (!panel || !files || files.hidden === true || files.content?.mod !== "keep-files") return "pass";

  if (!target || (!fileStageNode && !target.dir)) return "pass";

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
