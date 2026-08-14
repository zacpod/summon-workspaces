/*
 * Summon Workspaces - Hyprland-style named workspaces for KWin 6.
 *
 * A named workspace is a real virtual desktop that is created lazily on first
 * use. Summoning it means: point the output under the cursor at that desktop,
 * then migrate the desktop's windows onto that output. Requires KWin's
 * per-output virtual desktops:
 *
 *     kwriteconfig6 --file kwinrc --group Windows --key PerOutputVirtualDesktops true
 */

"use strict";

var config = {
    names: [],
    moveWindows: true,
    activateOnSummon: true,
    debug: false
};

// Desktop each output was showing before we summoned onto it, keyed by output
// name so the map survives monitor hotplug without holding stale C++ handles.
var previousDesktop = {};

function log(msg) {
    if (config.debug) {
        console.log("[summon] " + msg);
    }
}

function loadConfig() {
    var raw = String(readConfig("workspaces", "comms,music,notes,scratch"));
    config.names = [];
    var parts = raw.split(",");
    for (var i = 0; i < parts.length; i++) {
        var name = parts[i].trim();
        if (name.length > 0 && config.names.indexOf(name) === -1) {
            config.names.push(name);
        }
    }
    config.moveWindows = readConfig("moveWindows", true) === true;
    config.activateOnSummon = readConfig("activateOnSummon", true) === true;
    config.debug = readConfig("debug", false) === true;
}

/* ------------------------------------------------------------------ *
 * Desktops
 * ------------------------------------------------------------------ */

// Matching is case-insensitive so a config entry adopts an existing desktop
// that differs only in capitalisation. Without this, "Comms" would create a
// second desktop alongside "comms": the summoned desktop would then not be the
// one already displayed, so the monitor showing the old one never gets
// dismissed and you end up with two workspaces of the same name.
function desktopByName(name) {
    var desktops = workspace.desktops;
    var lowered = name.toLowerCase();
    var fuzzy = null;
    for (var i = 0; i < desktops.length; i++) {
        if (desktops[i].name === name) {
            return desktops[i];
        }
        if (desktops[i].name.toLowerCase() === lowered) {
            fuzzy = desktops[i];
        }
    }
    return fuzzy;
}

function desktopById(id) {
    if (!id) {
        return null;
    }
    var desktops = workspace.desktops;
    for (var i = 0; i < desktops.length; i++) {
        if (desktops[i].id === id) {
            return desktops[i];
        }
    }
    return null;
}

// Created on demand, so declaring a name in the config costs nothing until it
// is actually summoned.
function ensureDesktop(name) {
    var desktop = desktopByName(name);
    if (desktop) {
        return desktop;
    }
    workspace.createDesktop(workspace.desktops.length, name);
    desktop = desktopByName(name);
    log("created desktop " + name);
    return desktop;
}

function isManaged(desktop) {
    if (!desktop) {
        return false;
    }
    var lowered = desktop.name.toLowerCase();
    for (var i = 0; i < config.names.length; i++) {
        if (config.names[i].toLowerCase() === lowered) {
            return true;
        }
    }
    return false;
}

// Where an output goes when a summoned workspace leaves it.
function fallbackDesktop() {
    var desktops = workspace.desktops;
    for (var i = 0; i < desktops.length; i++) {
        if (!isManaged(desktops[i])) {
            return desktops[i];
        }
    }
    return desktops.length > 0 ? desktops[0] : null;
}

/* ------------------------------------------------------------------ *
 * Outputs
 * ------------------------------------------------------------------ */

function outputUnderCursor() {
    var output = workspace.screenAt(workspace.cursorPos);
    return output ? output : workspace.activeScreen;
}

function outputShowing(desktop) {
    var screens = workspace.screens;
    for (var i = 0; i < screens.length; i++) {
        var current = workspace.currentDesktopForScreen(screens[i]);
        if (current && current.id === desktop.id) {
            return screens[i];
        }
    }
    return null;
}

/* ------------------------------------------------------------------ *
 * Windows
 * ------------------------------------------------------------------ */

function isCandidate(window) {
    return window.normalWindow && !window.onAllDesktops && !window.deleted;
}

function onDesktop(window, desktop) {
    var desktops = window.desktops;
    for (var i = 0; i < desktops.length; i++) {
        if (desktops[i].id === desktop.id) {
            return true;
        }
    }
    return false;
}

function windowsOnDesktop(desktop) {
    var result = [];
    var windows = workspace.windowList();
    for (var i = 0; i < windows.length; i++) {
        if (isCandidate(windows[i]) && onDesktop(windows[i], desktop)) {
            result.push(windows[i]);
        }
    }
    return result;
}

