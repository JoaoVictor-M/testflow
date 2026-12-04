const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, afterEach, before, describe, test } = require('node:test');
const { randomBytes } = require('node:crypto');

const jwtSecret = randomBytes(32).toString('hex');
process.env.JWT_SECRET = jwtSecret;

const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const request = require('supertest');
const { app } = require('../server');
const Demanda = require('../models/Demanda');
const User = require('../models/User');
const { resolveEvidenceFile } = require('../utils/evidencePath');
const { connectTo, dropAndDisconnect } = require('./support/database');

describe('resolveEvidenceFile', () => {
    const dir = path.join(os.tmpdir(), 'evidencias-dir');

    test('resolve um nome simples dentro da pasta', () => {
        assert.equal(resolveEvidenceFile(dir, '1700-ab12-print.png'), path.join(dir, '1700-ab12-print.png'));
    });

    test('recusa nomes que saem da pasta, apontam para ela ou são absolutos', () => {
        const recusados = ['..', '.', '', '../segredo.txt', '..\\segredo.txt', 'sub/../../x', '/etc/passwd', 'a/b.png', `${dir}-irma/x.png`];
        for (const nome of recusados) assert.equal(resolveEvidenceFile(dir, nome), null, nome);
    });

    test('recusa o que não é texto', () => {
        for (const nome of [undefined, null, 42, {}, ['a']]) assert.equal(resolveEvidenceFile(dir, nome), null);
    });

    test('recusa byte nulo', () => {
        assert.equal(resolveEvidenceFile(dir, 'a\0.png'), null);
    });
});

describe('rotas de evidência com nome de arquivo malicioso', () => {
    const baseDir = path.resolve(__dirname, '..', '..', 'evidencias_testes');
    const pastasCriadas = [];
    const arquivosCriados = [];

    // A pasta de evidências não existe num checkout limpo: o teste a cria e só a remove se foi ele.
    const baseDirJaExistia = fs.existsSync(baseDir);
    let analystToken;

    before(async () => {
        fs.mkdirSync(baseDir, { recursive: true });
        await connectTo('testflow-test-evidence-path');
        const analyst = await User.create({
            name: 'Analista Evidencia',
            username: 'analista.evidencia',
            email: 'analista.evidencia@example.test',
            password: randomBytes(16).toString('hex'),
            role: 'analyst'
        });
        analystToken = jwt.sign(
            { userId: analyst._id, role: analyst.role, sessionVersion: 0 },
            jwtSecret,
            { algorithm: 'HS256' }
        );
    });
    after(async () => {
        // Só uma pasta vazia: outros arquivos de teste, em paralelo, podem estar gravando nela.
        if (!baseDirJaExistia) {
            try { fs.rmdirSync(baseDir); } catch (erro) { if (!['ENOENT', 'ENOTEMPTY'].includes(erro.code)) throw erro; }
        }
        await dropAndDisconnect();
    });
    afterEach(() => {
        for (const arquivo of arquivosCriados.splice(0)) fs.rmSync(arquivo, { force: true });
        for (const pasta of pastasCriadas.splice(0)) fs.rmSync(pasta, { recursive: true, force: true });
    });

    const criarDemanda = async (filename) => {
        const demanda = await Demanda.create({
            demandaId: `T${randomBytes(3).toString('hex')}`, nome: 'Alvo', project: new mongoose.Types.ObjectId(),
            evidences: [{ filename, originalName: 'x.txt', mimetype: 'text/plain', size: 1 }]
        });
        const pasta = path.join(baseDir, `${demanda.demandaId}_Alvo`);
        fs.mkdirSync(pasta, { recursive: true }); // eslint-disable-line security/detect-non-literal-fs-filename
        pastasCriadas.push(pasta);
        return { demanda, pasta };
    };
    const pedirArquivo = ({ demanda }) => request(app)
        .get(`/api/demandas/${demanda._id}/evidence/${demanda.evidences[0]._id}/file`)
        .set('Authorization', `Bearer ${analystToken}`);

    test('a entrega recusa nome que sai da pasta da demanda', async () => {
        const segredo = path.join(baseDir, 'segredo-fora.txt');
        fs.writeFileSync(segredo, 'conteudo-fora');
        arquivosCriados.push(segredo);

        for (const filename of ['..', '../segredo-fora.txt', segredo]) {
            const resposta = await pedirArquivo(await criarDemanda(filename));
            assert.equal(resposta.status, 404, filename);
            assert.equal(resposta.text.includes('conteudo-fora'), false, filename);
        }
    });

    test('a entrega serve o arquivo que está na pasta da demanda', async () => {
        const alvo = await criarDemanda('1700-ab12-ok.txt');
        fs.writeFileSync(path.join(alvo.pasta, '1700-ab12-ok.txt'), 'conteudo-dentro'); // eslint-disable-line security/detect-non-literal-fs-filename

        const resposta = await pedirArquivo(alvo);

        assert.equal(resposta.status, 200);
        assert.equal(resposta.text, 'conteudo-dentro');
    });

    test('a remoção não apaga arquivo fora da pasta da demanda', async () => {
        const segredo = path.join(baseDir, 'segredo-fora.txt');
        fs.writeFileSync(segredo, 'conteudo-fora');
        arquivosCriados.push(segredo);

        for (const filename of ['../segredo-fora.txt', segredo]) {
            const { demanda } = await criarDemanda(filename);
            const resposta = await request(app)
                .delete(`/api/demandas/${demanda._id}/evidence/${demanda.evidences[0]._id}`)
                .set('Authorization', `Bearer ${analystToken}`);

            assert.equal(resposta.status, 200, filename);
            assert.equal(fs.existsSync(segredo), true, filename);
        }
    });

    test('a remoção apaga o arquivo que está na pasta da demanda', async () => {
        const alvo = await criarDemanda('1700-ab12-ok.txt');
        const arquivo = path.join(alvo.pasta, '1700-ab12-ok.txt');
        fs.writeFileSync(arquivo, 'x'); // eslint-disable-line security/detect-non-literal-fs-filename

        await request(app).delete(`/api/demandas/${alvo.demanda._id}/evidence/${alvo.demanda.evidences[0]._id}`)
            .set('Authorization', `Bearer ${analystToken}`);

        assert.equal(fs.existsSync(arquivo), false); // eslint-disable-line security/detect-non-literal-fs-filename
    });
});
