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

      pcid = find_key("parent_conversation_id")
      if (pcid == "") pcid = find_key("parentConversationId")
      is_sub = ($0 ~ /"is_[sS]ubagent"[[:space:]]*:[[:space:]]*true/ || $0 ~ /"isSubagent"[[:space:]]*:[[:space:]]*true/) ? "1" : ""
      printf "%s\n%s\n%s\n%s\n", sid, sf, pcid, is_sub
    }
  ' 2>/dev/null || true)"
  pcid=""
  is_sub=""
  {
    IFS= read -r sid || true
    IFS= read -r sfile || true
    IFS= read -r pcid || true
    IFS= read -r is_sub || true
  } <<EOF
$parsed
EOF
fi

if [ "$agent" = "agy" ]; then
  if [ -n "${pcid:-}" ]; then
    sid="$pcid"
    sfile=""
  elif [ "${is_sub:-}" = "1" ]; then
    sid=""
    sfile=""
  fi
  if [ -n "$sid" ] && command -v sqlite3 >/dev/null 2>&1; then
    agy_db="${HOME:-}/"".gemini/antigravity-cli/conversation_summaries.db"
    if [ -f "$agy_db" ]; then
      esc_sid=$(printf '%s' "$sid" | sed "s/'/''/g")
      root_cid=$(sqlite3 -readonly "$agy_db" "WITH RECURSIVE anc(id, p, d) AS (SELECT conversation_id, COALESCE(parent_conversation_id, ''), 0 FROM conversation_summaries WHERE conversation_id = '$esc_sid' UNION ALL SELECT cs.conversation_id, COALESCE(cs.parent_conversation_id, ''), anc.d + 1 FROM conversation_summaries cs JOIN anc ON cs.conversation_id = anc.p WHERE anc.p != '' AND cs.conversation_id != anc.id AND anc.d < 16) SELECT id FROM anc ORDER BY d DESC LIMIT 1;" 2>/dev/null || true)
      if [ -n "$root_cid" ] && [ "$root_cid" != "$sid" ]; then
        sid="$root_cid"
        sfile=""
      fi
    fi
  fi
fi

if [ -n "${HC_TERMINAL_ID:-}" ] && [ -n "$agent" ] && { [ -n "$sid" ] || [ -n "$sfile" ]; }; then
  script_dir="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
  "$script_dir/herdr-record-session.sh" "$agent" "$sid" "$sfile" </dev/null >/dev/null 2>&1 || true
fi

if [ "$agent" = "agy" ]; then
  printf '{}\n'
fi
