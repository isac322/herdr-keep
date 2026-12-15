import { View, div, image } from "gpui-kit";
import type { Context, Element } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { props, closeOverlay, run, checking, terminals, notify } from "herdr";
import {
  C,
  UI,
  t,
  createViewScope,
  isRecentKeepDocWrite,
  describeSessionToast,
  hostAlertStatus,
  holdHostDoneAlert,
  rememberHeldDoneAlert,
  renderAgentIcon,
  showSubAgent,
  closeProjectHome,
  zedBtn,
  zedInteractive,
  zedParentScope,
  setQaScopeMeta,
  withFrameSnapshot,
} from "../../src/keep_core.ts";
import type { SessionToast, SessionToastStatus } from "../../src/keep_core.ts";
import type { ThemePalette, ViewScope } from "../../src/keep_types.ts";

const DOT = { error: "blocked", warning: "working", success: "done", info: "accent" } as const;
type ToastLevel = keyof typeof DOT;
type DotColorKey = (typeof DOT)[ToastLevel];
const SESSION_STATUSES: Record<string, true> = {
  approve: true,
  input: true,
  plan: true,
  fail: true,
  done: true,
  woke: true,
};
// Two body lines at the sub font size; the host gives a layout's toast mod a fixed 340×72 box.
const BODY_LINES = 2;

function actionTerminal(p: Record<string, any>): string | null {
  const name = p.action?.name;
  if (name !== "agent.focus" && !(name === "terminal.show" && p.keep?.subAgent)) return null;
  const terminal = p.action.args?.terminal;
  return typeof terminal === "string" && terminal ? terminal : null;
}

export default class KeepToast extends View {
  _scope!: ViewScope | null;
  _suppressed!: boolean;
  _pendingCheck!: boolean;
  _alertStatus!: SessionToastStatus | null;
  _childIdentity!: { title: string; parentTitle: string | null; agentId: string } | null;
  copied!: boolean;

  init(propsArg: Record<string, any> | undefined, cx: Context) {
    const pInit = (propsArg ?? props() ?? {}) as Record<string, any>;
    this._scope = createViewScope(this, cx, {
      modName: "keep-toast",
      overlay: pInit?.overlay ?? null,
      autoReconnect: !pInit?.overlay,
    });
    this._suppressed = false;
    this._pendingCheck = false;
    this._alertStatus = null;
    this._childIdentity = null;
    this.copied = false;
    const p = (props() ?? {}) as Record<string, any>;
    // A parent whose sub-agents still run is not done yet: Keep announces it when they finish.
    const heldTab = !p.keep && p.level !== "error" && !checking() ? holdHostDoneAlert(actionTerminal(p)) : null;
    if (heldTab) {
      this._suppressed = true;
      rememberHeldDoneAlert(heldTab);
      if (p?.overlay) closeOverlay(p.overlay);
    } else if (p.title === "Layout changed elsewhere") {
      if (isRecentKeepDocWrite(4500)) {
        this._suppressed = true;
        if (!checking() && p?.overlay) closeOverlay(p.overlay);
      } else if (!checking()) {
        this._pendingCheck = true;
        this._scope.spawn(async (cAsync, isClosed) => {
          for (let i = 0; i < 4; i++) {
            await cAsync.sleep?.(45);
            if (isClosed()) return;
            if (isRecentKeepDocWrite(4500)) {
              this._suppressed = true;
              this._pendingCheck = false;
              const ov = props()?.overlay ?? p?.overlay;
              if (ov) closeOverlay(ov);
              return;
            }
          }
          if (!isClosed()) {
            this._pendingCheck = false;
            cAsync.notify();
          }
        });
      }
    }
  }

  close() {
    this._scope?.close();
    this._scope = null;
  }

