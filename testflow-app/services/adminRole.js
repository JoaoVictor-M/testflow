const mongoose = require('mongoose');
const AdminCounter = require('../models/AdminCounter');
const User = require('../models/User');

const COUNTER_ID = 'admins';

const ADMIN_CHANGE_REFUSALS = {
    lastAdmin: 'É preciso haver ao menos um Administrador. Promova outra conta antes.',
    conflict: 'A conta foi alterada por outra requisição. Recarregue e tente novamente.'
};

// O contador nunca passa do número real de administradores: reserva antes de tirar um e soma
// depois de criar um. Falha no meio do caminho só o deixa menor, e promover outra conta o repõe.
const ensureCounter = async () => {
    if (await AdminCounter.exists({ _id: COUNTER_ID })) return;
    const count = await User.countDocuments({ role: 'admin' });
    await AdminCounter.updateOne({ _id: COUNTER_ID }, { $setOnInsert: { count } }, { upsert: true });
};

const addAdmin = () => AdminCounter.updateOne({ _id: COUNTER_ID }, { $inc: { count: 1 } });

// Conferência e reserva numa só operação: vale entre processos e não depende de prazo.
const reserveRemoval = async () => {
    const result = await AdminCounter.updateOne({ _id: COUNTER_ID, count: { $gt: 1 } }, { $inc: { count: -1 } });
    return result.modifiedCount === 1;
};

// Erros em que o banco certamente não aplicou a escrita.
const wasRejected = (error) => error.code === 11000 || error instanceof mongoose.Error.ValidationError;

// Filtro da escrita: só atinge a conta se ela continuar (ou não) admin como foi lida.
const sameAdminStatus = (wasAdmin) => ({ role: wasAdmin ? 'admin' : { $ne: 'admin' } });

// Grava um documento carregado; false se o filtro da escrita não o encontrou mais.
const saveIfUnchanged = async (document) => {
    try {
        await document.save();
        return true;
    } catch (error) {
        if (error instanceof mongoose.Error.DocumentNotFoundError) return false;
        throw error;
    }
};

const removeAdmin = async (write) => {
    if (!await reserveRemoval()) return 'lastAdmin';
    try {
        if (await write()) return 'done';
    } catch (error) {
        if (wasRejected(error)) await addAdmin();
        throw error;
    }
    await addAdmin();
    return 'conflict';
};

// Toda criação, mudança de perfil ou exclusão que cria ou tira um admin passa por aqui.
// write devolve falso quando a conta já não está como foi lida.
// Retorna 'done', 'conflict' ou 'lastAdmin'.
const changeAdminRole = async (wasAdmin, isAdmin, write) => {
    if (wasAdmin === isAdmin) return await write() ? 'done' : 'conflict';
    await ensureCounter();
    if (!isAdmin) return removeAdmin(write);
    if (!await write()) return 'conflict';
    await addAdmin();
    return 'done';
};

module.exports = { ADMIN_CHANGE_REFUSALS, changeAdminRole, sameAdminStatus, saveIfUnchanged };
