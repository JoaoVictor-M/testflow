const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { after, before, describe, test } = require('node:test');
const { call, createEvidenceTracker, createProfiles, evidenceRoot } = require('./support/api');
const { connectTo, dropAndDisconnect } = require('./support/database');
const Demanda = require('../models/Demanda');
const Project = require('../models/Project');

const MAX_FILE_SIZE = 50 * 1024 * 1024;

// Constrói um arquivo ZIP mínimo (sem compressão) para fixtures OOXML sintéticas.
function buildMinimalZip(entries) {
    const locals = [];
    const centrals = [];
    let offset = 0;

    for (const [name, body] of entries) {
        const nameBuf = Buffer.from(name, 'utf8');
        const dataBuf = Buffer.from(body, 'utf8');

        const local = Buffer.alloc(30 + nameBuf.length + dataBuf.length);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt32LE(dataBuf.length, 18);
        local.writeUInt32LE(dataBuf.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        nameBuf.copy(local, 30);
        dataBuf.copy(local, 30 + nameBuf.length);
        locals.push(local);

        const central = Buffer.alloc(46 + nameBuf.length);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(20, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt32LE(dataBuf.length, 20);
        central.writeUInt32LE(dataBuf.length, 24);
        central.writeUInt16LE(nameBuf.length, 28);
        central.writeUInt32LE(offset, 42);
        nameBuf.copy(central, 46);
        centrals.push(central);

        offset += local.length;
    }

    const centralDir = Buffer.concat(centrals);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralDir.length, 12);
    eocd.writeUInt32LE(offset, 16);

    return Buffer.concat([...locals, centralDir, eocd]);
}

const VALID_FIXTURES = {
    png: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]),
    jpg: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]),
    pdf: Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n'),
    mp4: Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00]),
    mkv: Buffer.concat([
        Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x88]),
        Buffer.from('matroska', 'ascii')
    ]),
    mp3: Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
    mp3Sync: Buffer.from([0xff, 0xfb, 0x90, 0x64, 0x00, 0x00, 0x00, 0x00]),
    wav: Buffer.from([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20]),
    doc: Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00, 0x00, 0x00]),
    xlsx: buildMinimalZip([['[Content_Types].xml', '<Types/>'], ['xl/workbook.xml', '<workbook/>']]),
    docx: buildMinimalZip([['[Content_Types].xml', '<Types/>'], ['word/document.xml', '<document/>']]),
    plainZip: buildMinimalZip([['readme.txt', 'zip generico']]),
    txt: Buffer.from('Relatório de evidência com acentuação: ação, revisão.\n', 'utf8'),
    csv: Buffer.from('coluna1,coluna2\nvalor1,valor2\n', 'utf8'),
    log: Buffer.from('2026-11-29T00:00:00Z INFO execução concluída\n', 'utf8'),
};

