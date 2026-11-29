const { randomUUID } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const AccountLock = require('../models/AccountLock');

const LOCK_ID = 'user-accounts';
// shortcut: prazo fixo, sem renovação; renovar se uma alteração de conta passar de alguns segundos.
const LEASE_MS = 10_000;
const MAX_WAIT_MS = 3_000;
const RETRY_MS = 25;

const tryAcquire = async (owner) => {
    try {
        // Só toma a trava vencida; se estiver em uso, o upsert colide no _id.
        await AccountLock.updateOne(
            { _id: LOCK_ID, expiresAt: { $lte: new Date() } },
            { $set: { owner, expiresAt: new Date(Date.now() + LEASE_MS) } },
            { upsert: true }
        );
        return true;
    } catch (error) {
        if (error.code === 11000) return false;
        throw error;
    }
};

// Executa a tarefa em exclusão mútua entre todos os processos que usam o mesmo banco.
// Devolve false, sem executar, se a trava não for liberada dentro da espera.
const withAccountLock = async (task) => {
    const owner = randomUUID();
    const deadline = Date.now() + MAX_WAIT_MS;
    while (!await tryAcquire(owner)) {
        if (Date.now() > deadline) return false;
        await sleep(RETRY_MS);
    }
    try {
        await task();
        return true;
    } finally {
        await AccountLock.deleteOne({ _id: LOCK_ID, owner });
    }
};

module.exports = { withAccountLock };
