#!/bin/sh
set -eu
file=${1:-${XDG_CONFIG_HOME:-$HOME/.config}/ssmcp-worker/secrets.env}
umask 077
mkdir -p "$(dirname "$file")"
if [ -e "$file" ] || [ -L "$file" ]; then
  printf 'Secrets already exist at %s\n' "$file" >&2
  exit 1
fi
admin=$(openssl rand -hex 32)
consumer=$(openssl rand -hex 32)
signing=$(openssl rand -hex 32)
(
  set -C
  printf 'SSMCP_ADMIN_TOKEN=%s\nSSMCP_MCP_TOKEN=%s\nSSMCP_SIGNING_KEY=%s\n' "$admin" "$consumer" "$signing" > "$file"
)
printf 'Created %s\n' "$file"
