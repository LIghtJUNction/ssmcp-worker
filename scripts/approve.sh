#!/bin/sh
set -eu
if [ "$#" -lt 2 ] || [ "$#" -gt 3 ]; then
  printf 'Usage: %s https://worker.example DEVICE-CODE [secrets.env]\n' "$0" >&2
  exit 2
fi
case "$1" in https://*) ;; *) printf 'An HTTPS origin is required\n' >&2; exit 2 ;; esac
case "$2" in ??????-??????) ;; *) printf 'Invalid device code\n' >&2; exit 2 ;; esac
file=${3:-${XDG_CONFIG_HOME:-$HOME/.config}/ssmcp-worker/secrets.env}
token=$(sed -n 's/^SSMCP_ADMIN_TOKEN=//p' "$file")
if ! printf '%s\n' "$token" | grep -Eq '^[a-f0-9]{64}$'; then
  printf 'Invalid SSMCP_ADMIN_TOKEN in %s\n' "$file" >&2
  exit 1
fi
printf 'Authorization: Bearer %s\n' "$token" | curl -fsS --max-time 15 ${SSMCP_CA_FILE:+--cacert "$SSMCP_CA_FILE"} \
  -H @- --data-urlencode "user_code=$2" "${1%/}/oauth/approve"
printf '\n'
