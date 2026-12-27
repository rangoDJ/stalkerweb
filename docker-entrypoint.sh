#!/bin/sh
# Runs the server as an unprivileged user (PUID/PGID, default 1000:1000).
# Volumes written by older, root-running releases are handed over first.
set -e

PUID="${PUID:-1000}"
PGID="${PGID:-1000}"

if [ "$(id -u)" = "0" ] && [ "$PUID" != "0" ]; then
  mkdir -p "$DATA_DIR"
  find "$DATA_DIR" ! -user "$PUID" -exec chown "$PUID:$PGID" {} + ||
    echo "warning: could not change ownership of $DATA_DIR to $PUID:$PGID" >&2
  if [ -n "$DOWNLOAD_DIR" ]; then
    # Top level only: this may be a large media library.
    mkdir -p "$DOWNLOAD_DIR" && chown "$PUID:$PGID" "$DOWNLOAD_DIR" ||
      echo "warning: could not change ownership of $DOWNLOAD_DIR; set PUID/PGID to its owner" >&2
  fi
  exec su-exec "$PUID:$PGID" "$@"
fi

exec "$@"
