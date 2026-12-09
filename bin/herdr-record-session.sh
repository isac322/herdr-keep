#!/bin/sh
set -eu

term_id="${HC_TERMINAL_ID:-}"
if [ -z "$term_id" ]; then
  exit 0
fi

agent="${1:-}"
sid="${2:-}"
sfile="${3:-}"
pending_sid="${4:-}"

if [ -z "$agent" ]; then
  exit 0
fi

hc_bin="$(command -v hc 2>/dev/null || true)"
if [ -z "$hc_bin" ]; then
  cur_user="${USER:-$(id -un 2>/dev/null || true)}"
  for cand in \
    "$HOME/.nix-profile/bin/hc" \
    ${cur_user:+"/etc/profiles/per-user/$cur_user/bin/hc"} \
    "/opt/homebrew/bin/hc" \
    "/usr/local/bin/hc" \
    "$HOME/.local/bin/hc"
  do
    if [ -n "$cand" ] && [ -x "$cand" ]; then
      hc_bin="$cand"
      break
    fi
  done
fi
if [ -z "$hc_bin" ]; then
  exit 0
fi

set -- "keep.agent=$agent"
if [ -n "$sid" ]; then
  set -- "$@" "keep.session_id=$sid"
fi
if [ "$agent" = "agy" ]; then
  set -- "$@" "keep.session_file="
  if [ -n "$pending_sid" ]; then
    set -- "$@" "keep.pending_session_id=$pending_sid"
  elif [ -n "$sid" ]; then
    set -- "$@" "keep.pending_session_id="
  fi
elif [ -n "$sfile" ]; then
  set -- "$@" "keep.session_file=$sfile"
fi

"$hc_bin" label "$term_id" "$@" >/dev/null 2>&1 || true
