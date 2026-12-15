#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
UNIT_SRC="$PROJECT_DIR/systemd/voice-transcriber.service"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT_DST="$UNIT_DIR/voice-transcriber.service"

mkdir -p "$UNIT_DIR"
sed "s|%h/coding/kustomization/voice-transcriber|$PROJECT_DIR|g" "$UNIT_SRC" > "$UNIT_DST"

systemctl --user daemon-reload
systemctl --user enable --now voice-transcriber.service
systemctl --user status --no-pager voice-transcriber.service
