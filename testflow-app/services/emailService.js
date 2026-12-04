const { createHash, randomUUID } = require('node:crypto');
const mongoose = require('mongoose');
const nodemailer = require('nodemailer');
const PendingEmail = require('../models/PendingEmail');
const SystemConfig = require('../models/SystemConfig');
const User = require('../models/User');
const { logger } = require('../utils/logger');
require('dotenv').config({ quiet: true }); // o aviso do dotenv não é JSON

// Prazos curtos: o teste de configuração responde antes do limite do proxy.
const TIMEOUTS = { connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 20000 };

const MINUTE = 60000;
// Reserva de uma mensagem por um worker; se ele morrer, outro retoma depois deste prazo.
const LEASE_MS = 5 * MINUTE;
// Espera depois de cada falha; esgotada a lista, a mensagem é descartada.
const RETRY_DELAYS_MS = [1, 5, 30, 120, 720].map((minutes) => minutes * MINUTE);
const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;
const RESET_TTL_MS = 60 * MINUTE;
const MESSAGE_TTL_MS = 7 * 24 * 60 * MINUTE;
const QUEUE_INTERVAL_MS = 30000;

// Priority: DB > Env. As credenciais do ambiente valem só para o servidor do ambiente.
const resolveSettings = (saved = {}) => {
    const host = saved.host || process.env.SMTP_HOST;
    const env = host === process.env.SMTP_HOST ? process.env : {};
    const secure = saved.secure ?? (process.env.SMTP_SECURE === 'true');
    return {
        host,
        // A porta conferida na lista é a mesma usada na conexão.
        port: Number(saved.port || process.env.SMTP_PORT || (secure ? 465 : 587)),
        secure,
        user: saved.user || env.SMTP_USER,
        pass: saved.pass || env.SMTP_PASS,
        from: saved.from || process.env.EMAIL_FROM
    };
};

const serverId = ({ host, port }) => `${host}:${port}`.toLowerCase();

// Destinos definidos pelo operador; sem a lista, vale só o servidor do ambiente.
const allowedServers = () => {
    const listed = process.env.SMTP_ALLOWED_HOSTS?.trim();
    if (listed) return listed.split(',').map((entry) => entry.trim().toLowerCase());
    return process.env.SMTP_HOST ? [serverId(resolveSettings())] : [];
};

// Sem servidor não há conexão a barrar.
const isServerAllowed = (saved) => {
    const settings = resolveSettings(saved);
    return !settings.host || allowedServers().includes(serverId(settings));
};

const readSavedSettings = async () => (await SystemConfig.findOne({ key: 'email_settings' }))?.value;

// null quando não há servidor configurado ou ele está fora da lista.
const buildTransport = (saved) => {
    const { host, port, secure, user, pass, from } = resolveSettings(saved);
    if (!host || !isServerAllowed(saved)) return null;

    // Conexão sempre cifrada: TLS desde o início (secure) ou STARTTLS obrigatório. O certificado
    // é validado; uma CA própria entra por NODE_EXTRA_CA_CERTS.
    const options = { host, port, secure, requireTLS: true, logger: false, debug: false, ...TIMEOUTS };

    // Adiciona autenticação apenas se fornecida
    if (user) {
        options.auth = { user, pass };
    }

    return nodemailer.createTransport(options, { from: from || user || 'noreply@testflow.local' });
};

// Sem cache: cada envio usa a configuração salva agora, em qualquer worker.
const currentTransport = async () => {
    try {
        return buildTransport(await readSavedSettings());
    } catch (err) {
        logger.error('Email: falha ao ler a configuração SMTP', { err });
        return null;
    }
};

const failureReason = (error) => {
    if (['EAUTH', 'ENOAUTH'].includes(error.code)) return 'auth';
    if (['EENVELOPE', 'EMESSAGE'].includes(error.code)) return 'rejected';
    if (error.code === 'ETLS') return 'tls';
    if (error.code === 'ESOCKET' && /certificate|altnames|ssl|tls/i.test(error.message)) return 'tls';
    return 'connection';
};

