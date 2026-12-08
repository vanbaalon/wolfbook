'use strict';
// Regression tests for the failure modes found in the 2026-12-02…08 agent logs:
//  B  an abort that raced the evaluator was recorded as 'completed'
//  C  kernel messages were invisible until the evaluation returned
//  A  offline slots made every call ambiguous and piled up forever;
//     idle extra kernels were never shut down
const assert = require('assert');
const { OperationRegistry } = require('../operations');
const { KernelManager } = require('../manager');
const { withVscodeStub } = require('./_stub-vscode');
const { CancelOperationTool, OperationStatusTool, _isKernelNoisePrint, _isAbortedResult, _memoryLimitWrap } = withVscodeStub(() => require('../../tools/index'));
const text = result => result.content[0].value;

function controller(lifecycle = 'idle', extra = {}) {
    return {
        _controller: { label: 'initial' },
        kernelStatusString: lifecycle === 'offline' ? 'unresolved' : 'resolved',
        arbiter: { status: () => ({ lifecycle: extra.lifecycle?.() || lifecycle, busy: !!extra.busy }) },
        selectedNotebooks: new Set(extra.selected || []),
        quitCalls: 0,
        launchKernel: async () => {}, dispose: () => {},
        quitKernel: async function () { this.quitCalls++; lifecycle = 'offline'; this.kernelStatusString = 'unresolved'; },
        ...extra.fields,
    };
}

function store() {
    const persisted = {};
    return { persisted, context: { workspaceState: {
        get: (k, d) => Object.prototype.hasOwnProperty.call(persisted, k) ? persisted[k] : d,
        update: async (k, v) => { persisted[k] = v; },
    } } };
}

