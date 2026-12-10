#!/bin/sh
set -eu
file=${1:-${XDG_CONFIG_HOME:-$HOME/.config}/ssmcp-worker/secrets.env}
client=${2:-}
owner=${3:-}
if ! printf '%s\n' "$client" | grep -Eq '^[a-zA-Z0-9]{12,64}$' ||
   ! printf '%s\n' "$owner" | grep -Eq '^[1-9][0-9]{0,15}$'; then
  printf 'Usage: %s SECRETS_FILE GITHUB_CLIENT_ID GITHUB_OWNER_ID\n' "$0" >&2
  exit 2
fi
umask 077
mkdir -p "$(dirname "$file")"
if [ -e "$file" ] || [ -L "$file" ]; then
  printf 'Secrets already exist at %s\n' "$file" >&2
  exit 1
fi
consumer=$(openssl rand -hex 32)
signing=$(openssl rand -hex 32)
(
  set -C
  printf 'GITHUB_CLIENT_ID=%s\nGITHUB_OWNER_ID=%s\nSSMCP_MCP_TOKEN=%s\nSSMCP_SIGNING_KEY=%s\n' "$client" "$owner" "$consumer" "$signing" > "$file"
)
printf 'Created %s\n' "$file"