  /** The session a toast is about: Keep's own notices name the tab, host agent alerts name the terminal. */
  sessionToast(p: Record<string, any>): SessionToast | null {
    const ref = p.keep;
    const fromKeep = Boolean(
      ref && typeof ref === "object" && typeof ref.tabId === "string" && SESSION_STATUSES[ref.status]
    );
    const hostTerminal = actionTerminal(p);
    const childTerminal = hostTerminal || (typeof ref?.terminal === "string" && ref.terminal ? ref.terminal : null);
    if (!fromKeep && !hostTerminal) return null;
    let status: SessionToastStatus = fromKeep ? ref.status : "approve";
    // A blocked agent's kind (question, plan) lives on the host's terminal record, which can be
    // published after the toast opens: keep reading until the record agrees, then hold it.
    if (hostTerminal && (!fromKeep || (ref.subAgent && ref.status === "approve"))) {
      if (this._alertStatus) {
        status = this._alertStatus;
      } else {
        const alert = hostAlertStatus(
          fromKeep ? "error" : p.level,
          terminals().find((tm) => tm.address === hostTerminal)
        );
        status = alert.status;
        if (alert.settled) this._alertStatus = status;
      }
    }
    const cachedName = this._childIdentity?.title || (typeof ref?.childName === "string" ? ref.childName : null);
    const cachedAgent = this._childIdentity?.agentId || (typeof ref?.childAgent === "string" ? ref.childAgent : null);
    const desc = fromKeep
      ? describeSessionToast({
          tabId: ref.tabId,
          terminal: childTerminal,
          status,
          subAgent: Boolean(ref.subAgent),
          childName: cachedName,
          childAgent: cachedAgent,
        })
      : describeSessionToast({
          terminal: hostTerminal,
          status,
          childName: cachedName,
          childAgent: cachedAgent,
        });
    if (desc?.isSubAgent) {
      this._childIdentity = { title: desc.title, parentTitle: desc.parentTitle ?? null, agentId: desc.agent.id };
    }
    return desc;
  }

  /** The toast fills the host's toast box; its click action also sits as a flush "Open ↵" button on
   *  the right edge, the full height of the box, like every other bar action. */
  frame(c: ThemePalette, p: Record<string, any>, content: Element[]): Element {
    const onToastClick = () => {
      const terminal = actionTerminal(p);
      if (p.keep?.subAgent && p.action?.name === "terminal.show" && terminal) {
        if (terminals().some((tm) => tm.address === terminal && tm.state !== "finished")) {
          closeProjectHome({ restorePrev: false });
          run("tab.select", { id: p.keep.tabId });
          showSubAgent(p.keep.tabId, terminal);
        } else {
          notify({ title: t("toast.sessionEnded"), body: t("toast.sessionEndedBody"), level: "info" });
        }
      } else if (p.action?.name) {
        if (p.action.name === "tab.select" || p.action.name === "terminal.show") {
          closeProjectHome({ restorePrev: false });
        }
        run(p.action.name, p.action.args ?? {});
      }
      if (p?.overlay) closeOverlay(p.overlay);
    };
    const body = h_flex()
      .flex_1()
      .min_w(0)
      .gap(10)
      .items_center()
      .when(p.fitHeight, (el) => el.py(10))
      .children(content);
    return zedInteractive(
      h_flex()
        .when(p.fitHeight, (el) => el.w_full().min_h(70).flex_none())
        .when(!p.fitHeight, (el) => el.size_full())
        .pl(12)
        .gap(10)
        .items_stretch()
        .bg(c.popover)
        .hover((s) => s.bg(c.hover)),
      {
        id: "keep-toast",
        role: "button",
        label: String(p.title || p.keep?.status || "toast"),
        onClick: () => onToastClick(),
      }
    )
      .when(!p.action?.name, (el) => el.pr(12))
      .child(body)
      .when(Boolean(p.action?.name), (el) =>
        el.child(
          zedParentScope("keep-toast", () =>
            zedBtn(c, {
              id: "toast-open",
              label: t("common.open"),
              kbd: "↵",
              flush: true,
              minW: 64,
              onClick: () => onToastClick(),
            })
          )
        )
      );
  }