(async () => {
    // ── B: abort wins over a racing completion ─────────────────────────────
    const r = new OperationRegistry({});
    const a = r.create({ tool: 'wolfbook_evaluateExpression' }); r.start(a.id);
    r.requestAbort(a.id, { reason: 'too slow' });
    r.complete(a.id, '[message] Power::infy: Infinite expression\n(no output)');
    assert.strictEqual(r.get(a.id).state, 'aborted', 'evaluator returning after an abort request must not record completed');
    assert.match(r.get(a.id).resultPreview, /^Evaluation aborted \(abort requested .*too slow\)/);
    assert.match(r.get(a.id).resultPreview, /Output before the abort:\n\[message\] Power::infy/);
    assert.match(r.snapshot(a.id).attention, /^ABORTED/);

    const ok = r.create({ tool: 'wolfbook_evaluateExpression' }); r.start(ok.id);
    r.complete(ok.id, 'Out= 2');
    assert.strictEqual(r.get(ok.id).state, 'completed');
    assert.strictEqual(r.snapshot(ok.id).attention, undefined, 'a clean result carries no attention line');
    r.requestAbort(ok.id); // after settling: no effect
    assert.strictEqual(r.get(ok.id).abortRequested, null);

    const p = r.create({ tool: 'x' }); r.start(p.id); r.requestAbort(p.id);
    assert.match(r.snapshot(p.id).attention, /^ABORT PENDING/);

    // ── C: messages counted as they arrive, General::stop ignored ─────────
    const m = r.create({ tool: 'wolfbook_evaluateExpression' }); r.start(m.id);
    r.appendProgress(m.id, 'monitor', '17');
    r.appendProgress(m.id, 'message', 'N::meprec: Internal precision limit reached');
    r.appendProgress(m.id, 'message', '[message] N::meprec: again');
    r.appendProgress(m.id, 'message', 'NIntegrate::slwcon: Numerical integration converging too slowly');
    r.appendProgress(m.id, 'message', 'General::stop: Further output of N::meprec will be suppressed');
    const snap = r.snapshot(m.id, { includeProgress: false });
    assert.strictEqual(Object.keys(snap)[0], 'attention', 'attention must be the first key');
    assert.strictEqual(snap.messages.count, 3);
    assert.deepStrictEqual(snap.messages.names, { 'N::meprec': 2, 'NIntegrate::slwcon': 1 });
    assert.match(snap.attention, /⚠ 3 kernel messages so far .*N::meprec ×2, NIntegrate::slwcon/);
    assert.match(snap.attention, /consider aborting/);
    assert.strictEqual(snap.progress, undefined, 'summary does not depend on include_progress');

    // ── A1: offline slots are not offered as choices ────────────────
    {
        const { context } = store();
        const mgr = new KernelManager(context, { factory: async () => controller('offline') });
        const k1 = mgr.addDefault(controller('idle'));
        const off1 = await mgr.create({ launch: false });
        await mgr.create({ launch: false });
        assert.strictEqual(mgr.liveEntries().length, 1);
        // Never guess a kernel for an untargeted call: with several agents that
        // would aim restart/abort at the shared default kernel.
        assert.throws(() => mgr.resolve({ requireExplicit: true }), /kernel_id is required/);
        off1.controller.arbiter.status = () => ({ lifecycle: 'idle', busy: false });
        let err = null; try { mgr.resolve({}); } catch (e) { err = e; }
        assert(err && err.code === 'KERNEL_ID_REQUIRED');
        assert.match(err.message, /\(\+1 offline not listed\)/);
        assert(!/K3/.test(err.message.split('(+1')[0]), 'offline kernels are not listed as choices');
    }

    // ── A2: stale and unreachable saved slots are pruned at restore ───────
    {
        const { context, persisted } = store();
        const day = 86400e3, now = Date.now();
        persisted['wolfbook.kernelPool.v1'] = [
            { slotKey: 'slot-fresh', label: 'K2', lastUsedAt: now - day },
            { slotKey: 'slot-stale', label: 'K3', lastUsedAt: now - 30 * day },
            { slotKey: 'slot-orphan', label: 'K4', lastUsedAt: now },
            { slotKey: 'slot-legacy', label: 'K5' },
            { slotKey: 'slot-folder', label: 'K6', lastUsedAt: now, owner_folder: '/tmp/repo' },
        ];
        persisted['wolfbook.kernelBindings.v1'] = { '/tmp/a.wb': 'slot-fresh', '/tmp/b.wb': 'slot-stale', '/tmp/c.wb': 'slot-legacy' };
        const { BINDINGS_KEY } = require('../manager');
        persisted[BINDINGS_KEY] = persisted['wolfbook.kernelBindings.v1'];
        const mgr = new KernelManager(context, { retainUnusedDays: 7, factory: async () => controller('offline') });
        mgr.addDefault(controller('idle'));
        const restored = await mgr.restore();
        assert.deepStrictEqual(restored.map(e => e.slotKey).sort(), ['slot-folder', 'slot-fresh', 'slot-legacy']);
        assert.deepStrictEqual(mgr.prunedSlots.map(s => s.slot).sort(), ['slot-orphan', 'slot-stale']);
        assert.strictEqual(mgr.hasNotebookBinding('/tmp/b.wb'), false, 'a pruned slot takes its bindings with it');
        assert.strictEqual(mgr.bindingFor('/tmp/b.wb').isDefault, true, 'its notebook falls back to the default kernel');
        assert(persisted['wolfbook.kernelPool.v1'].every(s => s.lastUsedAt), 'legacy slots start their clock');
    }

    // ── A3: idle reaper ───────────────────────────────────────────────────
    {
        const { context } = store();
        const made = [];
        const mgr = new KernelManager(context, { factory: async () => { const c = controller('idle'); made.push(c); return c; } });
        mgr.addDefault(controller('idle'));
        const bound = await mgr.create(); await mgr.bind('/tmp/bound.wb', bound.id);
        const orphan = await mgr.create();
        const open = await mgr.create(); open.controller.selectedNotebooks.add('/tmp/open.wb');
        const recent = await mgr.create();
        const t0 = Date.now(), later = t0 + 61 * 60e3;
        recent.operations = { _items: new Map([['o', { state: 'completed', startedAt: later - 5 * 60e3, endedAt: later - 60e3 }]]) };
        assert.deepStrictEqual(await mgr.reapIdle({ idleMinutes: 60, now: t0 }), [], 'nothing is idle yet');
        const reaped = await mgr.reapIdle({ idleMinutes: 60, now: later });
        const byId = Object.fromEntries(reaped.map(x => [x.id, x.action]));
        assert.strictEqual(byId[bound.id], 'quit', 'a bound kernel keeps its slot, loses its process');
        assert.strictEqual(byId[orphan.id], 'removed', 'an unbound idle kernel is removed');
        assert.strictEqual(byId[open.id], undefined, 'a kernel with an open notebook is never reaped');
        assert.strictEqual(byId[recent.id], undefined, 'recent operations count as activity');
        assert.strictEqual(mgr.get(orphan.id), null);
        assert.strictEqual(mgr.get(bound.id).controller.quitCalls, 1);
        assert.strictEqual(mgr.isLive(mgr.get(bound.id)), false);
        assert.deepStrictEqual(await mgr.reapIdle({ idleMinutes: 0, now: later + 3600e3 }), [], '0 disables');
        // A kernel bound to a notebook in ANOTHER window is never reaped here.
        const shared = await mgr.create();
        const far = later + 5 * 3600e3;
        const r2 = await mgr.reapIdle({ idleMinutes: 60, now: far, isExternallyAttached: e => e.id === shared.id });
        assert(!r2.some(x => x.id === shared.id), 'externally attached kernel kept');
        assert.strictEqual(mgr.isLive(mgr.get(shared.id)), true);
    }

    // ── B (tool level): the logged race — evaluator settles before the arbiter answers ──
    {
        const operations = new OperationRegistry();
        const op = operations.create({ id: 'op-race' }); operations.start(op.id);
        const ctl = { operations, kernelIdentity: { kernel_id: 'k-1' },
            arbiter: { abort: async () => { operations.complete(op.id, '(no output)'); return { aborted: true }; },
                status: () => ({ lifecycle: 'idle', busy: false }) } };
        const get = () => ctl; get.manager = { findControllerByOperation: () => ctl };
        const payload = JSON.parse(text(await new CancelOperationTool(get).invoke({ input: { operation_id: op.id } })));
        assert.strictEqual(payload.outcome, 'aborted');
        assert.strictEqual(payload.registry_state, 'aborted', 'was "completed" with arbiter.aborted:true in 23 of 33 logged aborts');
        const late = JSON.parse(text(await new CancelOperationTool(get).invoke({ input: { operation_id: op.id } })));
        assert.strictEqual(late.outcome, 'already-aborted');
    }

    // ── F: operationStatus drops echoed source and damps busy polling ─────
    {
        const operations = new OperationRegistry();
        const op = operations.create({ id: 'op-poll', source: 'Table[Prime[k], {k, 10^7}]' }); operations.start(op.id);
        const ctl = { operations }; const get = () => ctl; get.manager = { findControllerByOperation: () => ctl };
        const tool = new OperationStatusTool(get);
        const first = JSON.parse(text(await tool.invoke({ input: { operation_id: op.id } })));
        assert.strictEqual(first.source_preview, undefined); assert.strictEqual(first.source_omitted, true);
        assert(first.source_length > 0); assert.strictEqual(first.poll_note, undefined, 'first poll is immediate');
        const withSrc = JSON.parse(text(await tool.invoke({ input: { operation_id: op.id, include_source: true } })));
        assert.match(withSrc.source_preview, /Prime/);
        // A rapid re-poll waits, but returns as soon as a message arrives.
        setTimeout(() => operations.appendProgress(op.id, 'message', 'Power::infy: Infinite expression'), 150);
        const t = Date.now();
        const damped = JSON.parse(text(await tool.invoke({ input: { operation_id: op.id, wait_seconds: 0 } })));
        assert(Date.now() - t < 2000, 'returns on the new message, not after the full floor');
        assert.match(damped.poll_note, /Polled again/);
        assert.match(damped.attention, /1 kernel message so far/);
    }

    // ── C (transport): "still running" leads with what the kernel said ────
    {
        const { WolframMCPServer } = withVscodeStub(() => require('../../claude-mcp/server'));
        const operations = new OperationRegistry();
        const op = operations.create({ id: 'op-long' }); operations.start(op.id);
        operations.appendProgress(op.id, 'message', 'N::meprec: Internal precision limit');
        operations.requestAbort(op.id, { reason: 'x' });
        const fake = Object.create(WolframMCPServer.prototype);
        fake._workers = new Map();
        fake._invokeLocalOperationStatus = async () => ({ content: [{ type: 'text',
            text: JSON.stringify(operations.snapshot(op.id)) }] });
        const reply = await fake._operationStillRunningWithStatus({ id: op.id, startedAt: Date.now() - 30000 });
        const body = reply.content[0].text;
        assert.match(body, /^ABORT PENDING .*⚠ 1 kernel message so far/s);
        assert.match(body, /abort pending\)/);
        assert(!/It has not been aborted/.test(body));
        assert.strictEqual(reply.structuredContent.messages.count, 1);
        fake._invokeLocalOperationStatus = async () => ({ content: [{ type: 'text', text: 'Unknown operation_id: x' }], isError: true });
        const plain = await fake._operationStillRunningWithStatus({ id: 'zz', startedAt: Date.now() });
        assert.match(plain.content[0].text, /^Operation is still running/, 'unknown to the kernel: unchanged reply');
    }

    // ── abort_on_messages ───────────────────────────────────────────────
    {
        const operations = new OperationRegistry();
        const fired = [];
        operations.setAutoAbortHandler(op => { fired.push(op.id); });
        const any = operations.create({ id: 'any', abortOnMessages: ['*'] }); operations.start(any.id);
        operations.appendProgress(any.id, 'message', 'Wolfbook lint: N shadows a built-in');   // static lint: ignored
        operations.appendProgress(any.id, 'print', 'step 1');
        assert.deepStrictEqual(fired, [], 'lint lines and prints never trigger');
        operations.appendProgress(any.id, 'message', 'Power::infy: Infinite expression 1/0 encountered.');
        operations.appendProgress(any.id, 'message', 'Power::infy: again');
        assert.deepStrictEqual(fired, ['any'], 'fires once, on the first real message');
        operations.complete(any.id, '(no output)');
        assert.strictEqual(operations.get(any.id).state, 'aborted');
        assert.match(operations.get(any.id).resultPreview, /by abort_on_messages: first matching kernel message Power::infy/);
        assert.match(operations.snapshot(any.id).attention, /^ABORTED on the first kernel message \(abort_on_messages\): Power::infy/);

        const only = operations.create({ id: 'only', abortOnMessages: ['NIntegrate::*', '*::indet'] }); operations.start(only.id);
        operations.appendProgress(only.id, 'message', 'N::meprec: precision');
        operations.appendProgress(only.id, 'message', 'General::stop: Further output of N::meprec');
        assert.deepStrictEqual(fired, ['any'], 'non-matching names do not trigger');
        operations.appendProgress(only.id, 'message', 'Infinity::indet: Indeterminate expression');
        assert.deepStrictEqual(fired, ['any', 'only']);

        const off = operations.create({ id: 'off' }); operations.start(off.id);
        operations.appendProgress(off.id, 'message', 'Power::infy: x');
        assert.deepStrictEqual(fired, ['any', 'only'], 'no policy, no abort');
        for (const v of [true, 'any', ['any']]) assert.deepStrictEqual(require('../operations').normalizeAbortPolicy(v), ['*']);
        assert.strictEqual(require('../operations').normalizeAbortPolicy([]), null);
    }

    // The addon returns an aborted evaluation as the symbol $Aborted — not "(no output)".
    assert(_isAbortedResult({ result: { type: 'symbol', value: '$Aborted' }, aborted: true }));
    assert(_isAbortedResult({ result: { type: 'abort' } }));
    assert(!_isAbortedResult({ result: { type: 'symbol', value: 'x' } }));

    // ── Frozen worker window: fail fast, and say so in "still running" ───
    {
        const { WolframMCPServer } = withVscodeStub(() => require('../../claude-mcp/server'));
        const registry = require('../../claude-mcp/registry');
        const orig = registry.listAlive;
        try {
            registry.listAlive = () => [
                { clientId: 'VSCode[job]', workerPort: 41001, pid: process.pid, ts: Date.now() - 6540e3 },
                { clientId: 'VSCode[sov]', workerPort: 41002, pid: process.pid, ts: Date.now() - 3e3 },
            ];
            const srv = Object.create(WolframMCPServer.prototype);
            srv._workers = new Map([['VSCode[job]', { port: 41001 }], ['VSCode[sov]', { port: 41002 }]]);
            srv._ownClientId = 'VSCode[primary]';
            let err = null;
            try { await srv._invokeWorker(41001, 'wolfbook_evaluateExpression', {}); } catch (e) { err = e; }
            assert(err && err.code === 'WORKER_UNRESPONSIVE', 'a frozen window is refused at once, not awaited forever');
            assert.match(err.message, /VSCode\[job\] has not responded for 6540 s/);
            assert.strictEqual(srv._unresponsiveWorkerError(41002), null, 'a healthy window is not affected');
            assert.strictEqual(srv._unresponsiveWorkerError(49999), null, 'unknown heartbeat: never refuse blind');
            const reply = await srv._operationStillRunningWithStatus({ id: 'op1', startedAt: Date.now() - 60e3, clientId: 'VSCode[job]' });
            assert.match(reply.content[0].text, /^⚠ Window VSCode\[job\] has not responded/);
            assert.strictEqual(reply.structuredContent.code, 'worker-unresponsive');
        } finally { registry.listAlive = orig; }
    }

    // ── wolfbook_scratch: disposable headless kernel ─────────────────────
    {
        const { WolframMCPServer } = withVscodeStub(() => require('../../claude-mcp/server'));
        const srv = Object.create(WolframMCPServer.prototype);
        srv._ownClientId = 'VSCode[hub]'; srv._workers = new Map();
        srv._sessionClientNames = new Map([['s1', 'claude-code']]);
        srv._sessionTargets = new Map();
        const kernels = [];
        const calls = [];
        srv._buildClientList = () => [{ clientId: 'VSCode[hub]', kernels: kernels.map(id => ({ kernel_id: id })) }];
        srv._invokeToolIn = async (clientId, name, input) => {
            calls.push([clientId, name, input.action || input.path]);
            if (name === 'wolfbook_kernelManager' && input.action === 'create') { kernels.push('k-0000beef'); return JSON.stringify({ kernel_id: 'k-0000beef' }); }
            if (name === 'wolfbook_kernelManager' && input.action === 'stop') { kernels.splice(kernels.indexOf(input.kernel_id), 1); return '{}'; }
            return '{}';
        };
        srv._handleSetTarget = (args, sid) => { srv._sessionTargets.set(sid, { clientId: args.client_id, kernelId: args.kernel_id, notebook: args.notebook || null }); return { isError: false }; };
        const a = (await srv._handleScratch({}, 's1')).structuredContent;
        assert.strictEqual(a.ok, true); assert.strictEqual(a.created, true); assert.strictEqual(a.kernel_id, 'k-0000beef');
        assert.match(a.label, /^scratch-claude-code-1$/);
        assert.deepStrictEqual(srv._sessionTargets.get('s1'), { clientId: 'VSCode[hub]', kernelId: 'k-0000beef', notebook: null });
        const again = (await srv._handleScratch({}, 's1')).structuredContent;
        assert.strictEqual(again.created, false, 'a second start reuses the session\'s scratch kernel');
        assert.strictEqual(calls.filter(c => c[2] === 'create').length, 1);
        const other = (await srv._handleScratch({ action: 'dispose', kernel_id: 'k-someone-else' }, 's1')).structuredContent;
        assert.strictEqual(other.ok, false, 'cannot dispose a kernel this session does not own');
        const gone = (await srv._handleScratch({ action: 'dispose' }, 's1')).structuredContent;
        assert.deepStrictEqual(gone.disposed, ['k-0000beef']);
        assert.strictEqual(srv._sessionTargets.has('s1'), false, 'target to a disposed kernel is cleared');
        const nb = (await srv._handleScratch({ notebook: '/tmp/receipt.wb' }, 's1')).structuredContent;
        assert.strictEqual(nb.notebook, '/tmp/receipt.wb');
        assert(calls.some(c => c[1] === 'wolfbook_newNotebook' && c[2] === '/tmp/receipt.wb'));
        assert.strictEqual(srv._sessionTargets.get('s1').notebook, '/tmp/receipt.wb');
    }

    // ── precision: fixed working precision for one evaluation ────────────
    assert.strictEqual(_memoryLimitWrap({ precision: 64 }, 'X'), 'Block[{$MinPrecision = 64, $MaxPrecision = 64}, X]');
    assert.strictEqual(_memoryLimitWrap({}, 'X'), 'X');
    assert.match(_memoryLimitWrap({ precision: 30, memoryLimitMB: 1 }, 'X'), /^MemoryConstrained\[Block\[\{\$MinPrecision = 30/);

    // ── WSTP launch: a never-connecting kernel is reaped by parentage ────
    if (process.platform !== 'win32') {
        const fs = require('fs'), os = require('os'), path = require('path');
        const { _launchChildPids, _reapLaunchOrphans } = withVscodeStub(() => require('../lifecycle'));
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-fake-kernel-'));
        const fake = path.join(dir, 'WolframKernel');
        fs.writeFileSync(fake, '#!/bin/sh\nsleep 60\n', { mode: 0o755 });
        const before = _launchChildPids(fake);
        const older = require('child_process').spawn(fake, ['-wstp', '-linkconnect', '-linkname', 'old_shm'], { stdio: 'ignore' });
        const keep = new Set([...before, older.pid]);
        const stuck = require('child_process').spawn(fake, ['-wstp', '-linkconnect', '-linkname', 'x_shm'], { stdio: 'ignore' });
        await new Promise(r => setTimeout(r, 200));
        assert(_launchChildPids(fake).has(stuck.pid), 'the forked kernel is found as our child');
        const reaped = _reapLaunchOrphans(fake, keep);
        assert.deepStrictEqual(reaped, [stuck.pid], 'only the new, stuck kernel is killed');
        await new Promise(r => setTimeout(r, 200));
        assert(!_launchChildPids(fake).has(stuck.pid));
        assert(_launchChildPids(fake).has(older.pid), 'a kernel that existed before the launch is untouched');
        older.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true });
    }

    assert(_isKernelNoisePrint('Still waiting for a safe time to evaluate $Inspector[]'));
    assert(!_isKernelNoisePrint('Still waiting for my result'));

    console.log('agent-failure-modes: all passed');
})().catch(err => { console.error(err); process.exit(1); });

