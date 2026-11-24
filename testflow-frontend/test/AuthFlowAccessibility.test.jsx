import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { AuthContext } from '../src/context/AuthContext';
import ForgotPassword from '../src/pages/ForgotPassword';
import Login from '../src/pages/Login';
import ResetPassword from '../src/pages/ResetPassword';

const { mockGet, mockPost } = vi.hoisted(() => ({ mockGet: vi.fn(), mockPost: vi.fn() }));

vi.mock('../src/api', () => ({ default: { get: mockGet, post: mockPost } }));

function renderFlow(initialEntry, login = vi.fn()) {
    return render(
        <AuthContext.Provider value={{ login }}>
            <MemoryRouter initialEntries={[initialEntry]}>
                <Routes>
                    <Route path="/login" element={<Login />} />
                    <Route path="/forgot-password" element={<ForgotPassword />} />
                    <Route path="/reset-password/:token" element={<ResetPassword />} />
                    <Route path="/" element={<p>Tela inicial</p>} />
                </Routes>
            </MemoryRouter>
        </AuthContext.Provider>,
    );
}

function deferred() {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    return { promise, resolve };
}

describe('acessibilidade do login', () => {
    test('campos têm nome acessível e o Tab segue a ordem da tela', async () => {
        renderFlow('/login');
        const user = userEvent.setup();

        await user.tab();
        expect(document.activeElement).toBe(screen.getByLabelText('Usuário'));
        await user.tab();
        expect(document.activeElement).toBe(screen.getByLabelText('Senha'));
        expect(screen.getByLabelText('Senha')).toHaveAttribute('type', 'password');
    });

    test('botão de senha é alcançável pelo teclado e informa o estado', async () => {
        renderFlow('/login');
        const user = userEvent.setup();

        await user.click(screen.getByLabelText('Senha'));
        await user.tab();
        const toggle = screen.getByRole('button', { name: 'Mostrar senha' });
        expect(document.activeElement).toBe(toggle);
        expect(toggle).toHaveAttribute('aria-pressed', 'false');

        await user.keyboard('{Enter}');
        expect(screen.getByLabelText('Senha')).toHaveAttribute('type', 'text');
        expect(screen.getByRole('button', { name: 'Ocultar senha' })).toHaveAttribute('aria-pressed', 'true');

        await user.tab();
        expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Esqueci minha senha' }));
    });

    test('durante o envio o botão fica ocupado e, se falhar, o foco volta ao usuário', async () => {
        const pending = deferred();
        renderFlow('/login', vi.fn().mockReturnValue(pending.promise));
        const user = userEvent.setup();
        await user.type(screen.getByLabelText('Usuário'), 'ana');
        await user.type(screen.getByLabelText('Senha'), 'x');

        await user.click(screen.getByRole('button', { name: 'Entrar' }));
        const busy = screen.getByRole('button', { name: 'Entrando...' });
        expect(busy).toBeDisabled();
        expect(busy).toHaveAttribute('aria-busy', 'true');

        pending.resolve(false);
        await waitFor(() => expect(screen.getByLabelText('Usuário')).toHaveFocus());
        expect(screen.getByRole('button', { name: 'Entrar' })).toBeEnabled();
    });
});

