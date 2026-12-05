/** Compatibility adapter for shipped clients. Old requests cannot establish consent,
 * shift identity or ordering. Shared Redis/SSE consumers are deliberately untouched. */
function upgrade():never {throw Object.assign(new Error('Use explicit Start shift / End shift'),{statusCode:409,code:'DRIVER_SHIFT_UPGRADE_REQUIRED'});}
export async function getDriverPresence(_args:unknown){return upgrade();}
export async function setDriverPresence(_args:unknown){return upgrade();}
export async function ingestDriverTelemetry(_args:unknown){return upgrade();}
export async function ingestDriverLocation(_args:unknown){return upgrade();}
export async function heartbeatDriverPresence(_args:unknown){return upgrade();}
