const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, beforeEach, describe, test } = require('node:test');
const { call, createCatalog, createProfiles } = require('./support/api');
const { connectTo, dropAndDisconnect } = require('./support/database');
const AuditLog = require('../models/AuditLog');
const Demanda = require('../models/Demanda');
const Scenario = require('../models/Scenario');
const SystemConfig = require('../models/SystemConfig');
const {
    PLATFORM_ALLOWLIST_KEY,
    isUrlAuthorizedByCatalog,
    validateAndNormalizeCatalog,
    getPlatformCatalog,
    savePlatformCatalog,
    validateAuthorizedLink,
} = require('../services/platformCatalogService');

describe('catálogo de plataformas: validação de URLs e catálogo', () => {
    const catalog = {
        Redmine: 'https://redmine.example.test/issues/',
        RedmineCustomPort: 'https://redmine.example.test:8443/app/issues/',
        Mantis: 'https://mantis.example.test/view.php?id=',
        HttpLegacy: 'http://tracker.internal.test/tickets/',
    };

    test('autoriza URLs canônicas válidas por protocolo, host, porta, caminho-base e query-base', () => {
        const cases = [
            ['https://redmine.example.test/issues/1234', 'Redmine'],
            ['https://redmine.example.test:443/issues/1234', 'Redmine'],
            ['https://REDMINE.EXAMPLE.TEST/issues/sub/1234?tab=notes', 'Redmine'],
            ['https://redmine.example.test:8443/app/issues/99', 'RedmineCustomPort'],
            ['https://mantis.example.test/view.php?id=42', 'Mantis'],
            ['http://tracker.internal.test:80/tickets/PROJ-7', 'HttpLegacy'],
        ];

        for (const [candidate, expectedPlatform] of cases) {
            const result = isUrlAuthorizedByCatalog(candidate, catalog);
            assert.equal(result.allowed, true, `deveria aceitar ${candidate}`);
            assert.equal(result.platform, expectedPlatform);
        }
    });

    test('bloqueia lista vazia, protocolo divergente, credenciais embutidas e esquemas inseguros', () => {
        assert.equal(isUrlAuthorizedByCatalog('https://redmine.example.test/issues/1', {}).allowed, false);
        assert.equal(isUrlAuthorizedByCatalog('https://redmine.example.test/issues/1', null).allowed, false);

        const blocked = [
            'http://redmine.example.test/issues/1',
            'https://tracker.internal.test/tickets/1',
            'javascript:alert(1)',
            'data:text/html,<h1>x</h1>',
            'file:///etc/passwd',
            'https://user:pass@redmine.example.test/issues/1',
            'https://redmine.example.test@evil.example.test/issues/1',
        ];
        for (const candidate of blocked) {
            assert.equal(isUrlAuthorizedByCatalog(candidate, catalog).allowed, false, `deveria bloquear ${candidate}`);
        }
    });

    test('bloqueia domínios falsos, portas divergentes, falsos prefixos de caminho e URL-base sem complemento', () => {
        const blocked = [
            'https://redmine.example.test.evil.test/issues/1',
            'https://redmine.example.test-evil.test/issues/1',
            'https://evil.test/https://redmine.example.test/issues/1',
            'https://redmine.example.test:8443/issues/1',
            'https://redmine.example.test/app/issues/99',
            'https://redmine.example.test:8444/app/issues/99',
            'https://redmine.example.test/issues-admin/1',
            'https://redmine.example.test/issues2/1',
            'https://redmine.example.test/issues',
            'https://redmine.example.test/issues/',
            'https://mantis.example.test/view.php?id=',
            'https://mantis.example.test/view.php?id=42&redirect=https://evil.test',
            'https://mantis.example.test/view.php/extra?id=42',
            'https://mantis.example.test/other.php?id=42',
        ];
        for (const candidate of blocked) {
            assert.equal(isUrlAuthorizedByCatalog(candidate, catalog).allowed, false, `deveria bloquear ${candidate}`);
        }
    });

    test('bloqueia path traversal, encoding malicioso, barras invertidas, espaços e caracteres de controle', () => {
        const blocked = [
            'https://redmine.example.test/issues/../admin',
            'https://redmine.example.test/issues/./123',
            'https://redmine.example.test/issues/%2e%2e/admin',
            'https://redmine.example.test/issues/%2E%2E%2Fadmin',
            'https://redmine.example.test/issues/%252e%252e/admin',
            'https://redmine.example.test/issues/123%2f..%2fadmin',
            'https://redmine.example.test/issues/%5cadmin',
            'https://redmine.example.test/issues/123\\admin',
            'https://redmine.example.test/issues/123%00',
            'https://redmine.example.test/issues/123%0d%0a',
            'https://redmine.example.test/issues/%ZZ',
            ' https://redmine.example.test/issues/123',
            'https://redmine.example.test/issues/123 ',
            'https://redmine.example.test/issues/123 456',
        ];
        for (const candidate of blocked) {
            assert.equal(isUrlAuthorizedByCatalog(candidate, catalog).allowed, false, `deveria bloquear ${candidate}`);
        }
    });

    test('valida e normaliza entradas do catálogo rejeitando estruturas e URLs inválidas', () => {
        const normalized = validateAndNormalizeCatalog({
            ' Redmine ': 'https://REDMINE.Example.Test:443/issues',
            Mantis: 'https://mantis.example.test/view.php?id=',
        });

        assert.deepEqual(normalized.map, {
            Redmine: 'https://redmine.example.test/issues/',
            Mantis: 'https://mantis.example.test/view.php?id=',
        });

        assert.throws(() => validateAndNormalizeCatalog(null));
        assert.throws(() => validateAndNormalizeCatalog([]));
        assert.throws(() => validateAndNormalizeCatalog({ '': 'https://a.example.test/' }));
        assert.throws(() => validateAndNormalizeCatalog({ Bad: 'javascript:alert(1)' }));
        assert.throws(() => validateAndNormalizeCatalog({ Creds: 'https://u:p@a.example.test/' }));
        assert.throws(() => validateAndNormalizeCatalog({ Hash: 'https://a.example.test/issues/#top' }));
        assert.throws(() => validateAndNormalizeCatalog({ Traversal: 'https://a.example.test/issues/../x' }));
        assert.throws(() => validateAndNormalizeCatalog({ Redmine: 'https://a.test/', redmine: 'https://b.test/' }));
        assert.throws(() => validateAndNormalizeCatalog(JSON.parse('{"__proto__":"https://a.test/"}')));
        assert.throws(() => validateAndNormalizeCatalog({ ' __proto__ ': 'https://a.test/' }));
        assert.throws(() => validateAndNormalizeCatalog({ '  constructor  ': 'https://a.test/' }));
        assert.throws(() => validateAndNormalizeCatalog({ ' PROTOTYPE ': 'https://a.test/' }));
    });
});

