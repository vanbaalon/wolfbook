'use strict';
// MCP mesh constants shared by the primary (server.js), workers (worker.js), the registry
// and the activity monitor.
//
// One mesh spans every host on the machine: VS Code windows AND the standalone Wolfbook app
// join the same primary on 27182. Those hosts are versioned independently, so every
// /health and /register carries MESH_PROTOCOL. Bump it ONLY for a change that an older peer
// would misread (a /register field changing meaning, a worker route renamed …); additive
// changes keep it. A primary refuses a worker with a different number with a message naming
// both extension versions, instead of failing later in confusing ways.
//
// WOLFBOOK_MCP_PORT pins an ISOLATED mesh: its own primary port, its own registry file, no
// shared Unix socket. For tests and the app's smoke test — it never joins the default mesh.

const os = require('os');
const path = require('path');

const DEFAULT_PRIMARY_PORT = 27182;
const MESH_PROTOCOL = 1;

const PINNED_PORT = (() => {
    const n = Number(process.env.WOLFBOOK_MCP_PORT);
    return Number.isInteger(n) && n > 0 && n < 65536 ? n : 0;
})();

const PRIMARY_PORT = PINNED_PORT || DEFAULT_PRIMARY_PORT;
const ISOLATED = PINNED_PORT !== 0 && PINNED_PORT !== DEFAULT_PRIMARY_PORT;

function registryFile() {
    return path.join(os.homedir(), ISOLATED ? `.wolfbook-mcp-registry-${PRIMARY_PORT}.json` : '.wolfbook-mcp-registry.json');
}

let _version = null;
function extensionVersion() {
    if (_version) return _version;
    try { _version = require('../../../package.json').version; } catch (_) { _version = 'unknown'; }
    return _version;
}

function hostLabel() {
    try { return require('../host').hostName(); } catch (_) { return 'VS Code'; }
}

/** Fields every /health and /register carries. */
function meshInfo() {
    return { meshProtocol: MESH_PROTOCOL, extensionVersion: extensionVersion(), host: hostLabel() };
}

/**
 * Why a peer cannot join this mesh, or null. A peer that reports no meshProtocol predates
 * the field and speaks protocol 1.
 */
function incompatibility(peer) {
    const theirs = Number(peer && peer.meshProtocol) || 1;
    if (theirs === MESH_PROTOCOL) return null;
    const mine = meshInfo();
    const them = `${(peer && peer.host) || 'another window'} with Wolfbook ${(peer && peer.extensionVersion) || 'unknown'} (mesh protocol ${theirs})`;
    const us = `${mine.host} with Wolfbook ${mine.extensionVersion} (mesh protocol ${MESH_PROTOCOL})`;
    return `Wolfbook MCP: ${them} cannot share agents with ${us}. Update the older one; until then its notebooks are not reachable by agents.`;
}

module.exports = {
    DEFAULT_PRIMARY_PORT, PRIMARY_PORT, PINNED_PORT, ISOLATED, MESH_PROTOCOL,
    WORKER_BASE_PORT: PRIMARY_PORT + 1,
    registryFile, meshInfo, incompatibility, extensionVersion,
};
