#!/bin/sh
set -eu

agent="${1:-}"
raw=""
if [ ! -t 0 ]; then
  raw="$(cat 2>/dev/null || true)"
fi

sid=""
sfile=""
if [ -n "$raw" ]; then
  parsed="$(printf '%s' "$raw" | tr '\n' ' ' | awk '
    function find_key(k,   pat, m) {
      pat = "\"" k "\"[[:space:]]*:[[:space:]]*\"([^\"]*)\""
      if (match($0, pat)) {
        m = substr($0, RSTART, RLENGTH)
        sub(/^[^:]*:[[:space:]]*"/, "", m)
        sub(/"$/, "", m)
        return m
      }
      return ""
    }
    {
      sid = find_key("session_id")
      if (sid == "") sid = find_key("sessionId")
      if (sid == "") sid = find_key("conversationId")
      if (sid == "") sid = find_key("conversation_id")
      if (sid == "") sid = find_key("thread_id")
      if (sid == "") sid = find_key("threadId")
      if (sid == "") sid = find_key("id")

      sf = find_key("transcript_path")
      if (sf == "") sf = find_key("transcriptPath")
      if (sf == "") sf = find_key("session_file")
      if (sf == "") sf = find_key("sessionFile")
      printf "%s\t%s\n", sid, sf
    }
  ' 2>/dev/null || true)"
  sid="${parsed%%	*}"
  if [ "$parsed" != "$sid" ]; then
    sfile="${parsed#*	}"
  fi
fi

if [ -n "${HC_TERMINAL_ID:-}" ] && [ -n "$agent" ] && { [ -n "$sid" ] || [ -n "$sfile" ]; }; then
  script_dir="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
  "$script_dir/herdr-record-session.sh" "$agent" "$sid" "$sfile" </dev/null >/dev/null 2>&1 || true
fi

if [ "$agent" = "agy" ]; then
  printf '{}\n'
fi
