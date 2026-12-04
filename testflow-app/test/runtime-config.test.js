const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { describe, test } = require('node:test');
const mongoose = require('mongoose');
const PendingEmail = require('../models/PendingEmail');
const User = require('../models/User');
const {
    parsePort,
    parseAllowedMongoHosts,
    validateMongoConfig,
    validatePublicUrl,
    parseCorsAllowedOrigins,
    isCorsOriginAllowed,
    getRuntimeConfig,
} = require('../config/runtime');

const appDir = path.resolve(__dirname, '..');

const runEntrypoint = async (entryFile, env = {}, timeoutMs = 15000) => {
    const cleanEnv = { ...process.env };
    for (const key of ['JWT_SECRET', 'PORT', 'MONGO_URI', 'MONGO_ALLOWED_HOSTS', 'MONGO_AUTH_POLICY', 'FRONTEND_URL', 'CORS_ALLOWED_ORIGINS', 'ALLOWLIST_PATH']) {
        delete cleanEnv[key];
    }
    Object.assign(cleanEnv, env);
    const child = spawn(process.execPath, [path.join(appDir, entryFile)], {
        cwd: appDir,
        env: cleanEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
    }, timeoutMs);
    try {
        const [code, signal] = await once(child, 'exit');
        return { code, signal, stdout, stderr, timedOut };
    } finally {
        clearTimeout(timer);
    }
};

