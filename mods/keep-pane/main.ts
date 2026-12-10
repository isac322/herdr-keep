import { View, div, svg, image } from "gpui-kit";
import type { Context, Element } from "gpui-kit";
import { h_flex } from "gpui-base";
import { panes, props, run, home, layout } from "herdr";
import type { Color } from "gpui-kit";
import type { PaneInfo, Program } from "herdr";
import { C, I, UI, flexTruncateText, zedPill, withFrameSnapshot } from "../../src/keep_core.ts";
import type { ThemePalette } from "../../src/keep_types.ts";

function paneFrame(node: Record<string, any> | null | undefined): Record<string, any> | null {
  if (!node || node.hidden) return null;
  if (node.content?.tab && node.content.pane) return node.content.pane;
  let children: Array<Record<string, any> | null | undefined> = node.children ?? [];
  if (node.type === "stack") {
    const visible = children.filter((child) => child && !child.hidden);
    children = [visible.find((child) => child?.id === node.active) ?? visible[0]];
  }
  for (const child of children) {
    const frame = paneFrame(child);
    if (frame) return frame;
  }
  return null;
}

function programIcon(prog: Program | null | undefined, size: number, color: Color): Element | null {
  if (!prog?.icon) return null;
  return prog.tint
    ? svg(prog.icon).w(size).h(size).flex_none().text_color(color)
    : image(prog.icon).w(size).h(size).flex_none();
}

function formatFolder(cwd: string | null | undefined): string {
  if (!cwd) return "";
  const h = home();
  return cwd === h ? "~" : cwd.startsWith(`${h}/`) ? `~${cwd.slice(h.length)}` : cwd;
}

export default class KeepPane extends View {
  hovered!: boolean;

  init(): void {
    this.hovered = false;
  }

  close(): void {
    this.hovered = false;
  }

  me(): PaneInfo | undefined {
    const target = props()?.pane;
    return panes().find((p) => p.pane === target);
  }

  paneBtn(c: ThemePalette, id: string, iconPath: string, command: string, args: Record<string, unknown>): Element {
    return div()
      .id(id)
      .w(24)
      .h(24)
      .rounded(0)
      .flex()
      .items_center()
      .justify_center()
      .cursor_pointer()
      .text_color(c.dim)
      .hover((s) => s.bg(c.hover).text_color(c.fg))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        run(command, args);
      })
      .child(svg(iconPath).w(13).h(13));
  }

  render(_cx: Context): Element {
    return withFrameSnapshot(() => {
      const c = C();
      const p = this.me();
      if (!p) return div();
      const prog = p.program as (Program & { agent?: unknown; shell?: unknown }) | null | undefined;
      const name = p.name || ((prog?.agent || prog?.shell) && prog?.name) || p.title || prog?.name || "shell";
      const pic = programIcon(p.program, 14, c.dim);
      const st = p.status;
      const pane = p.pane;
      const isBottom = paneFrame(layout() as Record<string, any> | null)?.header?.position === "bottom";

      return h_flex()
        .id(`pane-head-${pane}`)
        .size_full()
        .px(10)
        .gap(8)
        .items_center()
        .bg(c.chrome)
        .when(isBottom, (el) => el.border_t(1).border_color(c.borderSubtle))
        .text_size(UI.fsSub)
        .on_hover((hovered, c2) => {
          this.hovered = hovered;
          c2.notify();
        })
        .on_click(() => run("pane.focus", { pane }))
        .when(Boolean(pic), (el) => el.child(pic!))
        .child(flexTruncateText(name, { size: UI.fsSub, weight: "medium", color: c.fg, flex: false, maxW: 260 }))
        .child(flexTruncateText(formatFolder(p.cwd), { size: UI.fsSub, color: c.dim }))
        .when(st === "working", (el) =>
          el.child(svg(I("spinner")).w(12).h(12).flex_none().text_color(c.working).spin(900))
        )
        .when(st === "blocked", (el) =>
          el.child(zedPill(c, { id: `pane-blocked-${pane}`, label: "Needs you", tone: "blocked" }))
        )
        .when(st === "done", (el) => el.child(div().size(6).flex_none().rounded_full().bg(c.done)))
        .when(this.hovered, (el) =>
          el
            .child(
              this.paneBtn(c, `ph-r-${pane}`, "mods/pane/split-right.svg", "pane.split", { direction: "right", pane })
            )
            .child(
              this.paneBtn(c, `ph-d-${pane}`, "mods/pane/split-down.svg", "pane.split", { direction: "down", pane })
            )
            .child(
              this.paneBtn(c, `ph-z-${pane}`, `mods/pane/${p.zoomed ? "unzoom" : "zoom"}.svg`, "pane.zoom", { pane })
            )
            .child(this.paneBtn(c, `ph-x-${pane}`, I("x"), "pane.close", { pane }))
        );
    });
  }
}
