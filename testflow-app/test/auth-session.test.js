const assert = require('node:assert/strict');
const { after, before, describe, mock, test } = require('node:test');
const { createHash, randomBytes } = require('node:crypto');

const jwtSecret = randomBytes(32).toString('hex');
process.env.JWT_SECRET = jwtSecret;
process.env.SMTP_HOST = '';

const jwt = require('jsonwebtoken');
const request = require('supertest');
const User = require('../models/User');
const emailService = require('../services/emailService');
mock.method(emailService, 'sendResetPasswordEmail', async () => {});
const { app } = require('../server');
const { connectTo, dropAndDisconnect } = require('./support/database');

const randomPassword = () => `Senha@${randomBytes(8).toString('hex')}1`;

const createUserAndLogin = async ({ role = 'analyst', suffix = randomBytes(4).toString('hex') } = {}) => {
    const password = randomPassword();
    const user = await User.create({
        name: `Usuario ${suffix}`,
        username: `user.${suffix}`,
        email: `user.${suffix}@example.test`,
        password,
        role
    });
    const login = await request(app)
        .post('/api/auth/login')
        .send({ username: user.username, password });
    assert.equal(login.status, 200);
    return { user, password, token: login.body.token };
};

describe('revogação de sessão e distinção entre 401 e 403', () => {
    let admin;

    before(async () => {
        await connectTo('testflow-test-auth-session');
        admin = await createUserAndLogin({ role: 'admin', suffix: 'admin' });
    });

    after(dropAndDisconnect);

    describe('distinção entre falha de autenticação (401) e permissão insuficiente (403)', () => {
        test('token ausente, malformado, expirado ou sem versão de sessão devolve 401 com código', async () => {
            const target = await createUserAndLogin({ role: 'viewer' });
            const expiredToken = jwt.sign(
                {
                    userId: target.user._id,
                    username: target.user.username,
                    name: target.user.name,
                    role: target.user.role,
                    sessionVersion: 0
                },
                jwtSecret,
                { expiresIn: -10, algorithm: 'HS256' }
            );
            const legacyUnversionedToken = jwt.sign(
                {
                    userId: target.user._id,
                    username: target.user.username,
                    name: target.user.name,
                    role: target.user.role
                },
                jwtSecret,
                { expiresIn: '1h', algorithm: 'HS256' }
            );

            const missing = await request(app).get('/api/projects');
            const malformed = await request(app).get('/api/projects').set('Authorization', 'Bearer token.invalido.aqui');
            const expired = await request(app).get('/api/projects').set('Authorization', `Bearer ${expiredToken}`);
            const unversioned = await request(app).get('/api/projects').set('Authorization', `Bearer ${legacyUnversionedToken}`);

            assert.equal(missing.status, 401);
            assert.equal(missing.body.code, 'AUTH_TOKEN_MISSING');

            assert.equal(malformed.status, 401);
            assert.equal(malformed.body.code, 'AUTH_TOKEN_INVALID');

            assert.equal(expired.status, 401);
            assert.equal(expired.body.code, 'AUTH_SESSION_EXPIRED');

            assert.equal(unversioned.status, 401);
            assert.equal(unversioned.body.code, 'AUTH_SESSION_REVOKED');
        });

        test('usuário autenticado sem permissão recebe 403 e mantém a sessão válida', async () => {
            const viewer = await createUserAndLogin({ role: 'viewer' });

            const forbidden = await request(app)
                .get('/api/audit')
                .set('Authorization', `Bearer ${viewer.token}`);
            assert.equal(forbidden.status, 403);

            const allowed = await request(app)
                .get('/api/projects')
                .set('Authorization', `Bearer ${viewer.token}`);
            assert.equal(allowed.status, 200);
        });

        test('erro transitório de consulta ao banco responde 503 sem devolver 401 nem 403', async () => {
            const viewer = await createUserAndLogin({ role: 'viewer' });
            const findStub = mock.method(User, 'findById', () => {
                throw new Error('Falha transitória simulada');
            });

            try {
                const response = await request(app)
                    .get('/api/projects')
                    .set('Authorization', `Bearer ${viewer.token}`);
                assert.equal(response.status, 503);
                assert.equal(response.body.code, 'AUTH_SERVICE_UNAVAILABLE');
            } finally {
                findStub.mock.restore();
            }

            const recovered = await request(app)
                .get('/api/projects')
                .set('Authorization', `Bearer ${viewer.token}`);
            assert.equal(recovered.status, 200);
        });
    });

    describe('eventos que revogam tokens anteriores', () => {
        test('exclusão da conta revoga imediatamente tokens emitidos antes', async () => {
            const doomed = await createUserAndLogin({ role: 'analyst' });

            const beforeDelete = await request(app)
                .get('/api/projects')
                .set('Authorization', `Bearer ${doomed.token}`);
            assert.equal(beforeDelete.status, 200);

            const deleted = await request(app)
                .delete(`/api/users/${doomed.user._id}`)
                .set('Authorization', `Bearer ${admin.token}`);
            assert.equal(deleted.status, 200);

            const afterDelete = await request(app)
                .get('/api/projects')
                .set('Authorization', `Bearer ${doomed.token}`);
            assert.equal(afterDelete.status, 401);
            assert.equal(afterDelete.body.code, 'AUTH_SESSION_REVOKED');
        });

        test('alteração de perfil revoga o token antigo e impede uso de claims anteriores', async () => {
            const member = await createUserAndLogin({ role: 'admin' });

            const beforeDemote = await request(app)
                .get('/api/audit')
                .set('Authorization', `Bearer ${member.token}`);
            assert.equal(beforeDemote.status, 200);

            const demoted = await request(app)
                .put(`/api/users/${member.user._id}`)
                .set('Authorization', `Bearer ${admin.token}`)
                .send({ role: 'viewer' });
            assert.equal(demoted.status, 200);

            const withOldAdminToken = await request(app)
                .get('/api/audit')
                .set('Authorization', `Bearer ${member.token}`);
            assert.equal(withOldAdminToken.status, 401);
            assert.equal(withOldAdminToken.body.code, 'AUTH_SESSION_REVOKED');

            const relogin = await request(app)
                .post('/api/auth/login')
                .send({ username: member.user.username, password: member.password });
            assert.equal(relogin.status, 200);
            assert.equal(relogin.body.user.role, 'viewer');

            const withNewViewerToken = await request(app)
                .get('/api/audit')
                .set('Authorization', `Bearer ${relogin.body.token}`);
            assert.equal(withNewViewerToken.status, 403);
        });

        test('troca administrativa de senha revoga tokens antigos e limpa link de recuperação pendente', async () => {
            const member = await createUserAndLogin({ role: 'analyst' });
            const pendingResetToken = randomBytes(20).toString('hex');
            const hashedReset = createHash('sha256').update(pendingResetToken).digest('hex');
            await User.updateOne(
                { _id: member.user._id },
                { $set: { resetPasswordToken: hashedReset, resetPasswordExpires: new Date(Date.now() + 60_000) } }
            );

            const newPassword = randomPassword();
            const updated = await request(app)
                .put(`/api/users/${member.user._id}`)
                .set('Authorization', `Bearer ${admin.token}`)
                .send({ password: newPassword });
            assert.equal(updated.status, 200);

            const withOldToken = await request(app)
                .get('/api/projects')
                .set('Authorization', `Bearer ${member.token}`);
            assert.equal(withOldToken.status, 401);
            assert.equal(withOldToken.body.code, 'AUTH_SESSION_REVOKED');

            const pendingReset = await request(app)
                .get(`/api/auth/validate-reset-token/${pendingResetToken}`);
            assert.equal(pendingReset.status, 400);

            const relogin = await request(app)
                .post('/api/auth/login')
                .send({ username: member.user.username, password: newPassword });
            assert.equal(relogin.status, 200);
        });

        test('recuperação de senha revoga tokens anteriores ao concluir, mas solicitar recuperação não encerra sessão ativa', async () => {
            const member = await createUserAndLogin({ role: 'analyst' });

            const forgot = await request(app)
                .post('/api/auth/forgot-password')
                .send({ username: member.user.username, email: member.user.email });
            assert.equal(forgot.status, 200);

            // Solicitar recuperação sem concluir não derruba sessão legítima.
            const stillActive = await request(app)
                .get('/api/projects')
                .set('Authorization', `Bearer ${member.token}`);
            assert.equal(stillActive.status, 200);

            const rawResetToken = randomBytes(20).toString('hex');
            const hashedResetToken = createHash('sha256').update(rawResetToken).digest('hex');
            await User.updateOne(
                { _id: member.user._id },
                { $set: { resetPasswordToken: hashedResetToken, resetPasswordExpires: new Date(Date.now() + 60_000) } }
            );

            const newPassword = randomPassword();
            const reset = await request(app)
                .post('/api/auth/reset-password')
                .send({ token: rawResetToken, newPassword });
            assert.equal(reset.status, 200);

            const afterReset = await request(app)
                .get('/api/projects')
                .set('Authorization', `Bearer ${member.token}`);
            assert.equal(afterReset.status, 401);
            assert.equal(afterReset.body.code, 'AUTH_SESSION_REVOKED');

            const relogin = await request(app)
                .post('/api/auth/login')
                .send({ username: member.user.username, password: newPassword });
            assert.equal(relogin.status, 200);

            const withNewToken = await request(app)
                .get('/api/projects')
                .set('Authorization', `Bearer ${relogin.body.token}`);
            assert.equal(withNewToken.status, 200);
        });

        test('logout explícito revoga imediatamente o token no servidor', async () => {
            const member = await createUserAndLogin({ role: 'analyst' });

            const logoutResp = await request(app)
                .post('/api/auth/logout')
                .set('Authorization', `Bearer ${member.token}`);
            assert.equal(logoutResp.status, 200);

            const afterLogout = await request(app)
                .get('/api/projects')
                .set('Authorization', `Bearer ${member.token}`);
            assert.equal(afterLogout.status, 401);
            assert.equal(afterLogout.body.code, 'AUTH_SESSION_REVOKED');
        });
    });

    describe('preservação de sessões legítimas e contas sem campo de versão', () => {
        test('editar nome ou username mantendo o mesmo perfil e sem nova senha preserva a sessão ativa', async () => {
            const member = await createUserAndLogin({ role: 'analyst' });

            const renamed = await request(app)
                .put(`/api/users/${member.user._id}`)
                .set('Authorization', `Bearer ${admin.token}`)
                .send({
                    name: 'Nome Atualizado',
                    username: `${member.user.username}.novo`,
                    role: 'analyst',
                    password: ''
                });
            assert.equal(renamed.status, 200);

            const stillValid = await request(app)
                .get('/api/projects')
                .set('Authorization', `Bearer ${member.token}`);
            assert.equal(stillValid.status, 200);
        });

        test('conta pré-existente no banco sem sessionVersion consegue autenticar e ser revogada', async () => {
            const password = randomPassword();
            const created = await User.create({
                name: 'Conta Antiga',
                username: 'conta.antiga',
                email: 'conta.antiga@example.test',
                password,
                role: 'viewer'
            });
            await User.collection.updateOne({ _id: created._id }, { $unset: { sessionVersion: '' } });

            const login = await request(app)
                .post('/api/auth/login')
                .send({ username: 'conta.antiga', password });
            assert.equal(login.status, 200);

            const ok = await request(app)
                .get('/api/projects')
                .set('Authorization', `Bearer ${login.body.token}`);
            assert.equal(ok.status, 200);

            const updated = await request(app)
                .put(`/api/users/${created._id}`)
                .set('Authorization', `Bearer ${admin.token}`)
                .send({ role: 'analyst' });
            assert.equal(updated.status, 200);

            const revoked = await request(app)
                .get('/api/projects')
                .set('Authorization', `Bearer ${login.body.token}`);
            assert.equal(revoked.status, 401);
        });

        test('listagem de usuários não expõe sessionVersion nem tokens de redefinição', async () => {
            const list = await request(app)
                .get('/api/users/all')
                .set('Authorization', `Bearer ${admin.token}`);
            assert.equal(list.status, 200);
            assert.ok(list.body.length > 0);
            for (const entry of list.body) {
                assert.equal('sessionVersion' in entry, false);
                assert.equal('password' in entry, false);
                assert.equal('resetPasswordToken' in entry, false);
                assert.equal('resetPasswordExpires' in entry, false);
            }
        });
    });
});
