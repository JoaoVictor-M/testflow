const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { getJwtSecret } = require('../config/jwt');
const User = require('../models/User');
const { logger } = require('../utils/logger');

const extractBearerToken = (authHeader) => {
    if (typeof authHeader !== 'string') return null;
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!match) return null;
    const token = match[1].trim();
    return token || null;
};

const validateSession = async (decoded, req, res, next) => {
    if (
        !decoded ||
        typeof decoded.userId !== 'string' ||
        !mongoose.Types.ObjectId.isValid(decoded.userId) ||
        typeof decoded.sessionVersion !== 'number' ||
        !Number.isInteger(decoded.sessionVersion) ||
        decoded.sessionVersion < 0
    ) {
        return res.status(401).json({
            code: 'AUTH_SESSION_REVOKED',
            message: 'Token inválido ou expirado.'
        });
    }

    try {
        const user = await User.findById(decoded.userId)
            .select('_id username name role sessionVersion')
            .lean();

        const currentVersion = user ? (user.sessionVersion ?? 0) : null;
        if (!user || currentVersion !== decoded.sessionVersion) {
            return res.status(401).json({
                code: 'AUTH_SESSION_REVOKED',
                message: 'Sessão encerrada ou revogada. Faça login novamente.'
            });
        }

        req.user = {
            userId: user._id.toString(),
            username: user.username,
            name: user.name,
            role: user.role,
            sessionVersion: currentVersion
        };
        return next();
    } catch (err) {
        logger.error('Erro ao validar sessão do usuário', { err });
        return res.status(503).json({
            code: 'AUTH_SERVICE_UNAVAILABLE',
            message: 'Serviço de autenticação temporariamente indisponível.'
        });
    }
};

const authMiddleware = (req, res, next) => {
    const token = extractBearerToken(req.headers['authorization']);

    if (!token) {
        return res.status(401).json({
            code: 'AUTH_TOKEN_MISSING',
            message: 'Acesso negado. Token não fornecido.'
        });
    }

    const secret = getJwtSecret();
    let decoded;
    try {
        decoded = jwt.verify(token, secret, { algorithms: ['HS256'] });
    } catch (err) {
        const code = err?.name === 'TokenExpiredError'
            ? 'AUTH_SESSION_EXPIRED'
            : 'AUTH_TOKEN_INVALID';
        return res.status(401).json({
            code,
            message: 'Token inválido ou expirado.'
        });
    }

    return validateSession(decoded, req, res, next);
};

module.exports = authMiddleware;
