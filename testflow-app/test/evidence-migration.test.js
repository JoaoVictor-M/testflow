const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, afterEach, before, describe, test } = require('node:test');
const mongoose = require('mongoose');

const { connectTo, dropAndDisconnect } = require('./support/database');
const Demanda = require('../models/Demanda');
const Project = require('../models/Project');
const {
    buildEvidenceInventory,
    migrateEvidences,
    rollbackEvidenceMigration,
    verifyEvidenceIntegrity
} = require('../services/evidenceMigrationService');

const sha256 = (content) => crypto.createHash('sha256').update(content).digest('hex');

describe('inventário, migração verificável, retorno e restauração conjunta de evidências', () => {
    const tempDirs = [];
    let project;

    before(async () => {
        await connectTo('testflow-test-evidence-migration');
        project = await Project.create({ title: 'Projeto Migração Sintética' });
    });

    afterEach(async () => {
        await Demanda.deleteMany({});
        for (const dir of tempDirs.splice(0)) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    after(dropAndDisconnect);

    const makeTempDir = () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'testflow-migration-'));
        tempDirs.push(dir);
        return dir;
    };

    const writeFile = (baseDir, relDir, filename, content) => {
        const dir = path.join(baseDir, relDir);
        fs.mkdirSync(dir, { recursive: true });
        const full = path.join(dir, filename);
        fs.writeFileSync(full, content);
        return full;
    };

    test('inventário por ID identifica itens prontos, migrados, ausentes, colisões, caminhos inválidos e órfãos sem alterar disco nem banco', async () => {
        const baseDir = makeTempDir();

        // 1. Demanda legada pronta para migração
        const dReady = await Demanda.create({
            demandaId: 'DM-10',
            nome: 'Login Principal',
            project: project._id,
            evidences: [{ filename: '1700-aaaa-login.txt', originalName: 'login.txt', mimetype: 'text/plain', size: 12 }]
        });
        writeFile(baseDir, 'DM10_Login_Principal', '1700-aaaa-login.txt', 'evidencia 10');

        // 2. Demanda já migrada
        const dMigrated = await Demanda.create({
            demandaId: 'DM-20',
            nome: 'Checkout',
            project: project._id
        });
        dMigrated.evidences.push({
            filename: '1700-bbbb-check.txt',
            originalName: 'check.txt',
            mimetype: 'text/plain',
            size: 10,
            storageDir: String(dMigrated._id)
        });
        await dMigrated.save();
        writeFile(baseDir, String(dMigrated._id), '1700-bbbb-check.txt', 'ja migrada');

        // 3. Colisão de pasta legada com arquivo compartilhado + arquivo único
        const dColA = await Demanda.create({
            demandaId: 'QA-1',
            nome: 'Mesmo Nome',
            project: project._id,
            evidences: [
                { filename: '1700-cccc-shared.txt', originalName: 'shared.txt', mimetype: 'text/plain', size: 13 },
                { filename: '1700-dddd-only-a.txt', originalName: 'only-a.txt', mimetype: 'text/plain', size: 6 }
            ]
        });
        const dColB = await Demanda.create({
            demandaId: 'QA1',
            nome: 'Mesmo Nome',
            project: project._id,
            evidences: [
                { filename: '1700-cccc-shared.txt', originalName: 'shared.txt', mimetype: 'text/plain', size: 13 }
            ]
        });
        writeFile(baseDir, 'QA1_Mesmo_Nome', '1700-cccc-shared.txt', 'compartilhado');
        writeFile(baseDir, 'QA1_Mesmo_Nome', '1700-dddd-only-a.txt', 'so-a!!');

        // 4. Evidência ausente no disco e caminho inválido
        const dBroken = await Demanda.create({
            demandaId: 'DM-30',
            nome: 'Quebrada',
            project: project._id,
            evidences: [
                { filename: '1700-eeee-falta.txt', originalName: 'falta.txt', mimetype: 'text/plain', size: 5 },
                { filename: '../fora.txt', originalName: 'fora.txt', mimetype: 'text/plain', size: 5 }
            ]
        });

        // 5. Arquivo órfão no disco (não referenciado por nenhuma demanda)
        writeFile(baseDir, 'ORFAO_Solto', '1700-ffff-orfao.txt', 'arquivo sem dono');

        const inv = await buildEvidenceInventory({ evidenceBaseDir: baseDir });

        assert.equal(inv.summary.demandas, 5);
        assert.equal(inv.summary.evidences, 7);
        assert.equal(inv.summary.migrated, 1);
        assert.equal(inv.summary.ready, 2); // dReady + only-a de dColA
        assert.equal(inv.summary.collisions, 2); // shared.txt em dColA e dColB
        assert.equal(inv.summary.missing, 1);
        assert.equal(inv.summary.invalidPaths, 1);
        assert.equal(inv.summary.orphans, 1);

        assert.ok(inv.collisions.some((c) => c.type === 'shared_directory' && c.directory === 'QA1_Mesmo_Nome' && c.demandaIds.length === 2));
        assert.ok(inv.collisions.some((c) => c.type === 'shared_file' && c.filename === '1700-cccc-shared.txt'));
        assert.equal(inv.missing[0].demandaId, String(dBroken._id));
        assert.equal(inv.orphans[0].relativePath, path.join('ORFAO_Solto', '1700-ffff-orfao.txt'));

        // Dry-run não altera nada
        const dry = await migrateEvidences({ evidenceBaseDir: baseDir, dryRun: true });
        assert.equal(dry.dryRun, true);
        assert.equal(dry.migrated.length, 0);
        assert.equal(fs.existsSync(path.join(baseDir, String(dReady._id))), false);
        assert.equal((await Demanda.findById(dReady._id).lean()).evidences[0].storageDir, undefined);
        assert.equal(fs.existsSync(path.join(baseDir, 'ORFAO_Solto', '1700-ffff-orfao.txt')), true);

        // Confirma ids no inventário
        assert.ok(inv.items.some((item) => item.demandaId === String(dColA._id) && item.filename === '1700-dddd-only-a.txt' && item.status === 'ready'));
        assert.ok(inv.items.some((item) => item.demandaId === String(dColB._id) && item.filename === '1700-cccc-shared.txt' && item.status === 'collision'));
    });

    test('migração copia com integridade SHA-256, preserva órfãos/colisões, suporta retomada idempotente e retorno completo', async () => {
        const baseDir = makeTempDir();
        const manifestDir = makeTempDir();
        const manifestPath = path.join(manifestDir, 'migration-manifest.json');

        const content1 = 'conteudo binario sintetico 001';
        const content2 = 'conteudo binario sintetico 002';
        const sharedContent = 'arquivo em colisao nao movido';
        const orphanContent = 'orfao preservado';

        const d1 = await Demanda.create({
            demandaId: 'MIG-1',
            nome: 'Primeira Demanda',
            project: project._id,
            evidences: [{ filename: '1700-1111-um.txt', originalName: 'um.txt', mimetype: 'text/plain', size: Buffer.byteLength(content1) }]
        });
        const d2 = await Demanda.create({
            demandaId: 'MIG-2',
            nome: 'Segunda Demanda',
            project: project._id,
            evidences: [{ filename: '1700-2222-dois.txt', originalName: 'dois.txt', mimetype: 'text/plain', size: Buffer.byteLength(content2) }]
        });
        // Colisão compartilhada que deve ser ignorada pela migração automática
        const dCol1 = await Demanda.create({
            demandaId: 'COL-1',
            nome: 'Igual',
            project: project._id,
            evidences: [{ filename: '1700-3333-col.txt', originalName: 'col.txt', mimetype: 'text/plain', size: Buffer.byteLength(sharedContent) }]
        });
        const dCol2 = await Demanda.create({
            demandaId: 'COL1',
            nome: 'Igual',
            project: project._id,
            evidences: [{ filename: '1700-3333-col.txt', originalName: 'col.txt', mimetype: 'text/plain', size: Buffer.byteLength(sharedContent) }]
        });

        writeFile(baseDir, 'MIG1_Primeira_Demanda', '1700-1111-um.txt', content1);
        writeFile(baseDir, 'MIG2_Segunda_Demanda', '1700-2222-dois.txt', content2);
        writeFile(baseDir, 'COL1_Igual', '1700-3333-col.txt', sharedContent);
        const orphanFile = writeFile(baseDir, 'ORFAO', 'sem-dono.txt', orphanContent);

        // Simula retomada após execução interrompida no meio: arquivo da d1 já copiado para o destino, mas banco sem storageDir.
        writeFile(baseDir, String(d1._id), '1700-1111-um.txt', content1);

        const firstRun = await migrateEvidences({ evidenceBaseDir: baseDir, manifestPath });
        assert.equal(firstRun.migrated.length, 2);
        assert.equal(firstRun.skipped.filter((s) => s.status === 'collision').length, 2);

        // Metadados atualizados e arquivos íntegros no destino estável
        const afterD1 = await Demanda.findById(d1._id).lean();
        const afterD2 = await Demanda.findById(d2._id).lean();
        assert.equal(afterD1.evidences[0].storageDir, String(d1._id));
        assert.equal(afterD2.evidences[0].storageDir, String(d2._id));
        assert.equal(sha256(fs.readFileSync(path.join(baseDir, String(d1._id), '1700-1111-um.txt'))), sha256(content1));
        assert.equal(sha256(fs.readFileSync(path.join(baseDir, String(d2._id), '1700-2222-dois.txt'))), sha256(content2));

        // Colisões e órfãos intocados
        assert.equal((await Demanda.findById(dCol1._id).lean()).evidences[0].storageDir, undefined);
        assert.equal((await Demanda.findById(dCol2._id).lean()).evidences[0].storageDir, undefined);
        assert.equal(fs.readFileSync(orphanFile, 'utf8'), orphanContent);

        // Segunda execução é idempotente (0 novos itens migrados)
        const secondRun = await migrateEvidences({ evidenceBaseDir: baseDir, manifestPath });
        assert.equal(secondRun.migrated.length, 0);

        // Integridade com manifesto: colisões/órfãos reportados, mas zero hash/size mismatch ou missing
        const checkAfter = await verifyEvidenceIntegrity({ evidenceBaseDir: baseDir, manifest: firstRun.manifest });
        assert.equal(checkAfter.missing.length, 0);
        assert.equal(checkAfter.sizeMismatches.length, 0);
        assert.equal(checkAfter.hashMismatches.length, 0);
        assert.equal(checkAfter.orphans.length, 1);

        // Retorno (rollback) via manifesto em disco
        const rolledBack = await rollbackEvidenceMigration({ evidenceBaseDir: baseDir, manifestPath });
        assert.equal(rolledBack.errors.length, 0);
        assert.equal(rolledBack.restored.length, 2);

        const rbD1 = await Demanda.findById(d1._id).lean();
        const rbD2 = await Demanda.findById(d2._id).lean();
        assert.equal(rbD1.evidences[0].storageDir, undefined);
        assert.equal(rbD2.evidences[0].storageDir, undefined);
        // Arquivo criado pela migração (d2) foi removido no rollback; originais continuam intactos
        assert.equal(fs.existsSync(path.join(baseDir, String(d2._id), '1700-2222-dois.txt')), false);
        assert.equal(fs.readFileSync(path.join(baseDir, 'MIG1_Primeira_Demanda', '1700-1111-um.txt'), 'utf8'), content1);
        assert.equal(fs.readFileSync(path.join(baseDir, 'MIG2_Segunda_Demanda', '1700-2222-dois.txt'), 'utf8'), content2);
    });

    test('migração recusa sobrescrever destino existente com hash divergente', async () => {
        const baseDir = makeTempDir();
        const demanda = await Demanda.create({
            demandaId: 'CNF-1',
            nome: 'Conflito Hash',
            project: project._id,
            evidences: [{ filename: '1700-9999-dup.txt', originalName: 'dup.txt', mimetype: 'text/plain', size: 15 }]
        });
        writeFile(baseDir, 'CNF1_Conflito_Hash', '1700-9999-dup.txt', 'conteudo legado');
        writeFile(baseDir, String(demanda._id), '1700-9999-dup.txt', 'conteudo diferente no destino');

        const result = await migrateEvidences({ evidenceBaseDir: baseDir });

        assert.equal(result.migrated.length, 0);
        assert.ok(result.inventory.collisions.some((c) => c.type === 'hash_conflict' && c.demandaId === String(demanda._id)));
        assert.equal(fs.readFileSync(path.join(baseDir, String(demanda._id), '1700-9999-dup.txt'), 'utf8'), 'conteudo diferente no destino');
    });

    test('demanda legada renomeada com storageDir fixado migra para ObjectId, detecta adulteração e retorna ao storageDir anterior', async () => {
        const baseDir = makeTempDir();
        const content = 'evidencia de demanda renomeada antes da migracao';
        const demanda = await Demanda.create({
            demandaId: 'REN-2',
            nome: 'Nome Atual',
            project: project._id,
            evidences: [{
                filename: '1700-4444-ren.txt',
                originalName: 'ren.txt',
                mimetype: 'text/plain',
                size: Buffer.byteLength(content),
                storageDir: 'OLD1_Nome_Antigo'
            }]
        });
        writeFile(baseDir, 'OLD1_Nome_Antigo', '1700-4444-ren.txt', content);

        const migrated = await migrateEvidences({ evidenceBaseDir: baseDir });
        assert.equal(migrated.migrated.length, 1);
        assert.equal((await Demanda.findById(demanda._id).lean()).evidences[0].storageDir, String(demanda._id));

        const cleanCheck = await verifyEvidenceIntegrity({ evidenceBaseDir: baseDir, manifest: migrated.manifest });
        assert.equal(cleanCheck.ok, true);
        assert.equal(cleanCheck.orphans.length, 0);

        // Adulteração no arquivo migrado é detectada por tamanho e hash
        const targetFile = path.join(baseDir, String(demanda._id), '1700-4444-ren.txt');
        fs.writeFileSync(targetFile, 'adulterado');
        const tamperedCheck = await verifyEvidenceIntegrity({ evidenceBaseDir: baseDir, manifest: migrated.manifest });
        assert.equal(tamperedCheck.ok, false);
        assert.equal(tamperedCheck.sizeMismatches.length, 1);
        assert.equal(tamperedCheck.hashMismatches.length, 1);

        // Restaura conteúdo íntegro no destino e remove origem para validar recuperação no rollback
        fs.writeFileSync(targetFile, content);
        fs.rmSync(path.join(baseDir, 'OLD1_Nome_Antigo', '1700-4444-ren.txt'), { force: true });

        const rolledBack = await rollbackEvidenceMigration({ evidenceBaseDir: baseDir, manifest: migrated.manifest });
        assert.equal(rolledBack.errors.length, 0);
        assert.equal((await Demanda.findById(demanda._id).lean()).evidences[0].storageDir, 'OLD1_Nome_Antigo');
        assert.equal(fs.readFileSync(path.join(baseDir, 'OLD1_Nome_Antigo', '1700-4444-ren.txt'), 'utf8'), content);
        assert.equal(fs.existsSync(targetFile), false);
    });

    test('restauração conjunta de massa sintética passa na integridade e detecta restauração parcial de só um lado', async () => {
        const liveDir = makeTempDir();
        const restoredDir = makeTempDir();
        const partialDir = makeTempDir();

        const payload = 'evidencia de restauracao conjunta';
        const demanda = await Demanda.create({
            demandaId: 'RST-1',
            nome: 'Demanda Restaurada',
            project: project._id
        });
        demanda.evidences.push({
            filename: '1700-7777-conjunta.txt',
            originalName: 'conjunta.txt',
            mimetype: 'text/plain',
            size: Buffer.byteLength(payload),
            storageDir: String(demanda._id)
        });
        await demanda.save();
        writeFile(liveDir, String(demanda._id), '1700-7777-conjunta.txt', payload);

        // Ensaio de snapshot + restauração conjunta em banco e pasta separados
        const snapshotDocs = await Demanda.find({}).lean();
        fs.cpSync(liveDir, restoredDir, { recursive: true });

        const restoredConn = mongoose.createConnection(process.env.MONGO_URI || 'mongodb://mongodb-service:27017/testflow-test-evidence-restored');
        try {
            await restoredConn.asPromise();
            const RestoredDemanda = restoredConn.model('Demanda', Demanda.schema);
            await RestoredDemanda.deleteMany({});
            await RestoredDemanda.insertMany(snapshotDocs);

            // Restauração conjunta (banco + arquivos) está íntegra
            const okCheck = await verifyEvidenceIntegrity({ evidenceBaseDir: restoredDir, DemandaModel: RestoredDemanda });
            assert.equal(okCheck.ok, true);
            assert.equal(okCheck.checked, 1);
            assert.equal(okCheck.missing.length, 0);
            assert.equal(okCheck.orphans.length, 0);

            // Restaurar só o banco sem os arquivos é detectado como arquivo ausente
            const missingCheck = await verifyEvidenceIntegrity({ evidenceBaseDir: partialDir, DemandaModel: RestoredDemanda });
            assert.equal(missingCheck.ok, false);
            assert.equal(missingCheck.missing.length, 1);

            // Restaurar arquivo extra sem metadados no banco é detectado como órfão
            writeFile(restoredDir, String(demanda._id), '1700-8888-sobra.txt', 'arquivo sem registro');
            const orphanCheck = await verifyEvidenceIntegrity({ evidenceBaseDir: restoredDir, DemandaModel: RestoredDemanda });
            assert.equal(orphanCheck.ok, false);
            assert.equal(orphanCheck.orphans.length, 1);
        } finally {
            await restoredConn.dropDatabase();
            await restoredConn.close();
        }
    });
});
