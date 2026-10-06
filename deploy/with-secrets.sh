#!/bin/sh
# Loads the secrets the stack generated on its first start, then runs the service it was given.
# Mounted into each container by compose.yaml.
set -eu
file="${AMBIENT_SECRETS_FILE:-/run/ambient/secrets.env}"
if [ -f "$file" ]; then
  set -a
  . "$file"
  set +a
fi
exec "$@"
