const cluster = require('cluster');
const { logger } = require('./utils/logger');
const { getJwtSecret } = require('./config/jwt');
const { getRuntimeConfig } = require('./config/runtime');
const { createClusterManager } = require('./services/clusterManager');

let runtimeConfig;
try {
    getJwtSecret();
    runtimeConfig = getRuntimeConfig();
} catch (error) {
    logger.error(error.message, { code: error.code });
    process.exit(1);
}

if (cluster.isPrimary) {
    createClusterManager({
        cluster,
        workerCount: runtimeConfig.webConcurrency,
        shutdownTimeoutMs: runtimeConfig.shutdownTimeoutMs,
        logger,
    }).start();
} else {
    require('./server.js').start();
}
