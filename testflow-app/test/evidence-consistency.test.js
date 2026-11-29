const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { after, afterEach, before, describe, mock, test } = require('node:test');

const { call, createEvidenceTracker, createProfiles, evidenceRoot } = require('./support/api');
const { connectTo, dropAndDisconnect } = require('./support/database');
const Demanda = require('../models/Demanda');
const Project = require('../models/Project');
const { logger } = require('../utils/logger');

describe('identidade estável e consistência de evidências', () => {
    const tracker = createEvidenceTracker();
    let profiles;
    let projectA;
    let projectB;

    before(async () => {
        await connectTo('testflow-test-evidence-consistency');
        profiles = await createProfiles();
        projectA = await Project.create({ title: 'Projeto Identidade A' });
        projectB = await Project.create({ title: 'Projeto Identidade B' });
    });

    afterEach(() => {
        mock.restoreAll();
        tracker.cleanup();
    });

    after(dropAndDisconnect);

    const stableDirOf = (demanda) => tracker.track(path.join(evidenceRoot, String(demanda._id)));

    const upload = (demandaId, { name = 'prova.txt', content = 'conteudo estavel', type = 'text/plain' } = {}) =>
        call('post', `/api/demandas/${demandaId}/evidence`, profiles.analyst.token)
            .attach('file', Buffer.from(content), { filename: name, contentType: type });

    describe('identidade física estável', () => {

    test('novo upload usa pasta imutável por ObjectId e renomear a demanda preserva acesso e exclusão', async () => {
        const demanda = await Demanda.create({
            demandaId: `ID-${tracker.prefix}`,
            nome: 'Nome Original',
            project: projectA._id
        });
        const expectedDir = stableDirOf(demanda);
        const legacyDir = tracker.track(path.join(evidenceRoot, `ID${tracker.prefix}_Nome_Original`));

        const uploaded = await upload(demanda._id, { content: 'anexo antes da renomeacao' });
        assert.equal(uploaded.status, 201);
        const [ev] = uploaded.body.evidences;
        assert.equal(ev.storageDir, String(demanda._id));
        assert.equal(fs.readFileSync(path.join(expectedDir, ev.filename), 'utf8'), 'anexo antes da renomeacao'); // eslint-disable-line security/detect-non-literal-fs-filename
        assert.equal(fs.existsSync(legacyDir), false); // eslint-disable-line security/detect-non-literal-fs-filename

        const renamed = await call('put', `/api/demandas/${demanda._id}`, profiles.analyst.token)
            .send({ demandaId: `NOVO-${tracker.prefix}`, nome: 'Nome Alterado', status: 'Pendente' });
        assert.equal(renamed.status, 200);

        const downloaded = await call('get', `/api/demandas/${demanda._id}/evidence/${ev._id}/file`, profiles.viewer.token);
        assert.equal(downloaded.status, 200);
        assert.equal(downloaded.text, 'anexo antes da renomeacao');

        const removed = await call('delete', `/api/demandas/${demanda._id}/evidence/${ev._id}`, profiles.analyst.token);
        assert.equal(removed.status, 200);
        assert.equal(fs.existsSync(path.join(expectedDir, ev.filename)), false); // eslint-disable-line security/detect-non-literal-fs-filename
    });

    test('demandas com mesmos nomes ou códigos colidentes após sanitização ficam em pastas isoladas', async () => {
        const first = await Demanda.create({
            demandaId: `QA-${tracker.prefix}`,
            nome: 'Fluxo Compartilhado',
            project: projectA._id
        });
        const second = await Demanda.create({
            demandaId: `QA${tracker.prefix}`,
            nome: 'Fluxo Compartilhado',
            project: projectB._id
        });
        const dirFirst = stableDirOf(first);
        const dirSecond = stableDirOf(second);
        assert.notEqual(dirFirst, dirSecond);

        const upFirst = await upload(first._id, { name: 'doc.txt', content: 'arquivo da primeira' });
        const upSecond = await upload(second._id, { name: 'doc.txt', content: 'arquivo da segunda' });
        assert.equal(upFirst.status, 201);
        assert.equal(upSecond.status, 201);

        const evFirst = upFirst.body.evidences[0];
        const evSecond = upSecond.body.evidences[0];
        assert.equal(fs.readFileSync(path.join(dirFirst, evFirst.filename), 'utf8'), 'arquivo da primeira'); // eslint-disable-line security/detect-non-literal-fs-filename
        assert.equal(fs.readFileSync(path.join(dirSecond, evSecond.filename), 'utf8'), 'arquivo da segunda'); // eslint-disable-line security/detect-non-literal-fs-filename

        const delFirst = await call('delete', `/api/demandas/${first._id}`, profiles.admin.token);
        assert.equal(delFirst.status, 200);

        const downloadSecond = await call('get', `/api/demandas/${second._id}/evidence/${evSecond._id}/file`, profiles.viewer.token);
        assert.equal(downloadSecond.status, 200);
        assert.equal(downloadSecond.text, 'arquivo da segunda');
    });

    test('evidência legada sem storageDir continua acessível após renomeação e convive com novos uploads', async () => {
        const code = `LEG-${tracker.prefix}`;
        const legacyName = `LEG${tracker.prefix}_Demanda_Legada`;
        const legacyDir = tracker.track(path.join(evidenceRoot, legacyName));
        fs.mkdirSync(legacyDir, { recursive: true }); // eslint-disable-line security/detect-non-literal-fs-filename
        fs.writeFileSync(path.join(legacyDir, '1700-abcd-antigo.txt'), 'conteudo legado'); // eslint-disable-line security/detect-non-literal-fs-filename

        const demanda = await Demanda.create({
            demandaId: code,
            nome: 'Demanda Legada',
            project: projectA._id,
            evidences: [{
                filename: '1700-abcd-antigo.txt',
                originalName: 'antigo.txt',
                mimetype: 'text/plain',
                size: 15
            }]
        });
        const stableDir = stableDirOf(demanda);
        const legacyEvId = demanda.evidences[0]._id;

        // Novo upload na mesma demanda vai para a pasta imutável por ObjectId.
        const uploaded = await upload(demanda._id, { name: 'novo.txt', content: 'conteudo novo' });
        assert.equal(uploaded.status, 201);
        const newEv = uploaded.body.evidences.find((item) => item.originalName === 'novo.txt');
        assert.equal(newEv.storageDir, String(demanda._id));
        assert.equal(fs.existsSync(path.join(stableDir, newEv.filename)), true); // eslint-disable-line security/detect-non-literal-fs-filename

        // Renomear demanda não quebra a evidência legada nem move o arquivo legado.
        const renamed = await call('put', `/api/demandas/${demanda._id}`, profiles.analyst.token)
            .send({ demandaId: `REN-${tracker.prefix}`, nome: 'Demanda Renomeada', status: 'Pendente' });
        assert.equal(renamed.status, 200);

        const getLegacy = await call('get', `/api/demandas/${demanda._id}/evidence/${legacyEvId}/file`, profiles.viewer.token);
        const getNew = await call('get', `/api/demandas/${demanda._id}/evidence/${newEv._id}/file`, profiles.viewer.token);
        assert.equal(getLegacy.status, 200);
        assert.equal(getLegacy.text, 'conteudo legado');
        assert.equal(getNew.status, 200);
        assert.equal(getNew.text, 'conteudo novo');
        assert.equal(fs.existsSync(path.join(legacyDir, '1700-abcd-antigo.txt')), true); // eslint-disable-line security/detect-non-literal-fs-filename
    });

    test('storageDir inválido não permite fuga do diretório base de evidências', async () => {
        fs.mkdirSync(evidenceRoot, { recursive: true });
        const outsideName = `segredo-trv-${tracker.prefix}.txt`;
        const outsidePath = path.join(evidenceRoot, outsideName);
        fs.writeFileSync(outsidePath, 'conteudo fora da pasta'); // eslint-disable-line security/detect-non-literal-fs-filename
        try {
            const demanda = await Demanda.create({
                demandaId: `TRV-${tracker.prefix}`,
                nome: 'TraversalDir',
                project: projectA._id,
                evidences: [{
                    filename: outsideName,
                    originalName: 'qualquer.txt',
                    mimetype: 'text/plain',
                    size: 22,
                    storageDir: '..'
                }]
            });
            const response = await call('get', `/api/demandas/${demanda._id}/evidence/${demanda.evidences[0]._id}/file`, profiles.viewer.token);
            assert.equal(response.status, 404);
            assert.equal(response.text.includes('conteudo fora da pasta'), false);
        } finally {
            fs.rmSync(outsidePath, { force: true });
        }
    });
    });

    describe('consistência e compensação entre disco e banco', () => {
        const project = () => projectA;

    test('falha ao salvar no banco após upload remove o arquivo gravado sem deixar órfão', async (t) => {
        const demanda = await Demanda.create({
            demandaId: `UP-${tracker.prefix}`,
            nome: 'FalhaSaveUpload',
            project: project()._id
        });
        const dir = stableDirOf(demanda);
        t.mock.method(Demanda.prototype, 'save', async () => {
            throw Object.assign(new Error('erro simulado de persistência'), { name: 'MongoServerError' });
        });

        const response = await upload(demanda._id, { name: 'nao-deve-ficar.txt', content: 'bytes temporarios' });

        assert.equal(response.status, 500);
        assert.equal(response.body.category, 'database');
        const files = fs.existsSync(dir) ? fs.readdirSync(dir) : []; // eslint-disable-line security/detect-non-literal-fs-filename
        assert.deepEqual(files, []);
        assert.equal((await Demanda.findById(demanda._id).lean()).evidences.length, 0);
    });

    test('falha na compensação após erro de save registra apenas IDs e código no log', async (t) => {
        const demanda = await Demanda.create({
            demandaId: `UPC-${tracker.prefix}`,
            nome: 'FalhaCompensacaoUpload',
            project: project()._id
        });
        const dir = stableDirOf(demanda);
        const secretName = 'arquivo-sigiloso.txt';
        const errorLog = t.mock.method(logger, 'error', () => {});
        t.mock.method(Demanda.prototype, 'save', async () => {
            throw Object.assign(new Error('db indisponível'), { name: 'MongoServerError' });
        });
        t.mock.method(fs.promises, 'unlink', async () => {
            throw Object.assign(new Error(`EACCES on ${dir}/${secretName}`), { code: 'EACCES' });
        });

        const response = await upload(demanda._id, { name: secretName, content: 'dados' });

        assert.equal(response.status, 500);
        assert.equal(response.body.category, 'database');
        const serialized = JSON.stringify(errorLog.mock.calls.map((entry) => entry.arguments));
        assert.equal(serialized.includes(String(demanda._id)), true);
        assert.equal(serialized.includes('EACCES'), true);
        assert.equal(serialized.includes(secretName), false);
        assert.equal(serialized.includes(evidenceRoot), false);
    });

    test('falha ao salvar no banco durante exclusão preserva o arquivo físico no disco', async (t) => {
        const demanda = await Demanda.create({
            demandaId: `DEL-${tracker.prefix}`,
            nome: 'FalhaSaveDelete',
            project: project()._id
        });
        const dir = stableDirOf(demanda);
        const uploaded = await upload(demanda._id, { name: 'manter.txt', content: 'prova intocada' });
        assert.equal(uploaded.status, 201);
        const [ev] = uploaded.body.evidences;
        const filePath = path.join(dir, ev.filename);

        t.mock.method(Demanda.prototype, 'save', async () => {
            throw new Error('falha transitória no MongoDB');
        });

        const removed = await call('delete', `/api/demandas/${demanda._id}/evidence/${ev._id}`, profiles.analyst.token);

        assert.equal(removed.status, 500);
        assert.equal(fs.existsSync(filePath), true); // eslint-disable-line security/detect-non-literal-fs-filename
        assert.equal(fs.readFileSync(filePath, 'utf8'), 'prova intocada'); // eslint-disable-line security/detect-non-literal-fs-filename
        assert.equal((await Demanda.findById(demanda._id).lean()).evidences.length, 1);
    });

    test('arquivo ausente no disco retorna 404 na leitura e permite remoção limpa dos metadados', async (t) => {
        const demanda = await Demanda.create({
            demandaId: `MIS-${tracker.prefix}`,
            nome: 'ArquivoAusente',
            project: project()._id
        });
        const dir = stableDirOf(demanda);
        const uploaded = await upload(demanda._id, { name: 'sumiu.txt', content: 'vai sumir' });
        const [ev] = uploaded.body.evidences;
        fs.rmSync(path.join(dir, ev.filename), { force: true });

        const download = await call('get', `/api/demandas/${demanda._id}/evidence/${ev._id}/file`, profiles.viewer.token);
        assert.equal(download.status, 404);
        assert.equal(download.text.includes(evidenceRoot), false);

        const errorLog = t.mock.method(logger, 'error', () => {});
        const removed = await call('delete', `/api/demandas/${demanda._id}/evidence/${ev._id}`, profiles.analyst.token);
        assert.equal(removed.status, 200);
        assert.deepEqual(removed.body.evidences, []);
        assert.equal(errorLog.mock.calls.length, 0);
    });

    test('exclusão de evidência em pasta legada compartilhada não apaga arquivo ainda referenciado por outra demanda', async () => {
        const sharedCode = `SHD${tracker.prefix}`;
        const sharedDir = tracker.track(path.join(evidenceRoot, `${sharedCode}_Compartilhada`));
        const sharedFile = '1700-1111-compartilhado.txt';
        fs.mkdirSync(sharedDir, { recursive: true }); // eslint-disable-line security/detect-non-literal-fs-filename
        fs.writeFileSync(path.join(sharedDir, sharedFile), 'prova compartilhada'); // eslint-disable-line security/detect-non-literal-fs-filename

        const d1 = await Demanda.create({
            demandaId: sharedCode,
            nome: 'Compartilhada',
            project: project()._id,
            evidences: [{ filename: sharedFile, originalName: 'compartilhado.txt', mimetype: 'text/plain', size: 19 }]
        });
        const d2 = await Demanda.create({
            demandaId: sharedCode,
            nome: 'Compartilhada',
            project: project()._id,
            evidences: [{ filename: sharedFile, originalName: 'compartilhado.txt', mimetype: 'text/plain', size: 19 }]
        });

        const del1 = await call('delete', `/api/demandas/${d1._id}/evidence/${d1.evidences[0]._id}`, profiles.analyst.token);
        assert.equal(del1.status, 200);
        assert.equal(fs.existsSync(path.join(sharedDir, sharedFile)), true); // eslint-disable-line security/detect-non-literal-fs-filename

        const read2 = await call('get', `/api/demandas/${d2._id}/evidence/${d2.evidences[0]._id}/file`, profiles.viewer.token);
        assert.equal(read2.status, 200);
        assert.equal(read2.text, 'prova compartilhada');
    });

    test('falha de unlink após salvar exclusão registra apenas IDs e código sem expor caminho', async (t) => {
        const demanda = await Demanda.create({
            demandaId: `EIO-${tracker.prefix}`,
            nome: 'FalhaUnlinkDelete',
            project: project()._id
        });
        const dir = stableDirOf(demanda);
        const uploaded = await upload(demanda._id, { name: 'bloqueado.txt', content: 'conteudo' });
        const [ev] = uploaded.body.evidences;

        const errorLog = t.mock.method(logger, 'error', () => {});
        t.mock.method(fs.promises, 'unlink', async () => {
            throw Object.assign(new Error(`EACCES ${path.join(dir, ev.filename)}`), { code: 'EACCES' });
        });

        const removed = await call('delete', `/api/demandas/${demanda._id}/evidence/${ev._id}`, profiles.analyst.token);

        assert.equal(removed.status, 200);
        assert.deepEqual(removed.body.evidences, []);
        const serialized = JSON.stringify(errorLog.mock.calls.map((entry) => entry.arguments));
        assert.equal(serialized.includes(String(demanda._id)), true);
        assert.equal(serialized.includes(String(ev._id)), true);
        assert.equal(serialized.includes('EACCES'), true);
        assert.equal(serialized.includes(ev.filename), false);
        assert.equal(serialized.includes(evidenceRoot), false);
    });
    });
});
