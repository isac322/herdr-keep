#!/bin/sh
set -eu

agent="${1:-}"
if [ $# -gt 0 ]; then
  shift
fi
event=""
while [ $# -gt 0 ]; do
  case "$1" in
    --event)
      event="${2:-}"
      shift 2 || break
      ;;
    --event=*)
      event="${1#--event=}"
      shift
      ;;
    *)
      shift
      ;;
  esac
done

emit_json_ack() {
  case "$agent" in
    agy|gemini|cursor|copilot|grok) printf '{}\n' ;;
  esac
}

raw=""
if [ ! -t 0 ]; then
  raw="$(cat 2>/dev/null || true)"
fi

sid=""
sfile=""
pending_sid=""
if [ -n "$raw" ]; then
  parsed="$(printf '%s' "$raw" | tr '\n' ' ' | awk -v agent="$agent" '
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
      if (sid == "") sid = find_key("chat_id")
      if (sid == "") sid = find_key("chatId")
      if (sid == "") sid = find_key("id")

      sf = find_key("transcript_path")
      if (sf == "") sf = find_key("transcriptPath")
      if (sf == "") sf = find_key("session_file")
      if (sf == "") sf = find_key("sessionFile")

      pcid = find_key("parent_conversation_id")
      if (pcid == "") pcid = find_key("parentConversationId")
      paid = find_key("parent_agent_id")
      if (paid == "") paid = find_key("parentAgentId")
      has_depth = ($0 ~ /"nesting_[dD]epth"[[:space:]]*:[[:space:]]*[1-9][0-9]*/ || $0 ~ /"nestingDepth"[[:space:]]*:[[:space:]]*[1-9][0-9]*/)
      is_sub = ($0 ~ /"is_[sS]ubagent"[[:space:]]*:[[:space:]]*true/ || $0 ~ /"isSubagent"[[:space:]]*:[[:space:]]*true/ || has_depth || (agent != "agy" && (paid != "" || pcid != ""))) ? "1" : ""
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
  sfile=""
  if [ -n "${pcid:-}" ]; then
    sid="$pcid"
  elif [ "${is_sub:-}" = "1" ]; then
    sid=""
  fi
  if [ -n "$sid" ] && command -v sqlite3 >/dev/null 2>&1; then
    agy_db="${HOME:-}/"".gemini/antigravity-cli/conversation_summaries.db"
    if [ -f "$agy_db" ]; then
      esc_sid=$(printf '%s' "$sid" | sed "s/'/''/g")
      cols=$(sqlite3 -cmd ".timeout 1200" -readonly "$agy_db" "PRAGMA table_info(conversation_summaries);" 2>/dev/null || true)
      depth_expr="0"
      agent_expr="''"
      cs_depth_expr="0"
      cs_agent_expr="''"
      case "$cols" in *'|nesting_depth|'*) depth_expr="COALESCE(nesting_depth, 0)"; cs_depth_expr="COALESCE(cs.nesting_depth, 0)" ;; esac
      case "$cols" in *'|agent_name|'*) agent_expr="COALESCE(agent_name, '')"; cs_agent_expr="COALESCE(cs.agent_name, '')" ;; esac
      row_out=$(sqlite3 -cmd ".timeout 1200" -readonly "$agy_db" "
        WITH RECURSIVE anc(id, p, is_sub, d, path, ok) AS (
          SELECT conversation_id,
                 TRIM(COALESCE(parent_conversation_id, '')),
                 ($depth_expr > 0 OR TRIM($agent_expr) != ''),
                 0,
                 ',' || conversation_id || ',',
                 1
          FROM conversation_summaries
          WHERE conversation_id = '$esc_sid'
          UNION ALL
          SELECT COALESCE(cs.conversation_id, ''),
                 TRIM(COALESCE(cs.parent_conversation_id, '')),
                 CASE WHEN cs.conversation_id IS NULL THEN 1 ELSE ($cs_depth_expr > 0 OR TRIM($cs_agent_expr) != '') END,
                 anc.d + 1,
                 anc.path || COALESCE(cs.conversation_id, '') || ',',
                 CASE WHEN cs.conversation_id IS NULL THEN 0 ELSE 1 END
          FROM anc
          LEFT JOIN conversation_summaries cs ON cs.conversation_id = anc.p
          WHERE anc.ok = 1
            AND anc.p != ''
            AND anc.p != anc.id
            AND anc.d < 16
            AND instr(anc.path, ',' || anc.p || ',') = 0
        )
        SELECT id || '|' || p || '|' || is_sub || '|' || d || '|' || ok
        FROM anc
        ORDER BY d DESC
        LIMIT 1;
      " 2>/dev/null || true)
      if [ -n "$row_out" ]; then
        r_id=""
        r_p=""
        r_sub=""
        r_d=""
        r_ok=""
        IFS='|' read -r r_id r_p r_sub r_d r_ok <<EOF
$row_out
EOF
        if [ "$r_ok" = "1" ] && [ -n "$r_id" ] && { [ -z "$r_p" ] || { [ "$r_p" = "$r_id" ] && [ "$r_d" = "0" ]; }; } && [ "$r_sub" = "0" ]; then
          sid="$r_id"
        else
          sid=""
        fi
      elif [ -n "${HC_TERMINAL_ID:-}" ] && command -v hc >/dev/null 2>&1; then
        existing_json=$(hc get "$HC_TERMINAL_ID" --json 2>/dev/null || true)
        if [ -n "$existing_json" ]; then
          existing_sid=$(printf '%s' "$existing_json" | tr '\n' ' ' | awk '
            {
              if (match($0, /"keep\.session_id"[[:space:]]*:[[:space:]]*"([^"]*)"/)) {
                m = substr($0, RSTART, RLENGTH)
                sub(/^[^:]*:[[:space:]]*"/, "", m)
                sub(/"$/, "", m)
                print m
              }
            }
          ' 2>/dev/null || true)
          if [ -n "$existing_sid" ] && [ "$existing_sid" != "$sid" ]; then
            pending_sid="$sid"
            sid=""
          fi
        fi
      fi
    fi
  fi
fi

if [ -n "${HC_TERMINAL_ID:-}" ] && [ -n "$agent" ] && [ -n "$event" ] && [ "${is_sub:-}" != "1" ] && [ -w /dev/tty ]; then
  osc_state=""
  osc_extra=""
  case "$event" in
    working|before_agent|before_tool|pre_tool_use|user_prompt_submitted|before_submit_prompt) osc_state="working" ;;
    blocked|notification|permission_request) osc_state="blocked"; osc_extra=":kind=permission" ;;
    done|stop|agent_stop|after_agent) osc_state="done" ;;
    idle|session_start|session_end) osc_state="idle" ;;
  esac
  if [ -n "$osc_state" ]; then
    printf '\033]7501;state=%s:app=%s%s\033\\' "$osc_state" "$agent" "$osc_extra" >/dev/tty 2>/dev/null || true
  fi
fi

if [ -n "${HC_TERMINAL_ID:-}" ] && [ -n "$agent" ] && { [ "$agent" = "agy" ] || [ "${is_sub:-}" != "1" ]; } && { [ -n "$sid" ] || [ -n "$sfile" ] || [ -n "$pending_sid" ]; }; then
  script_dir="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
  "$script_dir/herdr-record-session.sh" "$agent" "$sid" "$sfile" "$pending_sid" </dev/null >/dev/null 2>&1 || true
fi

emit_json_ack