describe('validação de conteúdo, nomes e fronteiras no upload de evidências', () => {
    let analyst;
    let project;
    let counter = 0;
    const evidence = createEvidenceTracker();

    before(async () => {
        await connectTo('testflow-test-evidence-upload');
        ({ analyst } = await createProfiles());
        project = await Project.create({ title: 'Projeto upload evidências' });
    });

    after(async () => {
        evidence.cleanup();
        await dropAndDisconnect();
    });

    const folderOf = (demanda) => path.join(evidenceRoot, String(demanda._id));

    const newDemanda = async () => {
        counter += 1;
        const demanda = await Demanda.create({
            demandaId: `UPL${evidence.prefix}${counter}`,
            nome: `Demanda — “Upload” ${counter}`,
            project: project._id
        });
        evidence.track(folderOf(demanda));
        return demanda;
    };

    const upload = (demandaId, { name, content, type }) =>
        call('post', `/api/demandas/${demandaId}/evidence`, analyst.token)
            .attach('file', content, { filename: name, contentType: type });

    const listStoredFiles = (demanda) => {
        const dir = folderOf(demanda);
        if (!fs.existsSync(dir)) return []; // eslint-disable-line security/detect-non-literal-fs-filename
        return fs.readdirSync(dir); // eslint-disable-line security/detect-non-literal-fs-filename
    };

    test('aceita todos os formatos suportados quando extensão, MIME e assinatura conferem', async () => {
        const cases = [
            ['tela.png', 'image/png', VALID_FIXTURES.png, 'image/png'],
            ['foto.jpg', 'image/jpeg', VALID_FIXTURES.jpg, 'image/jpeg'],
            ['foto.jpeg', 'image/jpeg', VALID_FIXTURES.jpg, 'image/jpeg'],
            ['laudo.pdf', 'application/pdf', VALID_FIXTURES.pdf, 'application/pdf'],
            ['fluxo.mp4', 'video/mp4', VALID_FIXTURES.mp4, 'video/mp4'],
            ['gravacao.mkv', 'video/x-matroska', VALID_FIXTURES.mkv, 'video/x-matroska'],
            ['gravacao-bin.mkv', 'application/octet-stream', VALID_FIXTURES.mkv, 'video/x-matroska'],
            ['audio.mp3', 'audio/mpeg', VALID_FIXTURES.mp3, 'audio/mpeg'],
            ['audio-sync.mp3', 'audio/mp3', VALID_FIXTURES.mp3Sync, 'audio/mpeg'],
            ['voz.wav', 'audio/wav', VALID_FIXTURES.wav, 'audio/wav'],
            ['legado.doc', 'application/msword', VALID_FIXTURES.doc, 'application/msword'],
            ['planilha.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', VALID_FIXTURES.xlsx, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
            ['documento.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', VALID_FIXTURES.docx, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
            ['nota.txt', 'text/plain', VALID_FIXTURES.txt, 'text/plain'],
            ['dados.csv', 'text/csv', VALID_FIXTURES.csv, 'text/csv'],
            ['dados-excel.csv', 'application/vnd.ms-excel', VALID_FIXTURES.csv, 'text/csv'],
            ['execucao.log', 'application/octet-stream', VALID_FIXTURES.log, 'text/plain'],
        ];

        const demanda = await newDemanda();
        for (const [name, type, content, expectedMime] of cases) {
            const response = await upload(demanda._id, { name, type, content });
            assert.equal(response.status, 201, `esperava 201 para ${name} (${type})`);
            const saved = response.body.evidences.at(-1);
            assert.equal(saved.mimetype, expectedMime, `MIME canônico inesperado para ${name}`);
        }
        assert.equal(listStoredFiles(demanda).length, cases.length);
    });

    test('recusa MIME falso e conteúdo incompatível sem deixar arquivo órfão no disco', async () => {
        const htmlPayload = Buffer.from('<html><body><script>alert(1)</script></body></html>');
        const elfPayload = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);
        const cases = [
            ['falso.png', 'image/png', htmlPayload],
            ['falso.jpg', 'image/jpeg', VALID_FIXTURES.png],
            ['falso.pdf', 'application/pdf', htmlPayload],
            ['falso.mp4', 'video/mp4', htmlPayload],
            ['falso.mkv', 'application/octet-stream', htmlPayload],
            ['falso-mime.mkv', 'video/x-matroska', Buffer.from('nao e matroska')],
            ['falso.mp3', 'audio/mpeg', htmlPayload],
            ['falso.wav', 'audio/wav', htmlPayload],
            ['falso.doc', 'application/msword', htmlPayload],
            ['falso.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', VALID_FIXTURES.plainZip],
            ['trocado.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', VALID_FIXTURES.docx],
            ['falso.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', VALID_FIXTURES.plainZip],
            ['binario.txt', 'text/plain', elfPayload],
            ['png-disfarcado.txt', 'text/plain', VALID_FIXTURES.png],
            ['binario.log', 'application/octet-stream', VALID_FIXTURES.png],
            ['binario.csv', 'text/csv', Buffer.from([0x41, 0x00, 0x42])],
            ['mismatch.png', 'image/jpeg', VALID_FIXTURES.png],
        ];

        const demanda = await newDemanda();
        for (const [name, type, content] of cases) {
            const response = await upload(demanda._id, { name, type, content });
            assert.equal(response.status, 400, `esperava 400 para ${name}`);
            assert.equal(response.body.category, 'validation');
        }
        assert.equal((await Demanda.findById(demanda._id).lean()).evidences.length, 0);
        assert.deepEqual(listStoredFiles(demanda), []);
    });

    test('aceita múltiplos pontos em nomes legítimos e recusa extensões inválidas ou nomes degenerados', async () => {
        const demanda = await newDemanda();

        const validNames = [
            ['evidencia.v2.pdf', 'application/pdf', VALID_FIXTURES.pdf],
            ['relatorio.2026.11.txt', 'text/plain', VALID_FIXTURES.txt],
            ['app.prod.2026.log', 'text/plain', VALID_FIXTURES.log],
        ];
        for (const [name, type, content] of validNames) {
            const response = await upload(demanda._id, { name, type, content });
            assert.equal(response.status, 201, `deveria aceitar ${name}`);
            assert.equal(response.body.evidences.at(-1).originalName, name);
        }

        const invalidNames = [
            ['evidencia.pdf.exe', 'application/pdf', VALID_FIXTURES.pdf],
            ['.txt', 'text/plain', VALID_FIXTURES.txt],
            ['..txt', 'text/plain', VALID_FIXTURES.txt],
            ['sem-extensao.', 'text/plain', VALID_FIXTURES.txt],
        ];
        for (const [name, type, content] of invalidNames) {
            const response = await upload(demanda._id, { name, type, content });
            assert.equal(response.status, 400, `deveria recusar ${name}`);
        }
        assert.equal(listStoredFiles(demanda).length, validNames.length);
    });

    test('aceita nomes não ASCII sem depender de cabeçalhos extras e grava nome físico seguro', async () => {
        const demanda = await newDemanda();

        const accented = await upload(demanda._id, {
            name: 'evidência ação — nº 1.txt',
            type: 'text/plain',
            content: VALID_FIXTURES.txt
        });
        assert.equal(accented.status, 201);
        const ev1 = accented.body.evidences[0];
        assert.equal(ev1.originalName, 'evidência ação — nº 1.txt');
        assert.match(ev1.filename, /^\d+-[0-9a-f]{8}-[a-zA-Z0-9._-]+\.txt$/);

        const nonLatin = await upload(demanda._id, {
            name: '测试.png',
            type: 'image/png',
            content: VALID_FIXTURES.png
        });
        assert.equal(nonLatin.status, 201);
        const ev2 = nonLatin.body.evidences[1];
        assert.equal(ev2.originalName, '测试.png');
        assert.match(ev2.filename, /^\d+-[0-9a-f]{8}-arquivo\.png$/);
    });

    test('recusa arquivos vazios sem persistir nem deixar arquivo órfão', async () => {
        const demanda = await newDemanda();

        const emptyTxt = await upload(demanda._id, { name: 'vazio.txt', type: 'text/plain', content: Buffer.alloc(0) });
        const emptyPng = await upload(demanda._id, { name: 'vazio.png', type: 'image/png', content: Buffer.alloc(0) });

        assert.deepEqual([emptyTxt.status, emptyPng.status], [400, 400]);
        assert.equal(emptyTxt.body.category, 'validation');
        assert.equal((await Demanda.findById(demanda._id).lean()).evidences.length, 0);
        assert.deepEqual(listStoredFiles(demanda), []);
    });

    test('aceita exatamente 50 MiB e recusa 50 MiB + 1 byte sem deixar órfão', async () => {
        const demanda = await newDemanda();

        const exact = await upload(demanda._id, {
            name: 'limite-exato.txt',
            type: 'text/plain',
            content: Buffer.alloc(MAX_FILE_SIZE, 'a')
        });
        assert.equal(exact.status, 201);
        assert.equal(exact.body.evidences[0].size, MAX_FILE_SIZE);

        const over = await upload(demanda._id, {
            name: 'limite-excedido.txt',
            type: 'text/plain',
            content: Buffer.alloc(MAX_FILE_SIZE + 1, 'a')
        });
        assert.equal(over.status, 413);
        assert.equal(over.body.category, 'validation');
        assert.equal(listStoredFiles(demanda).length, 1);
    });
});