// Não enfileira.
const sendTestEmail = async (to) => {
    const saved = await readSavedSettings();
    if (!isServerAllowed(saved)) return 'not_allowed';
    const transport = buildTransport(saved);
    if (!transport) return 'not_configured';
    try {
        await transport.sendMail({
            to,
            subject: 'Teste de configuração de e-mail - TestFlow',
            html: '<p>O servidor SMTP configurado no TestFlow aceitou esta mensagem de teste.</p>'
        });
        return 'accepted';
    } catch (err) {
        logger.error('Email: falha no envio de teste', { err });
        return failureReason(err);
    }
};

// Sem reserva vigente nem espera em curso; registros antigos não têm o campo.
const due = () => ({ nextAttemptAt: { $not: { $gt: new Date() } } });

const newClaim = () => ({ claimId: randomUUID(), nextAttemptAt: new Date(Date.now() + LEASE_MS), lastAttempt: new Date() });

// Redefinição vence antes das demais mensagens.
const expired = () => {
    const olderThan = (ms) => ({ $lt: new Date(Date.now() - ms) });
    return [{ type: 'reset', createdAt: olderThan(RESET_TTL_MS) }, { createdAt: olderThan(MESSAGE_TTL_MS) }];
};

// Atômico: dois workers nunca reservam a mesma mensagem, e a vencida não é reservada.
const claimNext = () => PendingEmail.findOneAndUpdate(
    { ...due(), attempts: { $lt: MAX_ATTEMPTS }, $nor: expired() },
    { $set: newClaim(), $inc: { attempts: 1 } },
    { new: true, sort: { nextAttemptAt: 1, createdAt: 1 } }
);

const releaseAfterFailure = async ({ _id, claimId, attempts }, error) => {
    const claimed = { _id, claimId };
    if (attempts >= MAX_ATTEMPTS) return PendingEmail.deleteOne(claimed);
    return PendingEmail.updateOne(claimed, {
        $set: { status: 'failed', errorLog: error.message, nextAttemptAt: new Date(Date.now() + RETRY_DELAYS_MS[attempts - 1]) },
        $unset: { claimId: 1 }
    });
};

// 'accepted' é o aceite do servidor SMTP, não a entrega na caixa de entrada.
const deliver = async (transport, message) => {
    const { _id, to, subject, html, type } = message;
    try {
        await transport.sendMail({ to, subject, html });
    } catch (err) {
        logger.error('Email: falha no envio, mensagem na fila', { type, err });
        await releaseAfterFailure(message, err)
            .catch((error) => logger.error('Email: falha ao reagendar', { type, err: error }));
        return 'pending';
    }
    logger.info('Email enviado', { type });
    // A mensagem leva link de acesso: aceita, não fica guardada. Se a remoção falhar, há reenvio
    // quando a reserva expirar.
    await PendingEmail.deleteOne({ _id })
        .catch((err) => logger.error('Email: aceito, mas não removido da fila', { type, err }));
    return 'accepted';
};

// Gravada e reservada antes do envio: se o processo cair no meio, a fila retoma.
const sendEmail = async (to, subject, html, type = 'generic') => {
    const transport = await currentTransport();
    const claim = transport ? { ...newClaim(), attempts: 1 } : {};
    const message = await PendingEmail.create({ to, subject, html, type, ...claim });
    if (!transport) {
        logger.warn('Email: sem servidor SMTP utilizável, mensagem na fila', { type });
        return 'pending';
    }
    return deliver(transport, message);
};

