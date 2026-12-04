const { test, expect, entrar, abrirMenu } = require('./apoio');

const MAX_FILE_SIZE = 50 * 1024 * 1024;
const VALID_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
);
const VALID_PDF = Buffer.from(
    '%PDF-1.4\n' +
    '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n' +
    '2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj\n' +
    '3 0 obj<</Type/Page/MediaBox[0 0 200 200]/Parent 2 0 R>>endobj\n' +
    'xref\n0 4\n' +
    '0000000000 65535 f \n' +
    '0000000009 00000 n \n' +
    '0000000054 00000 n \n' +
    '0000000105 00000 n \n' +
    'trailer<</Size 4/Root 1 0 R>>\nstartxref\n173\n%%EOF\n',
    'ascii'
);

function buildValidWav() {
    const dataSize = 8;
    const buf = Buffer.alloc(44 + dataSize);
    buf.write('RIFF', 0, 'ascii');
    buf.writeUInt32LE(36 + dataSize, 4);
    buf.write('WAVE', 8, 'ascii');
    buf.write('fmt ', 12, 'ascii');
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(1, 20);
    buf.writeUInt16LE(1, 22);
    buf.writeUInt32LE(8000, 24);
    buf.writeUInt32LE(8000, 28);
    buf.writeUInt16LE(1, 32);
    buf.writeUInt16LE(8, 34);
    buf.write('data', 36, 'ascii');
    buf.writeUInt32LE(dataSize, 40);
    buf.fill(0x80, 44);
    return buf;
}

const VALID_WAV = buildValidWav();

test('upload parcial e prévias blob funcionam no navegador sob CSP mínima', async ({ page, request }) => {
    const pagina = await request.get('/testflow/');
    expect(pagina.status()).toBe(200);
    const csp = pagina.headers()['content-security-policy'] || '';
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("media-src 'self' blob:");
    expect(csp).toContain('frame-src blob:');

    const sufixo = Date.now().toString(36);
    const projeto = `Projeto evidencias ${sufixo}`;
    const demanda = `Demanda — “Prévia” ${sufixo}`;

    await entrar(page);
    await abrirMenu(page, 'Gerenciamento', 'Projetos');
    await page.getByRole('button', { name: '+ Novo Projeto' }).click();
    await page.getByLabel('Título do Projeto').fill(projeto);
    await page.getByRole('button', { name: 'Salvar Projeto' }).click();
    await page.getByText(projeto).click();

    await page.getByRole('button', { name: '+ Nova Demanda' }).click();
    await page.getByLabel('Número da Demanda (ID)').fill(`EV-${sufixo}`);
    await page.getByLabel('Nome da Demanda').fill(demanda);
    await page.getByRole('button', { name: 'Salvar Demanda' }).click();
    await expect(page.getByText(demanda)).toBeVisible();

    await page.locator('button[title="Evidências"]').first().click();
    await expect(page.getByRole('heading', { name: new RegExp(`Evidências de Teste - ${demanda}`) })).toBeVisible();
    const dialog = page.getByRole('dialog', { name: new RegExp(`Evidências de Teste - ${demanda}`) });

    await dialog.locator('input[type="file"]').setInputFiles([
        { name: 'tela.v2.png', mimeType: 'image/png', buffer: VALID_PNG },
        { name: 'laudo.v2.pdf', mimeType: 'application/pdf', buffer: VALID_PDF },
        { name: 'audio.v2.wav', mimeType: 'audio/wav', buffer: VALID_WAV },
        { name: 'falso.png', mimeType: 'image/png', buffer: Buffer.from('conteudo nao e png') },
    ]);

    await dialog.getByRole('button', { name: 'Salvar (4)' }).click();

    await expect(dialog.getByRole('alert')).toContainText('Extensão não suportada: "falso.png"');
    await expect(dialog.getByRole('button', { name: 'Salvar (1)' })).toBeVisible();
    await expect(dialog.getByText('tela.v2.png')).toBeVisible();
    await expect(dialog.getByText('laudo.v2.pdf')).toBeVisible();
    await expect(dialog.getByText('audio.v2.wav')).toBeVisible();

    // Prévia de imagem em blob:
    await page.getByText('tela.v2.png').click();
    const img = page.getByRole('img', { name: 'tela.v2.png' });
    await expect(img).toBeVisible();
    await expect(img).toHaveAttribute('src', /^blob:/);
    await page.getByRole('button', { name: 'Fechar prévia' }).click();

    // Prévia de PDF em iframe blob:
    await page.getByText('laudo.v2.pdf').click();
    const iframe = page.locator('iframe[title="PDF Preview"]');
    await expect(iframe).toBeVisible();
    await expect(iframe).toHaveAttribute('src', /^blob:/);
    await page.getByRole('button', { name: 'Fechar prévia' }).click();

    // Prévia de áudio em blob:
    await page.getByText('audio.v2.wav').click();
    const audioSource = page.locator('audio source');
    await expect(audioSource).toHaveAttribute('src', /^blob:/);
    await page.getByRole('button', { name: 'Fechar prévia' }).click();
});

