import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import toast from 'react-hot-toast/headless';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import api from '../src/api';
import UserForm from '../src/components/UserForm';
import { AuthContext } from '../src/context/AuthContext';

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
    return { promise, resolve, reject };
}

function renderForm(props = {}) {
    const handlers = { onSaveSuccess: vi.fn(), onClose: vi.fn() };
    render(
        <AuthContext.Provider value={{ user: { role: 'admin' } }}>
            <UserForm isModalOpen {...handlers} {...props} />
        </AuthContext.Provider>,
    );
    return handlers;
}

async function fillAndSubmit(user) {
    await user.type(screen.getByLabelText('Nome'), 'Ana Souza');
    await user.type(screen.getByLabelText('Email'), 'ana@exemplo.test');
    await user.click(screen.getByRole('button', { name: 'Salvar' }));
}

describe('acessibilidade do formulário de usuário', () => {
    beforeEach(() => {
        vi.spyOn(api, 'post').mockResolvedValue({ data: { username: 'ana.souza', user: {} } });
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(toast, 'error').mockImplementation(() => {});
        vi.spyOn(toast, 'success').mockImplementation(() => {});
    });

    afterEach(() => vi.restoreAllMocks());

    test('todos os campos têm nome acessível', () => {
        renderForm();

        expect(screen.getByLabelText('Nome')).toBeRequired();
        expect(screen.getByLabelText('Usuário')).toHaveAttribute('readonly');
        expect(screen.getByLabelText('Email')).toHaveAttribute('type', 'email');
        expect(screen.getByLabelText('Perfil').tagName).toBe('SELECT');
    });

    test('o Tab segue a ordem dos campos até os botões', async () => {
        renderForm();
        const user = userEvent.setup();

        await user.tab();
        expect(screen.getByLabelText('Nome')).toHaveFocus();
        await user.tab();
        expect(screen.getByRole('button', { name: 'Ajuda sobre o usuário' })).toHaveFocus();
        await user.tab();
        expect(screen.getByLabelText('Usuário')).toHaveFocus();
        await user.tab();
        expect(screen.getByLabelText('Email')).toHaveFocus();
        await user.tab();
        expect(screen.getByLabelText('Perfil')).toHaveFocus();
        await user.tab();
        expect(screen.getByRole('button', { name: 'Cancelar' })).toHaveFocus();
    });

    test('durante o envio o botão fica ocupado e, se falhar, o foco volta ao nome', async () => {
        const pending = deferred();
        api.post.mockImplementation((url) => (url === '/auth/register' ? pending.promise : Promise.resolve({ data: {} })));
        renderForm();
        const user = userEvent.setup();
        await fillAndSubmit(user);

        const busy = screen.getByRole('button', { name: 'Salvando...' });
        expect(busy).toBeDisabled();
        expect(busy).toHaveAttribute('aria-busy', 'true');

        pending.reject({ response: { data: { message: 'Email já cadastrado' } } });
        await waitFor(() => expect(screen.getByLabelText('Nome')).toHaveFocus());
        expect(toast.error).toHaveBeenCalledWith('Email já cadastrado');
        expect(screen.getByRole('button', { name: 'Salvar' })).toBeEnabled();
    });

    test('ao salvar com sucesso o foco não é movido para o formulário', async () => {
        const { onClose } = renderForm();
        const user = userEvent.setup();
        await fillAndSubmit(user);

        await waitFor(() => expect(onClose).toHaveBeenCalled());
        expect(screen.getByLabelText('Nome')).not.toHaveFocus();
    });
});

test('a ajuda do usuário abre por foco e toque e fecha com Escape sem enviar', async () => {
    const handlers = renderForm();
    const user = userEvent.setup();
    await user.tab();
    await user.tab();
    const help = screen.getByRole('button', { name: 'Ajuda sobre o usuário' });
    expect(help).toHaveFocus();
    expect(help).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('tooltip')).toHaveTextContent('Um link de definição de senha');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    expect(help).toHaveFocus();
    await user.tab();
    expect(screen.getByLabelText('Usuário')).toHaveFocus();
    await user.pointer({ keys: '[TouchA]', target: help });
    expect(screen.getByRole('tooltip')).toBeVisible();
    expect(handlers.onSaveSuccess).not.toHaveBeenCalled();
});
