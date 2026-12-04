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
