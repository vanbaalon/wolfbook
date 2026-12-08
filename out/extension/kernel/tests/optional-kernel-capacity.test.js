'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {optionalProcessCapacity} = require('../optional-process');
const graphics = require('../../nb-import/graphicsRender');
const assist = require('../../nb-import/kernelAssist');
const supervisor = require('../../nb-import/subprocessSupervisor');

const info = (max, free) => ({ok: free > 0, licenseValid: true, maxProcesses: max, availableProcesses: free});
const tasks = [{id:'picture', boxSource:'GraphicsBox[CircleBox[{0,0}]]', file:'picture.png'}];
const cells = [{index:0, boxSource:'RowBox[{"x"}]'}];
const runner = {cmd:process.execPath, args:['-e', 'throw Error("unexpected helper launch")', '--']};

test('optional processes never occupy the only licensed slot, including an idle licence', async () => {
    for (const free of [0,1]) {
        const result = await optionalProcessCapacity('kernel', {reserve:0, probe:async()=>info(1,free)});
        assert.equal(result.allowed, false); assert.equal(result.reason, 'single-process');
    }
    assert.equal((await optionalProcessCapacity('kernel', {probe:async()=>info(2,1)})).allowed, true);
    assert.equal((await optionalProcessCapacity('kernel', {probe:async()=>info(Infinity,Infinity)})).allowed, true);
});

test('graphics and refinement refuse single, full, unknown and failed licences before spawning', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-capacity-test-'));
    const realSpawn = supervisor.spawn;
    let launches = 0;
    supervisor.spawn = () => { launches++; throw Error('unexpected spawn'); };
    try {
        for (const response of [info(1,1), info(1,0), info(2,0), {}, null,
            {...info(2,1), ok:false}, {...info(2,1), licenseValid:false}]) {
            const opts = {imgDir:dir, runner, licenseProbe:async(cmd)=>{
                assert.equal(cmd, runner.cmd); return response;
            }};
            const rendered = await graphics.renderGraphics(tasks, opts);
            const refined = await assist.refineCells(cells, opts);
            assert.equal(rendered.ok, false); assert.equal(rendered.kernelRan, false);
            assert.ok(rendered.skipped); assert.ok(refined.skipped);
            assert.deepEqual(refined.results, []);
        }
        const opts = {imgDir:dir, runner, licenseProbe:async()=>{throw Error('probe failed');}};
        assert.equal((await graphics.renderGraphics(tasks,opts)).skipped,'unknown-capacity');
        assert.equal((await assist.refineCells(cells,opts)).skipped,'unknown-capacity');
        assert.equal(launches,0);
    } finally { supervisor.spawn = realSpawn; fs.rmSync(dir,{recursive:true,force:true}); }
});

test('cached images need no probe, and a blocked mixed batch retains cached pictures', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-capacity-cache-'));
    try {
        const png = Buffer.alloc(24); png.writeUInt32BE(0x89504e47,0);
        png.writeUInt32BE(80,16); png.writeUInt32BE(40,20);
        fs.writeFileSync(path.join(dir,'picture.png'),png);
        let probes = 0;
        const opts = {imgDir:dir, runner, licenseProbe:async()=>{probes++;return info(1,0);}};
        const cached = await graphics.renderGraphics(tasks,opts);
        assert.equal(cached.ok,true); assert.equal(cached.fromCache,1); assert.equal(probes,0);
        const mixed = await graphics.renderGraphics([...tasks,{...tasks[0],id:'missing',file:'missing.png'}],opts);
        assert.equal(mixed.skipped,'single-process'); assert.equal(probes,1);
        assert.deepEqual(mixed.rendered.picture.size,{w:40,h:20}); assert.equal(mixed.fromCache,1);
        assert.equal(mixed.kernelRan,false);
    } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('closing a notebook/window during capacity preflight prevents late helper launches', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-capacity-close-'));
    const realSpawn = supervisor.spawn; let launches = 0;
    supervisor.spawn = () => { launches++; throw Error('unexpected spawn'); };
    try {
        for (const render of [true,false]) for (const close of ['notebook','window','abort']) {
            let finish;
            const abort = new AbortController();
            const opts = {imgDir:dir, runner, key:'pending', signal:abort.signal,
                licenseProbe:()=>new Promise(resolve=>{finish=resolve;})};
            const pending = render ? graphics.renderGraphics(tasks,opts) : assist.refineCells(cells,opts);
            if (close === 'notebook') await supervisor.terminateKey('pending');
            else if (close === 'window') supervisor.dispose();
            else abort.abort();
            finish(info(4,3));
            assert.match((await pending).error,/cancelled/);
        }
        assert.equal(launches,0);
    } finally { supervisor.spawn=realSpawn; fs.rmSync(dir,{recursive:true,force:true}); }
});

test('a confirmed spare slot still renders imports in a supervised helper', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-capacity-spare-'));
    try {
        const fakeRenderer = {cmd:process.execPath,args:['-e',
            'const fs=require("fs"); const data=JSON.parse(fs.readFileSync(process.env.WB_GFX_IN)); '+
            'for(const entry of data.items){const png=Buffer.alloc(24);png.writeUInt32BE(0x89504e47,0);'+
            'png.writeUInt32BE(80,16);png.writeUInt32BE(40,20);fs.writeFileSync(entry.outPath,png);}', '--']};
        const result = await graphics.renderGraphics(tasks,{imgDir:dir,runner:fakeRenderer,
            key:'spare',licenseProbe:async()=>info(2,1),timeoutMs:5000});
        assert.equal(result.ok,true); assert.equal(result.kernelRan,true);
        assert.deepEqual(result.rendered.picture.size,{w:40,h:20});
        assert.equal(supervisor.snapshot().length,0);
    } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('an explicit executable is never silently replaced by a different installation', () => {
    const chosen = path.join(os.tmpdir(),'chosen-installation','WolframKernel');
    assert.deepEqual(assist.findRunner(chosen),{cmd:chosen,args:['-script']});
    assert.equal(assist.kernelAvailable(chosen),false);
});
