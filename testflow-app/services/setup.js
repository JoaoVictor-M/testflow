const crypto = require('crypto');
const mongoose = require('mongoose');
const SetupState = require('../models/SetupState');
const User = require('../models/User');
const { changeAdminRole } = require('./adminRole');
const { saveWithUsername } = require('./username');

const STATE_ID = 'setup';
// Identificador fixo: o índice do _id impede uma segunda "primeira conta", mesmo em paralelo.
const FIRST_ADMIN_ID = new mongoose.Types.ObjectId('000000000000000000000001');
const CODE_TTL_MINUTES = 15;
// Sem 0, O, 1 e I, que se confundem ao copiar.
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const generateCode = () => Array.from({ length: 4 }, () => Array.from(
    { length: 5 }, () => CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]
).join('')).join('-');

// 100 bits aleatórios: um hash rápido basta, não há o que adivinhar por dicionário.
const hashCode = (code) => crypto.createHash('sha256')
    .update(code.toUpperCase().replace(/[^A-Z0-9]/g, ''))
    .digest('hex');

// Comparação em tempo constante, feita aqui e não na consulta ao banco.
const matchesCode = (code, codeHash = '') => {
    const expected = Buffer.from(codeHash, 'hex');
    const actual = Buffer.from(hashCode(code), 'hex');
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
};

const markCompleted = () => SetupState.updateOne(
    { _id: STATE_ID },
    { $min: { completedAt: new Date() }, $unset: { codeHash: '', codeExpiresAt: '' } },
    { upsert: true }
);

// Contas já existentes (instalação anterior ou queda logo após criar a primeira) encerram a
// configuração, e isso fica gravado.
const isSetupCompleted = async () => {
    if (await SetupState.exists({ _id: STATE_ID, completedAt: { $ne: null } })) return true;
    if (!await User.exists({})) return false;
    await markCompleted();
    return true;
};

// Substitui o código anterior; null se a instalação já está configurada.
const issueSetupCode = async () => {
    if (await isSetupCompleted()) return null;
    const code = generateCode();
    await SetupState.updateOne(
        // $exists, e não null: o upsert copiaria o null e o $min de markCompleted o manteria.
        { _id: STATE_ID, completedAt: { $exists: false } },
        { $set: { codeHash: hashCode(code), codeExpiresAt: new Date(Date.now() + CODE_TTL_MINUTES * 60 * 1000) } },
        { upsert: true }
    );
    return code;
};

// O código só é gasto quando a conta é gravada: uma falha antes disso permite tentar de novo.
const createFirstAdmin = async ({ name, email, password, code }) => {
    if (await isSetupCompleted()) return { outcome: 'completed' };
    const state = await SetupState.findById(STATE_ID).lean();
    if (!(state?.codeExpiresAt > new Date()) || !matchesCode(code, state.codeHash)) {
        return { outcome: 'invalidCode' };
    }

    const admin = new User({ _id: FIRST_ADMIN_ID, name, email, password, role: 'admin' });
    try {
        await changeAdminRole(false, true, () => saveWithUsername(admin, () => admin.save()));
    } catch (error) {
        if (error.code === 11000 && error.keyPattern?._id) return { outcome: 'completed' };
        throw error;
    }
    await markCompleted();
    return { outcome: 'created', admin };
};

module.exports = { CODE_TTL_MINUTES, createFirstAdmin, isSetupCompleted, issueSetupCode };
