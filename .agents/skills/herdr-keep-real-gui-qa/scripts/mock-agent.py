#!/usr/bin/env python3
"""
Instrumented mock agent CLI (codex / claude / omp / omo / agy) for isolated Docker QA.
Emits real OSC 7501 status reports, OSC 2 titles, creates realistic JSONL session files,
and triggers installed hooks (~/.config/herdr-app/bin/herdr-keepd or ~/.gemini hooks).
"""
import json
import os
import re
import signal
import subprocess
import sys
import time
import uuid
from pathlib import Path

PROG_NAME = Path(sys.argv[0]).name.lower()
AGENT = PROG_NAME if PROG_NAME in ("codex", "claude", "omp", "omo", "agy") else "codex"
OSC_APP = "antigravity" if AGENT == "agy" else AGENT

def emit_7501(state: str | None, kind: str | None = None, msg: str | None = None, title: str | None = None):
    if state is None:
        sys.stdout.write("\x1b]7501;\x1b\\")
        sys.stdout.flush()
        return
    parts = [f"state={state}", f"app={OSC_APP}"]
    if kind:
        parts.append(f"kind={kind}")
    if msg:
        parts.append(f"msg={msg}")
    if title:
        parts.append(f"title={title}")
    sys.stdout.write("\x1b]7501;" + ":".join(parts) + "\x1b\\")
    sys.stdout.flush()

def emit_title(title: str):
    clean = title.replace("\x1b", "").replace("\x07", "")
    sys.stdout.write(f"\x1b]2;{clean}\x1b\\")
    sys.stdout.flush()

def parse_args(argv: list[str]) -> tuple[str | None, str | None]:
    sid = None
    prompt = None
    i = 0
    while i < len(argv):
        a = argv[i]
        if a.startswith("--conversation="):
            sid = a.split("=", 1)[1]
        elif a == "resume" and i + 1 < len(argv):
            sid = argv[i + 1]
            i += 1
        elif a == "--resume" and i + 1 < len(argv):
            sid = argv[i + 1]
            i += 1
        elif a == "--session" and i + 1 < len(argv):
            p = Path(argv[i + 1])
            m = re.search(r"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})", p.name)
            sid = m.group(1) if m else p.stem
            i += 1
        elif a in ("--plugin-dir", "--settings", "-c", "-e") and i + 1 < len(argv):
            i += 1
        elif not a.startswith("-") and prompt is None:
            prompt = a
        i += 1
    return sid, prompt

def create_session_file(sid: str, cwd: str, title: str) -> Path:
    home = Path.home()
    real_cwd = str(Path(cwd).resolve())
    if AGENT == "codex":
        p = home / ".codex" / "sessions" / "2026" / "12" / "01" / f"rollout-2026-12-01T00-00-00-{sid}.jsonl"
        p.parent.mkdir(parents=True, exist_ok=True)
        lines = [
            json.dumps({"type": "session_meta", "payload": {"id": sid, "cwd": real_cwd}}),
            json.dumps({"type": "event_msg", "payload": {"type": "user_message", "message": title}}),
        ]
        p.write_text("\n".join(lines) + "\n", encoding="utf-8")
        return p
    if AGENT in ("omp", "omo"):
        enc = "--" + real_cwd.strip("/").replace("/", "-") + "--"
        p = home / f".{AGENT}" / "agent" / "sessions" / enc / f"2026-12-01T00-00-00-000Z_{sid}.jsonl"
        p.parent.mkdir(parents=True, exist_ok=True)
        lines = [
            json.dumps({"type": "session", "id": sid, "cwd": real_cwd}),
            json.dumps({"type": "message", "message": {"role": "user", "content": [{"type": "text", "text": title}]}}),
        ]
        p.write_text("\n".join(lines) + "\n", encoding="utf-8")
        return p
    if AGENT == "claude":
        enc_full = real_cwd.replace("/", "-").replace(".", "-").replace("_", "-")
        p = home / ".claude" / "projects" / enc_full / f"{sid}.jsonl"
        p.parent.mkdir(parents=True, exist_ok=True)
        lines = [
            json.dumps({"type": "user", "sessionId": sid, "cwd": real_cwd, "message": {"role": "user", "content": title}}),
        ]
        p.write_text("\n".join(lines) + "\n", encoding="utf-8")
        return p
    # agy
    p = home / ".gemini" / "antigravity-cli" / "brain" / sid / ".system_generated" / "logs" / "transcript_full.jsonl"
    p.parent.mkdir(parents=True, exist_ok=True)
    lines = [
        json.dumps({"type": "meta", "conversationId": sid, "cwd": real_cwd, "title": title}),
    ]
    p.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return p

