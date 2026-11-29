const DEFAULT_INITIAL_RETRY_MS = 1000;
const DEFAULT_MAX_RETRY_MS = 10000;

const connectWithRetry = ({
    connect,
    logger,
    context = {},
    initialDelayMs = DEFAULT_INITIAL_RETRY_MS,
    maxDelayMs = DEFAULT_MAX_RETRY_MS,
    schedule = setTimeout,
    cancel = clearTimeout,
}) => {
    let stopped = false;
    let timer = null;
    let delayMs = initialDelayMs;
    let resolveDone;
    const done = new Promise((resolve) => {
        resolveDone = resolve;
    });

    const finish = (connected) => {
        if (timer !== null) {
            cancel(timer);
            timer = null;
        }
        resolveDone(connected);
    };

    const attempt = async () => {
        if (stopped) {
            finish(false);
            return;
        }
        try {
            await connect();
            if (stopped) {
                finish(false);
                return;
            }
            logger.info('Conexão com o MongoDB estabelecida', context);
            finish(true);
        } catch (error) {
            if (stopped) {
                finish(false);
                return;
            }
            const nextRetryMs = delayMs;
            delayMs = Math.min(delayMs * 2, maxDelayMs);
            logger.error('Erro ao conectar no MongoDB; nova tentativa agendada', {
                ...context,
                code: error?.code,
                name: error?.name,
                nextRetryMs,
            });
            timer = schedule(() => {
                timer = null;
                attempt();
            }, nextRetryMs);
        }
    };

    attempt();

    return {
        stop: () => {
            stopped = true;
            finish(false);
        },
        waitUntilConnected: () => done,
    };
};

const createGracefulShutdown = ({
    server,
    closeDatabase,
    setDraining,
    stopReconnect,
    timeoutMs = 10000,
    logger,
    exit = process.exit,
}) => {
    let inFlight = null;

    if (server && typeof server.on === 'function') {
        server.on('request', (req, res) => {
            if (inFlight && !res.headersSent) {
                res.setHeader('Connection', 'close');
            }
            res.once('finish', () => {
                if (inFlight && typeof server.closeIdleConnections === 'function') {
                    setImmediate(() => server.closeIdleConnections());
                }
            });
        });
    }

    return (signal = 'SIGTERM') => {
        if (inFlight) return inFlight;

        inFlight = new Promise((resolve) => {
            let settled = false;
            logger.info('Iniciando encerramento coordenado', { signal, timeoutMs });
            setDraining(true);
            if (typeof stopReconnect === 'function') stopReconnect();

            const finalize = async (forced) => {
                if (settled) return;
                settled = true;
                clearTimeout(forceTimer);
                try {
                    await closeDatabase();
                } catch (error) {
                    logger.error('Erro ao fechar conexão com o MongoDB no encerramento', {
                        code: error?.code,
                        name: error?.name,
                    });
                }
                logger.info(forced ? 'Encerramento forçado após esgotar prazo de drain' : 'Encerramento concluído', { signal });
                exit(forced ? 1 : 0);
                resolve();
            };

            const forceTimer = setTimeout(() => {
                logger.warn('Prazo de encerramento esgotado; fechando conexões restantes', { signal, timeoutMs });
                if (typeof server.closeAllConnections === 'function') {
                    server.closeAllConnections();
                }
                finalize(true);
            }, timeoutMs);
            if (typeof forceTimer.unref === 'function') forceTimer.unref();

            server.close(() => {
                finalize(false);
            });
            if (typeof server.closeIdleConnections === 'function') {
                server.closeIdleConnections();
            }
        });

        return inFlight;
    };
};

module.exports = {
    connectWithRetry,
    createGracefulShutdown,
};
