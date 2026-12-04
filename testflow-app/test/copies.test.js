const assert = require('node:assert/strict');
const { after, before, describe, test } = require('node:test');
const { call, createCatalog, createProfiles } = require('./support/api');
const { connectTo, dropAndDisconnect } = require('./support/database');
const Demanda = require('../models/Demanda');
const Project = require('../models/Project');
const Scenario = require('../models/Scenario');

describe('só o cenário pode ser copiado', () => {
    let analyst;
    let source;

    before(async () => {
        await connectTo('testflow-test-copies');
        ({ analyst } = await createProfiles());
        source = await createCatalog('origem');
    });
    after(dropAndDisconnect);

    const post = (url, body) => call('post', url, analyst.token).send(body);
    const counts = () => Promise.all([Project, Demanda, Scenario].map((model) => model.countDocuments()));

    test('projeto e demanda recusam sourceId sem criar nem alterar registros', async () => {
        const before = await counts();

        const project = await post('/api/projects', { title: 'Cópia', sourceId: source.project._id });
        const demanda = await post('/api/demandas', {
            demandaId: 'C-1', nome: 'Cópia', project: source.project._id, sourceId: source.demanda._id
        });

        assert.deepEqual([project.status, demanda.status], [400, 400]);
        assert.deepEqual(await counts(), before);
    });

    test('a criação normal de projeto e demanda não traz filhos', async () => {
        const project = await post('/api/projects', { title: 'Projeto novo' });
        assert.equal(project.status, 201);
        const demanda = await post('/api/demandas', { demandaId: 'N-1', nome: 'Demanda nova', project: project.body._id });
        assert.equal(demanda.status, 201);

        assert.equal(await Demanda.countDocuments({ project: project.body._id }), 1);
        assert.equal(await Scenario.countDocuments({ demanda: demanda.body._id }), 0);
    });

    for (const [status, mantisLink] of [['Aguardando', ''], ['Passou', ''], ['Com Erro', 'https://erros.example.test/1']]) {
        test(`a cópia de um cenário "${status}" nasce Aguardando, sem link e só com os textos`, async () => {
            await Scenario.updateOne({ _id: source.scenario._id }, { $set: { status, mantisLink } });
            const texts = {
                title: 'Cenário (Cópia)', description: 'Descrição sintética',
                steps: ['Passo 1'], expectedResult: 'Resultado esperado'
            };

            const copy = await post('/api/scenarios', { ...texts, demanda: source.demanda._id, sourceId: source.scenario._id });

            assert.equal(copy.status, 201);
            const stored = await Scenario.findById(copy.body._id).lean();
            const expected = { ...texts, status: 'Aguardando', mantisLink: '' };
            assert.deepEqual(
                Object.keys(stored).sort(),
                [...Object.keys(expected), '_id', '__v', 'createdAt', 'demanda', 'updatedAt'].sort()
            );
            assert.deepEqual(
                Object.fromEntries(Object.keys(expected).map((key) => [key, stored[key]])),
                expected
            );
            const original = await Scenario.findById(source.scenario._id).lean();
            assert.deepEqual([original.status, original.mantisLink], [status, mantisLink]);
        });
    }
});
