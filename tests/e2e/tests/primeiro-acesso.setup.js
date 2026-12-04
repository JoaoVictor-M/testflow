const { test, expect } = require('./apoio');

// Runs before the other tests: registers on the setup screen the administrator they sign in with.
test('uma instalação nova cadastra o primeiro administrador e volta ao login, sem sessão', async ({ page }) => {
    await page.goto('/testflow/');
    await expect(page.getByRole('heading', { name: 'Bem-vindo ao TestFlow' })).toBeVisible();

    // The step is boxed so that the report shows no line with the typed password or code.
    await test.step('preencher a configuração', async () => {
        // The username comes from the name: "Admin" gives the one the runner expects.
        await page.getByLabel('Nome completo').fill('Admin');
        await expect(page.getByLabel('Usuário', { exact: true })).toHaveValue(process.env.TESTFLOW_E2E_USER);
        await page.getByLabel('E-mail').fill('admin@example.test');
        await page.getByLabel('Senha', { exact: true }).fill(process.env.TESTFLOW_E2E_PASSWORD);
        await page.getByLabel('Confirmar senha').fill(process.env.TESTFLOW_E2E_PASSWORD);
        await page.getByLabel('Código de ativação').fill(process.env.TESTFLOW_E2E_SETUP_CODE);
        await page.getByRole('button', { name: 'Concluir configuração' }).click();
    }, { box: true });

    await expect(page.getByRole('status')).toContainText('Configuração concluída');
    await expect(page.getByRole('button', { name: 'Entrar' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Gerenciamento' })).toBeHidden();
    expect(await page.evaluate(() => localStorage.getItem('token'))).toBeNull();

    await page.reload();
    await expect(page.getByRole('button', { name: 'Entrar' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Bem-vindo ao TestFlow' })).toBeHidden();
});
