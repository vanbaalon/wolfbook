'use strict';

// Stability: one extension build, two hosts — VS Code and the standalone Wolfbook app
// (vanbaalon/wolfbookApp, a rebranded Code-OSS that ships this extension built in).
//
// host.js is the ONE definition of "standalone". With it set:
//   * the stdio bridge's Node is the app's own launcher (bin/wolfbook-node), so agents
//     work on a machine with no system Node, and generated MCP configs carry that path;
//   * the Copilot chat participants are not registered (the app has no chat models);
//   * Cline/Roo config writers (they write into VS Code's own Code/User) are skipped;
//   * the Claude Science sandbox grant covers the whole .app the launcher execs.
// The MCP mesh spans both hosts, which are versioned independently:
//   * /health and /register carry meshProtocol; a primary refuses a worker that speaks
//     another protocol (409, message naming both versions), a legacy worker is accepted;
//   * a worker refuses itself when an older primary speaks another protocol;
//   * WOLFBOOK_MCP_PORT pins an isolated mesh: own port, own registry file, and it never
//     rewrites the user's real agent configs (a throwaway build once left Claude Code,
//     Claude Desktop and Codex pointing at a deleted bridge);
//   * the shared ~/.wolfbook/mcp bridge copy is never downgraded by an older host.

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const Module = require('module');

const EXT = path.join(__dirname, '..', '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wolfbook-host-'));