// ── ambiguous-paper-client: the logged case and its neighbours ─────────────
{
    const { selectPaperClient } = require('../../claude-mcp/paper-routing');
    const job = { clientId: 'job', workspaceRoots: ['/p/job'], paperFiles: ['/p/job/notes/N_5Dec.tex', '/p/job/Overleaf/main.tex'] };
    const pt4 = { clientId: 'pt4', workspaceRoots: ['/p/pt4'], paperFiles: ['/p/pt4/overleaf/main.tex'] };
    const sov = { clientId: 'sov', workspaceRoots: ['/p/sov'], paperFiles: [] };
    const all = [job, pt4, sov];
    const disk = new Set(['/p/job/notes/N_6Dec.tex', '/p/job/shared.tex', '/p/sov/shared.tex']);
    const exists = p => disk.has(p);
    const ids = r => r.map(c => c.clientId);
    // Logged: relative path with a folder, file not open anywhere → its workspace.
    assert.deepStrictEqual(ids(selectPaperClient(all, 'notes/N_6Dec.tex', null, null, exists)), ['job']);
    // Open file addressed by a relative path with folders (suffix match).
    assert.deepStrictEqual(ids(selectPaperClient(all, 'notes/N_5Dec.tex', null, null, exists)), ['job']);
    assert.deepStrictEqual(ids(selectPaperClient(all, './notes/N_5Dec.tex', null, null, exists)), ['job']);
    // Same name open in two windows: the session's window decides; without it, still ambiguous.
    assert.deepStrictEqual(ids(selectPaperClient(all, 'main.tex', null, 'pt4', exists)), ['pt4']);
    assert.strictEqual(selectPaperClient(all, 'main.tex', null, null, exists).length, 2);
    // On disk in two workspaces → session window; not a substring trap ('ain.tex').
    assert.deepStrictEqual(ids(selectPaperClient(all, 'shared.tex', null, 'sov', exists)), ['sov']);
    assert.strictEqual(selectPaperClient(all, 'ain.tex', null, null, exists).length, 0);
    // A unique match elsewhere is never overridden by the session preference.
    assert.deepStrictEqual(ids(selectPaperClient(all, 'notes/N_6Dec.tex', null, 'sov', exists)), ['job']);
    // Nothing matches: the session's window (e.g. creating a new file there).
    assert.deepStrictEqual(ids(selectPaperClient(all, 'new/Draft.tex', null, 'sov', exists)), ['sov']);
    console.log('paper routing (agent failure modes): passed');
}