describe('catálogo de plataformas: persistência em MongoDB e migração', () => {
    before(async () => {
        await connectTo('testflow-test-platform-catalog');
    });

    beforeEach(async () => {
        await SystemConfig.deleteMany({ key: PLATFORM_ALLOWLIST_KEY });
    });

    after(dropAndDisconnect);

    test('migra arquivo legado para MongoDB e mantém catálogo após remoção do arquivo', async () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'testflow-migrate-'));
        const legacyFile = path.join(tempDir, 'allowlist.json');
        fs.writeFileSync(legacyFile, JSON.stringify({ // eslint-disable-line security/detect-non-literal-fs-filename
            Redmine: 'https://redmine.example.test/issues',
            Mantis: 'https://mantis.example.test/view.php?id=',
        }), 'utf8');

        try {
            const migrated = await getPlatformCatalog({ allowlistPaths: [legacyFile] });
            assert.deepEqual(migrated, {
                Redmine: 'https://redmine.example.test/issues/',
                Mantis: 'https://mantis.example.test/view.php?id=',
            });

            fs.rmSync(legacyFile, { force: true });

            const afterRemoval = await getPlatformCatalog({ allowlistPaths: [legacyFile] });
            assert.deepEqual(afterRemoval, {
                Redmine: 'https://redmine.example.test/issues/',
                Mantis: 'https://mantis.example.test/view.php?id=',
            });

            const persisted = await SystemConfig.findOne({ key: PLATFORM_ALLOWLIST_KEY }).lean();
            assert.ok(persisted);
            assert.equal(persisted.value.platforms.length, 2);
        } finally {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });

    test('salvar catálogo vazio em MongoDB não reimporta arquivo legado e bloqueia links', async () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'testflow-empty-'));
        const legacyFile = path.join(tempDir, 'allowlist.json');
        fs.writeFileSync(legacyFile, JSON.stringify({ Redmine: 'https://redmine.example.test/issues/' }), 'utf8'); // eslint-disable-line security/detect-non-literal-fs-filename

        try {
            await savePlatformCatalog({});
            const current = await getPlatformCatalog({ allowlistPaths: [legacyFile] });
            assert.deepEqual(current, {});

            const check = await validateAuthorizedLink('https://redmine.example.test/issues/1', {
                allowlistPaths: [legacyFile],
            });
            assert.equal(check.allowed, false);
        } finally {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });

    test('arquivo ausente ou banco indisponível falha fechado sem liberar URL arbitrária', async (t) => {
        const missingFile = path.join(os.tmpdir(), `missing-${Date.now()}.json`);
        const emptyResult = await validateAuthorizedLink('https://qualquer.example.test/1', {
            allowlistPaths: [missingFile],
        });
        assert.equal(emptyResult.allowed, false);

        t.mock.method(SystemConfig, 'findOne', () => {
            throw new Error('MongoDB indisponível');
        });
        const unavailable = await validateAuthorizedLink('https://qualquer.example.test/1', {
            allowlistPaths: [missingFile],
        });
        assert.equal(unavailable.allowed, false);
        assert.equal(unavailable.unavailable, true);
    });
});

