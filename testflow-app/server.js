const { logger } = require('./utils/logger');
const { getJwtSecret } = require('./config/jwt');
const { getHttpOriginConfig, getQueryLimits, getRuntimeConfig, isCorsOriginAllowed } = require('./config/runtime');

let httpOriginConfig;
let queryLimits;
try {
    getJwtSecret();
    httpOriginConfig = require.main === module ? getRuntimeConfig() : getHttpOriginConfig();
    queryLimits = getQueryLimits();
} catch (error) {
    if (require.main === module) {
        logger.error(error.message, { code: error.code });
        process.exit(1);
    }
    throw error;
}

const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const Scenario = require('./models/Scenario');
const Project = require('./models/Project');
const Tag = require('./models/Tag');
const Version = require('./models/Version');
const Server = require('./models/Server');
const Responsavel = require('./models/Responsavel');
const Demanda = require('./models/Demanda');
const User = require('./models/User');
const jwt = require('jsonwebtoken');
const authMiddleware = require('./middleware/authMiddleware');
const roleMiddleware = require('./middleware/roleMiddleware');
const { acceptBody, acceptQuery, contractError, requireIds } = require('./middleware/inputContract');
const SystemConfig = require('./models/SystemConfig');
const emailService = require('./services/emailService');
const { sendInviteEmail, sendLoginChangedEmail, sendResetPasswordEmail } = emailService;
const crypto = require('crypto');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const { logAudit, logAllowlistChange, logEvidenceChange } = require('./services/auditService');
const AuditLog = require('./models/AuditLog');
const {
    buildLegacyStorageDirPinUpdate,
    resolveEvidenceDirForRead,
    resolveEvidenceFile,
    resolveEvidenceSubdir
} = require('./utils/evidencePath');
const {
    MAX_EVIDENCE_FILE_SIZE,
    buildStoredFilename,
    inspectUploadedFile,
    isAllowedCanonicalMime,
    validateUploadMetadata
} = require('./utils/evidenceUpload');
const requestLogger = require('./middleware/requestLogger');
const { diagnosticError, respondUploadFailure } = require('./utils/diagnostics');
const uploadDiagnostics = require('./middleware/uploadDiagnostics');
const {
    ADMIN_CHANGE_REFUSALS, changeAdminRole, sameAdminStatus, saveIfUnchanged
} = require('./services/adminRole');
const { saveWithUsername, usernameFor } = require('./services/username');
const { createFirstAdmin, isSetupCompleted } = require('./services/setup');
const { redeemRecoveryCode } = require('./services/localRecovery');
const { isAcceptablePassword } = require('./utils/passwordUtils');
const { isDraining, isReady, setDraining } = require('./services/healthService');
const { connectWithRetry, createGracefulShutdown } = require('./services/lifecycle');

const cleanAuditData = (doc) => {
    if (!doc) return doc;
    const clone = { ...doc };
    delete clone.password;
    delete clone.__v;
    delete clone.resetPasswordToken;
    delete clone.resetPasswordExpires;
    delete clone.recoveryCodeHash;
    delete clone.recoveryCodeExpires;
    delete clone.sessionVersion;
    delete clone.evidences; // Optional, can save DB space
    return clone;
};

const PROJECT_FIELDS = {
    title: 'text', status: 'text', tags: 'names', responsaveis: 'names', versions: 'names', servers: 'names'
};
const DEMANDA_FIELDS = {
    demandaId: 'text', nome: 'text', tempoEstimado: 'hours', linkDemanda: 'text', status: 'text',
    responsaveis: 'names', project: 'id'
};
const SCENARIO_FIELDS = {
    title: 'text', description: 'text', steps: 'steps', expectedResult: 'text', demanda: 'id'
};
// O username do cliente é aceito e ignorado: quem o define é o servidor, a partir do nome.
const ACCOUNT_FIELDS = { name: 'text', email: 'text', role: 'text', username: 'text' };
const AUDIT_FILTERS = {
    action: 'text', menu: 'text', user: 'text', sortBy: 'text', order: 'text', page: 'text', limit: 'text',
    startDate: 'date', endDate: 'date', startTime: 'time', endTime: 'time'
};
// Registros antigos da auditoria não saem com senha nem dados de recuperação.
const AUDIT_HIDDEN_FIELDS = ['password', 'pass', 'resetPasswordToken', 'resetPasswordExpires']
    .flatMap((field) => [`-details.old.${field}`, `-details.new.${field}`])
    .join(' ');

// Na edição, o vínculo com o registro pai só pode ser reenviado como está.
const keepsParent = (sent, current) => sent === undefined || sent.toLowerCase() === String(current);
const PARENT_CHANGE_MESSAGE = 'O vínculo do registro não pode ser alterado.';

// O relatório da importação só devolve o que identifica a linha, nunca o resto do que foi enviado.
const rowIdentity = (row, index) => {
    const { name, email, role } = row ?? {};
    const sent = Object.entries({ name, email, role }).filter(([, value]) => typeof value === 'string');
    return { line: index + 1, ...Object.fromEntries(sent) };
};

const EMAIL_TAKEN_MESSAGE = 'Este endereço de email já está cadastrado.';

const {
    getPlatformCatalog,
    savePlatformCatalog,
    validateAuthorizedLink,
} = require('./services/platformCatalogService');

const app = express();
const helmet = require('helmet');

app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'none'"],
            scriptSrc: ["'self'"],
            styleSrc: ["'self'"],
            imgSrc: ["'self'", "data:", "blob:"],
            connectSrc: ["'self'"],
            fontSrc: ["'self'", "data:"],
            objectSrc: ["'none'"],
            mediaSrc: ["'self'"],
            frameSrc: ["'none'"],
            baseUri: ["'none'"],
            formAction: ["'none'"],
            frameAncestors: ["'none'"],
            workerSrc: ["'none'"],
            manifestSrc: ["'none'"],
            prefetchSrc: ["'none'"]
        }
    },
    crossOriginResourcePolicy: { policy: "cross-origin" },
    crossOriginEmbedderPolicy: false,
}));
app.disable('x-powered-by');

app.use((req, res, next) => {
    res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
    next();
});

app.use(requestLogger);

// Sondas dos containers: sem autenticação e sem dado algum além do estado.
app.get('/health', (req, res) => res.json({ status: 'ok' }));
app.get('/ready', async (req, res) => {
    if (await isReady()) return res.json({ status: 'ok' });
    logger.warn(isDraining() ? 'servidor em encerramento' : 'banco de dados indisponível');
    res.status(503).json({ status: 'unavailable' });
});

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

app.use(cors({
    origin: (origin, callback) => {
        if (isCorsOriginAllowed(origin, httpOriginConfig.allowedOrigins)) {
            callback(null, true);
        } else {
            callback(null, false);
        }
    },
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE',
    credentials: true,
    optionsSuccessStatus: 204
}));



const findOrCreateTags = async (tagNames) => {
    if (!tagNames || tagNames.length === 0) return [];
    const uniqueTagNames = [...new Set(tagNames.map(name => name.trim().toLowerCase()))];
    const tagPromises = uniqueTagNames.map(async (name) => {
        const existingTag = await Tag.findOne({ name: name });
        if (existingTag) return existingTag._id;
        const newTag = new Tag({ name: name });
        const savedTag = await newTag.save();
        return savedTag._id;
    });
    return Promise.all(tagPromises);
};

const findOrCreateResponsaveis = async (responsavelNames) => {
    if (!responsavelNames || responsavelNames.length === 0) return [];
    const uniqueNames = [...new Set(responsavelNames.map(name => name.trim().toLowerCase()))];
    const responsavelPromises = uniqueNames.map(async (name) => {
        const existing = await Responsavel.findOne({ name: name });
        if (existing) return existing._id;
        const novo = new Responsavel({ name: name });
        const saved = await novo.save();
        return saved._id;
    });
    return Promise.all(responsavelPromises);
};

const findOrCreateVersions = async (versionNames) => {
    if (!versionNames || versionNames.length === 0) return [];
    const uniqueNames = [...new Set(versionNames.map(name => name.trim().toLowerCase()))];
    const promises = uniqueNames.map(async (name) => {
        const existing = await Version.findOne({ name: name });
        if (existing) return existing._id;
        const novo = new Version({ name: name });
        const saved = await novo.save();
        return saved._id;
    });
    return Promise.all(promises);
};

const findOrCreateServers = async (serverNames) => {
    if (!serverNames || serverNames.length === 0) return [];
    const uniqueNames = [...new Set(serverNames.map(name => name.trim().toLowerCase()))];
    const promises = uniqueNames.map(async (name) => {
        const existing = await Server.findOne({ name: name });
        if (existing) return existing._id;
        const novo = new Server({ name: name });
        const saved = await novo.save();
        return saved._id;
    });
    return Promise.all(promises);
};