// ---- a fake app root, the way the desktop app lays it out ---------------------------
const appRoot = path.join(tmp, 'Wolfbook.app', 'Contents', 'Resources', 'app');
fs.mkdirSync(path.join(appRoot, 'bin'), { recursive: true });
fs.writeFileSync(path.join(appRoot, 'product.json'), JSON.stringify({ nameShort: 'Wolfbook', applicationName: 'wolfbook', dataFolderName: '.wolfbook-app' }));
const launcherName = process.platform === 'win32' ? 'wolfbook-node.cmd' : 'wolfbook-node';
const launcher = path.join(appRoot, 'bin', launcherName);
fs.writeFileSync(launcher, `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });

// vscode stub whose env we can switch between hosts
const env = { appName: 'Visual Studio Code', appRoot: path.join(tmp, 'vscode-app') };
const chatCalls = [];
const vscodeStub = {
    env,
    chat: { createChatParticipant: (id) => { chatCalls.push(id); return { dispose() {}, iconPath: null }; } },
    lm: {},
    Uri: { file: p => ({ fsPath: p }), joinPath: (b, ...p) => ({ fsPath: path.join(b.fsPath, ...p) }) },
    window: {}, workspace: {}, commands: {},
};
const originalLoad = Module._load;
Module._load = function (request) {
    if (request === 'vscode') return vscodeStub;
    return originalLoad.apply(this, arguments);
};

function hostModule() {
    delete require.cache[require.resolve('../../host')];
    return require('../../host');
}
function asVsCode() { env.appName = 'Visual Studio Code'; env.appRoot = path.join(tmp, 'vscode-app'); delete process.env.WOLFBOOK_STANDALONE; }
function asApp() { env.appName = 'Wolfbook'; env.appRoot = appRoot; }

function request(port, method, pathName, body) {
    return new Promise((resolve, reject) => {
        const b = body ? JSON.stringify(body) : null;
        const req = http.request({ host: '127.0.0.1', port, path: pathName, method,
            headers: b ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(b) } : {} }, res => {
            let s = ''; res.setEncoding('utf8');
            res.on('data', d => { s += d; });
            res.on('end', () => { let json = null; try { json = JSON.parse(s); } catch (_) {} resolve({ status: res.statusCode, json, text: s }); });
        });
        req.on('error', reject);
        if (b) req.write(b);
        req.end();
    });
}

(async () => {
    // A fake primary for the worker-side checks: answers /register with whatever we set.
    let fakeRegister = { status: 200, body: '' };
    let fakeHealth = { status: 'ok' };
    const fake = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            if (req.url === '/register') { res.writeHead(fakeRegister.status, { 'Content-Type': 'application/json' }); res.end(fakeRegister.body); return; }
            res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(fakeHealth));
        });
    });
    await new Promise(r => fake.listen(0, '127.0.0.1', r));
    const fakePort = fake.address().port;
    // Isolated mesh on the fake primary's port: must be set before mesh.js loads.
    process.env.WOLFBOOK_MCP_PORT = String(fakePort);

    const mesh = require('../../claude-mcp/mesh');
    const server = require('../../claude-mcp/server');
    const { WorkerServer } = require('../../claude-mcp/worker');

    try {
        // ---- 1. host.js ---------------------------------------------------------
        asVsCode();
        let host = hostModule();
        assert.strictEqual(host.isStandalone(), false, 'VS Code is not standalone');
        assert.strictEqual(host.hostName(), 'Visual Studio Code', 'hostName follows the VS Code product');
        assert.strictEqual(host.nodeLauncher(), null, 'VS Code has no node launcher');
        process.env.WOLFBOOK_STANDALONE = '1';
        assert.strictEqual(hostModule().isStandalone(), true, 'WOLFBOOK_STANDALONE=1 means standalone');
        delete process.env.WOLFBOOK_STANDALONE;
        asApp();
        host = hostModule();
        assert.strictEqual(host.isStandalone(), true, 'appName Wolfbook means standalone');
        assert.strictEqual(host.hostName(), 'Wolfbook');
        assert.strictEqual(host.dataFolderName(), '.wolfbook-app', 'dataFolderName comes from the host product.json');
        assert.strictEqual(host.nodeLauncher(), launcher, 'the app\'s launcher is found next to its CLI');

        // ---- 2. node for the stdio bridge, and the configs that carry it -------
        const hadElectron = Object.getOwnPropertyDescriptor(process.versions, 'electron');
        let simulatedElectron = false;
        try { Object.defineProperty(process.versions, 'electron', { value: '39.0.0', configurable: true }); simulatedElectron = true; } catch (_) {}
        assert.ok(simulatedElectron, 'test setup: process.versions.electron can be simulated');
        {
            assert.strictEqual(server.resolveNodeBinary(), launcher, 'inside the app the bridge runs on the app\'s own Electron');
            const v = server.validateNodeBinary(launcher);
            if (process.platform !== 'win32') assert.ok(v.ok, `the launcher answers --version (${v.error || v.version})`);
            const home = path.join(tmp, 'home');
            fs.mkdirSync(home, { recursive: true });
            const bridge = path.join(EXT, 'claude-mcp', 'stdio-bridge.js');
            const r = server.writeClaudeConfig(bridge, server.resolveNodeBinary(), home, mesh.PRIMARY_PORT);
            const written = (r.configPaths || []).map(p => fs.readFileSync(p, 'utf8')).join('\n');
            assert.ok(written.includes(launcher), 'generated MCP configs name the launcher as the command');
            if (hadElectron) Object.defineProperty(process.versions, 'electron', hadElectron);
            else delete process.versions.electron;
        }

        // ---- 3. no Copilot participants, no Code/User writes in the app ---------
        const tools = require('../../tools/index');
        chatCalls.length = 0;
        const ctx = { subscriptions: [], extensionUri: { fsPath: EXT }, extensionPath: path.join(EXT, '..', '..') };
        try { tools.registerChatParticipant(ctx, () => null); } catch (_) {}
        try { tools.registerWolfteamParticipant(ctx, () => null); } catch (_) {}
        assert.deepStrictEqual(chatCalls, [], 'no chat participant is registered in the app');
        assert.strictEqual(server.needsClineConfigUpdate('/b', '/n'), false);
        assert.strictEqual(server.writeClineConfig('/b', '/n').skipped, true, 'Cline writer skipped in the app');
        assert.strictEqual(server.writeRooCodeConfig('/b', '/n').skipped, true, 'Roo writer skipped in the app');
        asVsCode();
        hostModule();
        chatCalls.length = 0;
        try { tools.registerChatParticipant(ctx, () => null); } catch (_) {}
        assert.ok(chatCalls.includes('wolfbook.wolfbook'), 'VS Code still gets @wolfbook');
        const pkg = JSON.parse(fs.readFileSync(path.join(EXT, '..', '..', 'package.json'), 'utf8'));
        for (const p of pkg.contributes.chatParticipants || []) {
            assert.ok(/!wolfbook\.host\.standalone/.test(p.when || ''), `${p.id} is hidden in the app by its when clause`);
        }

        // ---- 4. Claude Science grant covers the .app behind the launcher -------
        const fakeHome = path.join(tmp, 'h');
        const appLauncher = path.join(fakeHome, 'Applications', 'Wolfbook.app', 'Contents', 'Resources', 'app', 'bin', 'wolfbook-node');
        fs.mkdirSync(path.dirname(appLauncher), { recursive: true });
        fs.writeFileSync(appLauncher, '#!/bin/sh\n', { mode: 0o755 });
        const plan = server.claudeSciencePlan(appLauncher, fakeHome, { socketPath: null, systemNodes: [] });
        const bundle = fs.realpathSync(path.join(fakeHome, 'Applications', 'Wolfbook.app'));
        assert.ok(plan.readPaths.includes(bundle), `the sandbox may read the whole bundle (${plan.readPaths.join(', ')})`);

        // ---- 5. the shared bridge copy is never downgraded ---------------------
        const bplan = { bridge: path.join(tmp, 'share', 'mcp', 'stdio-bridge.js') };
        const newer = path.join(tmp, 'newer.js'); fs.writeFileSync(newer, '// v3\n');
        const older = path.join(tmp, 'older.js'); fs.writeFileSync(older, '// v1\n');
        assert.strictEqual(server.installClaudeScienceBridge(newer, bplan, '3.0.0'), true, 'first install writes');
        assert.strictEqual(server.installClaudeScienceBridge(older, bplan, '2.9.0'), false, 'an older host does not overwrite');
        assert.strictEqual(fs.readFileSync(bplan.bridge, 'utf8'), '// v3\n');
        assert.strictEqual(server.installClaudeScienceBridge(older, bplan, '3.0.1'), true, 'a newer host does');

        // ---- 6. isolated mesh --------------------------------------------------
        assert.strictEqual(mesh.PRIMARY_PORT, fakePort, 'WOLFBOOK_MCP_PORT pins the primary port');
        assert.ok(mesh.ISOLATED, 'a pinned port is an isolated mesh');
        assert.ok(mesh.registryFile().endsWith(`.wolfbook-mcp-registry-${fakePort}.json`), 'with its own registry file');
        const before = (() => { try { return fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8'); } catch (_) { return null; } })();
        const iso = server.writeClaudeConfig('/tmp/gone/stdio-bridge.js', '/bin/node', undefined, mesh.PRIMARY_PORT);
        assert.ok(iso.skipped && iso.configPaths.length === 0, 'an isolated mesh never writes the user\'s real agent configs');
        assert.strictEqual(server.needsConfigUpdate('/tmp/gone/stdio-bridge.js', '/bin/node'), false);
        assert.strictEqual(server.installAgentSkills().skipped, true, 'nor installs skills into the real home');
        const after = (() => { try { return fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8'); } catch (_) { return null; } })();
        assert.strictEqual(after, before, '~/.claude.json untouched');
        const child = spawnSync(process.execPath, ['-e', "const m=require(process.argv[1]);console.log(m.PRIMARY_PORT,m.ISOLATED,require('path').basename(m.registryFile()))", path.join(EXT, 'claude-mcp', 'mesh.js')],
            { encoding: 'utf8', env: { ...process.env, WOLFBOOK_MCP_PORT: '' } });
        assert.strictEqual(child.stdout.trim(), '27182 false .wolfbook-mcp-registry.json', 'unpinned: the default mesh');

        // ---- 7. primary: protocol on /health, refusal on /register --------------
        const primary = new server.WolframMCPServer(new Map(), [], { waitMs: 500, initialWaitMs: 500 });
        primary._docContext = () => ({ slides: false, paper: false });
        primary._ownClientId = 'VSCode[test]';
        const srv = http.createServer((req, res) => primary._handle(req, res));
        await new Promise(r => srv.listen(0, '127.0.0.1', r));
        const port = srv.address().port;
        try {
            const h = await request(port, 'GET', '/health');
            assert.strictEqual(h.json.meshProtocol, mesh.MESH_PROTOCOL, '/health carries meshProtocol');
            assert.ok(h.json.extensionVersion, '/health carries the extension version');
            const bad = await request(port, 'POST', '/register', { clientId: 'Wolfbook[x]', port: 1, pid: 1, meshProtocol: mesh.MESH_PROTOCOL + 1, extensionVersion: '9.9.9', host: 'Wolfbook' });
            assert.strictEqual(bad.status, 409, 'a worker speaking another protocol is refused');
            assert.ok(/9\.9\.9/.test(bad.json.message) && bad.json.message.includes(mesh.extensionVersion()), 'the refusal names both versions');
            const workers = await request(port, 'GET', '/workers');
            assert.ok(!JSON.stringify(workers.json).includes('Wolfbook[x]'), 'a refused worker is not listed');
            const legacy = await request(port, 'POST', '/register', { clientId: 'VSCode[old]', port: 2, pid: 2 });
            assert.strictEqual(legacy.status, 200, 'a worker from before meshProtocol is accepted (protocol 1)');
            const good = await request(port, 'POST', '/register', { clientId: 'Wolfbook[y]', port: 3, pid: 3, ...mesh.meshInfo() });
            assert.strictEqual(good.status, 200, 'a compatible app worker is accepted');
        } finally { srv.close(); primary._workers?.clear?.(); }

        // ---- 8. worker: reacts to a refusal, and checks an older primary --------
        const ws = new WorkerServer(new Map(), 'Wolfbook[w]');
        clearInterval(ws._transactionSweepTimer);
        const refusals = [];
        ws.onRefused(m => refusals.push(m));
        fakeRegister = { status: 409, body: JSON.stringify({ message: 'refused: 1.0.0 vs 2.0.0' }) };
        await ws._registerWithPrimary();
        assert.strictEqual(ws.refusal, 'refused: 1.0.0 vs 2.0.0', 'the worker records the primary\'s refusal');
        await ws._registerWithPrimary();
        assert.strictEqual(refusals.length, 1, 'the same refusal is reported once, not on every heartbeat');
        fakeRegister = { status: 200, body: '' };
        await ws._registerWithPrimary();
        assert.strictEqual(ws.refusal, null, 'an accepted registration clears it');
        assert.ok(mesh.incompatibility({ meshProtocol: mesh.MESH_PROTOCOL + 1, extensionVersion: '0.1.0' }), 'an incompatible primary is detected from /health');
        assert.strictEqual(mesh.incompatibility({ status: 'ok' }), null, 'a primary without the field is protocol 1');
        assert.strictEqual(fakeHealth.status, 'ok');
        ws.stop();

        console.log('stability-host: all assertions passed');
    } finally {
        Module._load = originalLoad;
        fake.close();
        try { fs.rmSync(mesh.registryFile(), { force: true }); } catch (_) {}
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