const sendInviteEmail = async (to, username, name, setupLink) => {
    const subject = 'Bem-vindo ao TestFlow - Ative sua conta';
    const firstName = name.split(' ')[0];

    const html = `
    <!DOCTYPE html>
    <html>
    <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Bem-vindo ao TestFlow</title>
        <!--[if mso]>
        <style>
            table {border-collapse: collapse;}
            td,th,div,p,a,h1,h2,h3,h4,h5,h6 {font-family: "Segoe UI", sans-serif;}
        </style>
        <![endif]-->
    </head>
    <body style="margin: 0; padding: 0; background-color: #f4f4f5; font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif;">
        <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #f4f4f5;">
            <tr>
                <td align="center" style="padding: 40px 0;">
                    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="600" style="background-color: #ffffff; border-radius: 8px; overflow: hidden; box-shadow: 0 4px 6px rgba(0, 0, 0, 0.1);">
                        <!-- Header -->
                        <tr>
                            <td align="center" style="background-color: #2563eb; padding: 30px;">
                                <h1 style="color: #ffffff; margin: 0; font-size: 24px; font-weight: 600;">Bem-vindo ao TestFlow, ${firstName}!</h1>
                            </td>
                        </tr>
                        <!-- Body -->
                        <tr>
                            <td style="padding: 40px 30px;">
                                <p style="font-size: 16px; color: #333333; margin: 0 0 20px 0;">Olá <strong>${name}</strong>,</p>
                                <p style="font-size: 16px; color: #333333; margin: 0 0 20px 0;">Sua conta foi criada com sucesso na plataforma de gestão de testes.</p>
                                
                                <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #f8fafc; border-radius: 6px; margin-bottom: 30px;">
                                    <tr>
                                        <td style="padding: 15px; text-align: center;">
                                            <p style="margin: 0; font-size: 14px; color: #64748b;">Seu usuário de acesso:</p>
                                            <p style="margin: 5px 0 0 0; font-size: 18px; font-weight: bold; color: #0f172a;">${username}</p>
                                        </td>
                                    </tr>
                                </table>

                                <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
                                    <tr>
                                        <td align="center" style="padding-bottom: 30px;">
                                            <!--[if mso]>
                                            <v:roundrect xmlns:v="urn:schemas-microsoft-com:vml" xmlns:w="urn:schemas-microsoft-com:office:word" href="${setupLink}" style="height:48px;v-text-anchor:middle;width:240px;" arcsize="10%" stroke="f" fillcolor="#2563eb">
                                            <w:anchorlock/>
                                            <center>
                                            <![endif]-->
                                                <a href="${setupLink}" style="background-color: #2563eb; color: #ffffff; display: inline-block; font-family: sans-serif; font-size: 16px; font-weight: bold; line-height: 48px; text-align: center; text-decoration: none; width: 240px; border-radius: 6px; -webkit-text-size-adjust: none;">
                                                    Definir Senha e Acessar
                                                </a>
                                            <!--[if mso]>
                                            </center>
                                            </v:roundrect>
                                            <![endif]-->
                                        </td>
                                    </tr>
                                </table>
                                
                                <p style="font-size: 14px; color: #64748b; margin: 0;">Este link é exclusivo para a configuração inicial da sua conta e expira em breve.</p>
                            </td>
                        </tr>
                        <!-- Footer -->
                        <tr>
                            <td style="background-color: #f8fafc; padding: 20px; text-align: center; border-top: 1px solid #e2e8f0;">
                                <p style="margin: 0; font-size: 12px; color: #94a3b8;">TestFlow Quality Management - Developed by João Victor Melo</p>
                            </td>
                        </tr>
                    </table>
                </td>
            </tr>
        </table>
    </body>
    </html>
    `;
    return sendEmail(to, subject, html, 'invite');
};

// O usuário tem só letras, números e ponto: dispensa escape no HTML.
const sendLoginChangedEmail = async (to, username) => {
    const html = `
        <p>O seu usuário de acesso ao TestFlow mudou para <strong>${username}</strong>.</p>
        <p>Use o novo usuário no próximo login.</p>`;
    return sendEmail(to, 'Seu usuário de acesso mudou - TestFlow', html, 'login-changed');
};

