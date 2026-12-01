#!/usr/bin/env python3
"""
Container-only runtime instrumentation helper.
Appends a passive read-only snapshot dumper into the container's INSTALLED
~/.config/herdr-app/mods/keep-sidebar/main.js (never touching /repo) so QA can
inspect herdr-app's exact live spaces(), panes(), terminals(), agents(), focused(),
and shared keep state/ui objects at /tmp/qa-herdr-runtime.json.
"""
import sys
from pathlib import Path

SIDEBAR_JS = Path(sys.argv[1]) if len(sys.argv) > 1 else (Path.home() / ".config" / "herdr-app" / "mods" / "keep-sidebar" / "main.js")
SNIPPET_MARKER = "/* QA_RUNTIME_DUMPER_INSTALLED */"

IMPORT_ADD = 'import { exec as _qaExec, shared as _qaShared, checking as _qaChecking } from "herdr";\n'
HELPER_CODE = f"""
{SNIPPET_MARKER}
let _qaLastDumpTs = 0;
let _qaDumpBusy = false;
function _qaDumpRuntime(model, allSpaces, allPanes, allTerms, allAgents, curFocused) {{
  if (typeof _qaChecking === "function" && _qaChecking()) return;
  const now = Date.now();
  if (_qaDumpBusy || now - _qaLastDumpTs < 400) return;
  _qaLastDumpTs = now;
  try {{
    const allItems = [
      ...(model?.attnRows || []),
      ...(model?.pinnedRows || []),
      ...(model?.activeRows || []),
      ...(model?.workingRows || []),
      ...(model?.snoozedRows || []),
      ...(model?.settledRows || []),
    ];
    const snap = {{
      ts: now,
      focused: curFocused,
      spaces: allSpaces,
      panes: allPanes,
      terminals: allTerms,
      agents: allAgents,
      archivedCount: model?.archivedCount ?? null,
      projectGroups: (model?.projectGroups || []).map?.((p) => ({{
        key: p.key, name: p.name, totalThreads: p.totalThreads, attnCount: p.attnCount,
        rowTabIds: (p.rows || []).map((r) => r.tabId),
      }})) || [],
      sidebarItems: allItems.map((it) => it ? ({{
        tabId: it.tabId, title: it.title, agentKind: it.agentKind, shelf: it.shelf,
        settled: it.settled, isUnloaded: it.isUnloaded, liveStatus: it.liveStatus,
        unread: it.unread, machine: it.machine, badge: it.badge?.id || null,
        archived: it.archived, pinned: it.pinned, wokeFromSnooze: it.wokeFromSnooze,
      }}) : null),
      keepState: _qaShared("keep.state"),
      keepUi: _qaShared("keep.ui"),
      keepSettings: _qaShared("keep.settings"),
      keepDaemonStatus: _qaShared("keep.daemonStatus"),
      keepPendingDeletedTabs: _qaShared("keep.pendingDeletedTabs"),
    }};
    _qaDumpBusy = true;
    const payload = JSON.stringify(snap);
    _qaExec("python3", ["-c", "import sys,os; p='/tmp/qa-herdr-runtime.json'; open(p+'.tmp','w').write(sys.argv[1]); os.replace(p+'.tmp',p)", payload])
      .catch(() => {{}})
      .finally(() => {{ _qaDumpBusy = false; }});
  }} catch {{
    _qaDumpBusy = false;
  }}
}}
"""

def main():
    txt = SIDEBAR_JS.read_text(encoding="utf-8")
    if SNIPPET_MARKER in txt:
        print("Already instrumented:", SIDEBAR_JS)
        return
    txt = IMPORT_ADD + txt
    anchor = "    let model = this._modelCache?.sig === cacheSig ? this._modelCache : null;"
    if anchor not in txt:
        raise RuntimeError("Could not find render anchor in keep-sidebar/main.js")
    inject = anchor + "\n    try { _qaDumpRuntime(this._modelCache || {}, allSpaces, allPanes, allTerms, allAgents, curFocused); } catch {}"
    txt = txt.replace(anchor, inject, 1) + "\n" + HELPER_CODE
    SIDEBAR_JS.write_text(txt, encoding="utf-8")
    print("Instrumented:", SIDEBAR_JS)

if __name__ == "__main__":
    main()
