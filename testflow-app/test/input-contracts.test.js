const assert = require('node:assert/strict');
const { after, before, describe, test } = require('node:test');
const mongoose = require('mongoose');
const { call, createCatalog, createProfiles } = require('./support/api');
const { connectTo, dropAndDisconnect } = require('./support/database');
const AuditLog = require('../models/AuditLog');
const Demanda = require('../models/Demanda');
const Project = require('../models/Project');
const Scenario = require('../models/Scenario');
const User = require('../models/User');

const operator = { $ne: null };
// O findById passa por findOne; aqui interessam só as buscas por outros campos.
const lookups = (findOne) => findOne.mock.calls.map((query) => query.arguments[0]).filter((filter) => !filter._id);

describe('contratos de entrada e projeção de contas', () => {
    let admin;
    let analyst;
    let viewer;

    before(async () => {
        await connectTo('testflow-test-input-contracts');
        ({ admin, analyst, viewer } = await createProfiles());
    });

    after(dropAndDisconnect);

    const refused = async (pending, label) => {
        const response = await pending;
        assert.equal(response.status, 400, label);
        return response.body.message;
    };

    describe('autenticação', () => {
        test('login só aceita usuário e senha em texto, sem consultar com outro tipo', async (t) => {
            const findOne = t.mock.method(User, 'findOne');
            const bodies = [
                { username: operator, password: 'x' },
                { username: ['fixture.admin'], password: 'x' },
                { username: 'fixture.admin', password: operator },
                { username: 'fixture.admin' },
                { username: 'fixture.admin', password: 'x', role: 'admin' }
            ];
            for (const body of bodies) {
                await refused(call('post', '/api/auth/login').send(body), JSON.stringify(body));
            }
            assert.equal(findOne.mock.callCount(), 0);
        });

        test('recuperação recusa objetos e campos extras antes de consultar', async (t) => {
            const findOne = t.mock.method(User, 'findOne');
            const forgot = (body) => call('post', '/api/auth/forgot-password').send(body);

            await refused(forgot({ username: operator, email: 'a@example.test' }));
            await refused(forgot({ username: 'a', email: operator }));
            await refused(forgot({ username: 'a', email: 'a@example.test', role: 'admin' }));
            await refused(call('post', '/api/auth/reset-password')
                .send({ token: 'abc', newPassword: 'senha-sintetica-2', role: 'admin' }));
            assert.equal(findOne.mock.callCount(), 0);
        });
    });

    describe('contas', () => {
        before(() => User.updateOne(
            { _id: viewer.user._id },
            { resetPasswordToken: 'a'.repeat(64), resetPasswordExpires: new Date(Date.now() + 60000) }
        ));

        const fieldsOf = async (url, token) => {
            const response = await call('get', url, token);
            assert.equal(response.status, 200);
            assert.ok(response.body.length >= 3);
            return [...new Set(response.body.flatMap((account) => Object.keys(account)))].sort();
        };

        test('cada perfil recebe só os campos que usa', async () => {
            for (const url of ['/api/users', '/api/users/all']) {
                assert.deepEqual(await fieldsOf(url, admin.token), ['_id', 'email', 'name', 'role', 'username']);
                assert.deepEqual(await fieldsOf(url, analyst.token), ['_id', 'name', 'role', 'username']);
                assert.equal((await call('get', url, viewer.token)).status, 403);
                assert.equal((await call('get', url)).status, 401);
            }
        });

        test('a auditoria não devolve senha nem dados de recuperação de registros antigos', async () => {
            const secrets = { password: 'hash', resetPasswordToken: 'token', resetPasswordExpires: new Date() };
            const entry = await AuditLog.create({
                action: 'UPDATE', entity: 'User', entityId: viewer.user._id, user: admin.user._id,
                details: { old: { name: 'Antes', ...secrets }, new: { name: 'Depois', ...secrets } }
            });

            const response = await call('get', '/api/audit?menu=User', admin.token);

            const listed = response.body.data.find((item) => item._id === entry._id.toString());
            assert.deepEqual(listed.details, { old: { name: 'Antes' }, new: { name: 'Depois' } });
        });

        test('registro e edição recusam objetos e campos extras antes de consultar', async (t) => {
            const url = `/api/users/${viewer.user._id}`;
            const before = await User.find().sort({ _id: 1 }).lean();
            const findOne = t.mock.method(User, 'findOne');
            const person = { name: 'Nova Pessoa', email: 'nova.pessoa@example.test' };
            const cases = [
                ['post', '/api/auth/register', { ...person, email: operator }],
                ['post', '/api/auth/register', { ...person, name: ['x'] }],
                ['post', '/api/auth/register', { ...person, sessionVersion: 5 }],
                ['put', url, { email: operator }],
                ['put', url, { password: 12345678 }],
                ['put', url, { resetPasswordToken: 'x' }]
            ];

            for (const [method, route, body] of cases) {
                await refused(call(method, route, admin.token).send(body), `${route} ${JSON.stringify(body)}`);
                assert.equal((await call(method, route, analyst.token).send(body)).status, 403);
                assert.equal((await call(method, route).send(body)).status, 401);
            }
            assert.equal(await refused(call('put', '/api/users/nao-e-id', admin.token).send({})), 'Identificador inválido.');
            assert.deepEqual(lookups(findOne), []);
            assert.deepEqual(await User.find().sort({ _id: 1 }).lean(), before);
        });

        test('a importação recusa a linha fora do contrato sem consultar com ela e segue as demais', async (t) => {
            const url = '/api/users/import';
            const findOne = t.mock.method(User, 'findOne');
            const good = { name: 'Linha Certa', email: 'linha.certa@example.test', role: 'viewer' };
            const rows = [
                null,
                'texto',
                { name: 'Objeto', email: operator },
                { name: 'Extra', email: 'extra@example.test', password: 'x' },
                good
            ];

            const response = await call('post', url, admin.token).send({ users: rows });

            assert.equal(response.status, 200);
            assert.deepEqual([response.body.results.success, response.body.results.failed], [1, 4]);
            assert.deepEqual(lookups(findOne).filter((filter) => 'email' in filter), [{ email: good.email }]);
            assert.equal(await User.exists({ email: 'extra@example.test' }), null);
            await refused(call('post', url, admin.token).send({ users: [good], extra: true }));
            await refused(call('post', url, admin.token).send({ users: 'x' }));
            assert.equal((await call('post', url, analyst.token).send({ users: rows })).status, 403);
        });

        test('o relatório da importação identifica a linha sem devolver o resto do que foi enviado', async () => {
            const secrets = { password: 'enviada', resetPasswordToken: 'enviado', resetPasswordExpires: '2030-01-01' };
            const rows = [
                { name: 'Com Extra', email: 'com.extra@example.test', role: 'viewer', ...secrets },
                { name: 'Sem Email', username: 'sem.email' },
                { name: 'Promovida', email: 'promovida@example.test', role: 'admin' },
                { name: 'Repetida', email: viewer.user.email },
                { name: 'Aninhada', email: secrets }
            ];

            const response = await call('post', '/api/users/import', admin.token).send({ users: rows });

            const { details } = response.body.results;
            assert.deepEqual(details.map(({ error, ...row }) => row), [ // eslint-disable-line no-unused-vars
                { line: 1, name: 'Com Extra', email: 'com.extra@example.test', role: 'viewer' },
                { line: 2, name: 'Sem Email' },
                { line: 3, name: 'Promovida', email: 'promovida@example.test', role: 'admin' },
                { line: 4, name: 'Repetida', email: viewer.user.email },
                { line: 5, name: 'Aninhada' }
            ]);
            assert.ok(details.every((row) => row.error));
        });

        test('exclusão com corpo é recusada e o registro continua lá', async () => {
            const { project, demanda, scenario } = await createCatalog('corpo');
            const evidenceId = new mongoose.Types.ObjectId();
            await Demanda.updateOne({ _id: demanda._id }, { evidences: [{ _id: evidenceId, filename: 'a.png' }] });
            const targets = [
                [`/api/users/${viewer.user._id}`, admin, () => User.exists({ _id: viewer.user._id })],
                [`/api/projects/${project._id}`, analyst, () => Project.exists({ _id: project._id })],
                [`/api/demandas/${demanda._id}`, analyst, () => Demanda.exists({ _id: demanda._id })],
                [`/api/scenarios/${scenario._id}`, analyst, () => Scenario.exists({ _id: scenario._id })],
                [`/api/demandas/${demanda._id}/evidence/${evidenceId}`, analyst,
                    () => Demanda.exists({ 'evidences._id': evidenceId })]
            ];

            for (const [url, profile, stillThere] of targets) {
                await refused(call('delete', url, profile.token).send({ force: true }), url);
                assert.ok(await stillThere(), url);
                assert.equal((await call('delete', url).send({ force: true })).status, 401, url);
            }
        });

        test('exclusão recusa identificador inválido sem eco do valor', async () => {
            const message = await refused(call('delete', '/api/users/nao-e-id', admin.token));
            assert.equal(message, 'Identificador inválido.');
            assert.equal((await call('delete', '/api/users/nao-e-id', analyst.token)).status, 403);
        });
    });

    describe('projeto, demanda e cenário', () => {
        const demandaBody = (project, extra = {}) => ({ demandaId: 'C-1', nome: 'Contrato', project, ...extra });
        const scenarioBody = (demanda, extra = {}) => ({
            title: 'Contrato', description: 'Descrição', steps: ['Passo'], expectedResult: 'Ok', demanda, ...extra
        });
        const counts = () => Promise.all([Project, Demanda, Scenario].map((model) => model.countDocuments()));
        const catalogNames = async () => (await mongoose.connection.collection('tags').countDocuments());

        test('criação recusa campo desconhecido ou de outro tipo sem gravar nada', async () => {
            const { project, demanda } = await createCatalog('criacao');
            const before = await counts();
            const tags = await catalogNames();
            const cases = [
                ['/api/projects', { title: 'P', owner: 'x' }],
                ['/api/projects', { title: operator }],
                ['/api/projects', { title: 'P', tags: ['nova'], servers: [operator] }],
                ['/api/projects', { title: 'P', sourceId: operator }],
                ['/api/demandas', demandaBody(project._id, { evidences: [] })],
                ['/api/demandas', demandaBody(operator)],
                ['/api/demandas', demandaBody(project._id, { sourceId: operator })],
                ['/api/demandas', demandaBody(project._id, { tempoEstimado: -1 })],
                ['/api/demandas', demandaBody(project._id, { tempoEstimado: '2' })],
                ['/api/demandas', demandaBody(project._id, { linkDemanda: ['x'] })],
                ['/api/scenarios', scenarioBody(demanda._id, { status: 'Passou' })],
                ['/api/scenarios', scenarioBody('nao-e-id')],
                ['/api/scenarios', scenarioBody(demanda._id, { steps: [] })],
                ['/api/scenarios', scenarioBody(demanda._id, { steps: ['', '  '] })],
                ['/api/scenarios', scenarioBody(demanda._id, { steps: 'Passo' })]
            ];
            for (const [url, body] of cases) {
                await refused(call('post', url, analyst.token).send(body), `${url} ${JSON.stringify(body)}`);
                assert.equal((await call('post', url, viewer.token).send(body)).status, 403, url);
                assert.equal((await call('post', url).send(body)).status, 401, url);
            }
            assert.deepEqual(await counts(), before);
            assert.equal(await catalogNames(), tags);
        });

        test('edição de cenário não muda vínculo, resultado nem campo desconhecido', async () => {
            const { demanda, scenario } = await createCatalog('edicao');
            const other = await createCatalog('edicao-outra');
            const url = `/api/scenarios/${scenario._id}`;
            const before = await Scenario.findById(scenario._id).lean();

            for (const body of [{ demanda: other.demanda._id }, { status: 'Passou' }, { mantisLink: 'x' },
                { createdAt: new Date(0) }, { $set: { title: 'x' } }, { steps: [''] }, { title: operator }]) {
                await refused(call('put', url, analyst.token).send(body), JSON.stringify(body));
                assert.equal((await call('put', url, viewer.token).send(body)).status, 403);
            }
            assert.deepEqual(await Scenario.findById(scenario._id).lean(), before);

            // O formulário reenvia o vínculo atual junto com os campos editados.
            const edited = await call('put', url, analyst.token).send({ title: 'Novo', demanda: demanda._id });
            assert.equal(edited.status, 200);
            assert.equal(edited.body.title, 'Novo');
            assert.deepEqual(edited.body.steps, ['Passo 1']);
        });

        test('edição de demanda preserva o que não foi enviado e não troca de projeto', async () => {
            const { project, demanda } = await createCatalog('preserva-demanda');
            const other = await createCatalog('preserva-outra');
            const url = `/api/demandas/${demanda._id}`;
            const responsavel = new mongoose.Types.ObjectId();
            await Demanda.updateOne({ _id: demanda._id }, { tempoEstimado: 3, responsaveis: [responsavel] });

            await refused(call('put', url, analyst.token).send({ nome: 'x', project: other.project._id }));
            await refused(call('put', url, analyst.token).send({ nome: 'x', evidences: [] }));
            const edited = await call('put', url, analyst.token).send({ nome: 'Renomeada', project: project._id });

            assert.equal(edited.status, 200);
            const stored = await Demanda.findById(demanda._id).lean();
            assert.equal(stored.nome, 'Renomeada');
            assert.equal(stored.tempoEstimado, 3);
            assert.deepEqual(stored.responsaveis.map(String), [responsavel.toString()]);
            assert.equal(stored.project.toString(), project._id.toString());
        });

        test('edição de projeto preserva o que não foi enviado', async () => {
            const { project } = await createCatalog('preserva-projeto');
            const reference = new mongoose.Types.ObjectId();
            await Project.updateOne({ _id: project._id }, { responsaveis: [reference], tags: [reference] });

            const edited = await call('put', `/api/projects/${project._id}`, analyst.token).send({ title: 'Renomeado' });

            assert.equal(edited.status, 200);
            const stored = await Project.findById(project._id).lean();
            assert.deepEqual(stored.responsaveis.map(String), [reference.toString()]);
            assert.deepEqual(stored.tags.map(String), [reference.toString()]);
            await refused(call('put', `/api/projects/${project._id}`, analyst.token).send({ sourceId: project._id }));
        });

        test('mudança de resultado recusa campos extras', async () => {
            const { scenario } = await createCatalog('resultado');
            const url = `/api/scenarios/${scenario._id}/status`;

            await refused(call('patch', url, analyst.token).send({ status: 'Passou', title: 'x' }));
            await refused(call('patch', url, analyst.token).send({ status: operator }));
            assert.equal((await call('patch', url, viewer.token).send({ status: 'Passou' })).status, 403);
            assert.equal((await Scenario.findById(scenario._id).lean()).status, 'Aguardando');
        });

        test('identificador inválido na rota é recusado depois da autorização', async () => {
            const routes = [
                ['put', '/api/projects/nao-e-id'], ['delete', '/api/projects/nao-e-id'],
                ['put', '/api/demandas/nao-e-id'], ['delete', '/api/demandas/nao-e-id'],
                ['get', '/api/scenarios/nao-e-id'], ['put', '/api/scenarios/nao-e-id'],
                ['delete', '/api/scenarios/nao-e-id'], ['patch', '/api/scenarios/nao-e-id/status']
            ];
            for (const [method, url] of routes) {
                assert.equal(await refused(call(method, url, analyst.token), url), 'Identificador inválido.');
                assert.equal((await call(method, url)).status, 401, url);
            }
        });

        test('filtros de consulta recusam valor repetido ou identificador inválido', async () => {
            const { project, demanda } = await createCatalog('filtros');
            const urls = [
                '/api/demandas?projectId=nao-e-id',
                `/api/demandas?projectId=${project._id}&projectId=${project._id}`,
                `/api/scenarios?demandaId=${demanda._id}&demandaId=${demanda._id}`,
                '/api/stats?projectId=nao-e-id',
                '/api/stats?responsavelId=nao-e-id'
            ];
            for (const url of urls) {
                await refused(call('get', url, viewer.token), url);
                assert.equal((await call('get', url)).status, 401, url);
            }
            for (const query of ['action=CREATE&action=DELETE', 'user=a&user=b', 'startDate=1&startDate=2']) {
                await refused(call('get', `/api/audit?${query}`, admin.token), query);
                assert.equal((await call('get', `/api/audit?${query}`, analyst.token)).status, 403);
            }
        });

        test('a busca de auditoria por usuário trata o texto como literal', async () => {
            const response = await call('get', '/api/audit?user=(', admin.token);

            assert.equal(response.status, 200);
            assert.equal(response.body.total, 0);
        });
    });
});
