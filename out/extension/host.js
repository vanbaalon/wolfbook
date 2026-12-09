'use strict';
// The ONE definition of "which host is the extension running in".
//
// Wolfbook runs in two hosts built from the same workbench: VS Code (and its forks), and the
// standalone Wolfbook desktop app (a rebranded Code-OSS; repo vanbaalon/wolfbookApp). Code
// that must behave differently in the app asks this module — never vscode.env.appName, never
// its own environment check — so there is exactly one place that decides.
//
// Standalone when:  WOLFBOOK_STANDALONE=1 (the app's launchers set it), or
//                   vscode.env.appName === 'Wolfbook' (the app's product.json nameLong).
// vscode-free except for one lazy, guarded require: unit tests and plain-node tools load it.

const fs = require('fs');
const path = require('path');

const APP_NAME = 'Wolfbook';

function _vscode() {
    try { return require('vscode'); } catch (_) { return null; }
}

function _appName() {
    const v = _vscode();
    return (v && v.env && v.env.appName) || '';
}

function _appRoot() {
    const v = _vscode();
    return (v && v.env && v.env.appRoot) || '';
}

/** True inside the Wolfbook desktop app. */
function isStandalone() {
    if (process.env.WOLFBOOK_STANDALONE === '1') return true;
    return _appName() === APP_NAME;
}

/** The product name for user-facing strings: "Wolfbook", "Visual Studio Code", "Cursor", … */
function hostName() {
    if (isStandalone()) return APP_NAME;
    return _appName() || 'VS Code';
}

let _productCache = null;
function _product() {
    if (_productCache) return _productCache;
    try { _productCache = JSON.parse(fs.readFileSync(path.join(_appRoot(), 'product.json'), 'utf8')); }
    catch (_) { _productCache = {}; }
    return _productCache;
}

/** The host's per-user data folder name in $HOME: ".vscode", ".cursor", ".wolfbook-app", … */
function dataFolderName() {
    return _product().dataFolderName || '.vscode';
}

/**
 * Absolute path of a launcher that runs the host's own Electron as Node.js, or null.
 * The desktop app ships `bin/wolfbook-node` (`wolfbook-node.cmd` on Windows) next to its CLI,
 * so agents' stdio MCP bridge works on a machine with no system Node. VS Code has no such
 * launcher, so outside the app this is always null and callers keep looking for `node`.
 */
function nodeLauncher() {
    if (!isStandalone()) return null;
    const root = _appRoot();
    if (!root) return null;
    const cli = _product().applicationName || 'wolfbook';
    const name = process.platform === 'win32' ? `${cli}-node.cmd` : `${cli}-node`;
    // macOS/Windows keep bin/ inside the app dir; the Linux tarball keeps it two levels up.
    const candidates = [path.join(root, 'bin', name), path.join(root, '..', '..', 'bin', name)];
    for (const c of candidates) {
        try { fs.accessSync(c, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK); return c; } catch (_) {}
    }
    return null;
}

function _resetForTests() { _productCache = null; }

module.exports = { APP_NAME, isStandalone, hostName, dataFolderName, nodeLauncher, _resetForTests };