describe('Configuração validada de porta e banco de dados', () => {
    test('parsePort usa 3000 por padrão e aceita portas válidas entre 1 e 65535', () => {
        assert.equal(parsePort(undefined), 3000);
        assert.equal(parsePort(''), 3000);
        assert.equal(parsePort('   '), 3000);
        assert.equal(parsePort('1'), 1);
        assert.equal(parsePort('3000'), 3000);
        assert.equal(parsePort(' 8080 '), 8080);
        assert.equal(parsePort('65535'), 65535);
    });

    test('parsePort rejeita portas inválidas ou fora da faixa', () => {
        for (const invalid of ['0', '-1', '65536', 'abc', '3000px', '3000.5', '1e3', '0x10']) {
            assert.throws(
                () => parsePort(invalid),
                (error) => error.code === 'RUNTIME_CONFIG_INVALID'
            );
        }
    });

    test('parseAllowedMongoHosts usa mongodb-service por padrão e rejeita wildcard', () => {
        assert.deepEqual([...parseAllowedMongoHosts(undefined)], ['mongodb-service']);
        assert.deepEqual([...parseAllowedMongoHosts('')], ['mongodb-service']);
        assert.deepEqual(
            [...parseAllowedMongoHosts('MongoDB-Service, db-replica.internal ')],
            ['mongodb-service', 'db-replica.internal']
        );

        for (const invalid of ['*', 'mongodb-service,*', 'mongodb-service,,db2', 'host com espaco', 'http://mongodb-service']) {
            assert.throws(
                () => parseAllowedMongoHosts(invalid),
                (error) => error.code === 'RUNTIME_CONFIG_INVALID'
            );
        }
    });

    test('validateMongoConfig aceita destino aprovado com credenciais e aplica política de autenticação', () => {
        const withAuth = validateMongoConfig({
            mongoUri: 'mongodb://appuser:s3cret-pass-1234@mongodb-service:27017/testflow-db?authSource=testflow-db',
            allowedHosts: 'mongodb-service',
            authPolicy: 'required',
        });
        assert.equal(withAuth.database, 'testflow-db');
        assert.deepEqual(withAuth.hosts, ['mongodb-service']);
        assert.equal(withAuth.authMode, 'authenticated');

        // Credenciais presentes também satisfazem quando MONGO_AUTH_POLICY não é informada.
        const implicitAuth = validateMongoConfig({
            mongoUri: 'mongodb://appuser:s3cret-pass-1234@mongodb-service:27017/testflow-db?authSource=testflow-db',
        });
        assert.equal(implicitAuth.authMode, 'authenticated');

        // Política explícita legacy-no-auth permite URI sem credenciais em destino aprovado.
        const legacy = validateMongoConfig({
            mongoUri: 'mongodb://mongodb-service:27017/testflow-db',
            authPolicy: 'legacy-no-auth',
        });
        assert.equal(legacy.authMode, 'legacy-no-auth');
        assert.equal(legacy.database, 'testflow-db');
    });

    test('validateMongoConfig aceita replica set e mongodb+srv apenas quando todos os hosts são aprovados', () => {
        const replica = validateMongoConfig({
            mongoUri: 'mongodb://appuser:s3cret-pass-1234@mongo-a.internal:27017,mongo-b.internal:27018/testflow-db?replicaSet=rs0',
            allowedHosts: 'mongo-a.internal,mongo-b.internal',
            authPolicy: 'required',
        });
        assert.deepEqual(replica.hosts, ['mongo-a.internal', 'mongo-b.internal']);

        const srv = validateMongoConfig({
            mongoUri: 'mongodb+srv://appuser:s3cret-pass-1234@cluster.internal/testflow-db',
            allowedHosts: 'cluster.internal',
            authPolicy: 'required',
        });
        assert.deepEqual(srv.hosts, ['cluster.internal']);

        assert.throws(
            () => validateMongoConfig({
                mongoUri: 'mongodb://appuser:s3cret-pass-1234@mongo-a.internal:27017,evil.example.test:27017/testflow-db',
                allowedHosts: 'mongo-a.internal',
                authPolicy: 'required',
            }),
            (error) => error.code === 'RUNTIME_CONFIG_INVALID'
        );

        // mongodb+srv não permite porta explícita.
        assert.throws(
            () => validateMongoConfig({
                mongoUri: 'mongodb+srv://appuser:s3cret-pass-1234@cluster.internal:27017/testflow-db',
                allowedHosts: 'cluster.internal',
                authPolicy: 'required',
            }),
            (error) => error.code === 'RUNTIME_CONFIG_INVALID'
        );
    });

    test('validateMongoConfig rejeita ausência de política aprovada, destino não aprovado, URI malformada e nunca vaza senha', () => {
        const secretPassword = 'super-secret-mongo-password-xyz';
        const badCases = [
            // Sem credenciais e sem política aprovada
            { mongoUri: 'mongodb://mongodb-service:27017/testflow-db', authPolicy: undefined },
            { mongoUri: 'mongodb://mongodb-service:27017/testflow-db', authPolicy: '' },
            { mongoUri: 'mongodb://mongodb-service:27017/testflow-db', authPolicy: 'required' },
            // Política desconhecida
            { mongoUri: 'mongodb://mongodb-service:27017/testflow-db', authPolicy: 'disabled' },
            // Destino fora da lista aprovada (com senha que não pode aparecer no erro)
            { mongoUri: `mongodb://appuser:${secretPassword}@unapproved.example.test:27017/testflow-db`, authPolicy: 'required' },
            // Esquema inválido
            { mongoUri: `http://appuser:${secretPassword}@mongodb-service:27017/testflow-db`, authPolicy: 'required' },
            // Sem nome de banco explícito
            { mongoUri: `mongodb://appuser:${secretPassword}@mongodb-service:27017/`, authPolicy: 'required' },
            { mongoUri: `mongodb://appuser:${secretPassword}@mongodb-service:27017`, authPolicy: 'required' },
            // Credencial incompleta (usuário sem senha ou senha sem usuário)
            { mongoUri: 'mongodb://appuser@mongodb-service:27017/testflow-db', authPolicy: 'legacy-no-auth' },
            { mongoUri: `mongodb://appuser:@mongodb-service:27017/testflow-db`, authPolicy: 'legacy-no-auth' },
            { mongoUri: `mongodb://:${secretPassword}@mongodb-service:27017/testflow-db`, authPolicy: 'legacy-no-auth' },
            // Porta inválida
            { mongoUri: `mongodb://appuser:${secretPassword}@mongodb-service:99999/testflow-db`, authPolicy: 'required' },
            // Quebra de linha / espaço
            { mongoUri: `mongodb://appuser:${secretPassword}@mongodb-service:27017/testflow db`, authPolicy: 'required' },
        ];

        for (const cfg of badCases) {
            assert.throws(
                () => validateMongoConfig(cfg),
                (error) => {
                    assert.equal(error.code, 'RUNTIME_CONFIG_INVALID');
                    assert.equal(error.message.includes(secretPassword), false, 'erro nunca deve vazar senha');
                    return true;
                }
            );
        }

        // Quando MONGO_AUTH_POLICY está ausente sem credenciais, a mensagem indica a variável e os dois valores.
        assert.throws(
            () => validateMongoConfig({ mongoUri: 'mongodb://mongodb-service:27017/testflow-db', authPolicy: undefined }),
            (error) => {
                assert.equal(error.code, 'RUNTIME_CONFIG_INVALID');
                assert.equal(error.message.includes('MONGO_AUTH_POLICY'), true);
                assert.equal(error.message.includes('required'), true);
                assert.equal(error.message.includes('legacy-no-auth'), true);
                assert.equal(error.message.includes('\n'), false);
                return true;
            }
        );
    });
});

