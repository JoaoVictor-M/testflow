const assert = require('node:assert/strict');
const { after, afterEach, before, describe, mock, test } = require('node:test');
const { randomBytes } = require('node:crypto');

const jwtSecret = randomBytes(32).toString('hex');
process.env.JWT_SECRET = jwtSecret;

const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const request = require('supertest');
const User = require('../models/User');
const { app } = require('../server');
const { logger } = require('../utils/logger');
const { connectTo, dropAndDisconnect } = require('./support/database');

// O Mongoose converte um objeto com `_id` num ObjectId, então o corpo pode levar um sourceId que
// passa na consulta, mas não é uma string de id, e que carrega o que mais o cliente quiser enviar.
const objectCastAsId = (id) => ({ _id: id, extra: 'segredo-1234' });

describe('log da duplicação', () => {
    let token;

    before(async () => {
        await connectTo('testflow-test-clone-log');
        const analyst = await User.create({
            name: 'Analista Clone',
            username: 'analista.clone',
            email: 'analista.clone@example.test',
            password: randomBytes(16).toString('hex'),
            role: 'analyst'
        });
        token = jwt.sign(
            { userId: analyst._id, role: analyst.role, sessionVersion: 0 },
            jwtSecret,
            { algorithm: 'HS256' }
        );
    });
    after(dropAndDisconnect);
    afterEach(() => mock.restoreAll());

    const loggedFields = (info) => info.mock.calls.map((call) => call.arguments[1]);

    test('de projeto: registra o sourceId só quando é um ObjectId', async () => {
        const info = mock.method(logger, 'info', () => {});
        const valid = new mongoose.Types.ObjectId().toString();

        for (const sourceId of [objectCastAsId(valid), valid]) {
            await request(app).post('/api/projects').set('Authorization', `Bearer ${token}`)
                .send({ title: 'Copia', sourceId });
        }

        const duplications = info.mock.calls.filter((call) => call.arguments[0] === 'Duplicando demandas do projeto');
        assert.equal(duplications.length, 2);
        assert.equal(duplications[0].arguments[1].sourceId, undefined);
        assert.equal(JSON.stringify(loggedFields(info)).includes('segredo-1234'), false);
        assert.equal(duplications[1].arguments[1].sourceId, valid);
    });

    test('de demanda: registra o sourceId só quando é um ObjectId', async () => {
        const info = mock.method(logger, 'info', () => {});
        const valid = new mongoose.Types.ObjectId().toString();

        for (const sourceId of [objectCastAsId(valid), valid]) {
            await request(app).post('/api/demandas').set('Authorization', `Bearer ${token}`)
                .send({ demandaId: 'D-1', nome: 'Copia', project: new mongoose.Types.ObjectId(), sourceId });
        }

        const duplications = info.mock.calls.filter((call) => call.arguments[0] === 'Duplicando cenários da demanda');
        assert.equal(duplications.length, 2);
        assert.equal(duplications[0].arguments[1].sourceId, undefined);
        assert.equal(JSON.stringify(loggedFields(info)).includes('segredo-1234'), false);
        assert.equal(duplications[1].arguments[1].sourceId, valid);
    });
});
