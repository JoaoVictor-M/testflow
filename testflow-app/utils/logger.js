const { AsyncLocalStorage } = require('node:async_hooks');

const requestContext = new AsyncLocalStorage();

const { sanitize } = require('./logRedaction');

const createLogger = (write) => {
    const log = (level) => (msg, fields = {}) => {
        const entry = { requestId: requestContext.getStore(), ...sanitize(fields), time: new Date().toISOString(), level, msg: sanitize(msg) };
        write(`${JSON.stringify(entry)}\n`);
    };
    return { debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') };
};

const runWithRequestId = (requestId, callback) => requestContext.run(requestId, callback);

module.exports = {
    logger: createLogger((line) => process.stdout.write(line)),
    createLogger,
    runWithRequestId,
};