describe('URL pública única e lista CORS por origem normalizada', () => {
    test('validatePublicUrl normaliza URL única e rejeita múltiplas URLs, wildcard ou URL inválida', () => {
        assert.deepEqual(validatePublicUrl(undefined), {
            publicUrl: 'https://localhost/testflow',
            origin: 'https://localhost',
        });
        assert.deepEqual(validatePublicUrl('https://App.Example.Test:8443/testflow///'), {
            publicUrl: 'https://app.example.test:8443/testflow',
            origin: 'https://app.example.test:8443',
        });
        assert.deepEqual(validatePublicUrl('https://app.example.test/'), {
            publicUrl: 'https://app.example.test',
            origin: 'https://app.example.test',
        });

        for (const invalid of [
            'https://a.example.test/testflow,https://b.example.test/testflow',
            '*',
            'ftp://app.example.test/testflow',
            'javascript:alert(1)',
            'https://user:pass@app.example.test/testflow',
            'https://app.example.test/testflow?foo=1',
            'https://app.example.test/testflow#frag',
            'not-a-url',
        ]) {
            assert.throws(
                () => validatePublicUrl(invalid),
                (error) => error.code === 'RUNTIME_CONFIG_INVALID'
            );
        }
    });

    test('parseCorsAllowedOrigins combina origem pública com origens extras e rejeita wildcard ou caminhos', () => {
        const origins = parseCorsAllowedOrigins(
            'https://Extra.Example.Test, https://admin.example.test:8443',
            'https://app.example.test'
        );
        assert.deepEqual(
            [...origins],
            ['https://app.example.test', 'https://extra.example.test', 'https://admin.example.test:8443']
        );

        for (const invalid of [
            '*',
            'https://extra.example.test,*',
            'https://extra.example.test/testflow',
            'https://extra.example.test/',
            'https://extra.example.test?a=1',
            'https://user:pass@extra.example.test',
            'https://extra.example.test,',
            'extra.example.test',
        ]) {
            assert.throws(
                () => parseCorsAllowedOrigins(invalid, 'https://app.example.test'),
                (error) => error.code === 'RUNTIME_CONFIG_INVALID'
            );
        }
    });

    test('isCorsOriginAllowed compara origem normalizada exata e bloqueia prefixos falsos', () => {
        const allowed = parseCorsAllowedOrigins(
            'https://extra.example.test:8443',
            'https://app.example.test'
        );

        assert.equal(isCorsOriginAllowed(undefined, allowed), true);
        assert.equal(isCorsOriginAllowed('https://app.example.test', allowed), true);
        assert.equal(isCorsOriginAllowed('https://APP.EXAMPLE.TEST', allowed), true);
        assert.equal(isCorsOriginAllowed('https://extra.example.test:8443', allowed), true);

        for (const rejected of [
            'https://app',
            'https://app.example',
            'https://app.example.test.evil.test',
            'http://app.example.test',
            'https://app.example.test:8443',
            'https://app.example.test/testflow',
            'https://app.example.test/',
            'https://extra.example.test',
            'null',
            '*',
            'https://user:pass@app.example.test',
        ]) {
            assert.equal(isCorsOriginAllowed(rejected, allowed), false, `deve bloquear origem ${rejected}`);
        }
    });

    test('getRuntimeConfig consolida todas as validações em um único contrato', () => {
        const cfg = getRuntimeConfig({
            PORT: '3456',
            MONGO_URI: 'mongodb://app:super-secret-pass-123@mongodb-service:27017/testflow-db?authSource=testflow-db',
            MONGO_ALLOWED_HOSTS: 'mongodb-service',
            MONGO_AUTH_POLICY: 'required',
            FRONTEND_URL: 'https://portal.example.test/testflow/',
            CORS_ALLOWED_ORIGINS: 'https://partner.example.test',
        });

        assert.equal(cfg.port, 3456);
        assert.equal(cfg.publicUrl, 'https://portal.example.test/testflow');
        assert.equal(cfg.mongoAuthMode, 'authenticated');
        assert.equal(cfg.allowedOrigins.has('https://portal.example.test'), true);
        assert.equal(cfg.allowedOrigins.has('https://partner.example.test'), true);
    });
});