// Positions `window` inside `output` by geometry, preserving where it sat
// relative to its old output and clamping it to the new one.
function placeOnOutput(window, output) {
    var from = window.output ? window.output.geometry : output.geometry;
    var to = output.geometry;
    var geometry = window.frameGeometry;

    var width = Math.min(Math.round(geometry.width), Math.round(to.width));
    var height = Math.min(Math.round(geometry.height), Math.round(to.height));
    var offsetX = Math.round(geometry.x) - Math.round(from.x);
    var offsetY = Math.round(geometry.y) - Math.round(from.y);

    window.frameGeometry = {
        x: Math.round(to.x) + Math.max(0, Math.min(offsetX, Math.round(to.width) - width)),
        y: Math.round(to.y) + Math.max(0, Math.min(offsetY, Math.round(to.height) - height)),
        width: width,
        height: height
    };
}

// workspace.sendClientToScreen() re-homes a window onto the destination
// output's *current* desktop, so the caller must switch the output first and
// we restore the original desktop set afterwards regardless.
//
// It is also unreliable: for some windows (seen with tiled ones) it silently
// does nothing, reporting no error while leaving the window on its old output.
// The workspace then gets released from that output and the window becomes
// invisible everywhere. So verify the move actually happened, and fall back to
// positioning the window by geometry, which always works.
function moveToOutput(window, output) {
    var wanted = window.desktops;
    workspace.sendClientToScreen(window, output);

    if (!window.output || window.output.name !== output.name) {
        log("  sendClientToScreen ignored for " + window.resourceClass
            + ", placing by geometry");
        placeOnOutput(window, output);

        // A tile can drag the window back to its old output; drop the tile
        // binding only if it actually gets in the way.
        if ((!window.output || window.output.name !== output.name) && window.tile) {
            log("  still stuck, clearing tile for " + window.resourceClass);
            window.tile = null;
            placeOnOutput(window, output);
        }
        if (!window.output || window.output.name !== output.name) {
            log("  FAILED to move " + window.resourceClass
                + ", still on " + (window.output ? window.output.name : "?"));
        }
    }
    var changed = wanted.length !== window.desktops.length;
    if (!changed) {
        for (var i = 0; i < wanted.length; i++) {
            if (!onDesktop(window, wanted[i])) {
                changed = true;
                break;
            }
        }
    }
    if (changed) {
        window.desktops = wanted;
    }
}

/* ------------------------------------------------------------------ *
 * Summon / dismiss
 * ------------------------------------------------------------------ */

function logOutputs(tag) {
    if (!config.debug) {
        return;
    }
    var screens = workspace.screens;
    var parts = [];
    for (var i = 0; i < screens.length; i++) {
        var showing = workspace.currentDesktopForScreen(screens[i]);
        parts.push(screens[i].name + "=" + (showing ? showing.name : "null"));
    }
    log("  " + tag + ": " + parts.join(" "));
}

// Diagnostic only: where every window of a workspace actually ended up.
function logMembers(target, tag) {
    if (!config.debug) {
        return;
    }
    var windows = windowsOnDesktop(target);
    for (var i = 0; i < windows.length; i++) {
        var w = windows[i];
        var names = [];
        for (var j = 0; j < w.desktops.length; j++) {
            names.push(w.desktops[j].name);
        }
        var on = w.output ? workspace.currentDesktopForScreen(w.output) : null;
        log("  " + tag + " " + w.resourceClass
            + " out=" + (w.output ? w.output.name : "?")
            + " desks=[" + names.join("+") + "]"
            + " thatOutputShows=" + (on ? on.name : "?")
            + " min=" + w.minimized
            + " geo=" + Math.round(w.frameGeometry.x) + "," + Math.round(w.frameGeometry.y)
            + " " + Math.round(w.frameGeometry.width) + "x" + Math.round(w.frameGeometry.height));
    }
}

function dismissFrom(output) {
    var remembered = desktopById(previousDesktop[output.name]);
    var back = remembered;
    if (!back || isManaged(back)) {
        back = fallbackDesktop();
    }
    log("  dismissFrom " + output.name
        + ": remembered=" + (remembered ? remembered.name : "none")
        + " -> back=" + (back ? back.name : "none"));
    if (!back) {
        return;
    }
    delete previousDesktop[output.name];
    workspace.setCurrentDesktopForScreen(back, output);
    var now = workspace.currentDesktopForScreen(output);
    log("  dismissed " + output.name + " -> asked for " + back.name
        + ", now showing " + (now ? now.name : "null"));
}

// Releases every output other than `keep` that is displaying `target`. Called
// after the windows have been migrated: an output still holding the
// workspace's windows can get pulled straight back to that desktop.
function releaseOthers(target, keep) {
    var screens = workspace.screens;
    for (var i = 0; i < screens.length; i++) {
        if (screens[i].name === keep.name) {
            continue;
        }
        var showing = workspace.currentDesktopForScreen(screens[i]);
        log("  release check " + screens[i].name
            + ": showing=" + (showing ? showing.name + "/" + showing.id : "null")
            + " target=" + target.id
            + " match=" + (showing ? (showing.id === target.id) : false));
        if (showing && showing.id === target.id) {
            dismissFrom(screens[i]);
        }
    }
}

