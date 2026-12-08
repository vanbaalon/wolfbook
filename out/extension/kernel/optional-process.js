'use strict';

const diagnose = require('./diagnose');

// Optional services must not compete with the notebook on a one-process
// licence. Use metadata only: a trial evaluation would itself consume a seat.
async function optionalProcessCapacity(kernelPath, {reserve = 0, probe = diagnose.probeKernelLicense} = {}) {
    reserve = Number.isInteger(reserve) && reserve >= 0 ? reserve : 0;
    let info;
    try { info = kernelPath ? await probe(kernelPath) : null; }
    catch (_) { info = null; }
    const max = info?.maxProcesses, free = info?.availableProcesses;
    if (!info || info.licenseValid !== true ||
        !(max > 0 && (Number.isFinite(max) || max === Infinity)) ||
        !(free >= 0 && (Number.isFinite(free) || free === Infinity))) {
        return {allowed: false, reason: 'unknown-capacity',
            message: 'Free Wolfram kernel capacity could not be confirmed; the optional helper was not started.'};
    }
    if (max <= 1) {
        return {allowed: false, reason: 'single-process',
            message: 'This licence allows one Wolfram kernel. The optional helper is disabled to keep that kernel available for notebook evaluation.'};
    }
    if (free <= reserve) {
        return {allowed: false, reason: 'no-spare-capacity',
            message: `Licence allows ${max} kernel process(es), ${free} free; reserving ${reserve} for evaluation. The optional helper was not started.`};
    }
    if (!info.ok) {
        return {allowed: false, reason: 'capacity-check-failed',
            message: 'The Wolfram capacity check did not complete successfully; the optional helper was not started.'};
    }
    return {allowed: true};
}

module.exports = {optionalProcessCapacity};
