const { test, expect, entrar, abrirMenu } = require('./apoio');

const telas = [
    ['Visualização', 'Dashboard'],
    ['Visualização', 'Auditoria'],
    ['Gerenciamento', 'Usuários'],
    ['Gerenciamento', 'Configurações Globais'],
];

test('as telas do administrador abrem sem violar a política de conteúdo', async ({ page }) => {
    await entrar(page);
    for (const [menu, item] of telas) {
        await abrirMenu(page, menu, item);
        await page.waitForLoadState('networkidle');
    }
});

// A pilha de teste não configura SMTP.
test('o teste de e-mail informa quando não há servidor configurado', async ({ page }) => {
    await entrar(page);
    await abrirMenu(page, 'Gerenciamento', 'Configurações Globais');
    await page.getByRole('button', { name: 'Enviar e-mail de teste' }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'SMTP não configurado' })).toBeVisible();
});

// O código verdadeiro sai de um comando no servidor; aqui vale o caminho da tela até a API.
test('a recuperação por código local recusa um código que o servidor não emitiu', async ({ page }) => {
    await page.goto('/testflow/');
    await page.getByRole('button', { name: 'Esqueci minha senha' }).click();
    await page.getByRole('button', { name: 'Sem acesso ao e-mail? Use um código local' }).click();
    // Senha que cumpre os requisitos e não é a de nenhuma conta: a recusa não troca nada.
    const senha = `Aa1@${Date.now()}`;
    await page.getByLabel('Usuário', { exact: true }).fill(process.env.TESTFLOW_E2E_USER);
    await page.getByLabel('Código de recuperação').fill('AAAAA-AAAAA-AAAAA-AAAAA');
    await page.getByLabel('Nova senha').fill(senha);
    await page.getByLabel('Confirmar senha').fill(senha);
    await page.getByRole('button', { name: 'Redefinir senha' }).click();
    await expect(page.getByRole('alert')).toContainText('código inválido');
});