function summon(name) {
    var output = outputUnderCursor();
    if (!output) {
        return;
    }

    var target = ensureDesktop(name);
    if (!target) {
        return;
    }

    var current = workspace.currentDesktopForScreen(output);
    log("summon " + name + ": output=" + output.name
        + " current=" + (current ? current.name + "/" + current.id : "null")
        + " target=" + target.name + "/" + target.id);
    if (current && current.id === target.id) {
        dismissFrom(output);
        return;
    }

    logOutputs("before");

    if (current) {
        previousDesktop[output.name] = current.id;
    }
    workspace.setCurrentDesktopForScreen(target, output);

    var windows = windowsOnDesktop(target);
    if (config.moveWindows) {
        for (var i = 0; i < windows.length; i++) {
            if (!windows[i].output || windows[i].output.name !== output.name) {
                var from = windows[i].output ? windows[i].output.name : "?";
                moveToOutput(windows[i], output);
                log("  moved " + windows[i].resourceClass + " " + from
                    + " -> " + (windows[i].output ? windows[i].output.name : "?"));
            }
        }
    }

    logMembers(target, "members");

    // Only now that the windows have moved: a workspace is visible on exactly
    // one output, so release it everywhere else.
    releaseOthers(target, output);
    logOutputs("after");

    // Activating a window makes KWin display that window's desktop on whichever
    // output holds the window. Activate one KWin still places on another output
    // and that output is dragged back to this workspace, undoing the release
    // above and leaving the workspace on two monitors, one of them empty. So
    // only ever activate a window that has actually arrived here.
    if (config.activateOnSummon) {
        var top = null;
        var stacking = workspace.stackingOrder;
        for (var j = 0; j < stacking.length; j++) {
            var candidate = stacking[j];
            if (!isCandidate(candidate) || candidate.minimized || !onDesktop(candidate, target)) {
                continue;
            }
            if (!candidate.output || candidate.output.name !== output.name) {
                log("  not activating " + candidate.resourceClass
                    + ": still on " + (candidate.output ? candidate.output.name : "?"));
                continue;
            }
            top = candidate;
        }
        if (top) {
            workspace.raiseWindow(top);
            workspace.activeWindow = top;
            log("  activated " + top.resourceClass + "@" + top.output.name);
        }
    }

    log("summoned " + name + " to " + output.name + " with " + windows.length + " window(s)");
}

function sendActiveWindow(name) {
    var window = workspace.activeWindow;
    if (!window || !isCandidate(window)) {
        return;
    }

    var target = ensureDesktop(name);
    if (!target) {
        return;
    }

    window.desktops = [target];

    // If the workspace is on screen somewhere, the window should follow it
    // there rather than disappear from view.
    var output = outputShowing(target);
    if (output && config.moveWindows && (!window.output || window.output.name !== output.name)) {
        moveToOutput(window, output);
    }
    log("sent " + window.resourceClass + " to " + name);
}

/* ------------------------------------------------------------------ *
 * Shortcuts
 * ------------------------------------------------------------------ */

var bound = [];

function bind(name) {
    if (bound.indexOf(name) !== -1) {
        return;
    }
    bound.push(name);

    registerShortcut(
        "Summon Workspace: " + name,
        "Summon/dismiss workspace “" + name + "” on the monitor under the cursor",
        "",
        function () { summon(name); });

    registerShortcut(
        "Send Window to Workspace: " + name,
        "Move the active window to workspace “" + name + "”",
        "",
        function () { sendActiveWindow(name); });
}

function bindAll() {
    for (var i = 0; i < config.names.length; i++) {
        bind(config.names[i]);
    }
}

loadConfig();
bindAll();

// KWin reparses kwinrc on reconfigure, which is what the settings dialog
// triggers on Apply, so new workspace names can be picked up without a
// script restart.
if (typeof options !== "undefined" && options.configChanged) {
    options.configChanged.connect(function () {
        loadConfig();
        bindAll();
        log("config changed: " + config.names.join(", "));
    });
    log("watching for config changes");
} else {
    log("no configChanged signal; use the reload shortcut after editing config");
}

// KWin does not reload scripts on reconfigure, so picking up a newly added
// workspace name would otherwise mean toggling the whole script off and on.
// Shortcuts for names dropped from the config stay registered until then.
registerShortcut(
    "Reload Summon Workspaces Config",
    "Re-read the workspace list and register shortcuts for any new names",
    "",
    function () {
        loadConfig();
        bindAll();
        log("reloaded config: " + config.names.join(", "));
    });

registerShortcut(
    "Dismiss Summoned Workspace",
    "Return the monitor under the cursor to the desktop it was showing",
    "",
    function () {
        var output = outputUnderCursor();
        if (output) {
            dismissFrom(output);
        }
    });

log("loaded with workspaces: " + config.names.join(", "));
