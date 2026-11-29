const assert = require('node:assert/strict');
const http = require('node:http');
const { afterEach, describe, mock, test } = require('node:test');
const { randomBytes } = require('node:crypto');

process.env.JWT_SECRET = randomBytes(32).toString('hex');

const request = require('supertest');
const {
    BACKEND_STOP_GRACE_PERIOD_MS,
    MAX_SHUTDOWN_TIMEOUT_MS,
    SHUTDOWN_GRACE_MARGIN_MS,
    getRuntimeConfig,
    getQueryLimits,
} = require('../config/runtime');
const { isDraining, setDraining, isReady } = require('../services/healthService');
const { connectWithRetry, createGracefulShutdown } = require('../services/lifecycle');
const { app } = require('../server');

const validEnv = () => ({
    MONGO_URI: 'mongodb://app:secret@mongodb-service:27017/testflow-db',
    MONGO_ALLOWED_HOSTS: 'mongodb-service',
    MONGO_AUTH_POLICY: 'required',
    FRONTEND_URL: 'https://localhost/testflow',
});

afterEach(() => {
    setDraining(false);
    mock.restoreAll();
});

describe('limites operacionais em config/runtime', () => {
    test('aplica padrões seguros e limitados mesmo em máquinas com muitos núcleos', () => {
        const config = getRuntimeConfig(validEnv(), { cpuCount: 16 });
        assert.equal(config.webConcurrency, 2);
        assert.equal(config.mongoMaxPoolSize, 10);
        assert.equal(config.mongoServerSelectionTimeoutMs, 5000);
        assert.equal(config.mongoSocketTimeoutMs, 30000);
        assert.equal(config.mongoQueryMaxTimeMs, 10000);
        assert.equal(config.shutdownTimeoutMs, 10000);
        assert.equal(config.auditMaxLimit, 100);
        assert.ok(
            config.shutdownTimeoutMs + SHUTDOWN_GRACE_MARGIN_MS < BACKEND_STOP_GRACE_PERIOD_MS,
            'drain padrão + margem do mestre deve caber no stop_grace_period do Compose'
        );
    });

    test('respeita 1 núcleo quando a máquina tem apenas 1 CPU', () => {
        const config = getRuntimeConfig(validEnv(), { cpuCount: 1 });
        assert.equal(config.webConcurrency, 1);
    });

    test('aceita valores válidos explícitos no ambiente', () => {
        const config = getRuntimeConfig({
            ...validEnv(),
            WEB_CONCURRENCY: '4',
            MONGO_MAX_POOL_SIZE: '25',
            MONGO_SERVER_SELECTION_TIMEOUT_MS: '3000',
            MONGO_SOCKET_TIMEOUT_MS: '15000',
            MONGO_QUERY_MAX_TIME_MS: '5000',
            SHUTDOWN_TIMEOUT_MS: String(MAX_SHUTDOWN_TIMEOUT_MS),
            AUDIT_MAX_LIMIT: '50',
        }, { cpuCount: 16 });

        assert.equal(config.webConcurrency, 4);
        assert.equal(config.mongoMaxPoolSize, 25);
        assert.equal(config.mongoServerSelectionTimeoutMs, 3000);
        assert.equal(config.mongoSocketTimeoutMs, 15000);
        assert.equal(config.mongoQueryMaxTimeMs, 5000);
        assert.equal(config.shutdownTimeoutMs, MAX_SHUTDOWN_TIMEOUT_MS);
        assert.equal(config.auditMaxLimit, 50);
        assert.ok(
            config.shutdownTimeoutMs + SHUTDOWN_GRACE_MARGIN_MS < BACKEND_STOP_GRACE_PERIOD_MS,
            'drain máximo + margem do mestre deve caber no stop_grace_period do Compose'
        );
    });

    for (const [key, badValue] of [
        ['WEB_CONCURRENCY', '0'],
        ['WEB_CONCURRENCY', '17'],
        ['WEB_CONCURRENCY', 'dois'],
        ['MONGO_MAX_POOL_SIZE', '0'],
        ['MONGO_MAX_POOL_SIZE', '101'],
        ['MONGO_SERVER_SELECTION_TIMEOUT_MS', '100'],
        ['MONGO_SOCKET_TIMEOUT_MS', '500'],
        ['MONGO_QUERY_MAX_TIME_MS', '100'],
        ['SHUTDOWN_TIMEOUT_MS', '200'],
        ['SHUTDOWN_TIMEOUT_MS', String(MAX_SHUTDOWN_TIMEOUT_MS + 1)],
        ['SHUTDOWN_TIMEOUT_MS', '60000'],
        ['AUDIT_MAX_LIMIT', '0'],
        ['AUDIT_MAX_LIMIT', '501'],
    ]) {
        test(`rejeita ${key}=${badValue}`, () => {
            assert.throws(
                () => getRuntimeConfig({ ...validEnv(), [key]: badValue }),
                (err) => err.code === 'RUNTIME_CONFIG_INVALID'
            );
        });
    }

    test('getQueryLimits retorna limites sem exigir credenciais do MongoDB', () => {
        const limits = getQueryLimits({ AUDIT_MAX_LIMIT: '40', MONGO_QUERY_MAX_TIME_MS: '4000' });
        assert.deepEqual(limits, {
            auditMaxLimit: 40,
            mongoQueryMaxTimeMs: 4000,
        });
    });
});