describe('catálogo de plataformas: API de demandas, erros e preservação de legados', () => {
    let admin;
    let analyst;

    before(async () => {
        await connectTo('testflow-test-platform-catalog-api');
        ({ admin, analyst } = await createProfiles());
    });

    beforeEach(async () => {
        await SystemConfig.deleteMany({ key: PLATFORM_ALLOWLIST_KEY });
    });

    after(dropAndDisconnect);

    test('POST /api/config/allowlist valida, normaliza, persiste em SystemConfig e registra auditoria', async () => {
        const bad = await call('post', '/api/config/allowlist', admin.token)
            .send({ Invalida: 'javascript:alert(1)' });
        assert.equal(bad.status, 400);

        const saved = await call('post', '/api/config/allowlist', admin.token)
            .send({
                Redmine: 'https://REDMINE.Example.Test/issues',
                Mantis: 'https://mantis.example.test/view.php?id=',
            });
        assert.equal(saved.status, 200);
        assert.deepEqual(saved.body.data, {
            Redmine: 'https://redmine.example.test/issues/',
            Mantis: 'https://mantis.example.test/view.php?id=',
        });

        const loaded = await call('get', '/api/config/allowlist', analyst.token);
        assert.equal(loaded.status, 200);
        assert.deepEqual(loaded.body, saved.body.data);

        const audit = await AuditLog.findOne({ entity: 'Allowlist', action: 'UPDATE' }).sort({ createdAt: -1 }).lean();
        assert.ok(audit);
        assert.deepEqual(audit.details.new, {
            Redmine: 'https://redmine.example.test/issues/',
            Mantis: 'https://mantis.example.test/view.php?***',
        });
    });

    test('demandas e erros compartilham catálogo, bloqueiam falsos prefixos/encoding e recusam lista indisponível', async (t) => {
        const { project, scenario } = await createCatalog('shared-catalog');

        // Com catálogo vazio, tanto demanda quanto Com Erro são recusados.
        const emptyDemanda = await call('post', '/api/demandas', analyst.token).send({
            demandaId: 'CAT-1', nome: 'Sem catálogo', project: project._id,
            linkDemanda: 'https://redmine.example.test/issues/1',
        });
        assert.equal(emptyDemanda.status, 400);

        const emptyError = await call('patch', `/api/scenarios/${scenario._id}/status`, analyst.token)
            .send({ status: 'Com Erro', mantisLink: 'https://redmine.example.test/issues/1' });
        assert.equal(emptyError.status, 400);

        // Configura plataformas autorizadas.
        await call('post', '/api/config/allowlist', admin.token).send({
            Redmine: 'https://redmine.example.test:8443/issues/',
            Mantis: 'https://mantis.example.test/view.php?id=',
        });

        // Com Erro sem link é recusado.
        const missingLink = await call('patch', `/api/scenarios/${scenario._id}/status`, analyst.token)
            .send({ status: 'Com Erro', mantisLink: '' });
        assert.equal(missingLink.status, 400);

        // Falsos prefixos, porta divergente e encoding são recusados em demandas e erros.
        for (const badUrl of [
            'https://redmine.example.test.evil.test:8443/issues/1',
            'https://redmine.example.test/issues/1',
            'https://redmine.example.test:8443/issues-admin/1',
            'https://redmine.example.test:8443/issues/%2e%2e/admin',
            'https://mantis.example.test/view.php?id=10&evil=1',
        ]) {
            const demRes = await call('post', '/api/demandas', analyst.token).send({
                demandaId: 'CAT-BAD', nome: 'Ruim', project: project._id, linkDemanda: badUrl,
            });
            assert.equal(demRes.status, 400, `demanda deveria bloquear ${badUrl}`);

            const errRes = await call('patch', `/api/scenarios/${scenario._id}/status`, analyst.token)
                .send({ status: 'Com Erro', mantisLink: badUrl });
            assert.equal(errRes.status, 400, `erro deveria bloquear ${badUrl}`);
        }

        // URLs autorizadas passam em ambos.
        const okDemanda = await call('post', '/api/demandas', analyst.token).send({
            demandaId: 'CAT-OK', nome: 'Válida', project: project._id,
            linkDemanda: 'https://redmine.example.test:8443/issues/55',
        });
        assert.equal(okDemanda.status, 201);
        assert.equal(okDemanda.body.linkDemanda, 'https://redmine.example.test:8443/issues/55');

        const okError = await call('patch', `/api/scenarios/${scenario._id}/status`, analyst.token)
            .send({ status: 'Com Erro', mantisLink: 'https://mantis.example.test/view.php?id=77' });
        assert.equal(okError.status, 200);
        assert.equal(okError.body.mantisLink, 'https://mantis.example.test/view.php?id=77');

        // Falha ao ler catálogo retorna 503 sem liberar URL.
        t.mock.method(SystemConfig, 'findOne', () => {
            throw new Error('db down');
        });
        const downDemanda = await call('post', '/api/demandas', analyst.token).send({
            demandaId: 'CAT-503', nome: 'Indisponível', project: project._id,
            linkDemanda: 'https://redmine.example.test:8443/issues/56',
        });
        assert.equal(downDemanda.status, 503);

        const downError = await call('patch', `/api/scenarios/${scenario._id}/status`, analyst.token)
            .send({ status: 'Com Erro', mantisLink: 'https://mantis.example.test/view.php?id=78' });
        assert.equal(downError.status, 503);
    });

    test('remoção de plataforma preserva link legado inalterado ao editar outros campos, bloqueia novos destinos e permite remoção explícita', async () => {
        const { project, scenario } = await createCatalog('legacy-preserve');
        await call('post', '/api/config/allowlist', admin.token).send({
            Antiga: 'https://antiga.example.test/tickets/',
            Nova: 'https://nova.example.test/issues/',
        });

        const created = await call('post', '/api/demandas', analyst.token).send({
            demandaId: 'LEG-1', nome: 'Com link antigo', project: project._id,
            linkDemanda: 'https://antiga.example.test/tickets/900',
        });
        assert.equal(created.status, 201);

        // Admin remove a plataforma "Antiga".
        await call('post', '/api/config/allowlist', admin.token).send({
            Nova: 'https://nova.example.test/issues/',
        });

        // Editar outro campo mantendo o link legado preservado continua permitido.
        const keepLegacy = await call('put', `/api/demandas/${created.body._id}`, analyst.token).send({
            demandaId: 'LEG-1', nome: 'Nome atualizado', status: 'Testando',
            linkDemanda: 'https://antiga.example.test/tickets/900',
        });
        assert.equal(keepLegacy.status, 200);
        assert.equal(keepLegacy.body.linkDemanda, 'https://antiga.example.test/tickets/900');

        // Tentar apontar para outro ticket na plataforma removida é bloqueado.
        const changeToRemoved = await call('put', `/api/demandas/${created.body._id}`, analyst.token).send({
            demandaId: 'LEG-1', nome: 'Nome atualizado', status: 'Testando',
            linkDemanda: 'https://antiga.example.test/tickets/901',
        });
        assert.equal(changeToRemoved.status, 400);

        // Novo erro usando a plataforma removida também é bloqueado.
        const errorRemoved = await call('patch', `/api/scenarios/${scenario._id}/status`, analyst.token)
            .send({ status: 'Com Erro', mantisLink: 'https://antiga.example.test/tickets/900' });
        assert.equal(errorRemoved.status, 400);

        // Remoção explícita do link legado é permitida.
        const clearLegacy = await call('put', `/api/demandas/${created.body._id}`, analyst.token).send({
            demandaId: 'LEG-1', nome: 'Sem link', status: 'Testando',
            linkDemanda: '',
        });
        assert.equal(clearLegacy.status, 200);
        assert.equal((await Demanda.findById(created.body._id).lean()).linkDemanda, '');

        // Resetar cenário (Passou/Aguardando) continua funcionando sem precisar de link.
        const passScenario = await call('patch', `/api/scenarios/${scenario._id}/status`, analyst.token)
            .send({ status: 'Passou', mantisLink: '' });
        assert.equal(passScenario.status, 200);
        assert.equal((await Scenario.findById(scenario._id).lean()).mantisLink, '');
    });
});
