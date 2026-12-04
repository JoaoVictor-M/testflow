const AuditLog = require('../models/AuditLog');
const User = require('../models/User');
const { logger } = require('../utils/logger');

// A falha não bloqueia a mudança já feita: o log diagnóstico guarda o que reconciliar.
const logAudit = async (action, entity, entityId, userId, details = {}) => {
    try {
        const actor = await User.findById(userId, 'name username -_id').lean();
        const audit = new AuditLog({
            action,
            entity,
            entityId,
            user: userId,
            actor,
            details
        });
        await audit.save();
    } catch (error) {
        const targetId = entityId ? String(entityId) : undefined;
        logger.error('Falha ao registrar log de auditoria', { err: error, action, entity, targetId });
    }
};

// Credencial embutida na URL (usuário:senha@) não entra no registro.
const auditableAllowlist = (list) => Object.fromEntries(Object.entries(list ?? {}).map(([name, url]) =>
    [name, typeof url === 'string' ? url.replace(/\/\/[^/?#]*@/, '//***@') : '[valor não textual]']));

const logAllowlistChange = (userId, previous, next) => logAudit('UPDATE', 'Allowlist', undefined, userId, {
    old: auditableAllowlist(previous), new: auditableAllowlist(next)
});

const logEvidenceChange = (action, userId, demanda, evidence, note) => {
    const metadata = {
        name: evidence.originalName, mimetype: evidence.mimetype, size: evidence.size, demanda: demanda._id
    };
    return logAudit(action, 'Evidence', evidence._id, userId, {
        [action === 'DELETE' ? 'old' : 'new']: metadata,
        summary: [`Demanda ${demanda.demandaId}: ${demanda.nome}`, note].filter(Boolean).join('. ')
    });
};

module.exports = {
    logAudit,
    logAllowlistChange,
    logEvidenceChange
};