describe('Startup, PORT, CORS e URL pública no servidor real', () => {
    test('server.js e index.js recusam iniciar com configuração inválida e nunca vazam credenciais', { timeout: 25000 }, async () => {
        const jwtSecret = randomBytes(32).toString('hex');
        const mongoSecret = `mongo-secret-${randomBytes(8).toString('hex')}`;
        const cases = [
            {
                label: 'PORT inválida',
                env: { JWT_SECRET: jwtSecret, PORT: '70000', MONGO_AUTH_POLICY: 'legacy-no-auth' },
            },
            {
                label: 'MONGO_URI com host não aprovado',
                env: {
                    JWT_SECRET: jwtSecret,
                    MONGO_URI: `mongodb://app:${mongoSecret}@unapproved.example.test:27017/testflow-db`,
                    MONGO_AUTH_POLICY: 'required',
                },
            },
            {
                label: 'sem política aprovada para MongoDB sem credenciais',
                env: {
                    JWT_SECRET: jwtSecret,
                    MONGO_URI: 'mongodb://mongodb-service:27017/testflow-db',
                },
            },
            {
                label: 'FRONTEND_URL com múltiplas URLs',
                env: {
                    JWT_SECRET: jwtSecret,
                    MONGO_AUTH_POLICY: 'legacy-no-auth',
                    FRONTEND_URL: 'https://a.example.test/testflow,https://b.example.test/testflow',
                },
            },
            {
                label: 'CORS_ALLOWED_ORIGINS com wildcard',
                env: {
                    JWT_SECRET: jwtSecret,
                    MONGO_AUTH_POLICY: 'legacy-no-auth',
                    CORS_ALLOWED_ORIGINS: '*',
                },
            },
        ];

        for (const entry of ['server.js', 'index.js']) {
            for (const testCase of cases) {
                const result = await runEntrypoint(entry, testCase.env);
                assert.equal(result.timedOut, false, `${entry} (${testCase.label}) não deveria travar`);
                assert.equal(result.code, 1, `${entry} (${testCase.label}) deve sair com código 1`);
                const combined = `${result.stdout}\n${result.stderr}`;
                assert.equal(combined.includes('RUNTIME_CONFIG_INVALID'), true, `${entry} (${testCase.label}) deve logar RUNTIME_CONFIG_INVALID`);
                assert.equal(combined.includes(mongoSecret), false, `${entry} (${testCase.label}) não pode vazar credencial`);
                assert.equal(combined.includes(jwtSecret), false, `${entry} (${testCase.label}) não pode vazar JWT_SECRET`);
            }
        }
    });

    test('server.js respeita PORT customizada, aplica CORS exato, gera links únicos de e-mail e usa ALLOWLIST_PATH', { timeout: 30000 }, async (t) => {
        const dbName = `testflow-runtime-${randomBytes(4).toString('hex')}`;
        const mongoUri = `mongodb://mongodb-service:27017/${dbName}`;
        const jwtSecret = randomBytes(32).toString('hex');
        const customPort = 3456;
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'testflow-allowlist-'));
        const allowlistFile = path.join(tempDir, 'nested', 'allowlist.json');
        t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

        await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 10000 });
        t.after(async () => {
            await mongoose.connection.dropDatabase();
            await mongoose.disconnect();
        });

        const adminPassword = randomBytes(16).toString('hex');
        await User.create({
            name: 'Admin Runtime',
            username: 'admin-runtime',
            email: 'admin-runtime@example.test',
            password: adminPassword,
            role: 'admin',
        });

        const child = spawn(process.execPath, ['server.js'], {
            cwd: appDir,
            env: {
                ...process.env,
                JWT_SECRET: jwtSecret,
                PORT: String(customPort),
                MONGO_URI: mongoUri,
                MONGO_ALLOWED_HOSTS: 'mongodb-service',
                MONGO_AUTH_POLICY: 'legacy-no-auth',
                FRONTEND_URL: 'https://portal.example.test/testflow/',
                CORS_ALLOWED_ORIGINS: 'https://extra.example.test,https://admin.example.test:8443',
                ALLOWLIST_PATH: allowlistFile,
            },
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        t.after(async () => {
            if (child.exitCode === null && child.signalCode === null) {
                const closed = once(child, 'exit');
                child.kill('SIGTERM');
                await closed;
            }
        });

        let stdout = '';
        let connected = false;
        child.stdout.on('data', (chunk) => {
            stdout += chunk.toString();
            connected = stdout.includes('Conexão com o MongoDB estabelecida') && stdout.includes(`"port":${customPort}`);
        });
        child.stderr.on('data', () => {});

        for (let attempt = 0; !connected && attempt < 100; attempt += 1) {
            assert.equal(child.exitCode, null, `backend saiu cedo demais: ${stdout}`);
            await delay(100);
        }
        assert.equal(connected, true, 'backend deve subir na PORT customizada e conectar ao MongoDB');

        const base = `http://127.0.0.1:${customPort}`;

        // CORS: origens exatas permitidas (pública e extras).
        for (const allowedOrigin of [
            'https://portal.example.test',
            'https://extra.example.test',
            'https://admin.example.test:8443',
        ]) {
            const resp = await fetch(`${base}/api/system/version`, { headers: { Origin: allowedOrigin } });
            assert.equal(resp.status, 200);
            assert.equal(resp.headers.get('access-control-allow-origin'), allowedOrigin);
        }

        // CORS: prefixos falsos, subdomínios, protocolos, portas e caminhos bloqueados.
        for (const blockedOrigin of [
            'https://portal',
            'https://portal.example.test.evil.test',
            'http://portal.example.test',
            'https://portal.example.test:8443',
            'https://portal.example.test/testflow',
            'null',
        ]) {
            const resp = await fetch(`${base}/api/system/version`, { headers: { Origin: blockedOrigin } });
            assert.equal(resp.status, 200);
            assert.equal(resp.headers.get('access-control-allow-origin'), null, `deve bloquear ${blockedOrigin}`);
        }

        // Links de e-mail usam somente a URL pública única normalizada (sem vírgulas nem barra dupla).
        const loginResp = await fetch(`${base}/api/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: 'admin-runtime', password: adminPassword }),
        });
        assert.equal(loginResp.status, 200);
        const { token } = await loginResp.json();

        const forgotResp = await fetch(`${base}/api/auth/forgot-password`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: 'admin-runtime', email: 'admin-runtime@example.test' }),
        });
        assert.equal(forgotResp.status, 200);

        const inviteResp = await fetch(`${base}/api/auth/register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ name: 'Novo Usuario', username: 'novo.usuario', email: 'novo@example.test', role: 'viewer' }),
        });
        assert.equal(inviteResp.status, 201);

        const importResp = await fetch(`${base}/api/users/import`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ users: [{ name: 'Importado CSV', email: 'csv@example.test', role: 'viewer' }] }),
        });
        assert.equal(importResp.status, 200);

        let queued = [];
        for (let attempt = 0; attempt < 50; attempt += 1) {
            queued = await PendingEmail.find({}).lean();
            if (queued.length >= 3) break;
            await delay(100);
        }
        assert.equal(queued.length, 3, 'os 3 e-mails (reset, convite e importação) devem ser enfileirados');
        for (const email of queued) {
            assert.match(email.html, /https:\/\/portal\.example\.test\/testflow\/reset-password\/[a-f0-9]{40,64}/);
            assert.equal(email.html.includes('extra.example.test'), false);
            assert.equal(email.html.includes('//reset-password'), false);
        }

        // Catálogo de plataformas: leitura inicial e escrita persistida em MongoDB (sem depender de arquivo gravado no container).
        const allowlistBefore = await fetch(`${base}/api/config/allowlist`, {
            headers: { Authorization: `Bearer ${token}` },
        });
        assert.equal(allowlistBefore.status, 200);
        assert.deepEqual(await allowlistBefore.json(), {});

        const allowlistSave = await fetch(`${base}/api/config/allowlist`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ mantis: 'https://mantis.example.test/' }),
        });
        assert.equal(allowlistSave.status, 200);
        assert.equal(fs.existsSync(allowlistFile), false); // eslint-disable-line security/detect-non-literal-fs-filename

        const allowlistAfter = await fetch(`${base}/api/config/allowlist`, {
            headers: { Authorization: `Bearer ${token}` },
        });
        assert.equal(allowlistAfter.status, 200);
        assert.deepEqual(await allowlistAfter.json(), { mantis: 'https://mantis.example.test/' });
    });
});
