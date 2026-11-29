const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { describe, test } = require('node:test');
const { createClusterManager } = require('../services/clusterManager');

const createFakeCluster = () => {
    const emitter = new EventEmitter();
    let nextPid = 1000;
    const workers = {};
    const forkHistory = [];

    emitter.workers = workers;
    emitter.fork = () => {
        const id = String(Object.keys(forkHistory).length + 1);
        const pid = nextPid++;
        const signals = [];
        const worker = {
            id,
            process: {
                pid,
                kill: (signal) => {
                    signals.push(signal);
                },
            },
            signals,
        };
        workers[id] = worker;
        forkHistory.push(worker);
        return worker;
    };
    emitter.exitWorker = (worker, code = 0, signal = null) => {
        delete workers[worker.id];
        emitter.emit('exit', worker, code, signal);
    };

    return { cluster: emitter, forkHistory };
};

const createFakeProcess = () => {
    const emitter = new EventEmitter();
    emitter.pid = 999;
    emitter.exitCodes = [];
    emitter.exit = (code) => {
        emitter.exitCodes.push(code);
    };
    return emitter;
};

describe('clusterManager', () => {
    test('sobe exatamente o número configurado de workers e faz shutdown coordenado sem respawn', () => {
        const { cluster, forkHistory } = createFakeCluster();
        const processRef = createFakeProcess();
        const manager = createClusterManager({
            cluster,
            workerCount: 2,
            shutdownTimeoutMs: 5000,
            logger: { info: () => {}, warn: () => {}, error: () => {} },
            processRef,
        });

        manager.start();
        assert.equal(forkHistory.length, 2);

        processRef.emit('SIGTERM');
        assert.deepEqual(forkHistory[0].signals, ['SIGTERM']);
        assert.deepEqual(forkHistory[1].signals, ['SIGTERM']);

        cluster.exitWorker(forkHistory[0], 0, 'SIGTERM');
        assert.equal(forkHistory.length, 2, 'não deve fazer fork durante shutdown');
        assert.deepEqual(processRef.exitCodes, []);

        cluster.exitWorker(forkHistory[1], 0, 'SIGTERM');
        assert.equal(forkHistory.length, 2, 'nenhum respawn após encerramento dos workers');
        assert.deepEqual(processRef.exitCodes, [0]);
    });

    test('cancela respawn pendente quando shutdown chega durante o backoff', () => {
        const { cluster, forkHistory } = createFakeCluster();
        const processRef = createFakeProcess();
        const scheduled = [];
        const cancelled = [];

        const manager = createClusterManager({
            cluster,
            workerCount: 1,
            shutdownTimeoutMs: 5000,
            restartBaseDelayMs: 500,
            logger: { info: () => {}, warn: () => {}, error: () => {} },
            processRef,
            schedule: (fn, ms) => {
                const handle = { fn, ms };
                scheduled.push(handle);
                return handle;
            },
            cancel: (handle) => cancelled.push(handle),
        });

        manager.start();
        cluster.exitWorker(forkHistory[0], 1, null);
        assert.equal(scheduled.length, 1);
        assert.equal(scheduled[0].ms, 500);

        processRef.emit('SIGTERM');
        assert.equal(cancelled.length, 1);
        assert.equal(forkHistory.length, 1);
        assert.deepEqual(processRef.exitCodes, [0]);
    });

    test('aplica backoff e interrompe loop de falhas repetidas encerrando mestre com código 1', () => {
        const { cluster, forkHistory } = createFakeCluster();
        const processRef = createFakeProcess();
        const delays = [];
        let clock = 1000;

        const manager = createClusterManager({
            cluster,
            workerCount: 1,
            shutdownTimeoutMs: 5000,
            restartBaseDelayMs: 100,
            restartMaxDelayMs: 250,
            maxCrashRestarts: 3,
            crashWindowMs: 30000,
            now: () => clock,
            logger: { info: () => {}, warn: () => {}, error: () => {} },
            processRef,
            schedule: (fn, ms) => {
                delays.push(ms);
                fn();
                return { fn, ms };
            },
            cancel: () => {},
        });

        manager.start();
        // 3 crashes dentro da janela ainda tentam respawn com backoff crescente e limitado.
        for (let i = 0; i < 3; i += 1) {
            clock += 100;
            cluster.exitWorker(forkHistory.at(-1), 1, null);
        }
        assert.deepEqual(delays, [100, 200, 250]);
        assert.equal(forkHistory.length, 4);
        assert.deepEqual(processRef.exitCodes, []);

        // 4º crash na mesma janela dispara o circuit breaker e encerra o mestre com código 1.
        clock += 100;
        cluster.exitWorker(forkHistory.at(-1), 1, null);
        assert.equal(forkHistory.length, 4, 'não deve fazer novo fork após atingir o limite de falhas');
        assert.deepEqual(processRef.exitCodes, [1]);
    });

    test('envia SIGKILL e sai com código 1 se worker não encerrar dentro do prazo', () => {
        const { cluster, forkHistory } = createFakeCluster();
        const processRef = createFakeProcess();
        let forceCallback = null;

        const manager = createClusterManager({
            cluster,
            workerCount: 1,
            shutdownTimeoutMs: 1000,
            logger: { info: () => {}, warn: () => {}, error: () => {} },
            processRef,
            schedule: (fn) => {
                forceCallback = fn;
                return { fn };
            },
            cancel: () => {},
        });

        manager.start();
        processRef.emit('SIGTERM');
        assert.deepEqual(forkHistory[0].signals, ['SIGTERM']);
        assert.ok(forceCallback);

        forceCallback();
        assert.deepEqual(forkHistory[0].signals, ['SIGTERM', 'SIGKILL']);
        assert.deepEqual(processRef.exitCodes, [1]);
    });
});