const sendResetPasswordEmail = async (to, name, resetLink) => {
    const subject = 'Recuperação de Senha - TestFlow';

    const html = `
    <!DOCTYPE html>
    <html>
    <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Recuperação de Senha</title>
        <!--[if mso]>
        <style>
            table {border-collapse: collapse;}
            td,th,div,p,a,h1,h2,h3,h4,h5,h6 {font-family: "Segoe UI", sans-serif;}
        </style>
        <![endif]-->
    </head>
    <body style="margin: 0; padding: 0; background-color: #f4f4f5; font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif;">
        <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #f4f4f5;">
            <tr>
                <td align="center" style="padding: 40px 0;">
                    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="600" style="background-color: #ffffff; border-radius: 8px; overflow: hidden; box-shadow: 0 4px 6px rgba(0, 0, 0, 0.1);">
                        <!-- Header -->
                        <tr>
                            <td align="center" style="background-color: #dc2626; padding: 30px;">
                                <h1 style="color: #ffffff; margin: 0; font-size: 24px; font-weight: 600;">Recuperação de Senha</h1>
                            </td>
                        </tr>
                        <!-- Body -->
                        <tr>
                            <td style="padding: 40px 30px;">
                                <p style="font-size: 16px; color: #333333; margin: 0 0 20px 0;">Olá <strong>${name || 'Usuário'}</strong>,</p>
                                <p style="font-size: 16px; color: #333333; margin: 0 0 30px 0;">Recebemos uma solicitação para redefinir a senha da sua conta no TestFlow.</p>
                                
                                <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
                                    <tr>
                                        <td align="center" style="padding-bottom: 30px;">
                                            <!--[if mso]>
                                            <v:roundrect xmlns:v="urn:schemas-microsoft-com:vml" xmlns:w="urn:schemas-microsoft-com:office:word" href="${resetLink}" style="height:48px;v-text-anchor:middle;width:200px;" arcsize="10%" stroke="f" fillcolor="#dc2626">
                                            <w:anchorlock/>
                                            <center>
                                            <![endif]-->
                                                <a href="${resetLink}" style="background-color: #dc2626; color: #ffffff; display: inline-block; font-family: sans-serif; font-size: 16px; font-weight: bold; line-height: 48px; text-align: center; text-decoration: none; width: 200px; border-radius: 6px; -webkit-text-size-adjust: none;">
                                                    Redefinir Senha
                                                </a>
                                            <!--[if mso]>
                                            </center>
                                            </v:roundrect>
                                            <![endif]-->
                                        </td>
                                    </tr>
                                </table>
                                
                                <p style="font-size: 14px; color: #64748b; margin: 0 0 10px 0;">Este link expira em 1 hora.</p>
                                <p style="font-size: 14px; color: #64748b; margin: 0;">Se você não solicitou esta alteração, por favor ignore este email.</p>
                            </td>
                        </tr>
                        <!-- Footer -->
                        <tr>
                            <td style="background-color: #f8fafc; padding: 20px; text-align: center; border-top: 1px solid #e2e8f0;">
                                <p style="margin: 0; font-size: 12px; color: #94a3b8;">TestFlow Quality Management - Developed by João Victor Melo</p>
                            </td>
                        </tr>
                    </table>
                </td>
            </tr>
        </table>
    </body>
    </html>
    `;
    return sendEmail(to, subject, html, 'reset');
};

// Convite e redefinição só são reenviados enquanto o link ainda abre a conta.
const hasLiveLink = async ({ type, html }) => {
    if (type !== 'invite' && type !== 'reset') return true;
    const token = html.match(/href="[^"]*\/reset-password\/([a-f0-9]+)"/)?.[1];
    return Boolean(token && await User.exists({
        resetPasswordToken: createHash('sha256').update(token).digest('hex'),
        resetPasswordExpires: { $gt: new Date() }
    }));
};

const purgeQueue = () => PendingEmail.deleteMany({
    $or: [{ status: 'sent' }, ...expired(), { attempts: { $gte: MAX_ATTEMPTS }, ...due() }]
});

const processQueue = async () => {
    await purgeQueue();

    for (let transport = await currentTransport(); transport; transport = await currentTransport()) {
        const message = await claimNext();
        if (!message) return;
        if (await hasLiveLink(message)) {
            await deliver(transport, message);
        } else {
            await PendingEmail.deleteOne({ _id: message._id });
            logger.info('Email descartado da fila: o link não vale mais', { type: message.type });
        }
    }
};

// Configuração salva: o que aguardava nova tentativa sai já; o que está em envio não é tocado.
const flushQueue = async () => {
    await PendingEmail.updateMany({ claimId: null }, { $set: { nextAttemptAt: new Date() } });
    await processQueue();
};

// Um por processo web; a reserva atômica coordena todos. Devolve a função que o para.
const startQueueWorker = (intervalMs = QUEUE_INTERVAL_MS) => {
    let running = false;
    const timer = setInterval(async () => {
        if (running || mongoose.connection.readyState !== 1) return;
        running = true;
        try {
            await processQueue();
        } catch (err) {
            logger.error('Email: falha ao processar a fila', { err });
        } finally {
            running = false;
        }
    }, intervalMs);
    timer.unref();
    return () => clearInterval(timer);
};

module.exports = { isServerAllowed, sendInviteEmail, sendLoginChangedEmail, sendResetPasswordEmail, sendTestEmail, flushQueue, processQueue, startQueueWorker };
