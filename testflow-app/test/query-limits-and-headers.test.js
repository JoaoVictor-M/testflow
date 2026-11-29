const assert = require('node:assert/strict');
const { after, before, describe, test } = require('node:test');
const { randomBytes } = require('node:crypto');

process.env.JWT_SECRET = randomBytes(32).toString('hex');

const jwt = require('jsonwebtoken');
const request = require('supertest');
const { app } = require('../server');
const User = require('../models/User');
const Project = require('../models/Project');
const Tag = require('../models/Tag');
const Responsavel = require('../models/Responsavel');
const Version = require('../models/Version');
const Server = require('../models/Server');
const Demanda = require('../models/Demanda');
const Scenario = require('../models/Scenario');
const AuditLog = require('../models/AuditLog');
const { connectTo, dropAndDisconnect } = require('./support/database');

const makeToken = (user) => jwt.sign(
    { userId: user._id.toString(), role: user.role, sessionVersion: user.sessionVersion || 0 },
    process.env.JWT_SECRET,
    { expiresIn: '1h' }
);

describe('cabeçalhos de segurança da API', () => {
    test('CSP da API não permite unsafe-inline, unsafe-eval ou curingas', async () => {
        const response = await request(app).get('/health');
        const csp = response.headers['content-security-policy'] || '';

        assert.equal(response.status, 200);
        assert.equal(csp.includes("'unsafe-inline'"), false, `CSP não deve conter unsafe-inline: ${csp}`);
        assert.equal(csp.includes("'unsafe-eval'"), false, `CSP não deve conter unsafe-eval: ${csp}`);
        assert.equal(/(?:^|[\s;])\*(?:$|[\s;])/.test(csp), false, `CSP não deve conter curinga *: ${csp}`);
        assert.match(csp, /default-src 'none'/);
        assert.match(csp, /connect-src 'self'/);
        assert.equal(response.headers['x-content-type-options'], 'nosniff');
        assert.match(response.headers['permissions-policy'] || '', /geolocation=\(\)/);
    });
});

describe('índices de consultas frequentes', () => {
    test('Demanda, Scenario e AuditLog declaram índices para filtros e ordenação', () => {
        const demandaIndexes = Demanda.schema.indexes().map(([spec]) => spec);
        const scenarioIndexes = Scenario.schema.indexes().map(([spec]) => spec);
        const auditIndexes = AuditLog.schema.indexes().map(([spec]) => spec);

        assert.ok(demandaIndexes.some((spec) => spec.project === 1), 'Demanda deve indexar project');
        assert.ok(
            scenarioIndexes.some((spec) => spec.demanda === 1 && spec.createdAt === 1),
            'Scenario deve indexar demanda + createdAt'
        );
        assert.ok(auditIndexes.some((spec) => spec.createdAt === -1), 'AuditLog deve indexar createdAt');
    });
});

describe('limites de consulta em listagens e auditoria', () => {
    let adminToken;
    let project;
    let demanda;

    before(async () => {
        await connectTo('testflow-test-query-limits');
        const admin = await User.create({
            name: 'Admin Limites',
            username: 'adminlimites',
            email: 'adminlimites@example.test',
            password: randomBytes(16).toString('hex'),
            role: 'admin',
        });
        adminToken = makeToken(admin);

        project = await Project.create({ title: 'Projeto Limites 1' });
        await Project.create({ title: 'Projeto Limites 2' });
        await Project.create({ title: 'Projeto Limites 3' });

        demanda = await Demanda.create({ demandaId: 'LIM-1', nome: 'Demanda 1', project: project._id });
        await Demanda.create({ demandaId: 'LIM-2', nome: 'Demanda 2', project: project._id });
        await Demanda.create({ demandaId: 'LIM-3', nome: 'Demanda 3', project: project._id });

        await Scenario.create([
            { title: 'Cenário 1', description: 'Desc 1', steps: ['Passo 1'], expectedResult: 'OK', demanda: demanda._id },
            { title: 'Cenário 2', description: 'Desc 2', steps: ['Passo 1'], expectedResult: 'OK', demanda: demanda._id },
            { title: 'Cenário 3', description: 'Desc 3', steps: ['Passo 1'], expectedResult: 'OK', demanda: demanda._id },
        ]);

        await Tag.insertMany([{ name: 'tag-1' }, { name: 'tag-2' }, { name: 'tag-3' }]);
        await Responsavel.insertMany([{ name: 'resp-1' }, { name: 'resp-2' }, { name: 'resp-3' }]);
        await Version.insertMany([{ name: 'v1' }, { name: 'v2' }, { name: 'v3' }]);
        await Server.insertMany([{ name: 'srv-1' }, { name: 'srv-2' }, { name: 'srv-3' }]);

        const auditDocs = Array.from({ length: 105 }, (_, index) => ({
            action: 'CREATE',
            entity: 'Project',
            entityId: project._id,
            user: admin._id,
            details: { seq: index },
        }));
        await AuditLog.insertMany(auditDocs);
    });

    after(dropAndDisconnect);

    test('GET /api/audit limita page >= 1 e limit <= 100 sem alterar contrato', async () => {
        const res = await request(app)
            .get('/api/audit?page=-5&limit=5000')
            .set('Authorization', `Bearer ${adminToken}`);

        assert.equal(res.status, 200);
        assert.equal(res.body.page, 1);
        assert.equal(res.body.total, 105);
        assert.equal(res.body.data.length, 100);
        assert.equal(res.body.pages, 2);
    });

    test('listagens e catálogos lidos inteiros pelo front retornam todos os registros sem truncar', async () => {
        const projectsRes = await request(app)
            .get('/api/projects?limit=2')
            .set('Authorization', `Bearer ${adminToken}`);
        assert.equal(projectsRes.status, 200);
        assert.equal(Array.isArray(projectsRes.body), true);
        assert.equal(projectsRes.body.length, 3);

        const demandasRes = await request(app)
            .get(`/api/demandas?projectId=${project._id}&limit=2`)
            .set('Authorization', `Bearer ${adminToken}`);
        assert.equal(demandasRes.status, 200);
        assert.equal(Array.isArray(demandasRes.body), true);
        assert.equal(demandasRes.body.length, 3);

        const scenariosRes = await request(app)
            .get(`/api/scenarios?demandaId=${demanda._id}&limit=2`)
            .set('Authorization', `Bearer ${adminToken}`);
        assert.equal(scenariosRes.status, 200);
        assert.equal(Array.isArray(scenariosRes.body), true);
        assert.equal(scenariosRes.body.length, 3);

        for (const catalogPath of ['/api/tags', '/api/responsaveis', '/api/versions', '/api/servers']) {
            const catalogRes = await request(app)
                .get(`${catalogPath}?limit=2`)
                .set('Authorization', `Bearer ${adminToken}`);
            assert.equal(catalogRes.status, 200, `${catalogPath} deve responder 200`);
            assert.equal(Array.isArray(catalogRes.body), true, `${catalogPath} deve retornar array`);
            assert.equal(catalogRes.body.length, 3, `${catalogPath} não deve truncar itens`);
        }
    });
});