describe('acessibilidade do esqueci a senha', () => {
    beforeEach(() => {
        mockGet.mockReset();
        mockPost.mockReset();
    });

    test('campos têm nome acessível', () => {
        renderFlow('/forgot-password');

        expect(screen.getByLabelText('Usuário')).toBeRequired();
        expect(screen.getByLabelText('Email')).toHaveAttribute('type', 'email');
    });

    test('durante o envio o botão fica ocupado', async () => {
        const pending = deferred();
        mockPost.mockReturnValueOnce(pending.promise);
        renderFlow('/forgot-password');
        const user = userEvent.setup();
        await user.type(screen.getByLabelText('Usuário'), 'ana');
        await user.type(screen.getByLabelText('Email'), 'ana@example.test');

        await user.click(screen.getByRole('button', { name: 'Enviar Link de Recuperação' }));

        expect(screen.getByRole('button', { name: 'Enviando...' })).toHaveAttribute('aria-busy', 'true');
        pending.resolve({ data: {} });
        expect(await screen.findByRole('heading', { name: 'Verifique seu Email' })).toBeInTheDocument();
    });

    test('mensagem de erro anunciada recebe o foco', async () => {
        mockPost.mockRejectedValueOnce({ response: { data: { message: 'Erro ao processar solicitação.' } } });
        renderFlow('/forgot-password');
        const user = userEvent.setup();
        await user.type(screen.getByLabelText('Usuário'), 'ana');
        await user.type(screen.getByLabelText('Email'), 'ana@example.test');

        await user.click(screen.getByRole('button', { name: 'Enviar Link de Recuperação' }));

        const alert = await screen.findByRole('alert');
        expect(alert).toHaveFocus();
    });

    test('confirmação recebe o foco ao trocar de tela', async () => {
        mockPost.mockResolvedValueOnce({ data: { message: 'Enviado.' } });
        renderFlow('/forgot-password');
        const user = userEvent.setup();
        await user.type(screen.getByLabelText('Usuário'), 'ana');
        await user.type(screen.getByLabelText('Email'), 'ana@example.test');

        await user.click(screen.getByRole('button', { name: 'Enviar Link de Recuperação' }));

        expect(await screen.findByRole('heading', { name: 'Verifique seu Email' })).toHaveFocus();
    });
});

describe('acessibilidade da redefinição', () => {
    beforeEach(() => {
        mockGet.mockReset();
        mockPost.mockReset();
        window.history.replaceState(null, '', '/testflow');
    });

    test('validação do link é anunciada como status', () => {
        mockGet.mockReturnValueOnce(new Promise(() => {}));
        renderFlow('/reset-password/token-valido');

        expect(screen.getByRole('status')).toHaveTextContent('Validando link de redefinição...');
    });

    test('link inválido leva o foco ao título', async () => {
        mockGet.mockResolvedValueOnce({ data: { valid: false } });
        renderFlow('/reset-password/token-ruim');

        expect(await screen.findByRole('heading', { name: 'Link Inválido ou Expirado' })).toHaveFocus();
    });

    test('formulário tem campos nomeados, foco inicial e foco no campo com erro', async () => {
        mockGet.mockResolvedValueOnce({ data: { valid: true, name: 'Ana', username: 'ana' } });
        renderFlow('/reset-password/token-valido');
        const user = userEvent.setup();

        const password = await screen.findByLabelText('Nova Senha');
        expect(password).toHaveFocus();
        const confirm = screen.getByLabelText('Confirmar Senha');
        const toggle = screen.getByRole('button', { name: 'Mostrar senha' });
        expect(toggle).toHaveAttribute('aria-pressed', 'false');

        await user.type(password, 'Senha@123');
        await user.type(confirm, 'Outra@123');
        await user.click(screen.getByRole('button', { name: 'Definir Senha e Entrar' }));

        expect(confirm).toHaveFocus();
        expect(confirm).toHaveAttribute('aria-invalid', 'true');
        expect(mockPost).not.toHaveBeenCalled();
    });

    test('senha fraca leva o foco à nova senha', async () => {
        mockGet.mockResolvedValueOnce({ data: { valid: true, name: 'Ana', username: 'ana' } });
        renderFlow('/reset-password/token-valido');
        const user = userEvent.setup();
        const password = await screen.findByLabelText('Nova Senha');

        await user.type(password, 'fraca');
        await user.type(screen.getByLabelText('Confirmar Senha'), 'fraca');
        await user.click(screen.getByRole('button', { name: 'Definir Senha e Entrar' }));

        expect(password).toHaveFocus();
        expect(password).toHaveAttribute('aria-invalid', 'true');
    });
});
