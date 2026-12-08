'use strict';

const {optionalProcessCapacity} = require('../kernel/optional-process');

// The stdio language server is a separate controlling Wolfram process. Leave
// capacity for evaluation; never start a trial kernel to discover availability.
async function canStartLanguageServer(kernelPath, {reserve = 1, probe, log = () => {}} = {}) {
    reserve = Number.isInteger(reserve) && reserve >= 0 ? reserve : 1;
    const result = await optionalProcessCapacity(kernelPath, {reserve, probe});
    if (!result.allowed) log(`Separate language server not started: ${result.message} Built-in completion and highlighting remain available.`);
    return result.allowed;
}

module.exports = {canStartLanguageServer};
