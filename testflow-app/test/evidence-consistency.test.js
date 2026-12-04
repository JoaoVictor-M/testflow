const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { after, afterEach, before, describe, mock, test } = require('node:test');

const { call, createEvidenceTracker, createProfiles, evidenceRoot } = require('./support/api');
const { connectTo, dropAndDisconnect } = require('./support/database');
const Demanda = require('../models/Demanda');
const Project = require('../models/Project');
const { buildLegacyStorageDirPinUpdate } = require('../utils/evidencePath');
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
        fs.mkdirSync(evidenceRoot, { recursive: true }); // eslint-disable-line security/detect-non-literal-fs-filename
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

    describe('fixação atômica e idempotente de storageDir em demandas legadas', () => {
    const project = () => projectA;

    test('upload concorrente durante renomeação de demanda legada não perde metadados', async (t) => {
        const legacyCode = `CONCU${tracker.prefix}`;
        const legacyDirName = `${legacyCode}_AntesUpload`;
        const legacyDir = tracker.track(path.join(evidenceRoot, legacyDirName));
        const legacyFile = '1700-3001-legado.txt';
        fs.mkdirSync(legacyDir, { recursive: true }); // eslint-disable-line security/detect-non-literal-fs-filename
        fs.writeFileSync(path.join(legacyDir, legacyFile), 'legado original'); // eslint-disable-line security/detect-non-literal-fs-filename

        const demanda = await Demanda.create({
            demandaId: legacyCode,
            nome: 'AntesUpload',
            project: project()._id,
            evidences: [{ filename: legacyFile, originalName: 'legado.txt', mimetype: 'text/plain', size: 15 }]
        });
        stableDirOf(demanda);

        const originalUpdate = Demanda.findByIdAndUpdate.bind(Demanda);
        let concurrentUploadDone = false;
        let uploadedEvidenceId = null;

        t.mock.method(Demanda, 'findByIdAndUpdate', function (...args) {
            if (!concurrentUploadDone && String(args[0]) === String(demanda._id)) {
                concurrentUploadDone = true;
                const query = originalUpdate(...args);
                const origExec = query.exec.bind(query);
                query.exec = async () => {
                    const up = await upload(demanda._id, { name: 'concorrente.txt', content: 'upload concorrente' });
                    assert.equal(up.status, 201);
                    uploadedEvidenceId = up.body.evidences.find((e) => e.originalName === 'concorrente.txt')._id;
                    return origExec();
                };
                return query;
            }
            return originalUpdate(...args);
        });

        const renamed = await call('put', `/api/demandas/${demanda._id}`, profiles.analyst.token)
            .send({ demandaId: `CONCU2${tracker.prefix}`, nome: 'DepoisUpload', status: 'Testando', responsaveis: [] });
        assert.equal(renamed.status, 200);
        assert.equal(concurrentUploadDone, true);

        const persisted = await Demanda.findById(demanda._id).lean();
        assert.equal(persisted.evidences.length, 2);

        const legacyEv = persisted.evidences.find((e) => e.filename === legacyFile);
        const newEv = persisted.evidences.find((e) => String(e._id) === String(uploadedEvidenceId));
        assert.equal(legacyEv.storageDir, legacyDirName);
        assert.equal(newEv.storageDir, String(demanda._id));

        const readLegacy = await call('get', `/api/demandas/${demanda._id}/evidence/${legacyEv._id}/file`, profiles.viewer.token);
        assert.equal(readLegacy.status, 200);
        assert.equal(readLegacy.text, 'legado original');

        const readNew = await call('get', `/api/demandas/${demanda._id}/evidence/${newEv._id}/file`, profiles.viewer.token);
        assert.equal(readNew.status, 200);
        assert.equal(readNew.text, 'upload concorrente');
    });

    test('exclusão concorrente durante renomeação de demanda legada não ressuscita evidência removida', async (t) => {
        const legacyCode = `CONCD${tracker.prefix}`;
        const legacyDirName = `${legacyCode}_AntesDelete`;
        const legacyDir = tracker.track(path.join(evidenceRoot, legacyDirName));
        const fileRemoved = '1700-3002-removida.txt';
        const fileKept = '1700-3003-mantida.txt';
        fs.mkdirSync(legacyDir, { recursive: true }); // eslint-disable-line security/detect-non-literal-fs-filename
        fs.writeFileSync(path.join(legacyDir, fileRemoved), 'sera removida'); // eslint-disable-line security/detect-non-literal-fs-filename
        fs.writeFileSync(path.join(legacyDir, fileKept), 'fica mantida'); // eslint-disable-line security/detect-non-literal-fs-filename

        const demanda = await Demanda.create({
            demandaId: legacyCode,
            nome: 'AntesDelete',
            project: project()._id,
            evidences: [
                { filename: fileRemoved, originalName: 'removida.txt', mimetype: 'text/plain', size: 13 },
                { filename: fileKept, originalName: 'mantida.txt', mimetype: 'text/plain', size: 12 },
            ]
        });
        const [evRemoved, evKept] = demanda.evidences;

        const originalUpdate = Demanda.findByIdAndUpdate.bind(Demanda);
        let concurrentDeleteDone = false;

        t.mock.method(Demanda, 'findByIdAndUpdate', function (...args) {
            if (!concurrentDeleteDone && String(args[0]) === String(demanda._id)) {
                concurrentDeleteDone = true;
                const query = originalUpdate(...args);
                const origExec = query.exec.bind(query);
                query.exec = async () => {
                    const del = await call('delete', `/api/demandas/${demanda._id}/evidence/${evRemoved._id}`, profiles.analyst.token);
                    assert.equal(del.status, 200);
                    return origExec();
                };
                return query;
            }
            return originalUpdate(...args);
        });

        const renamed = await call('put', `/api/demandas/${demanda._id}`, profiles.analyst.token)
            .send({ demandaId: `CONCD2${tracker.prefix}`, nome: 'DepoisDelete', status: 'Testando', responsaveis: [] });
        assert.equal(renamed.status, 200);
        assert.equal(concurrentDeleteDone, true);

        const persisted = await Demanda.findById(demanda._id).lean();
        assert.equal(persisted.evidences.length, 1);
        assert.equal(String(persisted.evidences[0]._id), String(evKept._id));
        assert.equal(persisted.evidences[0].storageDir, legacyDirName);

        const readKept = await call('get', `/api/demandas/${demanda._id}/evidence/${evKept._id}/file`, profiles.viewer.token);
        assert.equal(readKept.status, 200);
        assert.equal(readKept.text, 'fica mantida');
    });

    test('massa sintética: nomes iguais, legado e novo convivendo, arquivo ausente e fixação idempotente sem tocar no disco', async () => {
        const sharedCode = `MASSA${tracker.prefix}`;
        const sharedDirName = `${sharedCode}_MesmoNome`;
        const sharedDir = tracker.track(path.join(evidenceRoot, sharedDirName));
        const fileA = '1700-4001-a.txt';
        const fileB = '1700-4002-b.txt';
        const missingFile = '1700-4003-ausente.txt';
        fs.mkdirSync(sharedDir, { recursive: true }); // eslint-disable-line security/detect-non-literal-fs-filename
        fs.writeFileSync(path.join(sharedDir, fileA), 'conteudo demanda A'); // eslint-disable-line security/detect-non-literal-fs-filename
        fs.writeFileSync(path.join(sharedDir, fileB), 'conteudo demanda B'); // eslint-disable-line security/detect-non-literal-fs-filename

        const demandaA = await Demanda.create({
            demandaId: sharedCode,
            nome: 'MesmoNome',
            project: project()._id,
            evidences: [
                { filename: fileA, originalName: 'a.txt', mimetype: 'text/plain', size: 18 },
                { filename: missingFile, originalName: 'ausente.txt', mimetype: 'text/plain', size: 10 },
            ]
        });
        const demandaB = await Demanda.create({
            demandaId: sharedCode,
            nome: 'MesmoNome',
            project: project()._id,
            evidences: [{ filename: fileB, originalName: 'b.txt', mimetype: 'text/plain', size: 18 }]
        });

        // Convivência: demandaA também recebe um anexo novo na pasta estável por ObjectId.
        const stableDirA = stableDirOf(demandaA);
        const uploadedNew = await upload(demandaA._id, { name: 'novo.txt', content: 'anexo novo estavel' });
        assert.equal(uploadedNew.status, 201);
        const newEv = uploadedNew.body.evidences.find((e) => e.originalName === 'novo.txt');

        const filesBefore = {
            shared: fs.readdirSync(sharedDir).sort(), // eslint-disable-line security/detect-non-literal-fs-filename
            stableA: fs.readdirSync(stableDirA).sort(), // eslint-disable-line security/detect-non-literal-fs-filename
        };

        // 1ª renomeação fixa storageDir apenas nos anexos legados (inclusive ausente), preservando o anexo novo.
        const rename1 = await call('put', `/api/demandas/${demandaA._id}`, profiles.analyst.token)
            .send({ demandaId: `MASSA1${tracker.prefix}`, nome: 'Renomeada 1', status: 'Testando', responsaveis: [] });
        assert.equal(rename1.status, 200);

        const after1 = await Demanda.findById(demandaA._id).lean();
        const pinnedLegacyA = after1.evidences.find((e) => e.filename === fileA);
        const pinnedMissing = after1.evidences.find((e) => e.filename === missingFile);
        const keptNew = after1.evidences.find((e) => String(e._id) === String(newEv._id));
        assert.equal(pinnedLegacyA.storageDir, sharedDirName);
        assert.equal(pinnedMissing.storageDir, sharedDirName);
        assert.equal(keptNew.storageDir, String(demandaA._id));

        // Nenhum arquivo real foi movido ou criado no disco durante a fixação.
        assert.deepEqual(fs.readdirSync(sharedDir).sort(), filesBefore.shared); // eslint-disable-line security/detect-non-literal-fs-filename
        assert.deepEqual(fs.readdirSync(stableDirA).sort(), filesBefore.stableA); // eslint-disable-line security/detect-non-literal-fs-filename

        // Idempotência: repetir a fixação não altera nada nem sobrescreve storageDir com o nome intermediário.
        assert.equal(buildLegacyStorageDirPinUpdate(evidenceRoot, after1), null);
        const rename2 = await call('put', `/api/demandas/${demandaA._id}`, profiles.analyst.token)
            .send({ demandaId: `MASSA2${tracker.prefix}`, nome: 'Renomeada 2', status: 'Testando', responsaveis: [] });
        assert.equal(rename2.status, 200);
        const after2 = await Demanda.findById(demandaA._id).lean();
        assert.deepEqual(
            after2.evidences.map((e) => ({ id: String(e._id), storageDir: e.storageDir })),
            after1.evidences.map((e) => ({ id: String(e._id), storageDir: e.storageDir }))
        );

        // Leitura após renomeações: legado A, novo A e legado B (nome igual) funcionam; arquivo ausente retorna 404.
        const readLegacyA = await call('get', `/api/demandas/${demandaA._id}/evidence/${pinnedLegacyA._id}/file`, profiles.viewer.token);
        assert.equal(readLegacyA.status, 200);
        assert.equal(readLegacyA.text, 'conteudo demanda A');

        const readNewA = await call('get', `/api/demandas/${demandaA._id}/evidence/${keptNew._id}/file`, profiles.viewer.token);
        assert.equal(readNewA.status, 200);
        assert.equal(readNewA.text, 'anexo novo estavel');

        const readMissing = await call('get', `/api/demandas/${demandaA._id}/evidence/${pinnedMissing._id}/file`, profiles.viewer.token);
        assert.equal(readMissing.status, 404);

        const readB = await call('get', `/api/demandas/${demandaB._id}/evidence/${demandaB.evidences[0]._id}/file`, profiles.viewer.token);
        assert.equal(readB.status, 200);
        assert.equal(readB.text, 'conteudo demanda B');
    });
    });
});
