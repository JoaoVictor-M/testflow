const User = require('../models/User');
const { withAccountLock } = require('../services/accountLock');
const { logger } = require('../utils/logger');

// Altera ou exclui contas uma de cada vez. Com a trava em mãos, confirma que o ator continua
// admin: outra requisição pode ter mudado o perfil dele depois da autenticação.
const serializeAccountChange = (handler) => async (req, res) => {
    try {
        const executed = await withAccountLock(async () => {
            if (!await User.exists({ _id: req.user.userId, role: 'admin' })) {
                return res.status(401).json({
                    code: 'AUTH_SESSION_REVOKED',
                    message: 'Sessão encerrada ou revogada. Faça login novamente.'
                });
            }
            return handler(req, res);
        });
        if (!executed) {
            res.status(503).json({ message: 'Outra alteração de conta está em andamento. Tente novamente.' });
        }
    } catch (err) {
        logger.error('Erro ao coordenar alteração de conta', { err });
        if (!res.headersSent) res.status(503).json({ message: 'Não foi possível concluir a alteração. Tente novamente.' });
    }
};

module.exports = serializeAccountChange;
