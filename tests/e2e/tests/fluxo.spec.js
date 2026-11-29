const { test, expect, entrar, abrirMenu } = require('./apoio');

async function tabAte(page, control) {
    await expect(control).toBeVisible();
    for (let i = 0; i < 60; i += 1) {
        await page.keyboard.press('Tab');
        if (await control.evaluate((node) => node === document.activeElement)) return;
    }
    await expect(control).toBeFocused();
}

test('o administrador cria projeto, demanda e cenário e navega com teclado', async ({ page }) => {
    const sufixo = Date.now().toString(36);
    const projeto = `Projeto e2e ${sufixo}`;
    const demanda = `Demanda e2e ${sufixo}`;
    const cenario = `Cenário e2e ${sufixo}`;

    await entrar(page);
    await abrirMenu(page, 'Gerenciamento', 'Projetos');
    await page.getByRole('button', { name: '+ Novo Projeto' }).click();
    await page.getByLabel('Título do Projeto').fill(projeto);
    await page.getByRole('button', { name: 'Salvar Projeto' }).click();
    await tabAte(page, page.getByRole('button', { name: `Abrir projeto ${projeto}` }));
    await page.keyboard.press('Enter');

    // Cada passo espera o botão da tela seguinte.
    await page.getByRole('button', { name: '+ Nova Demanda' }).click();
    await page.getByLabel('Número da Demanda (ID)').fill(`E2E-${sufixo}`);
    await page.getByLabel('Nome da Demanda').fill(demanda);
    await page.getByRole('button', { name: 'Salvar Demanda' }).click();
    await tabAte(page, page.getByRole('button', { name: `Abrir demanda ${demanda}` }));
    await page.keyboard.press('Space');

    await page.getByRole('button', { name: '+ Novo Cenário' }).click();
    await page.getByLabel('Título', { exact: true }).fill(cenario);
    await page.getByLabel('Descrição', { exact: true }).fill('Cenário criado pelo teste ponta a ponta');
    await page.getByLabel('Passos (um por linha)').fill('Abrir a tela\nConferir o resultado');
    await page.getByLabel('Resultado Esperado', { exact: true }).fill('A tela responde sem erro');
    await page.getByRole('button', { name: 'Salvar Cenário' }).click();

    const toggle = page.getByRole('button', { name: cenario, exact: true });
    await tabAte(page, toggle);
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await page.keyboard.press('Enter');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByText('A tela responde sem erro')).toBeVisible();
    await page.keyboard.press('Space');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
});