  renderSession(c: ThemePalette, p: Record<string, any>, s: SessionToast): Element {
    const tone = c[s.colorKey];
    return this.frame(c, p)
      .child(
        div()
          .id("toast-agent-icon")
          .relative()
          .flex_none()
          .size(20)
          .child(renderAgentIcon(s.agent, 20, { c }))
          .child(
            div().absolute().right(-3).bottom(-3).size(10).rounded_full().border_2().border_color(c.popover).bg(tone)
          )
      )
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .overflow_hidden()
          .child(
            s.parentTitle
              ? h_flex()
                  .id("toast-session-title")
                  .min_w(0)
                  .overflow_hidden()
                  .text_size(UI.fsBody)
                  .child(
                    div()
                      .id("toast-subagent-name")
                      .flex_initial()
                      .min_w(0)
                      .max_w(180)
                      .truncate()
                      .font_semibold()
                      .text_color(c.fg)
                      .child(s.title)
                  )
                  .child(
                    div()
                      .id("toast-parent-title")
                      .flex_1()
                      .min_w(0)
                      .truncate()
                      .text_color(c.muted)
                      .child(` · ${s.parentTitle}`)
                  )
              : div().truncate().font_semibold().text_size(UI.fsBody).text_color(c.fg).child(s.title)
          )
          .child(
            h_flex()
              .min_w(0)
              .overflow_hidden()
              .text_size(UI.fsSub)
              .child(div().id("toast-session-status").flex_none().font_semibold().text_color(tone).child(s.phrase))
              .child(div().flex_1().min_w(0).truncate().text_color(c.muted).child(` · ${s.place}`))
          )
      );
  }

  render(_cx: Context): Element {
    return withFrameSnapshot(() => {
      if (this._suppressed || this._pendingCheck) {
        setQaScopeMeta(this._scope, { visible: false });
        return div();
      }
      setQaScopeMeta(this._scope, { visible: true });
      const c = C();
      const p = (props() ?? {}) as Record<string, any>;
      const session = this.sessionToast(p);
      if (session) return this.renderSession(c, p, session);

      const login = /^([a-z0-9][a-z0-9_.-]{0,31}) needs login; run hc machine login \1$/.exec(p.body ?? "");
      const command = login ? `hc machine login ${login[1]}` : null;
      // A stale agent toast clicked after its terminal closed comes back as a host command error.
      const ended = p.title === "agent.focus failed" && /^no running terminal /.test(String(p.body ?? ""));
      const title = login
        ? t("toast.needsLogin", { machine: login[1] })
        : ended
          ? t("toast.sessionEnded")
          : (p.title ?? "");
      const body = ended ? t("toast.sessionEndedBody") : p.body;
      const handoffStatus = typeof p.keep?.handoffStatus === "string" ? p.keep.handoffStatus : null;
      const level: ToastLevel = ended
        ? "info"
        : handoffStatus === "handoff_done"
          ? "success"
          : handoffStatus === "handoff_info"
            ? "info"
            : handoffStatus === "handoff_failed"
              ? "error"
              : p.level;
      const dotKey: DotColorKey = DOT[level as ToastLevel] ?? "accent";
      return this.frame(c, p, [
        p.icon
          ? image(p.icon).w(18).h(18).flex_none()
          : div()
              .size(6)
              .rounded_full()
              .flex_none()
              .bg(c[dotKey] ?? c.accent),
        v_flex()
            .flex_1()
            .overflow_hidden()
            .child(
              (p.fitHeight ? div().child(title) : div().truncate().child(title.split("\n", 1)[0]))
                .font_semibold()
                .text_size(UI.fsBody)
                .text_color(c.fg)
            )
            .when(!login && Boolean(body), (el) =>
              el.child(
                (p.fitHeight
                  ? div().child(body)
                  : div()
                      .max_h(Math.ceil(UI.fsSub * 1.35 * BODY_LINES))
                      .overflow_hidden()
                      .child(String(body).replace(/\s*\n\s*/g, " "))
                )
                  .text_size(UI.fsSub)
                  .text_color(c.muted)
              )
            )
            .when(Boolean(login), (el) =>
              el.child(
                h_flex()
                  .gap(8)
                  .items_center()
                  .child(
                    div()
                      .flex_1()
                      .min_w(0)
                      .truncate()
                      .tooltip(command!)
                      .text_size(UI.fsSub)
                      .text_color(c.muted)
                      .child(command!)
                  )
                  .child(
                    zedBtn(c, {
                      id: "toast-login-copy",
                      label: this.copied ? "Copied" : "Copy",
                      size: "xs",
                      variant: "default",
                      onClick: (_e, cx) => {
                        cx.stop_propagation();
                        cx.write_to_clipboard(command!);
                        this.copied = true;
                        cx.notify();
                      },
                    })
                  )
              )
            )
        );
    }, this._scope);
  }
}
