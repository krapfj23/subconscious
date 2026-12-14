#!/usr/bin/env bash
# Start OpenCode on a private server so this launch's config always applies.
#
# OpenCode 2.x serves a long-lived background service whose model registry is
# fixed at its own config (files plus the env it started with). The provider,
# model, and image modalities subc passes per launch in
# OPENCODE_CONFIG_CONTENT reach a private server (its own process, its own
# env) and never a shared one: through a running service a launch can land on
# a stale model or even a non-Subconscious one, and image inputs are rejected
# as "this model does not support image input". So subc passes --standalone
# to every OpenCode that defines it; sessions still land in the shared
# on-disk store.
#
# OpenCode 1.x has no --standalone at all: it has no shared service to stay
# off of, and a flag its argv parse does not define makes it print its own
# help and exit 1 before any TUI draws. The same parse rejects the config's
# `plugins` key outright, so the same probe decides both: pass the flag and
# keep the plugin directory in the config when the binary's own help lists
# the flag, and launch bare with the plugin-less config otherwise. subc
# ships both config variants; this script only picks between them.
#
# The flag's place depends on the command: `opencode run --standalone ...`
# for the run subcommand, `opencode --standalone ...` for the TUI. opencode's
# root parse rejects `--standalone` in front of a subcommand word, so the
# position is decided here, and diagnostic subcommands that take no
# `--standalone` at all are passed through untouched. A launch that already
# names --standalone or --server is passed through too: --server points at an
# existing server on purpose and keeps its config.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/../lib.sh"

# Subcommands from opencode --help that are not the TUI and take no useful
# --standalone of their own at the root position.
SUBCOMMANDS=(
  acp api auth debug mcp mini models plugin serve server session service
  stats uninstall update upgrade web
)

standalone_requested() {
  local word
  for word in "$@"; do
    [[ "$word" == "--standalone" || "$word" == "--server" ]] && return 0
    # --server=URL keeps the whole word one argument.
    [[ "$word" == --server=* ]] && return 0
  done
  return 1
}

is_subcommand() {
  local word
  for word in "${SUBCOMMANDS[@]}"; do
    [[ "$1" == "$word" ]] && return 0
  done
  return 1
}

# Whether the opencode this launch will exec defines --standalone, asked
# of the binary itself: 2.x answers --help by listing the flag. Help that
# ran and lists no flag means OpenCode 1.x, which has no shared service to
# stay off of, so the launch stays bare. A probe that could not ask the
# binary at all is kept apart from both: the launch still stays bare - a
# flag the binary's parse may not define is the reported 1.x failure -
# but not silently, because a bare launch on a usable 2.x binary would
# land on its shared service, the exact launch this script exists to
# prevent; the degraded launch says so on stderr. stdin comes from
# /dev/null so a probe never drains a piped headless prompt, and the help
# text is captured whole rather than piped into an early-exiting reader
# because this script runs with pipefail.
standalone_supported() {
  local help status=0
  help="$(opencode --help </dev/null 2>&1)" || status=$?
  if [[ $status -ne 0 ]]; then
    echo "subc: could not ask opencode about --standalone (its --help failed); launching without it" >&2
    return 1
  fi
  [[ "$help" == *--standalone* ]]
}

argv=("$@")
first="${argv[1]:-}"

if ! standalone_requested "${argv[@]:1}"; then
  if [[ "$first" == "run" ]] || ! is_subcommand "$first"; then
    if standalone_supported; then
      if [[ "$first" == "run" ]]; then
        argv=("opencode" "run" "--standalone" "${argv[@]:2}")
      else
        # The TUI: no subcommand word, so the flag belongs to the root command.
        argv=("opencode" "--standalone" "${argv[@]:1}")
      fi
    elif [[ -n "${SUBC_OPENCODE_CONFIG_NO_PLUGINS:-}" ]]; then
      # OpenCode 1.x (or a probe that could not ask): launch bare, and swap
      # in the config without the plugins key, which the same parse rejects
      # the way it rejects the flag. An explicit --standalone or --server
      # never reaches here, so the caller's server keeps the full config.
      OPENCODE_CONFIG_CONTENT="$SUBC_OPENCODE_CONFIG_NO_PLUGINS"
      export OPENCODE_CONFIG_CONTENT
    fi
  fi
fi

subc_exec -- "${argv[@]}"
