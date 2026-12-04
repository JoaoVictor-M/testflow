const nodemailer = require('nodemailer');
const SystemConfig = require('../models/SystemConfig');
const { logger } = require('../utils/logger');
require('dotenv').config({ quiet: true }); // o aviso do dotenv não é JSON

let transporter = null;

// Prazos curtos: o teste de configuração responde antes do limite do proxy.
const TIMEOUTS = { connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 20000 };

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

const createTransporter = async () => {
    try {
        transporter = buildTransport(await readSavedSettings());
        if (transporter) logger.info('Email: transporter inicializado');
        else logger.warn('Email: servidor SMTP não configurado ou fora da lista permitida, nada será enviado');
    } catch (err) {
        logger.error('Email: falha ao inicializar o transporter', { err });
    }
};

const getTransporter = async () => {
    if (!transporter) await createTransporter();
    return transporter;
};

const failureReason = (error) => {
    if (['EAUTH', 'ENOAUTH'].includes(error.code)) return 'auth';
    if (['EENVELOPE', 'EMESSAGE'].includes(error.code)) return 'rejected';
    if (error.code === 'ETLS') return 'tls';
    if (error.code === 'ESOCKET' && /certificate|altnames|ssl|tls/i.test(error.message)) return 'tls';
    return 'connection';
};

// Usa a configuração salva agora, sem o cache do processo. Não enfileira.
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

const PendingEmail = require('../models/PendingEmail');

const sendEmail = async (to, subject, html, type = 'generic') => {
    const transport = await getTransporter();

    // Internal function to attempt sending
    const attemptSend = async () => {
        if (!transport) throw new Error('Transporter not initialized');
        await transport.sendMail({ to, subject, html });
    };

    try {
        await attemptSend();
        logger.info('Email enviado', { type });
    } catch (error) {
        logger.error('Email: falha no envio, salvando na fila', { type, err: error });

        // Queue the email
        await PendingEmail.create({
            to,
            subject,
            html,
            type,
            status: 'pending',
            errorLog: error.message
        });
    }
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
    await sendEmail(to, subject, html, 'invite');
};

// O usuário tem só letras, números e ponto: dispensa escape no HTML.
const sendLoginChangedEmail = async (to, username) => {
    const html = `
        <p>O seu usuário de acesso ao TestFlow mudou para <strong>${username}</strong>.</p>
        <p>Use o novo usuário no próximo login.</p>`;
    await sendEmail(to, 'Seu usuário de acesso mudou - TestFlow', html, 'login-changed');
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
    await sendEmail(to, subject, html, 'reset');
};

const processQueue = async () => {
    const transport = await getTransporter();

    if (!transport) {
        logger.warn('Email: fila não processada, transporter não está pronto');
        return;
    }

    // A mensagem leva link de acesso: depois de enviada, não fica guardada.
    await PendingEmail.deleteMany({ status: 'sent' });

    const pendingEmails = await PendingEmail.find({ status: { $in: ['pending', 'failed'] }, attempts: { $lt: 5 } });

    if (pendingEmails.length === 0) {
        return;
    }

    logger.info('Email: processando a fila', { pending: pendingEmails.length });

    for (const email of pendingEmails) {
        try {
            await transport.sendMail({
                to: email.to,
                subject: email.subject,
                html: email.html
            });

            await email.deleteOne();
            logger.info('Email da fila enviado', { type: email.type });
        } catch (err) {
            email.status = 'failed';
            email.attempts += 1;
            email.lastAttempt = Date.now();
            email.errorLog = err.message;
            await email.save();
            logger.error('Email da fila: falha no envio', { type: email.type, err });
        }
    }
};

const reloadConfig = async () => {
    await createTransporter();
    // Trigger queue processing on config reload
    processQueue();
};

module.exports = { isServerAllowed, sendInviteEmail, sendLoginChangedEmail, sendResetPasswordEmail, sendTestEmail, reloadConfig, processQueue };
