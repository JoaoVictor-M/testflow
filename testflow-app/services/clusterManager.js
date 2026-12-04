const { SHUTDOWN_GRACE_MARGIN_MS } = require('../config/runtime');

const DEFAULT_RESTART_BASE_DELAY_MS = 500;
const DEFAULT_RESTART_MAX_DELAY_MS = 5000;
const DEFAULT_MAX_CRASH_RESTARTS = 5;
const DEFAULT_CRASH_WINDOW_MS = 30000;

const createClusterManager = ({
    cluster,
    workerCount,
    shutdownTimeoutMs = 10000,
    logger,
    processRef = process,
    restartBaseDelayMs = DEFAULT_RESTART_BASE_DELAY_MS,
    restartMaxDelayMs = DEFAULT_RESTART_MAX_DELAY_MS,
    maxCrashRestarts = DEFAULT_MAX_CRASH_RESTARTS,
    crashWindowMs = DEFAULT_CRASH_WINDOW_MS,
    now = Date.now,
    schedule = setTimeout,
    cancel = clearTimeout,
}) => {
    let shuttingDown = false;
    let targetExitCode = 0;
    let exited = false;
    let forceTimer = null;
    const pendingRespawns = new Set();
    const crashTimestamps = [];

    const liveWorkers = () => Object.values(cluster.workers || {}).filter(Boolean);

    const exitPrimary = (code) => {
        if (exited) return;
        exited = true;
        if (forceTimer !== null) {
            cancel(forceTimer);
            forceTimer = null;
        }
        processRef.exit(code);
    };

    const clearPendingRespawns = () => {
        for (const handle of pendingRespawns) {
            cancel(handle);
        }
        pendingRespawns.clear();
    };

    const shutdown = (signal, exitCode = 0) => {
        if (shuttingDown) return;
        shuttingDown = true;
        targetExitCode = exitCode;
        clearPendingRespawns();

        const workers = liveWorkers();
        logger.info('Encerrando processo mestre e workers', {
            signal,
            workers: workers.length,
            shutdownTimeoutMs,
        });

        if (workers.length === 0) {
            exitPrimary(targetExitCode);
            return;
        }

        for (const worker of workers) {
            try {
                worker.process.kill('SIGTERM');
            } catch {
                // Worker já pode ter encerrado entre a listagem e o sinal.
            }
        }

        forceTimer = schedule(() => {
            forceTimer = null;
            const remaining = liveWorkers();
            if (remaining.length > 0) {
                logger.warn('Workers não encerraram no prazo; enviando SIGKILL', {
                    remaining: remaining.length,
                });
                for (const worker of remaining) {
                    try {
                        worker.process.kill('SIGKILL');
                    } catch {
                        // Ignora worker já encerrado.
                    }
                }
            }
            exitPrimary(1);
        }, shutdownTimeoutMs + SHUTDOWN_GRACE_MARGIN_MS);
    };

    const onWorkerExit = (worker, code, signal) => {
        const pid = worker?.process?.pid;
        if (shuttingDown) {
            logger.info('Worker encerrado durante shutdown', { pid, code, signal });
            if (liveWorkers().length === 0) {
                exitPrimary(targetExitCode);
            }
            return;
        }

        const currentTime = now();
        while (crashTimestamps.length > 0 && currentTime - crashTimestamps[0] > crashWindowMs) {
            crashTimestamps.shift();
        }
        crashTimestamps.push(currentTime);

        if (crashTimestamps.length > maxCrashRestarts) {
            logger.error('Limite de reinícios de workers excedido; encerrando mestre', {
                pid,
                code,
                signal,
                restarts: crashTimestamps.length,
                windowMs: crashWindowMs,
            });
            shutdown('CRASH_LOOP', 1);
            return;
        }

        const retryMs = Math.min(
            restartBaseDelayMs * (2 ** (crashTimestamps.length - 1)),
            restartMaxDelayMs
        );
        logger.warn('Worker encerrou inesperadamente; agendando reinício', {
            pid,
            code,
            signal,
            retryMs,
        });

        let fired = false;
        let handle;
        handle = schedule(() => {
            fired = true;
            pendingRespawns.delete(handle);
            if (!shuttingDown) {
                cluster.fork();
            }
        }, retryMs);
        if (!fired) pendingRespawns.add(handle);
    };

    const start = () => {
        logger.info('Processo mestre rodando', {
            pid: processRef.pid,
            workers: workerCount,
            shutdownTimeoutMs,
        });

        for (let i = 0; i < workerCount; i += 1) {
            cluster.fork();
        }

        cluster.on('exit', onWorkerExit);
        processRef.once('SIGTERM', () => shutdown('SIGTERM', 0));
        processRef.once('SIGINT', () => shutdown('SIGINT', 0));
    };

    return { start, shutdown };
};

module.exports = { createClusterManager };
