#!/usr/bin/env bash
# Install (by symlink) and enable the Summon Workspaces KWin script.
set -euo pipefail

id="summonworkspaces"
src="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
dest="${XDG_DATA_HOME:-$HOME/.local/share}/kwin/scripts/$id"

if [[ "$(kreadconfig6 --file kwinrc --group Windows --key PerOutputVirtualDesktops)" != "true" ]]; then
    echo "Enabling per-output virtual desktops (required)."
    kwriteconfig6 --file kwinrc --group Windows --key PerOutputVirtualDesktops true
fi

mkdir -p "$(dirname "$dest")"
ln -sfn "$src" "$dest"
kwriteconfig6 --file kwinrc --group Plugins --key "${id}Enabled" true

# Unload first so an already-running copy picks up code and config changes.
busctl --user call org.kde.KWin /Scripting org.kde.kwin.Scripting unloadScript s "$id" >/dev/null 2>&1 || true
busctl --user call org.kde.KWin /KWin org.kde.KWin reconfigure >/dev/null
sleep 1

if [[ "$(busctl --user call org.kde.KWin /Scripting org.kde.kwin.Scripting isScriptLoaded s "$id")" == "b true" ]]; then
    echo "Loaded. Bind the shortcuts in System Settings -> Keyboard -> Shortcuts -> KWin:"
    grep -oE '^(Summon Workspace|Send Window to Workspace|Dismiss Summoned Workspace)[^=]*' \
        "${XDG_CONFIG_HOME:-$HOME/.config}/kglobalshortcutsrc" | sed 's/^/  /'
else
    echo "Script did not load. Check: journalctl --user -n 50 | grep -i kwin" >&2
    exit 1
fi
