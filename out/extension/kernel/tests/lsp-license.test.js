'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {EventEmitter} = require('node:events');
const {PassThrough} = require('node:stream');
const {probeKernelLicense, licenseGate, diagnoseKernelLaunch} = require('../diagnose');
const {canStartLanguageServer} = require('../../syntax/lsp-license');
const {createLspLifecycle} = require('../../syntax/lsp-lifecycle');

function probe(output, code = 0) {
    return probeKernelLicense(process.execPath, {spawnFn: (_file, args) => {
        assert.deepEqual(args, ['-licenseinfo']);
        const child = new EventEmitter();
        child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
        queueMicrotask(() => { child.stdout.end(output); child.emit('close', code, null); });
        return child;
    }});
}

test('capacity is exposed without retaining licence IDs, even when no seats remain', async () => {
    for (const free of [0, 1, 2]) {
        const info = await probe(`L1234-5678\t2\t${free}\n`);
        assert.equal(info.licenseValid, true);
        assert.equal(info.maxProcesses, 2); assert.equal(info.availableProcesses, free);
        assert.equal(info.ok, free > 0);
        assert.doesNotMatch(JSON.stringify(info), /L1234-5678/);
    }
    const bad = await probe('0\t0\t0', 1);
    assert.equal(bad.licenseValid, false); assert.equal(bad.reason, 'no-valid-license');
});

test('one-process licences skip LSP and two-process licences keep the spare seat for evaluation', async () => {
    for (const [max, free, expected] of [[1,1,false],[1,0,false],[2,1,false],[2,0,false],[8,2,true],[8,1,false]]) {
        const info = await probe(`L1234-5678\t${max}\t${free}`);
        const logs = [];
        assert.equal(await canStartLanguageServer('kernel', {probe:async()=>info,log:m=>logs.push(m)}), expected);
        if (!expected) assert.match(logs[0], max === 1 ? /allows one Wolfram kernel/ : /reserving 1 for evaluation/);
    }
    const unlimited = await probe('L1234-5678\tInfinity\tInfinity');
    assert.equal(await canStartLanguageServer('kernel', {probe:async()=>unlimited}), true);
});

test('unknown capacity does not launch an optional process; explicit zero reserve can use the last free seat', async () => {
    for (const output of ['', 'unfamiliar output', '0 0 0']) {
        const info = await probe(output);
        assert.equal(await canStartLanguageServer('kernel', {probe:async()=>info}), false);
    }
    assert.equal(await canStartLanguageServer('kernel', {probe:async()=>{throw Error('unavailable');}}), false);
    const single = await probe('L1234-5678 1 1');
    assert.equal(await canStartLanguageServer('kernel', {reserve:0,probe:async()=>single}), false);
    const info = await probe('L1234-5678 2 1');
    assert.equal(await canStartLanguageServer('kernel', {reserve:0,probe:async()=>info}), true);
    assert.equal(await canStartLanguageServer('kernel', {reserve:-1,probe:async()=>info}), false);
});

test('occupied seats remain blocked before WSTP without activation-repair advice or a trial kernel', async () => {
    for (const [output, code] of [
        ['L1234-5678\t2\t0', 0],
        ['The maximum number of kernel processes allowed by your license is already running.', 1],
        ['License limit reached.\nNo valid password found.', 1],
    ]) {
        const info = await probe(output, code);
        const gate = await licenseGate(process.execPath, {licenseProbe:async()=>info,
            directProbe:async()=>{throw Error('seat exhaustion must not start another probe');}});
        assert.equal(gate.proceed, false); assert.equal(gate.directProbe, null);
        const diagnosis = await diagnoseKernelLaunch(process.execPath, {licensePreflight:info});
        assert.equal(diagnosis.sub, 'license-seats');
        assert.match(diagnosis.summary, /does not mean the licence is invalid/);
        assert.doesNotMatch(diagnosis.summary, /repair activation|MathPass|not activated/);
    }
    const direct = await diagnoseKernelLaunch(process.execPath, {probe:async()=>({ok:false,
        output:'License limit reached',exitCode:1})});
    assert.equal(direct.sub, 'license-seats'); assert.match(direct.summary, /Reuse an existing notebook kernel/);
});

test('capacity skip coalesces probes, starts no server/timer, and rechecks on a later request', async () => {
    let finish, probes = 0, starts = 0, timers = 0, ready = 0;
    const lifecycle = createLspLifecycle({start:async()=>starts++,stop:async()=>{}}, {
        beforeStart:()=>{probes++;return new Promise(resolve=>finish=resolve);},
        setTimer:()=>{timers++;return 1;},clearTimer(){},onReady:()=>ready++,
    });
    const a = lifecycle.start(), b = lifecycle.start();
    await Promise.resolve(); assert.equal(probes, 1); finish(false); await Promise.all([a,b]);
    assert.equal(starts, 0); assert.equal(timers, 0); assert.equal(ready, 0);
    const retry = lifecycle.start(); await Promise.resolve(); finish(true); await retry;
    assert.equal(probes, 2); assert.equal(starts, 1); assert.equal(ready, 1);
    await lifecycle.stop();
});

test('closing the window while capacity is checked prevents a late LSP process', async () => {
    let finish, starts = 0;
    const lifecycle = createLspLifecycle({start:async()=>starts++,stop:async()=>{}}, {
        beforeStart:()=>new Promise(resolve=>finish=resolve),
    });
    const starting = lifecycle.start(); await Promise.resolve();
    const stopping = lifecycle.stop(); finish(true); await Promise.all([starting,stopping]);
    assert.equal(starts, 0);
});

test('capacity failures offer Retry and language-server settings, never licensing repair', async () => {
    const source = fs.readFileSync(path.join(__dirname, '../lifecycle.js'), 'utf8');
    const start = source.indexOf('async function _reportKernelFailure(');
    const end = source.indexOf('\n// ---------------------------------------------------------------------------', start);
    let shown;
    const scope = {fs, _diagChannel:{appendLine(){}},scrollLog(){},applyKernelOfflineUI(){},
        _diagnose:{diagnoseKernelLaunch:async()=>({cause:'license',sub:'license-seats',summary:'All slots busy',detailLines:[]})},
        require:()=>({getSetting:()=> 'Automatic'}),
        vscode:{window:{showErrorMessage:async(...args)=>{shown=args;}}}};
    vm.runInNewContext(source.slice(start,end), scope);
    await scope._reportKernelFailure({findKernel:{discoverKernels:()=>[]}}, 'kernel', 'busy');
    assert.deepEqual(shown.slice(1), ['Show Details','Retry','Language Server Settings']);
});

test('disabling LSP still registers slide editing and completes activation', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../extension.js'), 'utf8');
    const start = source.indexOf('    let enabled = config.get("lsp.serverEnabled"');
    const end = source.indexOf('    // Dismiss the loading indicator', start);
    let registered = false;
    const scope = {config:{get:()=>false},context:{subscriptions:[]},_resolveController(){},
        require:name=>{assert.equal(name,'./slideEditorProvider');return {SlideEditorProvider:class{setGetController(){}}};},
        vscode:{window:{registerCustomEditorProvider:(name)=>{assert.equal(name,'wolfbook.slideEditor');registered=true;return {};}}}};
    const result = vm.runInNewContext(`(function(){${source.slice(start,end)}return 'finished';})()`, scope);
    assert.equal(result, 'finished'); assert.equal(registered, true);
});
