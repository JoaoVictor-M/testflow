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

// O foco é movido em efeito, depois da pintura: o teste espera por ele em vez de supor a ordem.
async function expectFocus(element) {
    await waitFor(() => expect(element).toHaveFocus());
}

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
    return { promise, resolve, reject };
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

        await expectFocus(await screen.findByRole('alert'));
    });

    test('confirmação recebe o foco ao trocar de tela', async () => {
        mockPost.mockResolvedValueOnce({ data: { message: 'Enviado.' } });
        renderFlow('/forgot-password');
        const user = userEvent.setup();
        await user.type(screen.getByLabelText('Usuário'), 'ana');
        await user.type(screen.getByLabelText('Email'), 'ana@example.test');

        await user.click(screen.getByRole('button', { name: 'Enviar Link de Recuperação' }));

        await expectFocus(await screen.findByRole('heading', { name: 'Verifique seu Email' }));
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

        await expectFocus(await screen.findByRole('heading', { name: 'Link Inválido ou Expirado' }));
    });

    test('formulário tem campos nomeados, foco inicial e foco no campo com erro', async () => {
        mockGet.mockResolvedValueOnce({ data: { valid: true, name: 'Ana', username: 'ana' } });
        renderFlow('/reset-password/token-valido');
        const user = userEvent.setup();

        const password = await screen.findByLabelText('Nova Senha');
        await expectFocus(password);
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

    test('botão de senha alterna por Enter e Espaço e mantém aria-pressed', async () => {
        mockGet.mockResolvedValueOnce({ data: { valid: true, name: 'Ana', username: 'ana' } });
        renderFlow('/reset-password/token-valido');
        const user = userEvent.setup();
        const password = await screen.findByLabelText('Nova Senha');

        await user.tab();
        const toggle = screen.getByRole('button', { name: 'Mostrar senha' });
        expect(toggle).toHaveFocus();
        await user.keyboard('{Enter}');
        expect(password).toHaveAttribute('type', 'text');
        expect(screen.getByRole('button', { name: 'Ocultar senha' })).toHaveAttribute('aria-pressed', 'true');

        await user.keyboard(' ');
        expect(password).toHaveAttribute('type', 'password');
        expect(screen.getByRole('button', { name: 'Mostrar senha' })).toHaveAttribute('aria-pressed', 'false');
        expect(toggle.className).toMatch(/focus-visible:ring/);
        expect(toggle.className).not.toMatch(/(^|\s)focus:outline-none/);
    });

    async function fillValidForm(user) {
        await user.type(await screen.findByLabelText('Nova Senha'), 'Senha@123');
        await user.type(screen.getByLabelText('Confirmar Senha'), 'Senha@123');
    }

    test('envio marca aria-busy enquanto o POST não termina e volta ao normal no erro', async () => {
        mockGet.mockResolvedValueOnce({ data: { valid: true, name: 'Ana', username: 'ana' } });
        const post = deferred();
        mockPost.mockReturnValueOnce(post.promise);
        renderFlow('/reset-password/token-valido');
        const user = userEvent.setup();
        await fillValidForm(user);

        await user.click(screen.getByRole('button', { name: 'Definir Senha e Entrar' }));

        const submit = screen.getByRole('button', { name: /Definir Senha|Salvando|Processando/ });
        expect(submit).toHaveAttribute('aria-busy', 'true');
        expect(submit).toBeDisabled();
        post.reject({ response: { status: 500, data: { message: 'Erro do servidor' } } });
        await waitFor(() => expect(submit).toHaveAttribute('aria-busy', 'false'));
        expect(submit).toBeEnabled();
    });

    test.each([
        ['sem resposta do servidor', {}],
        ['status 500', { response: { status: 500, data: { message: 'Erro do servidor' } } }],
    ])('erro do POST (%s) mantém o formulário aberto para nova tentativa', async (_nome, error) => {
        mockGet.mockResolvedValueOnce({ data: { valid: true, name: 'Ana', username: 'ana' } });
        mockPost.mockRejectedValueOnce(error);
        renderFlow('/reset-password/token-valido');
        const user = userEvent.setup();
        await fillValidForm(user);

        await user.click(screen.getByRole('button', { name: 'Definir Senha e Entrar' }));

        await waitFor(() => expect(mockPost).toHaveBeenCalledOnce());
        expect(await screen.findByRole('button', { name: 'Definir Senha e Entrar' })).toBeEnabled();
        expect(screen.getByLabelText('Nova Senha')).toBeInTheDocument();
    });

    test('POST com status 400 leva ao estado de link inválido com o foco no título', async () => {
        mockGet.mockResolvedValueOnce({ data: { valid: true, name: 'Ana', username: 'ana' } });
        mockPost.mockRejectedValueOnce({ response: { status: 400, data: { message: 'Token inválido ou expirado' } } });
        renderFlow('/reset-password/token-valido');
        const user = userEvent.setup();
        await fillValidForm(user);

        await user.click(screen.getByRole('button', { name: 'Definir Senha e Entrar' }));

        await expectFocus(await screen.findByRole('heading', { name: 'Link Inválido ou Expirado' }));
    });

    test('Tentar novamente leva o foco ao status de validação e depois ao resultado', async () => {
        mockGet.mockRejectedValueOnce({});
        const retry = deferred();
        mockGet.mockReturnValueOnce(retry.promise);
        renderFlow('/reset-password/token-valido');
        const user = userEvent.setup();
        const button = await screen.findByRole('button', { name: 'Tentar novamente' });
        await expectFocus(await screen.findByRole('heading', { name: 'Não foi possível validar o link' }));

        button.focus();
        await user.keyboard('{Enter}');

        const status = screen.getByRole('status');
        expect(status).toHaveTextContent('Validando link de redefinição...');
        await expectFocus(status);
        expect(document.body).not.toHaveFocus();

        retry.resolve({ data: { valid: true, name: 'Ana', username: 'ana' } });
        await expectFocus(await screen.findByLabelText('Nova Senha'));
    });
});