describe('prontidão durante encerramento (draining)', () => {
    test('GET /ready retorna 503 em draining enquanto GET /health permanece 200', async () => {
        setDraining(true);
        assert.equal(isDraining(), true);
        assert.equal(await isReady(), false);

        const health = await request(app).get('/health');
        const ready = await request(app).get('/ready');

        assert.equal(health.status, 200);
        assert.equal(ready.status, 503);
        assert.deepEqual(ready.body, { status: 'unavailable' });
    });
});

describe('connectWithRetry', () => {
    test('retenta conexão inicial com backoff exponencial limitado até conectar', async () => {
        let attempts = 0;
        const delays = [];
        const logs = [];
        const runner = connectWithRetry({
            connect: async () => {
                attempts += 1;
                if (attempts < 4) {
                    const err = new Error('mongo indisponivel');
                    err.code = 'ECONNREFUSED';
                    throw err;
                }
            },
            initialDelayMs: 10,
            maxDelayMs: 25,
            logger: {
                info: (msg, fields) => logs.push({ level: 'info', msg, fields }),
                error: (msg, fields) => logs.push({ level: 'error', msg, fields }),
            },
            schedule: (fn, ms) => {
                delays.push(ms);
                return setTimeout(fn, 1);
            },
        });

        const connected = await runner.waitUntilConnected();
        assert.equal(connected, true);
        assert.equal(attempts, 4);
        assert.deepEqual(delays, [10, 20, 25]);
        assert.equal(logs.filter((l) => l.level === 'error').length, 3);
        assert.equal(logs.filter((l) => l.level === 'info').length, 1);
    });

    test('interrompe novas tentativas imediatamente quando stop() é chamado', async () => {
        let attempts = 0;
        let cancelled = false;
        let pendingHandle = null;
        const runner = connectWithRetry({
            connect: async () => {
                attempts += 1;
                throw new Error('sem banco');
            },
            initialDelayMs: 5000,
            maxDelayMs: 10000,
            logger: { info: () => {}, error: () => {} },
            schedule: (fn) => {
                pendingHandle = { fn };
                return pendingHandle;
            },
            cancel: (handle) => {
                if (handle === pendingHandle) cancelled = true;
            },
        });

        await new Promise((resolve) => setImmediate(resolve));
        runner.stop();
        const connected = await runner.waitUntilConnected();

        assert.equal(connected, false);
        assert.equal(attempts, 1);
        assert.equal(cancelled, true);
    });
});

describe('createGracefulShutdown', () => {
    test('aguarda requisição em andamento concluir antes de fechar banco e sair com código 0', async () => {
        let releaseResponse;
        const inFlightStarted = new Promise((resolve) => {
            releaseResponse = resolve;
        });
        let finishRequest;
        const server = http.createServer((req, res) => {
            releaseResponse();
            finishRequest = () => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true }));
            };
        });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const { port } = server.address();

        let dbClosed = false;
        let reconnectStopped = false;
        let exitCode = null;
        const shutdown = createGracefulShutdown({
            server,
            closeDatabase: async () => { dbClosed = true; },
            setDraining,
            stopReconnect: () => { reconnectStopped = true; },
            timeoutMs: 3000,
            logger: { info: () => {}, warn: () => {}, error: () => {} },
            exit: (code) => { exitCode = code; },
        });

        const pendingFetch = fetch(`http://127.0.0.1:${port}/upload`);
        await inFlightStarted;

        const shutdownPromise = shutdown('SIGTERM');
        // Segunda chamada concorrente deve ser idempotente.
        assert.equal(shutdown('SIGINT'), shutdownPromise);
        assert.equal(isDraining(), true);
        assert.equal(reconnectStopped, true);
        assert.equal(exitCode, null, 'não deve sair enquanto a requisição está ativa');

        finishRequest();
        const response = await pendingFetch;
        assert.equal(response.status, 200);

        await shutdownPromise;
        assert.equal(dbClosed, true);
        assert.equal(exitCode, 0);
    });

    test('força encerramento com código 1 quando requisição excede timeout de drain', async () => {
        let started;
        const inFlight = new Promise((resolve) => { started = resolve; });
        const server = http.createServer(() => { started(); });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const { port } = server.address();

        let dbClosed = false;
        let exitCode = null;
        const shutdown = createGracefulShutdown({
            server,
            closeDatabase: async () => { dbClosed = true; },
            setDraining,
            stopReconnect: () => {},
            timeoutMs: 80,
            logger: { info: () => {}, warn: () => {}, error: () => {} },
            exit: (code) => { exitCode = code; },
        });

        const controller = new AbortController();
        const stalled = fetch(`http://127.0.0.1:${port}/stalled`, { signal: controller.signal }).catch(() => null);
        await inFlight;

        await shutdown('SIGTERM');
        controller.abort();
        await stalled;

        assert.equal(dbClosed, true);
        assert.equal(exitCode, 1);
    });
});