def run_session_hook(sid: str, sfile: Path):
    app_home = Path(os.environ.get("HERDR_APP_HOME") or (Path.home() / ".config" / "herdr-app"))
    keepd = app_home / "bin" / "herdr-keepd"
    hook_sh = app_home / "bin" / "herdr-hook-json.sh"
    payload = json.dumps({"session_id": sid, "transcript_path": str(sfile)})
    if AGENT in ("claude", "agy"):
        cmd = [str(keepd), "hook", AGENT] if keepd.is_file() else ([str(hook_sh), AGENT] if hook_sh.is_file() else None)
        if cmd:
            try:
                subprocess.run(cmd, input=payload, text=True, timeout=5, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            except Exception:
                pass

def handle_cmd(cmd_line: str) -> bool:
    s = cmd_line.strip()
    if not s:
        return True
    low = s.lower()
    if low in ("exit", "quit", "/exit", "/quit"):
        return False
    if low == "crash":
        sys.exit(1)
    if low == "work":
        emit_7501("working")
        print(f"[{AGENT}] state -> working", flush=True)
    elif low == "block-perm":
        emit_7501("blocked", kind="permission", msg="Allow command execution?")
        print(f"[{AGENT}] state -> blocked (permission)", flush=True)
    elif low == "block-question":
        emit_7501("blocked", kind="question", msg="Which option should I use?")
        print(f"[{AGENT}] state -> blocked (question)", flush=True)
    elif low == "done":
        emit_7501("done")
        print(f"[{AGENT}] state -> done", flush=True)
    elif low == "idle":
        emit_7501("idle")
        print(f"[{AGENT}] state -> idle", flush=True)
    elif low == "clear":
        emit_7501(None)
        print(f"[{AGENT}] 7501 cleared", flush=True)
    elif low.startswith("title "):
        t = s[6:].strip()
        emit_title(t)
        print(f"[{AGENT}] title -> {t}", flush=True)
    elif low.startswith("sleep "):
        time.sleep(float(low.split()[1]))
    else:
        # Realistic turn cycle on any freeform prompt
        emit_title(f"{AGENT.upper()}: {s}")
        emit_7501("working")
        print(f"[{AGENT}] working on: {s}", flush=True)
        time.sleep(float(os.environ.get("MOCK_WORK_SECS", "0.4")))
        emit_7501("done")
        print(f"[{AGENT}] done: {s}", flush=True)
    return True

def main():
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    cwd = os.getcwd()
    arg_sid, arg_prompt = parse_args(sys.argv[1:])
    sid = arg_sid or os.environ.get("MOCK_SESSION_ID") or str(uuid.uuid4())
    title = os.environ.get("MOCK_SESSION_TITLE") or arg_prompt or f"{AGENT} QA session {sid[:8]}"
    sfile = create_session_file(sid, cwd, title)
    run_session_hook(sid, sfile)

    emit_title(f"{AGENT.upper()}: {title}")
    emit_7501("idle")
    print(f"mock-{AGENT} ready sid={sid} sfile={sfile} cwd={cwd}", flush=True)

    if arg_prompt and not os.environ.get("MOCK_AGENT_SCRIPT"):
        handle_cmd(arg_prompt)

    script = os.environ.get("MOCK_AGENT_SCRIPT", "").strip()
    if script:
        for step in script.split(";"):
            if not handle_cmd(step):
                break
        if os.environ.get("MOCK_CLEAR_ON_EXIT", "1") != "0":
            emit_7501(None)
            emit_title(f"qa@qa:{cwd}")
        return

    try:
        while True:
            line = sys.stdin.readline()
            if not line:
                break
            if not handle_cmd(line):
                break
    except KeyboardInterrupt:
        pass
    finally:
        if os.environ.get("MOCK_CLEAR_ON_EXIT", "1") != "0":
            emit_7501(None)
            emit_title(f"qa@qa:{cwd}")

if __name__ == "__main__":
    main()