test('proxy e backend mantêm contrato coerente na fronteira de 50 MiB e envelope multipart', async ({ request }) => {
    const login = await request.post('/api/auth/login', {
        data: { username: process.env.TESTFLOW_E2E_USER, password: process.env.TESTFLOW_E2E_PASSWORD },
    });
    expect(login.status()).toBe(200);
    const { token } = await login.json();
    const auth = { Authorization: `Bearer ${token}` };

    const sufixo = Date.now().toString(36);
    const projRes = await request.post('/api/projects', {
        headers: auth,
        data: { title: `Projeto limite ${sufixo}` },
    });
    expect(projRes.status()).toBe(201);
    const project = await projRes.json();

    const demRes = await request.post('/api/demandas', {
        headers: auth,
        data: { demandaId: `LIM-${sufixo}`, nome: `Demanda limite ${sufixo}`, project: project._id },
    });
    expect(demRes.status()).toBe(201);
    const demanda = await demRes.json();

    // Exatamente 50 MiB + envelope multipart passa pelo Nginx (51M) e pelo Multer (50 MiB).
    const exactRes = await request.post(`/api/demandas/${demanda._id}/evidence`, {
        headers: auth,
        multipart: {
            file: { name: 'limite-exato.txt', mimeType: 'text/plain', buffer: Buffer.alloc(MAX_FILE_SIZE, 'a') },
        },
    });
    expect(exactRes.status()).toBe(201);
    const saved = await exactRes.json();
    expect(saved.evidences).toHaveLength(1);
    expect(saved.evidences[0].size).toBe(MAX_FILE_SIZE);

    const delRes = await request.delete(`/api/demandas/${demanda._id}/evidence/${saved.evidences[0]._id}`, {
        headers: auth,
    });
    expect(delRes.status()).toBe(200);

    // 50 MiB + 1 byte passa do Nginx (<= 51M) e é recusado pelo Multer com JSON 413 estruturado.
    const overFileRes = await request.post(`/api/demandas/${demanda._id}/evidence`, {
        headers: auth,
        multipart: {
            file: { name: 'acima-multer.txt', mimeType: 'text/plain', buffer: Buffer.alloc(MAX_FILE_SIZE + 1, 'a') },
        },
    });
    expect(overFileRes.status()).toBe(413);
    expect((await overFileRes.json()).category).toBe('validation');

    // Acima de 51 MiB é barrado já no proxy Nginx com 413.
    const overEnvelopeRes = await request.post(`/api/demandas/${demanda._id}/evidence`, {
        headers: auth,
        multipart: {
            file: { name: 'acima-proxy.txt', mimeType: 'text/plain', buffer: Buffer.alloc(51 * 1024 * 1024 + 1, 'a') },
        },
    });
    expect(overEnvelopeRes.status()).toBe(413);
});
