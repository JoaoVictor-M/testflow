const AuditLog = require('../models/AuditLog');
const { logger } = require('../utils/logger');

// A falha não bloqueia a mudança já feita: o log diagnóstico guarda o que reconciliar.
// `author` é a sessão autenticada: a conta pode mudar ou sumir antes de o registro ser gravado.
const logAudit = async (action, entity, entityId, author, details = {}) => {
    try {
        const audit = new AuditLog({
            action,
            entity,
            entityId,
            user: author.userId,
            actor: { name: author.name, username: author.username },
            details
        });
        await audit.save();
    } catch (error) {
        const targetId = entityId ? String(entityId) : undefined;
        logger.error('Falha ao registrar log de auditoria', { err: error, action, entity, targetId });
    }
};

// Usuário:senha, parâmetros e fragmento da URL podem levar credencial: não entram no registro.
const redactUrl = (url) => url.replace(/\/\/[^/?#]*@/, '//***@').replace(/([?#]).*$/s, '$1***');

const auditableAllowlist = (list) => Object.fromEntries(Object.entries(list ?? {}).map(([name, url]) =>
    [name, typeof url === 'string' ? redactUrl(url) : '[valor não textual]']));

const logAllowlistChange = (author, previous, next) => logAudit('UPDATE', 'Allowlist', undefined, author, {
    old: auditableAllowlist(previous), new: auditableAllowlist(next)
});

const logEvidenceChange = (action, author, demanda, evidence, note) => {
    const metadata = {
        name: evidence.originalName, mimetype: evidence.mimetype, size: evidence.size, demanda: demanda._id
    };
    return logAudit(action, 'Evidence', evidence._id, author, {
        [action === 'DELETE' ? 'old' : 'new']: metadata,
        summary: [`Demanda ${demanda.demandaId}: ${demanda.nome}`, note].filter(Boolean).join('. ')
    });
};

module.exports = {
    logAudit,
    logAllowlistChange,
    logEvidenceChange
};