// Só os nomes enviados viram referências: o que não veio é preservado.
const resolveProjectNames = async ({ tags, responsaveis, versions, servers, ...fields }) => ({
    ...fields,
    ...(tags && { tags: await findOrCreateTags(tags) }),
    ...(responsaveis && { responsaveis: await findOrCreateResponsaveis(responsaveis) }),
    ...(versions && { versions: await findOrCreateVersions(versions) }),
    ...(servers && { servers: await findOrCreateServers(servers) })
});

app.post('/api/auth/login', acceptBody({ username: 'text', password: 'text' }, ['username', 'password']), async (req, res) => {
    try {
        const { username, password } = req.body;
        const user = await User.findOne({ username });
        if (!user) {
            return res.status(401).json({ message: 'Credenciais inválidas' });
        }
        const isMatch = await user.comparePassword(password);
        if (!isMatch) {
            return res.status(401).json({ message: 'Credenciais inválidas' });
        }

        const payload = {
            userId: user._id,
            username: user.username,
            name: user.name, // Add name to token
            role: user.role,
            sessionVersion: user.sessionVersion ?? 0
        };
        const token = jwt.sign(payload, getJwtSecret(), { expiresIn: '8h', algorithm: 'HS256' });

        res.json({ token, user: { username: user.username, name: user.name, role: user.role } });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

app.post('/api/auth/logout', authMiddleware, async (req, res) => {
    try {
        await User.updateOne(
            { _id: req.user.userId },
            { $inc: { sessionVersion: 1 } }
        );
        res.status(200).json({ message: 'Sessão encerrada com sucesso.' });
    } catch {
        res.status(500).json({ message: 'Erro ao encerrar sessão.' });
    }
});

const bcrypt = require('bcryptjs');
const {
    forgotPasswordLimiter,
    validateResetTokenLimiter,
    resetPasswordLimiter,
    setupLimiter,
    localRecoveryLimiter
} = require('./middleware/recoveryRateLimit');

app.get('/api/setup/status', async (req, res) => {
    try {
        res.json({ required: !await isSetupCompleted() });
    } catch (error) {
        logger.error('Falha ao consultar a primeira configuração', { err: error });
        res.status(500).json({ message: 'Erro ao consultar a configuração.' });
    }
});

const SETUP_FIELDS = { name: 'text', email: 'text', password: 'text', code: 'text' };
const SETUP_REFUSALS = {
    completed: [409, 'A instalação já foi configurada.'],
    invalidCode: [403, 'Código de ativação inválido ou vencido. Gere um novo no servidor.']
};

// Pública por natureza: quem autoriza é o código emitido no servidor. Não abre sessão.
app.post('/api/setup', setupLimiter, acceptBody(SETUP_FIELDS, Object.keys(SETUP_FIELDS)), async (req, res) => {
    try {
        if (!isAcceptablePassword(req.body.password)) {
            return res.status(400).json({ message: 'A senha não atende aos requisitos de segurança.' });
        }
        const { outcome, admin } = await createFirstAdmin(req.body);
        if (outcome !== 'created') {
            const [status, message] = SETUP_REFUSALS[outcome];
            return res.status(status).json({ message });
        }
        const actor = { userId: admin._id.toString(), name: admin.name, username: admin.username };
        await logAudit('CREATE', 'User', admin._id, actor, { new: cleanAuditData(admin.toObject()) });
        res.status(201).json({ message: 'Configuração concluída.', username: admin.username });
    } catch (error) {
        if (error instanceof mongoose.Error.ValidationError) {
            return res.status(400).json({ message: Object.values(error.errors)[0].message });
        }
        logger.error('Falha na primeira configuração', { err: error });
        res.status(500).json({ message: 'Não foi possível concluir a configuração. Tente novamente.' });
    }
});

const INVITE_MESSAGES = {
    accepted: 'Conta criada. O servidor SMTP aceitou o convite; a entrega na caixa de entrada não é garantida.',
    pending: 'Conta criada. O convite está pendente de envio e será tentado novamente.',
    failed: 'Conta criada, mas o convite não pôde ser preparado. Solicite a redefinição de senha.'
};

const GENERIC_RECOVERY_MESSAGE = 'Se os dados estiverem corretos, um email de recuperação será enviado.';

app.post('/api/auth/forgot-password', forgotPasswordLimiter, acceptBody({ username: 'text', email: 'text' }), async (req, res) => {
    try {
        const rawUsername = req.body?.username;
        const rawEmail = req.body?.email;
        if (typeof rawUsername !== 'string' || typeof rawEmail !== 'string') {
            return res.status(400).json({ message: 'Usuário e email são obrigatórios.' });
        }

        const username = rawUsername.trim();
        const email = rawEmail.trim().toLowerCase();
        if (!username || !email) {
            return res.status(400).json({ message: 'Usuário e email são obrigatórios.' });
        }

        const user = await User.findOne({ username, email });

        if (user) {
            const token = crypto.randomBytes(32).toString('hex');
            user.resetPasswordToken = crypto.createHash('sha256').update(token).digest('hex');
            user.resetPasswordExpires = Date.now() + 3600000; // 1 hour

            await user.save();

            const resetLink = `${httpOriginConfig.publicUrl}/reset-password/${token}`;

            sendResetPasswordEmail(user.email, user.name, resetLink)
                .catch(err => logger.error('Erro ao enviar email de reset', { err }));
        }

        res.status(200).json({ message: GENERIC_RECOVERY_MESSAGE });
    } catch {
        res.status(500).json({ message: 'Erro ao processar solicitação.' });
    }
});

app.get('/api/auth/validate-reset-token/:token', validateResetTokenLimiter, async (req, res) => {
    try {
        const { token } = req.params;
        if (typeof token !== 'string' || !token.trim()) {
            return res.status(400).json({ message: 'Token inválido ou expirado' });
        }

        // Hash token to compare with DB
        const hashedToken = crypto.createHash('sha256').update(token.trim()).digest('hex');

        const user = await User.findOne({
            resetPasswordToken: hashedToken,
            resetPasswordExpires: { $gt: Date.now() }
        });

        if (!user) {
            return res.status(400).json({ message: 'Token inválido ou expirado' });
        }

        // Return partial user info (safe)
        res.status(200).json({
            valid: true,
            name: user.name,
            username: user.username
        });
    } catch {
        res.status(500).json({ message: 'Erro ao validar token.' });
    }
});

app.post('/api/auth/reset-password', resetPasswordLimiter, acceptBody({ token: 'text', newPassword: 'text' }), async (req, res) => {
    try {
        const { token, newPassword } = req.body || {};
        if (typeof token !== 'string' || !token.trim() || typeof newPassword !== 'string' || !newPassword) {
            return res.status(400).json({ message: 'Token e nova senha são obrigatórios.' });
        }

        // Hash token to compare with DB
        const hashedToken = crypto.createHash('sha256').update(token.trim()).digest('hex');
        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(newPassword, salt);

        const user = await User.findOneAndUpdate(
            {
                resetPasswordToken: hashedToken,
                resetPasswordExpires: { $gt: Date.now() }
            },
            {
                $set: {
                    password: hashedPassword,
                    resetPasswordToken: null,
                    resetPasswordExpires: null
                },
                $unset: { recoveryCodeHash: '', recoveryCodeExpires: '' },
                $inc: {
                    sessionVersion: 1
                }
            },
            { new: true }
        );

        if (!user) {
            return res.status(400).json({ message: 'Token inválido ou expirado' });
        }

        res.status(200).json({ message: 'Senha alterada com sucesso' });
    } catch {
        res.status(500).json({ message: 'Erro ao redefinir senha.' });
    }
});


const LOCAL_RECOVERY_FIELDS = { username: 'text', code: 'text', newPassword: 'text' };
// Uma só resposta para conta, código ou prazo: não revela quais usuários existem.
const LOCAL_RECOVERY_REFUSAL = 'Usuário ou código inválido, ou código vencido. Peça um novo ao responsável pelo servidor.';

// Pública por natureza: quem autoriza é o código emitido no servidor. Não abre sessão.
app.post('/api/auth/local-recovery', localRecoveryLimiter, acceptBody(LOCAL_RECOVERY_FIELDS, Object.keys(LOCAL_RECOVERY_FIELDS)), async (req, res) => {
    try {
        if (!isAcceptablePassword(req.body.newPassword)) {
            return res.status(400).json({ message: 'A senha não atende aos requisitos de segurança.' });
        }
        if (!await redeemRecoveryCode(req.body)) {
            return res.status(403).json({ message: LOCAL_RECOVERY_REFUSAL });
        }
        res.status(200).json({ message: 'Senha alterada com sucesso.' });
    } catch (error) {
        logger.error('Falha na recuperação por código local', { err: error });
        res.status(500).json({ message: 'Não foi possível redefinir a senha. Tente novamente.' });
    }
});

app.post('/api/auth/register', authMiddleware, roleMiddleware(['admin']), acceptBody(ACCOUNT_FIELDS), async (req, res) => {
    try {
        const { email, role, name } = req.body;

        if (!email || !name) {
            return res.status(400).json({ message: 'Nome e Email são obrigatórios.' });
        }


        const existingEmail = await User.findOne({ email });
        if (existingEmail) {
            return res.status(400).json({ message: EMAIL_TAKEN_MESSAGE });
        }

        // Generate token for account setup
        const token = crypto.randomBytes(20).toString('hex');
        const hashedToken = crypto.createHash('sha256').update(token).digest('hex');

        // Create user with random password (secure placeholder) and setup tokens
        const randomPassword = crypto.randomBytes(32).toString('hex');

        const newUser = new User({
            name,
            email,
            password: randomPassword, // Will be hashed by model
            role: role || 'viewer',
            resetPasswordToken: hashedToken,
            resetPasswordExpires: Date.now() + (365 * 24 * 60 * 60 * 1000) // 1 year (pseudo "no expire")
        });

        await changeAdminRole(false, newUser.role === 'admin', () => saveWithUsername(newUser, () => newUser.save()));

        // Log the full user object (cleaned)
        const newLean = await User.findById(newUser._id).lean();
        await logAudit('CREATE', 'User', newUser._id, req.user, { new: cleanAuditData(newLean) });

        // Generate Link
        const setupLink = `${httpOriginConfig.publicUrl}/reset-password/${token}`;

        // A falha no convite não desfaz a conta; a resposta diz o que aconteceu com ele.
        const invite = await sendInviteEmail(newUser.email, newUser.username, newUser.name, setupLink)
            .catch(err => {
                logger.error('Falha ao enviar email de convite', { err });
                return 'failed';
            });

        res.status(201).json({
            message: INVITE_MESSAGES[invite],
            invite,
            user: { _id: newUser._id, username: newUser.username, name: newUser.name, role: newUser.role, email: newUser.email }
        });
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
});

// Antecipa o usuário que o nome vai gerar; a gravação recalcula no servidor.
app.post('/api/users/generate-username', authMiddleware, roleMiddleware(['admin']), async (req, res) => {
    try {
        const { name, userId } = req.body;
        if (typeof name !== 'string') return res.json({ username: '' });

        const account = mongoose.isValidObjectId(userId)
            ? await User.findById(userId).select('name username').lean()
            : null;
        const unchanged = account && account.name === name.trim();
        res.json({ username: unchanged ? account.username : await usernameFor(name, account) });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

app.get(['/api/users', '/api/users/all'], authMiddleware, roleMiddleware(['admin', 'analyst']), async (req, res) => {
    try {
        const fields = req.user.role === 'admin' ? 'name username email role' : 'name username role';
        const users = await User.find({}, fields).sort({ username: 1 }).lean();
        res.json(users);
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

app.put('/api/users/:id', authMiddleware, roleMiddleware(['admin']), requireIds, acceptBody({ ...ACCOUNT_FIELDS, password: 'text' }), async (req, res) => {
    try {
        const { email, password, role, name } = req.body;
        const userId = req.params.id;

        const user = await User.findById(userId);
        if (!user) {
            return res.status(404).json({ message: 'Usuário não encontrado' });
        }
        const oldUser = await User.findById(userId).lean();

        const roleChanged = Boolean(role && role !== user.role);

        const wasAdmin = user.role === 'admin';
        const passwordChanged = typeof password === 'string' && password.trim() !== '';

        if (name) user.name = name;
        if (email) user.email = email;
        if (role) user.role = role;
        const nameChanged = user.isModified('name');
        // O link de redefinição pendente foi para o endereço anterior.
        if (user.isModified('email')) {
            user.resetPasswordToken = null;
            user.resetPasswordExpires = null;
        }
        if (passwordChanged) {
            user.password = password;
            user.resetPasswordToken = null;
            user.resetPasswordExpires = null;
        }
        if (roleChanged || passwordChanged) {
            // Marcados mesmo quando a leitura não os trouxe: o $unset vai na mesma gravação da senha ou
            // do perfil e alcança um código emitido nesse intervalo.
            for (const field of ['recoveryCodeHash', 'recoveryCodeExpires']) {
                user.set(field, undefined);
                user.markModified(field);
            }
            user.sessionVersion = (user.sessionVersion ?? 0) + 1;
        }

        if (roleChanged) user.$where = sameAdminStatus(wasAdmin);
        const save = () => saveIfUnchanged(user);
        const outcome = await changeAdminRole(wasAdmin, user.role === 'admin',
            nameChanged ? () => saveWithUsername(user, save) : save);
        if (outcome !== 'done') return res.status(409).json({ message: ADMIN_CHANGE_REFUSALS[outcome] });

        const newLean = await User.findById(user._id).lean();
        let summary = `Perfil do usuário modificado.`;
        if (passwordChanged) {
            summary = `Senha do usuário redefinida.`;
        }

        await logAudit('UPDATE', 'User', user._id, req.user, { old: cleanAuditData(oldUser), new: cleanAuditData(newLean), summary });
        if (user.username !== oldUser.username && user.email) {
            sendLoginChangedEmail(user.email, user.username)
                .catch(err => logger.error('Falha ao enviar aviso de novo usuário', { err }));
        }
        res.status(200).json({ message: 'Usuário atualizado com sucesso', user: { _id: user._id, username: user.username, name: user.name, role: user.role, email: user.email } });
    } catch (error) {
        const emailTaken = error.code === 11000 && error.keyPattern?.email;
        res.status(400).json({ message: emailTaken ? EMAIL_TAKEN_MESSAGE : error.message });
    }
});

app.delete('/api/users/:id', authMiddleware, roleMiddleware(['admin']), requireIds, acceptBody({}), async (req, res) => {
    try {
        const userId = req.params.id;
        // O ObjectId aceita hexadecimal em maiúsculas.
        if (req.user.userId === userId.toLowerCase()) {
            return res.status(400).json({ message: 'Você não pode deletar a si mesmo.' });
        }

        const target = await User.findById(userId).lean();
        if (!target) {
            return res.status(404).json({ message: 'Usuário não encontrado' });
        }

        const wasAdmin = target.role === 'admin';
        let user;
        const outcome = await changeAdminRole(wasAdmin, false, async () => {
            user = await User.findOneAndDelete({ _id: userId, ...sameAdminStatus(wasAdmin) }).lean();
            return user;
        });
        if (outcome !== 'done') return res.status(409).json({ message: ADMIN_CHANGE_REFUSALS[outcome] });

        await logAudit('DELETE', 'User', userId, req.user, { old: cleanAuditData(user) });
        res.status(200).json({ message: 'Usuário deletado com sucesso' });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

app.post('/api/users/import', authMiddleware, roleMiddleware(['admin']), acceptBody({ users: 'list' }), async (req, res) => {
    const { users } = req.body; // Array of { name, email, role }
    logger.info('Importação de usuários recebida', { count: Array.isArray(users) ? users.length : 0 });

    if (!users || !Array.isArray(users) || users.length === 0) {
        return res.status(400).json({ message: 'Nenhum usuário para importar.' });
    }

    const results = {
        success: 0,
        failed: 0,
        details: []
    };

    for (const [index, userData] of users.entries()) {
        const rowError = contractError(userData, ACCOUNT_FIELDS);
        if (rowError) {
            results.failed++;
            results.details.push({ ...rowIdentity(userData, index), error: rowError });
            continue;
        }

        // Validate role
        if (userData.role === 'admin') {
            results.failed++;
            results.details.push({ ...rowIdentity(userData, index), error: 'Criação de admin não permitida via importação.' });
            continue;
        }

        // Basic validation
        if (!userData.name || !userData.email) {
            results.failed++;
            results.details.push({ ...rowIdentity(userData, index), error: 'Nome ou Email ausente.' });
            continue;
        }

        try {
            // Check if email already exists
            const existingEmail = await User.findOne({ email: userData.email });
            if (existingEmail) {
                throw new Error('Email já cadastrado.');
            }

            // Logic same as Register
            const token = crypto.randomBytes(20).toString('hex');
            const hashedToken = crypto.createHash('sha256').update(token).digest('hex');
            const randomPassword = crypto.randomBytes(32).toString('hex');

            const newUser = new User({
                name: userData.name,
                email: userData.email,
                password: randomPassword,
                role: userData.role || 'viewer',
                resetPasswordToken: hashedToken,
                resetPasswordExpires: Date.now() + (365 * 24 * 60 * 60 * 1000)
            });

            const savedUser = await saveWithUsername(newUser, () => newUser.save());

            const newLean = await User.findById(savedUser._id).lean();
            await logAudit('CREATE', 'User', savedUser._id, req.user, { new: cleanAuditData(newLean) });

            const setupLink = `${httpOriginConfig.publicUrl}/reset-password/${token}`;

            // Use the queue-enabled send function
            sendInviteEmail(newUser.email, newUser.username, newUser.name, setupLink)
                .catch(err => logger.error('Falha ao enviar convite da importação', { err }));

            results.success++;
        } catch (err) {
            results.failed++;
            results.details.push({ ...rowIdentity(userData, index), error: err.message });
        }
    }

    res.json({
        message: `Processamento concluído. Sucesso: ${results.success}, Falhas: ${results.failed}`,
        results
    });
});



app.get('/api/projects', authMiddleware, async (req, res) => {
    try {
        const projects = await Project.find({})
            .populate('tags')
            .populate('responsaveis')
            .populate('versions')
            .populate('servers')
            .maxTimeMS(queryLimits.mongoQueryMaxTimeMs)
            .lean();
        res.status(200).json(projects);
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

app.post('/api/projects', authMiddleware, roleMiddleware(['admin', 'analyst']), acceptBody(PROJECT_FIELDS), async (req, res) => {
    try {
        const newProject = new Project(await resolveProjectNames(req.body));
        const savedProject = await newProject.save();
        const newLean = await Project.findById(savedProject._id).lean();
        await logAudit('CREATE', 'Project', savedProject._id, req.user, { new: cleanAuditData(newLean) });

        const populatedProject = await Project.findById(savedProject._id)
            .populate('tags')
            .populate('responsaveis')
            .populate('versions')
            .populate('servers');
        res.status(201).json(populatedProject);
    } catch (error) {
        logger.error('Erro ao processar a requisição', { err: error });
        res.status(400).json({ message: error.message });
    }
});

app.put('/api/projects/:id', authMiddleware, roleMiddleware(['admin', 'analyst']), requireIds, acceptBody(PROJECT_FIELDS), async (req, res) => {
    try {
        const projectData = await resolveProjectNames(req.body);
        const oldProject = await Project.findById(req.params.id).lean();
        const updatedProject = await Project.findByIdAndUpdate(req.params.id, projectData, { new: true, runValidators: true }).lean();
        if (!updatedProject) return res.status(404).json({ message: 'Projeto não encontrado' });
        await logAudit('UPDATE', 'Project', updatedProject._id, req.user, { old: cleanAuditData(oldProject), new: cleanAuditData(updatedProject) });
        const populatedProject = await Project.findById(updatedProject._id)
            .populate('tags')
            .populate('responsaveis')
            .populate('versions')
            .populate('servers');
        res.status(200).json(populatedProject);
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
});

app.delete('/api/projects/:id', authMiddleware, roleMiddleware(['admin', 'analyst']), requireIds, acceptBody({}), async (req, res) => {
    try {
        const { executeProjectCascadeDeletion } = require('./services/cascadeDeletionService');
        const result = await executeProjectCascadeDeletion({
            projectId: req.params.id,
            author: req.user,
            evidenceBaseDir: getBaseEvidenceDir()
        });
        if (result.notFound) {
            return res.status(404).json({ message: 'Projeto não encontrado' });
        }
        res.status(200).json({ message: 'Projeto e todos os seus dados (demandas e cenários) deletados.' });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});


app.get('/api/tags', async (req, res) => {
    try {
        const tags = await Tag.find({}).sort({ name: 1 }).maxTimeMS(queryLimits.mongoQueryMaxTimeMs).lean();
        res.status(200).json(tags);
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});


app.get('/api/responsaveis', authMiddleware, async (req, res) => {
    try {
        const responsaveis = await Responsavel.find({}).sort({ name: 1 }).maxTimeMS(queryLimits.mongoQueryMaxTimeMs).lean();
        res.status(200).json(responsaveis);
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

app.get('/api/versions', async (req, res) => {
    try {
        const items = await Version.find({}).sort({ name: 1 }).maxTimeMS(queryLimits.mongoQueryMaxTimeMs).lean();
        res.status(200).json(items);
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

app.get('/api/servers', async (req, res) => {
    try {
        const items = await Server.find({}).sort({ name: 1 }).maxTimeMS(queryLimits.mongoQueryMaxTimeMs).lean();
        res.status(200).json(items);
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

app.get('/api/system/version', async (req, res) => {
    try {
        const packageJson = require('./package.json');
        res.json({ version: packageJson.version });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

app.get('/api/config/allowlist', authMiddleware, async (req, res) => {
    try {
        const data = await getPlatformCatalog();
        res.json(data);
    } catch (error) {
        logger.error('Erro ao carregar allowlist', { err: error });
        res.status(503).json({ message: 'Catálogo de plataformas indisponível.' });
    }
});

app.post('/api/config/allowlist', authMiddleware, roleMiddleware(['admin']), async (req, res) => {
    try {
        const { previousMap, currentMap } = await savePlatformCatalog(req.body);
        await logAllowlistChange(req.user, previousMap, currentMap);
        res.json({ message: 'Allowlist atualizada com sucesso', data: currentMap });
    } catch (error) {
        if (error?.code === 'INVALID_PLATFORM_CATALOG' || error?.code === 'INVALID_PLATFORM_URL') {
            return res.status(400).json({ message: error.message });
        }
        logger.error('Erro ao salvar allowlist', { err: error });
        res.status(500).json({ message: 'Erro ao salvar allowlist' });
    }
});

app.post('/api/demandas', authMiddleware, roleMiddleware(['admin', 'analyst']), acceptBody(DEMANDA_FIELDS), async (req, res) => {
    try {
        let normalizedLink = req.body.linkDemanda;
        if (normalizedLink !== undefined && normalizedLink !== '') {
            const linkCheck = await validateAuthorizedLink(normalizedLink);
            if (linkCheck.unavailable) {
                return res.status(503).json({ message: 'Catálogo de plataformas indisponível no momento.' });
            }
            if (!linkCheck.allowed) {
                return res.status(400).json({ message: 'URL de demanda não permitida pela allowlist configurada.' });
            }
            normalizedLink = linkCheck.normalizedUrl;
        }
        const responsavelIds = await findOrCreateResponsaveis(req.body.responsaveis);
        const newDemanda = new Demanda({
            demandaId: req.body.demandaId,
            nome: req.body.nome,
            tempoEstimado: req.body.tempoEstimado,
            linkDemanda: normalizedLink,
            status: req.body.status,
            project: req.body.project,
            responsaveis: responsavelIds
        });
        const savedDemanda = await newDemanda.save();
        const newLean = await Demanda.findById(savedDemanda._id).lean();
        await logAudit('CREATE', 'Demanda', savedDemanda._id, req.user, { new: cleanAuditData(newLean) });

        const populatedDemanda = await Demanda.findById(savedDemanda._id).populate('responsaveis');
        res.status(201).json(populatedDemanda);
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
});
app.get('/api/demandas', authMiddleware, acceptQuery({ projectId: 'id' }), async (req, res) => {
    try {
        const projectId = req.query.projectId;
        if (!projectId) {
            return res.status(400).json({ message: 'O projectId é obrigatório' });
        }
        const demandas = await Demanda.find({ project: projectId })
            .populate('responsaveis')
            .maxTimeMS(queryLimits.mongoQueryMaxTimeMs)
            .lean();
        res.status(200).json(demandas);
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});
app.put('/api/demandas/:id', authMiddleware, roleMiddleware(['admin', 'analyst']), requireIds, acceptBody(DEMANDA_FIELDS), async (req, res) => {
    try {
        const oldDemanda = await Demanda.findById(req.params.id).lean();
        if (!oldDemanda) return res.status(404).json({ message: 'Demanda não encontrada' });
        const { project, responsaveis, ...demandaData } = req.body;
        if (!keepsParent(project, oldDemanda.project)) return res.status(400).json({ message: PARENT_CHANGE_MESSAGE });
        if (demandaData.linkDemanda !== undefined && demandaData.linkDemanda !== '') {
            // Link legado mantido inalterado na edição de outros campos é preservado; novos destinos exigem catálogo.
            if (demandaData.linkDemanda !== (oldDemanda.linkDemanda || '')) {
                const linkCheck = await validateAuthorizedLink(demandaData.linkDemanda);
                if (linkCheck.unavailable) {
                    return res.status(503).json({ message: 'Catálogo de plataformas indisponível no momento.' });
                }
                if (!linkCheck.allowed) {
                    return res.status(400).json({ message: 'URL de demanda não permitida pela allowlist configurada.' });
                }
                demandaData.linkDemanda = linkCheck.normalizedUrl;
            }
        }
        if (responsaveis) demandaData.responsaveis = await findOrCreateResponsaveis(responsaveis);
        const setFields = { ...demandaData };
        const updateOptions = { new: true, runValidators: true };
        if (oldDemanda.demandaId !== req.body.demandaId || oldDemanda.nome !== req.body.nome) {
            const pinUpdate = buildLegacyStorageDirPinUpdate(getBaseEvidenceDir(), oldDemanda);
            if (pinUpdate) {
                Object.assign(setFields, pinUpdate.setFields);
                updateOptions.arrayFilters = pinUpdate.arrayFilters;
            }
        }
        const updatedDemanda = await Demanda.findByIdAndUpdate(
            req.params.id,
            { $set: setFields },
            updateOptions
        ).lean();
        if (!updatedDemanda) return res.status(404).json({ message: 'Demanda não encontrada' });
        await logAudit('UPDATE', 'Demanda', updatedDemanda._id, req.user, { old: cleanAuditData(oldDemanda), new: cleanAuditData(updatedDemanda) });
        const populatedDemanda = await Demanda.findById(updatedDemanda._id).populate('responsaveis');
        res.status(200).json(populatedDemanda);
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
});
app.delete('/api/demandas/:id', authMiddleware, roleMiddleware(['admin', 'analyst']), requireIds, acceptBody({}), async (req, res) => {
    try {
        const { executeDemandaCascadeDeletion } = require('./services/cascadeDeletionService');
        const result = await executeDemandaCascadeDeletion({
            demandaId: req.params.id,
            author: req.user,
            evidenceBaseDir: getBaseEvidenceDir()
        });
        if (result.notFound) {
            return res.status(404).json({ message: 'Demanda não encontrada' });
        }
        res.status(200).json({ message: 'Demanda e todos os seus cenários deletados.' });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});


app.post('/api/scenarios', authMiddleware, roleMiddleware(['admin', 'analyst']), acceptBody({ ...SCENARIO_FIELDS, sourceId: 'id' }), async (req, res) => {
    try {
        const newScenario = new Scenario({
            title: req.body.title,
            description: req.body.description,
            steps: req.body.steps,
            expectedResult: req.body.expectedResult,
            demanda: req.body.demanda
        });
        const savedScenario = await newScenario.save();
        const newLean = await Scenario.findById(savedScenario._id).lean();
        let summary = null;
        if (req.body.sourceId) {
            const originalScenario = await Scenario.findById(req.body.sourceId);
            summary = `Duplicado a partir do cenário: ${originalScenario ? originalScenario.title : req.body.sourceId}`;
        }
        await logAudit('CREATE', 'Scenario', savedScenario._id, req.user, { new: cleanAuditData(newLean), summary });
        res.status(201).json(savedScenario);
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
});
app.get('/api/scenarios', authMiddleware, acceptQuery({ demandaId: 'id' }), async (req, res) => {
    try {
        const demandaId = req.query.demandaId;
        if (!demandaId) {
            return res.status(400).json({ message: 'O demandaId é obrigatório' });
        }
        const demandaObjId = new mongoose.Types.ObjectId(demandaId);
        const scenarios = await Scenario.find({ demanda: demandaObjId })
            .sort({ createdAt: 1, _id: 1 })
            .maxTimeMS(queryLimits.mongoQueryMaxTimeMs)
            .lean();
        res.status(200).json(scenarios);
    } catch (error) {
        logger.error('Erro na rota GET /api/scenarios', { err: error });
        res.status(500).json({ message: error.message });
    }
});
app.get('/api/scenarios/:id', authMiddleware, requireIds, async (req, res) => {
    try {
        const scenario = await Scenario.findById(req.params.id);
        if (!scenario) return res.status(404).json({ message: 'Cenário não encontrado' });
        res.status(200).json(scenario);
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});
app.put('/api/scenarios/:id', authMiddleware, roleMiddleware(['admin', 'analyst']), requireIds, acceptBody(SCENARIO_FIELDS), async (req, res) => {
    try {
        const oldScenario = await Scenario.findById(req.params.id).lean();
        if (!oldScenario) return res.status(404).json({ message: 'Cenário não encontrado' });
        if (!keepsParent(req.body.demanda, oldScenario.demanda)) return res.status(400).json({ message: PARENT_CHANGE_MESSAGE });
        const updatedScenario = await Scenario.findByIdAndUpdate(req.params.id, req.body, { new: true, runValidators: true }).lean();
        if (!updatedScenario) return res.status(404).json({ message: 'Cenário não encontrado' });
        await logAudit('UPDATE', 'Scenario', updatedScenario._id, req.user, { old: cleanAuditData(oldScenario), new: cleanAuditData(updatedScenario) });
        res.status(200).json(updatedScenario);
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
});
app.delete('/api/scenarios/:id', authMiddleware, roleMiddleware(['admin', 'analyst']), requireIds, acceptBody({}), async (req, res) => {
    try {
        const deletedScenario = await Scenario.findByIdAndDelete(req.params.id).lean();
        if (!deletedScenario) return res.status(404).json({ message: 'Cenário não encontrado' });
        await logAudit('DELETE', 'Scenario', deletedScenario._id, req.user, { old: cleanAuditData(deletedScenario) });
        res.status(200).json({ message: 'Cenário deletado' });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});
app.patch('/api/scenarios/:id/status', authMiddleware, roleMiddleware(['admin', 'analyst']), requireIds, acceptBody({ status: 'text', mantisLink: 'text' }), async (req, res) => {
    try {
        const { status, mantisLink } = req.body;
        const scenarioId = req.params.id;
        let normalizedErrorLink = '';
        if (status === 'Com Erro') {
            if (typeof mantisLink !== 'string' || !mantisLink.trim()) {
                return res.status(400).json({ message: 'Link do erro é obrigatório para marcar o cenário como Com Erro.' });
            }
            const linkCheck = await validateAuthorizedLink(mantisLink);
            if (linkCheck.unavailable) {
                return res.status(503).json({ message: 'Catálogo de plataformas indisponível no momento.' });
            }
            if (!linkCheck.allowed) {
                return res.status(400).json({ message: 'URL de erro não permitida pela allowlist configurada.' });
            }
            normalizedErrorLink = linkCheck.normalizedUrl;
        }
        const updateData = {
            status: status,
            mantisLink: normalizedErrorLink
        };
        const oldScenario = await Scenario.findById(scenarioId).lean();
        if (!oldScenario) {
            return res.status(404).json({ message: 'Cenário não encontrado' });
        }
        const updatedScenario = await Scenario.findByIdAndUpdate(
            scenarioId,
            updateData,
            { new: true, runValidators: true }
        ).lean();
        if (!updatedScenario) {
            return res.status(404).json({ message: 'Cenário não encontrado' });
        }
        await logAudit('UPDATE', 'Scenario', updatedScenario._id, req.user, { old: cleanAuditData(oldScenario), new: cleanAuditData(updatedScenario) });
        res.status(200).json(updatedScenario);
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
});


app.get('/api/stats', authMiddleware, acceptQuery({ projectId: 'id', responsavelId: 'id' }), async (req, res) => {
    try {
        const { projectId, responsavelId } = req.query;

        let projectMatch = {};
        let demandaMatch = {};
        let scenarioMatch = {};

        const pId = (projectId && mongoose.Types.ObjectId.isValid(projectId)) ? new mongoose.Types.ObjectId(projectId) : null;
        const rId = (responsavelId && mongoose.Types.ObjectId.isValid(responsavelId)) ? new mongoose.Types.ObjectId(responsavelId) : null;

        if (pId && rId) {
            projectMatch = { _id: pId, responsaveis: rId };
            demandaMatch = { project: pId, responsaveis: rId };
        } else if (pId) {
            projectMatch = { _id: pId };
            demandaMatch = { project: pId };
        } else if (rId) {
            projectMatch = { responsaveis: rId };
            demandaMatch = { responsaveis: rId };
        }

        if (pId || rId) {
            const demandaIds = (await Demanda.find(demandaMatch, '_id').lean()).map(d => d._id);
            scenarioMatch = { demanda: { $in: demandaIds } };
        }

        const totalProjects = await Project.countDocuments(projectMatch);
        const totalDemandas = await Demanda.countDocuments(demandaMatch);
        const totalScenarios = await Scenario.countDocuments(scenarioMatch);
        const demandasAguardandoCorrecao = await Demanda.countDocuments({ ...demandaMatch, status: 'Aguardando Correção' });
        const totalHorasAgreg = await Demanda.aggregate([
            { $match: demandaMatch },
            { $group: { _id: null, totalHoras: { $sum: '$tempoEstimado' } } }
        ]);
        const totalHorasEstimadas = totalHorasAgreg[0]?.totalHoras || 0;
        const scenariosByStatus = await Scenario.aggregate([
            { $match: scenarioMatch },
            { $group: { _id: '$status', count: { $sum: 1 } } }
        ]);
        const demandasByStatus = await Demanda.aggregate([
            { $match: demandaMatch },
            { $group: { _id: '$status', count: { $sum: 1 } } }
        ]);
        const projectsByStatus = await Project.aggregate([
            { $match: projectMatch },
            { $group: { _id: '$status', count: { $sum: 1 } } }
        ]);
        const horasPorProjeto = await Demanda.aggregate([
            { $match: demandaMatch },
            {
                $group: {
                    _id: '$project',
                    totalHoras: { $sum: '$tempoEstimado' }
                }
            },
            { $lookup: { from: 'projects', localField: '_id', foreignField: '_id', as: 'projectData' } },
            { $unwind: { path: '$projectData', preserveNullAndEmptyArrays: true } },
            {
                $project: {
                    _id: { $ifNull: ["$projectData.title", "Projeto Deletado"] },
                    count: '$totalHoras'
                }
            },
            { $sort: { count: -1 } }
        ]);
        // Unused aggregation bugsByTester removed
        const demandasMaisBugs = await Scenario.aggregate([
            { $match: { ...scenarioMatch, status: 'Com Erro' } },
            { $group: { _id: '$demanda', count: { $sum: 1 } } },
            { $sort: { count: -1 } },
            { $limit: 5 },
            { $lookup: { from: 'demandas', localField: '_id', foreignField: '_id', as: 'demandaData' } },
            { $unwind: '$demandaData' },
            { $project: { _id: '$demandaData.nome', demandaId: '$demandaData.demandaId', count: '$count' } }
        ]);
        const totalDemandasCobertasAgreg = await Scenario.aggregate([
            { $match: scenarioMatch },
            { $group: { _id: '$demanda' } },
            { $count: 'count' }
        ]);
        const totalDemandasCobertas = totalDemandasCobertasAgreg[0]?.count || 0;

        const demandasByTester = await Responsavel.aggregate([
            { $match: (rId ? { _id: rId } : {}) },
            {
                $lookup: {
                    from: "demandas",
                    let: { respId: "$_id" },
                    pipeline: [
                        {
                            $match: {
                                ...demandaMatch,
                                $expr: { $in: ["$$respId", "$responsaveis"] }
                            }
                        },
                        { $count: "count" }
                    ],
                    as: "demandasData"
                }
            },
            {
                $project: {
                    _id: "$name",
                    count: { $ifNull: [{ $arrayElemAt: ["$demandasData.count", 0] }, 0] }
                }
            },
            { $sort: { count: -1 } }
        ]);

        const horasByTester = await Responsavel.aggregate([
            { $match: (rId ? { _id: rId } : {}) },
            {
                $lookup: {
                    from: "demandas",
                    let: { respId: "$_id" },
                    pipeline: [
                        {
                            $match: {
                                ...demandaMatch,
                                $expr: { $in: ["$$respId", "$responsaveis"] }
                            }
                        }
                    ],
                    as: "demandasData"
                }
            },
            { $unwind: { path: "$demandasData", preserveNullAndEmptyArrays: true } },
            {
                $group: {
                    _id: "$name",
                    count: { $sum: { $ifNull: ["$demandasData.tempoEstimado", 0] } }
                }
            },
            { $sort: { count: -1 } }
        ]);

        const testandoByTester = await Responsavel.aggregate([
            { $match: (rId ? { _id: rId } : {}) },
            {
                $lookup: {
                    from: "demandas",
                    let: { respId: "$_id" },
                    pipeline: [
                        {
                            $match: {
                                ...demandaMatch,
                                status: 'Testando',
                                $expr: { $in: ["$$respId", "$responsaveis"] }
                            }
                        },
                        { $count: "count" }
                    ],
                    as: "demandasData"
                }
            },
            {
                $project: {
                    _id: "$name",
                    count: { $ifNull: [{ $arrayElemAt: ["$demandasData.count", 0] }, 0] }
                }
            },
            { $sort: { count: -1 } }
        ]);
        const formatReduce = (acc, item) => {
            if (item._id) acc[item._id] = item.count;
            return acc;
        };
        const formatMap = (item) => ({ _id: item._id, count: item.count });

        const stats = {
            totalProjects,
            totalDemandas,
            totalScenarios,
            totalHorasEstimadas,
            demandasAguardandoCorrecao,
            totalDemandasCobertas,
            scenariosByStatus: scenariosByStatus.reduce(formatReduce, {}),
            demandasByStatus: demandasByStatus.reduce(formatReduce, {}),
            projectsByStatus: projectsByStatus.reduce(formatReduce, {}),
            horasPorProjeto: horasPorProjeto.map(formatMap),
            demandasMaisBugs: demandasMaisBugs.map(item => ({ _id: item._id, demandaId: item.demandaId, count: item.count })),
            demandasByTester: demandasByTester.map(formatMap),
            horasByTester: horasByTester.map(formatMap),
            testandoByTester: testandoByTester.map(formatMap),
        };

        res.status(200).json(stats);
    } catch (error) {
        logger.error('Erro na rota /api/stats', { err: error });
        res.status(500).json({ message: error.message });
    }
});




const PASSWORD_MASK = '********';
const EMAIL_FIELDS = { host: 'text', port: 'port', user: 'text', pass: 'text', secure: 'flag', from: 'text' };

const EMAIL_TEST_MESSAGES = {
    accepted: 'O servidor SMTP aceitou a mensagem de teste para o seu e-mail. A entrega na caixa de entrada não é garantida.',
    not_allowed: 'Servidor ou porta SMTP não permitido. Peça ao operador para incluí-lo em SMTP_ALLOWED_HOSTS.',
    not_configured: 'SMTP não configurado. Salve o servidor antes de testar.',
    tls: 'Falha de TLS: o certificado não é confiável ou o servidor não oferece conexão criptografada.',
    auth: 'O servidor SMTP recusou o usuário ou a senha.',
    connection: 'Não foi possível conectar ao servidor SMTP. Confira o host e a porta.',
    rejected: 'O servidor SMTP recusou o remetente, o destinatário ou a mensagem.'
};

const environmentEmailSettings = () => ({
    host: process.env.SMTP_HOST || '',
    port: process.env.SMTP_PORT || '',
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS,
    secure: process.env.SMTP_SECURE === 'true',
    from: process.env.EMAIL_FROM || ''
});

app.get('/api/config/email', authMiddleware, roleMiddleware(['admin']), async (req, res) => {
    try {
        const config = await SystemConfig.findOne({ key: 'email_settings' });
        const { host, port, user, pass, secure, from } = config ? config.value : environmentEmailSettings();
        res.json({ host, port, user, pass: pass ? PASSWORD_MASK : '', secure, from });
    } catch (error) {
        logger.error('Erro ao ler a configuração de e-mail', { err: error });
        res.status(500).json({ message: 'Erro ao carregar a configuração de e-mail.' });
    }
});

app.put('/api/config/email', authMiddleware, roleMiddleware(['admin']), acceptBody(EMAIL_FIELDS), async (req, res) => {
    try {
        const { host, port, user, pass, secure, from } = req.body;
        if (!emailService.isServerAllowed({ host, port, secure })) {
            return res.status(400).json({ message: EMAIL_TEST_MESSAGES.not_allowed });
        }
        const existing = await SystemConfig.findOne({ key: 'email_settings' });
        const saved = existing?.value ?? {};
        const typed = pass && pass !== PASSWORD_MASK ? pass : undefined;
        const sameServer = (host || process.env.SMTP_HOST || '') === (saved.host || process.env.SMTP_HOST || '');

        // A senha guardada pertence a um servidor: outro servidor não a recebe sem ser digitada.
        if (!typed && !sameServer && user && (saved.pass || process.env.SMTP_PASS)) {
            return res.status(400).json({ message: 'Informe a senha novamente ao mudar o servidor SMTP.' });
        }

        const newSettings = { host, port, user, secure, from };
        const password = typed ?? (sameServer ? saved.pass : undefined);
        if (password) newSettings.pass = password;

        const updatedConfig = await SystemConfig.findOneAndUpdate(
            { key: 'email_settings' },
            { value: newSettings, updatedAt: Date.now() },
            { upsert: true, new: true }
        );

        const oldLog = existing ? { ...saved, pass: PASSWORD_MASK } : {};
        const newLog = { ...newSettings, pass: PASSWORD_MASK };
        await logAudit('UPDATE', 'SystemConfig', updatedConfig._id, req.user, { old: oldLog, new: newLog });

        emailService.flushQueue().catch(err => logger.error('Email: falha ao processar a fila', { err }));

        res.json({ message: 'Configurações de email salvas. O envio não foi testado.' });
    } catch (error) {
        logger.error('Erro ao salvar a configuração de e-mail', { err: error });
        res.status(500).json({ message: 'Erro ao salvar a configuração de e-mail.' });
    }
});

const EMAIL_TEST_STATUS = { accepted: 200, not_allowed: 400 };

// O destino é sempre o e-mail de quem pede: a rota não serve para enviar a terceiros.
app.post('/api/config/email/test', authMiddleware, roleMiddleware(['admin']), acceptBody({}), async (req, res) => {
    try {
        const account = await User.findById(req.user.userId, 'email');
        const result = await emailService.sendTestEmail(account.email);
        res.status(EMAIL_TEST_STATUS[result] ?? 422).json({ result, message: EMAIL_TEST_MESSAGES[result] });
    } catch (error) {
        logger.error('Erro no teste de e-mail', { err: error });
        res.status(500).json({ message: 'Erro ao testar o envio de e-mail.' });
    }
});


// --- EVIDENCE ROUTES (ADAPTED FOR DEMANDAS) ---

// Helper para validar e sanitizar IDs do Mongo (24 caracteres hex)
const isValidMongoId = (id) => /^[a-fA-F0-9]{24}$/.test(id);

const getBaseEvidenceDir = () => {
    const baseDir = path.resolve(path.join(__dirname, '..', 'evidencias_testes'));
    if (!fs.existsSync(baseDir)) {
        try { fs.mkdirSync(baseDir, { recursive: true }); } catch (e) { logger.error('Erro ao criar a pasta de evidências', { err: e }); return null; }
    }
    return baseDir;
};

// Diretório de escrita imutável por ObjectId da demanda.
const getStableEvidenceDir = (demandaIdHash) => {
    if (!isValidMongoId(demandaIdHash)) return null;
    const baseDir = getBaseEvidenceDir();
    return baseDir ? resolveEvidenceSubdir(baseDir, String(demandaIdHash)) : null;
};

// Diretório seguro de leitura/exclusão (prioriza storageDir registrado e ObjectId, com fallback legado).
const getSecureEvidenceDir = async (demandaIdHash, fallbackDemandaObj = null, evidence = null) => {
    if (!isValidMongoId(demandaIdHash)) return null;
    const baseDir = getBaseEvidenceDir();
    if (!baseDir) return null;

    let demanda = fallbackDemandaObj;
    if (!demanda) {
        demanda = await Demanda.findById(demandaIdHash).lean();
    }
    if (!demanda) return null;

    return resolveEvidenceDirForRead(baseDir, demanda, evidence);
};

const storage = multer.diskStorage({
    destination: async (req, file, cb) => {
        const demandaId = req.params.id;
        if (!isValidMongoId(demandaId)) return cb(diagnosticError('validation'), null);
        try {
            const demanda = await Demanda.findById(demandaId).lean();
            if (!demanda) {
                return cb(Object.assign(new Error('Demanda não encontrada.'), { code: 'DEMANDA_NOT_FOUND' }), null);
            }
            const dir = getStableEvidenceDir(demandaId);
            if (!dir) return cb(diagnosticError('file'), null);
            if (!fs.existsSync(dir)) { // eslint-disable-line security/detect-non-literal-fs-filename
                fs.mkdirSync(dir, { recursive: true }); // eslint-disable-line security/detect-non-literal-fs-filename
            }
            cb(null, dir);
        } catch (error) {
            cb(error, null);
        }
    },
    filename: (req, file, cb) => {
        const uniqueSuffix = Date.now() + '-' + crypto.randomBytes(4).toString('hex');
        cb(null, buildStoredFilename(file.originalname, uniqueSuffix));
    }
});

const uploadFilter = (req, file, cb) => {
    const metadata = validateUploadMetadata(file.originalname, file.mimetype);
    if (!metadata.valid) {
        return cb(diagnosticError('validation'));
    }
    cb(null, true);
};

const upload = multer({
    storage: storage,
    limits: { fileSize: MAX_EVIDENCE_FILE_SIZE, files: 1 },
    fileFilter: uploadFilter,
    defParamCharset: 'utf8'
});
const uploadEvidence = upload.single('file');

const cleanupUploadedFile = async (demandaId, file) => {
    if (!file || !file.filename) return;
    const dir = getStableEvidenceDir(demandaId);
    const filePath = dir && resolveEvidenceFile(dir, file.filename);
    if (!filePath) return;
    try {
        await fs.promises.unlink(filePath); // eslint-disable-line security/detect-non-literal-fs-filename
    } catch (unlinkErr) {
        if (unlinkErr && unlinkErr.code === 'ENOENT') return;
        logger.error('Falha na compensação de arquivo após erro no upload', {
            demandaId: String(demandaId),
            code: unlinkErr && unlinkErr.code ? String(unlinkErr.code) : 'FS_ERROR'
        });
    }
};

// Upload Evidence
app.post('/api/demandas/:id/evidence', authMiddleware, roleMiddleware(['admin', 'analyst']), uploadDiagnostics, (req, res) => {
    uploadEvidence(req, res, async function (err) {
        if (err) {
            if (err.code === 'DEMANDA_NOT_FOUND') {
                return res.status(404).json({ message: 'Demanda não encontrada.' });
            }
            return respondUploadFailure(res, err);
        }
        let persisted = false;
        try {
            const demandaId = req.params.id;
            if (!isValidMongoId(demandaId)) return respondUploadFailure(res, diagnosticError('validation'));

            const file = req.file;
            if (!file) return respondUploadFailure(res, diagnosticError('validation'));

            const ext = path.extname(file.originalname).toLowerCase();
            const stableDir = getStableEvidenceDir(demandaId);
            const storedPath = stableDir && resolveEvidenceFile(stableDir, file.filename);
            const inspection = storedPath ? await inspectUploadedFile(storedPath, ext) : { valid: false };
            if (!inspection.valid) {
                await cleanupUploadedFile(demandaId, file);
                return respondUploadFailure(res, diagnosticError('validation'));
            }
            file.mimetype = inspection.canonicalMime;

            const demanda = await Demanda.findById(demandaId);
            if (!demanda) {
                await cleanupUploadedFile(demandaId, file);
                return res.status(404).json({ message: 'Demanda não encontrada.' });
            }

            const newEvidence = {
                filename: file.filename,
                originalName: file.originalname,
                mimetype: inspection.canonicalMime,
                size: file.size,
                storageDir: String(demanda._id)
            };

            demanda.evidences.push(newEvidence);
            await demanda.save();
            persisted = true;
            await logEvidenceChange('CREATE', req.user, demanda, demanda.evidences.at(-1));

            const populatedDemanda = await Demanda.findById(demanda._id).populate('responsaveis');
            res.status(201).json(populatedDemanda);
        } catch (error) {
            if (!persisted && req.file) {
                await cleanupUploadedFile(req.params.id, req.file);
            }
            respondUploadFailure(res, error);
        }
    });
});


// Delete Evidence
app.delete('/api/demandas/:id/evidence/:evidenceId', authMiddleware, roleMiddleware(['admin', 'analyst']), acceptBody({}), async (req, res) => {
    try {
        const { id, evidenceId } = req.params;
        if (!isValidMongoId(id) || !isValidMongoId(evidenceId)) return res.status(400).json({ message: 'ID Inválido' });

        const demanda = await Demanda.findById(id);
        if (!demanda) return res.status(404).json({ message: 'Demanda não encontrada.' });

        const evidence = demanda.evidences.id(evidenceId);
        if (!evidence) return res.status(404).json({ message: 'Evidência não encontrada.' });

        const evidenceFilename = evidence.filename;
        const dirPath = await getSecureEvidenceDir(id, demanda, evidence);
        const filePath = dirPath && resolveEvidenceFile(dirPath, evidenceFilename);

        // Remove from DB first so a persistence failure never destroys the physical file.
        demanda.evidences.pull(evidenceId);

        // [New] Check if evidences are empty and status is 'Testado' -> Revert to 'Pendente'
        const reverted = demanda.evidences.length === 0 && demanda.status === 'Testado';
        if (reverted) {
            demanda.status = 'Pendente';
        }

        await demanda.save();
        const note = reverted ? 'Sem evidências, voltou para Pendente' : undefined;
        await logEvidenceChange('DELETE', req.user, demanda, evidence, note);

        const baseDir = getBaseEvidenceDir();
        if (filePath && baseDir) {
            try {
                const { isFileStillReferenced } = require('./services/cascadeDeletionService');
                if (!(await isFileStillReferenced(filePath, evidenceFilename, baseDir))) {
                    await fs.promises.unlink(filePath); // eslint-disable-line security/detect-non-literal-fs-filename
                }
            } catch (unlinkErr) {
                if (!unlinkErr || unlinkErr.code !== 'ENOENT') {
                    logger.error('Falha ao remover arquivo de evidência após exclusão', {
                        demandaId: String(id),
                        evidenceId: String(evidenceId),
                        code: unlinkErr && unlinkErr.code ? String(unlinkErr.code) : 'FS_ERROR'
                    });
                }
            }
        }

        const populatedDemanda = await Demanda.findById(demanda._id).populate('responsaveis');
        res.status(200).json(populatedDemanda);
    } catch (error) {
        logger.error('Erro ao processar a requisição', { err: error });
        res.status(500).json({ message: error.message });
    }
});

// Serve Evidence File
app.get('/api/demandas/:id/evidence/:evidenceId/file', authMiddleware, roleMiddleware(['admin', 'analyst', 'viewer']), async (req, res) => {
    try {
        const { id, evidenceId } = req.params;
        if (!isValidMongoId(id) || !isValidMongoId(evidenceId)) return res.status(400).json({ message: 'ID Inválido' });

        const demanda = await Demanda.findById(id);
        if (!demanda) return res.status(404).json({ message: 'Demanda não encontrada.' });

        const evidence = demanda.evidences.id(evidenceId);
        if (!evidence) return res.status(404).json({ message: 'Evidência não encontrada.' });

        const dirPath = await getSecureEvidenceDir(id, demanda, evidence);
        if (!dirPath || !resolveEvidenceFile(dirPath, evidence.filename)) {
            return res.status(404).json({ message: 'Arquivo não encontrado no servidor.' });
        }

        // O arquivo depende da sessão: nenhum cache pode guardá-lo.
        const fileHeaders = { 'Cache-Control': 'private, no-store' };
        if (isAllowedCanonicalMime(evidence.mimetype)) {
            fileHeaders['Content-Type'] = evidence.mimetype;
        }
        // False positive: the name is generated by the server on upload, validated by resolveEvidenceFile and confined by root.
        // owner=JoaoVictor-M expires=2027-05-31
        return res.sendFile(evidence.filename, { root: dirPath, cacheControl: false, headers: fileHeaders }, (err) => { // nosemgrep: javascript.express.security.audit.express-res-sendfile.express-res-sendfile
            if (err && !res.headersSent) res.status(404).json({ message: 'Arquivo não encontrado no servidor.' });
        });
    } catch (error) {
        logger.error('Erro ao processar a requisição', { err: error });
        if (!res.headersSent) res.status(500).json({ message: 'Erro ao obter o arquivo.' });
    }
});

app.get('/api/audit', authMiddleware, roleMiddleware(['admin']), acceptQuery(AUDIT_FILTERS), async (req, res) => {
    try {
        const parsedPage = Number.parseInt(req.query.page, 10);
        const page = Number.isFinite(parsedPage) && parsedPage >= 1 ? parsedPage : 1;
        const parsedLimit = Number.parseInt(req.query.limit, 10);
        const limit = Number.isFinite(parsedLimit) && parsedLimit >= 1
            ? Math.min(parsedLimit, queryLimits.auditMaxLimit)
            : Math.min(20, queryLimits.auditMaxLimit);
        const skip = (page - 1) * limit;

        const query = {};
        if (req.query.action) query.action = req.query.action;
        if (req.query.menu) query.entity = req.query.menu;

        // Handle User filter
        if (req.query.user) {
            // Busca literal: o texto digitado não vira expressão regular.
            const term = req.query.user.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const users = await User.find({
                $or: [
                    { name: { $regex: term, $options: 'i' } },
                    { username: { $regex: term, $options: 'i' } }
                ]
            }).select('_id').lean();
            const userIds = users.map(u => u._id);
            query.user = { $in: userIds };
        }

        // Handle Date & Time filter (Safe Assignment avoiding undefined loops)
        if (req.query.startDate || req.query.endDate || req.query.startTime || req.query.endTime) {
            query.createdAt = {};

            if (req.query.startDate) {
                let startBound = new Date(`${req.query.startDate}T00:00:00.000`);
                if (req.query.startTime) {
                    const [hours, minutes] = req.query.startTime.split(':');
                    startBound.setHours(parseInt(hours, 10), parseInt(minutes, 10), 0, 0);
                }
                query.createdAt.$gte = startBound;
            }

            if (req.query.endDate) {
                let endBound = new Date(`${req.query.endDate}T23:59:59.999`);
                if (req.query.endTime) {
                    const [hours, minutes] = req.query.endTime.split(':');
                    endBound.setHours(parseInt(hours, 10), parseInt(minutes, 10), 59, 999);
                }
                query.createdAt.$lte = endBound;
            }

            // Reverte se o objeto ficar vazio
            if (Object.keys(query.createdAt).length === 0) {
                delete query.createdAt;
            }
        }

        // Sort options
        let sortOptions = { createdAt: -1 }; // Default
        if (req.query.sortBy) {
            const order = req.query.order === 'asc' ? 1 : -1;
            if (req.query.sortBy === 'date') sortOptions = { createdAt: order };
            if (req.query.sortBy === 'action') sortOptions = { action: order, createdAt: -1 };
            if (req.query.sortBy === 'menu') sortOptions = { entity: order, createdAt: -1 };
            // Note: sortBy=user natively isn't supported purely here, so it falls back to date
        }

        const total = await AuditLog.countDocuments(query).maxTimeMS(queryLimits.mongoQueryMaxTimeMs);
        let logs = await AuditLog.find(query)
            .select(AUDIT_HIDDEN_FIELDS)
            .populate('user', 'name username')
            .sort(sortOptions)
            .skip(skip)
            .limit(limit)
            .maxTimeMS(queryLimits.mongoQueryMaxTimeMs)
            .lean();

        // Safe User sorting (In-Memory for the current page only to prevent limit drops)
        if (req.query.sortBy === 'user') {
            const order = req.query.order === 'asc' ? 1 : -1;
            logs.sort((a, b) => {
                const nameA = ((a.actor || a.user)?.name || '').toLowerCase();
                const nameB = ((b.actor || b.user)?.name || '').toLowerCase();
                if (nameA < nameB) return -1 * order;
                if (nameA > nameB) return 1 * order;
                return 0;
            });
        }

        res.status(200).json({
            data: logs,
            total,
            page,
            pages: Math.ceil(total / limit)
        });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

// Fallback Global 404 Handler para garantir que o express sirva cabeçalhos Helmet (ZAP-10055)
// mesmo em chamadas raiz ("/", "/robots.txt", "/sitemap.xml")
app.use((req, res) => {
    res.status(404).json({ message: 'Rota não encontrada ou não implementada na API.' });
});

// Último elo: erro fora das rotas (corpo inválido ou grande demais, por exemplo). O handler padrão
// do Express escreveria a mensagem do erro, que pode conter o corpo enviado, fora do log estruturado.
app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const clientError = err.status >= 400 && err.status < 500;
    logger.error('Erro não tratado na requisição', { err, status: err.status });
    res.status(clientError ? err.status : 500).json({ message: clientError ? 'Requisição inválida.' : 'Erro interno do servidor.' });
});

// Conecta ao MongoDB e abre a porta; os testes importam só o app e controlam a conexão.
const start = () => {
    let runtimeConfig;
    try {
        getJwtSecret();
        runtimeConfig = getRuntimeConfig();
    } catch (error) {
        logger.error(error.message, { code: error.code });
        process.exit(1);
    }

    setDraining(false);

    if (runtimeConfig.mongoAuthMode === 'legacy-no-auth') {
        logger.warn('Conectando ao MongoDB com política explícita legacy-no-auth', {
            hosts: runtimeConfig.mongoHosts,
            database: runtimeConfig.mongoDatabase,
        });
    }

    const mongoOptions = {
        maxPoolSize: runtimeConfig.mongoMaxPoolSize,
        serverSelectionTimeoutMS: runtimeConfig.mongoServerSelectionTimeoutMs,
        socketTimeoutMS: runtimeConfig.mongoSocketTimeoutMs,
    };

    // Instalação anterior fica marcada como configurada já na primeira conexão e migra catálogo legado.
    mongoose.connection.once('connected', () => {
        isSetupCompleted().catch((err) => logger.error('Falha ao registrar o estado da configuração', { err }));
        getPlatformCatalog().catch((err) => logger.error('Falha ao migrar catálogo de plataformas na inicialização', { err }));
    });

    const mongoConnector = connectWithRetry({
        connect: () => mongoose.connect(runtimeConfig.mongoUri, mongoOptions),
        logger,
        context: {
            hosts: runtimeConfig.mongoHosts,
            database: runtimeConfig.mongoDatabase,
            authMode: runtimeConfig.mongoAuthMode,
            maxPoolSize: runtimeConfig.mongoMaxPoolSize,
        },
    });

    const server = app.listen(runtimeConfig.port, () => {
        logger.info('Backend rodando', {
            port: runtimeConfig.port,
            maxPoolSize: runtimeConfig.mongoMaxPoolSize,
            shutdownTimeoutMs: runtimeConfig.shutdownTimeoutMs,
        });
    });

    const stopQueueWorker = emailService.startQueueWorker();

    const shutdown = createGracefulShutdown({
        server,
        closeDatabase: async () => {
            if (mongoose.connection.readyState !== 0) {
                await mongoose.connection.close(false);
            }
        },
        setDraining,
        stopReconnect: () => {
            mongoConnector.stop();
            stopQueueWorker();
        },
        timeoutMs: runtimeConfig.shutdownTimeoutMs,
        logger,
    });

    process.once('SIGTERM', () => shutdown('SIGTERM'));
    process.once('SIGINT', () => shutdown('SIGINT'));

    return server;
};

if (require.main === module) start();

module.exports = { app, start };
