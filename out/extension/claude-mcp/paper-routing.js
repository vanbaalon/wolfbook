'use strict';
const path = require('path');
// Open .wslide decks. They live in a custom editor, not workspace.textDocuments,
// so the tabs are the source of truth. Drives the MCP "slides" tool family.
function openSlideFiles(window) {
    const out = new Set();
    for (const group of window?.tabGroups?.all || []) {
        for (const tab of group.tabs || []) {
            const uri = tab.input?.uri;
            if (uri?.fsPath && /\.wslide$/i.test(uri.fsPath)) out.add(uri.fsPath);
        }
    }
    return [...out];
}
function paperWindowInfo() {
    try {
        const { workspace, window } = require('vscode');
        return {
            paperFiles: [...new Set((workspace.textDocuments || []).filter(d => !d.isClosed && /\.tex$/i.test(d.uri.fsPath)).map(d => d.uri.fsPath))],
            slideFiles: openSlideFiles(window),
            workspaceRoots: (workspace.workspaceFolders || []).map(f => f.uri.fsPath),
        };
    } catch (_) { return { paperFiles: [], slideFiles: [], workspaceRoots: [] }; }
}
function normal(file) {
    const windows = /^[A-Za-z]:[\\/]|^\\\\/.test(file || '');
    const value = (windows ? path.win32 : path.posix).normalize(file || '').replace(/\\/g, '/').replace(/\/$/, '');
    return windows ? value.toLowerCase() : value;
}
/**
 * Pick the window that should handle a paper_* call on `file`.
 *  explicit  — client_id the caller named: always wins.
 *  preferred — the calling session's target window: breaks ties and is the
 *              fallback, never overrides a unique match elsewhere.
 * A relative file ("notes/N_6Dec.tex") matches an open file by PATH SUFFIX, then
 * a workspace root where it exists on disk. It used to be compared with the bare
 * file name only, so any path with a folder never matched and every such call
 * failed as ambiguous-paper-client (13 in one week).
 */
function selectPaperClient(clients, file, explicit, preferred = null, exists = defaultExists) {
    if (explicit) return clients.filter(c => c.clientId === explicit);
    const pick = list => {
        if (list.length > 1 && preferred) {
            const own = list.filter(c => c.clientId === preferred);
            if (own.length === 1) return own;
        }
        return list;
    };
    const fallback = () => {
        if (clients.length === 1) return clients;
        const own = preferred ? clients.filter(c => c.clientId === preferred) : [];
        return own.length === 1 ? own : [];
    };
    if (!file) return fallback();
    const absolute = path.posix.isAbsolute(file) || path.win32.isAbsolute(file);
    const wanted = normal(file);
    const suffix = '/' + wanted.replace(/^\.\//, '');
    const matches = clients.filter(c => (c.paperFiles || []).some(f =>
        absolute ? normal(f) === wanted : normal(f).endsWith(suffix)));
    if (matches.length) return pick(matches);
    if (absolute) {
        const scores = clients.map(c => ({ c, score: Math.max(0, ...(c.workspaceRoots || []).map(root => {
            const r = normal(root);
            return wanted === r || wanted.startsWith(r + '/') ? r.length : 0;
        })) }));
        const best = Math.max(0, ...scores.map(s => s.score));
        if (best) return pick(scores.filter(s => s.score === best).map(s => s.c));
    } else {
        const onDisk = clients.filter(c => (c.workspaceRoots || []).some(root => exists(path.join(root, file))));
        if (onDisk.length) return pick(onDisk);
    }
    return fallback();
}
function defaultExists(p) { try { return require('fs').existsSync(p); } catch (_) { return false; } }
module.exports = { paperWindowInfo, selectPaperClient };
