const { test, expect, entrar, abrirMenu } = require('./apoio');

test('modais informativos prendem foco e devolvem ao botão que os abriu', async ({ page }) => {
    await entrar(page);
    for (const [triggerName, title] of [['Sobre', 'O que é o TestFlow?'], ['Documentação', 'Introdução']]) {
        const trigger = page.getByRole('button', { name: triggerName, exact: true });
        await trigger.focus();
        await page.keyboard.press('Enter');
        const dialog = page.getByRole('dialog', { name: title, exact: true });
        const close = dialog.getByRole('button', { name: 'Fechar', exact: true });
        await expect(close).toBeFocused();
        await page.keyboard.press('Tab');
        await expect(dialog).toContainText(title);
        expect(await dialog.evaluate((node) => node.contains(document.activeElement))).toBe(true);
        await page.keyboard.press('Shift+Tab');
        await expect(close).toBeFocused();
        await page.keyboard.press('Escape');
        await expect(dialog).toBeHidden();
        await expect(trigger).toBeFocused();
    }
});

test.describe('formulário de usuário com toque', () => {
    test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
    test('ajuda funciona no toque e no foco; cancelar preserva a regra de fechamento', async ({ page }) => {
        await entrar(page);
        await abrirMenu(page, 'Gerenciamento', 'Usuários');
        const trigger = page.getByRole('button', { name: '+ Novo Usuário' });
        await trigger.tap();
        const dialog = page.getByRole('dialog', { name: 'Novo Usuário', exact: true });
        const name = dialog.getByLabel('Nome', { exact: true });
        // Em dispositivos de toque o Dialog recebe foco sem abrir o teclado virtual.
        await expect(dialog).toBeFocused();
        await page.keyboard.press('Tab');
        await expect(name).toBeFocused();
        await name.fill('Rascunho teclado');
        await page.keyboard.press('Escape');
        await expect(name).toHaveValue('Rascunho teclado');
        await page.keyboard.press('Tab');
        const help = dialog.getByRole('button', { name: 'Ajuda sobre o usuário' });
        await expect(help).toBeFocused();
        await expect(dialog.getByRole('tooltip')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(dialog.getByRole('tooltip')).toBeHidden();
        await help.tap();
        await expect(dialog.getByRole('tooltip')).toBeVisible();
        const save = dialog.getByRole('button', { name: 'Salvar', exact: true });
        await save.focus();
        await page.keyboard.press('Tab');
        await expect(name).toBeFocused();
        await page.keyboard.press('Shift+Tab');
        await expect(save).toBeFocused();
        await dialog.getByRole('button', { name: 'Cancelar' }).tap();
        await expect(dialog).toBeHidden();
        await expect(trigger).toBeFocused();
    });
});
