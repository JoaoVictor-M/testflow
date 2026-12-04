import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import api from '../src/api';
import { AuthContext } from '../src/context/AuthContext';
import Login from '../src/pages/Login';
import SetupPage from '../src/pages/SetupPage';

vi.mock('../src/api', () => ({ default: { get: vi.fn(), post: vi.fn() } }));

const password = `Aa1@${'x'.repeat(8)}`;
const login = vi.fn();

function LoginProbe() {
    return <p>Tela de login: {useLocation().state?.resetSuccessMessage}</p>;
}

function renderAt(path, loginElement = <LoginProbe />) {
    render(
        <AuthContext.Provider value={{ login }}>
            <MemoryRouter initialEntries={[path]}>
                <Routes>
                    <Route path="/login" element={loginElement} />
                    <Route path="/setup" element={<SetupPage />} />
                </Routes>
            </MemoryRouter>
        </AuthContext.Provider>,
    );
}

async function fill(user, { confirmation = password } = {}) {
    await user.type(screen.getByLabelText('Nome completo'), 'João Victor Santana de Mello');
    await user.type(screen.getByLabelText('E-mail'), 'primeiro@example.test');
    await user.type(screen.getByLabelText('Senha'), password);
    await user.type(screen.getByLabelText('Confirmar senha'), confirmation);
    await user.type(screen.getByLabelText('Código de ativação'), 'ABCDE-FGHJK-LMNPQ-RSTUV');
}

const send = (user) => user.click(screen.getByRole('button', { name: 'Concluir configuração' }));
const refusal = (status, message) => Object.assign(new Error('recusado'), { response: { status, data: { message } } });

describe('primeiro acesso', () => {
    beforeEach(() => {
        vi.resetAllMocks();
    });

    test('o login leva à configuração numa instalação nova', async () => {
        api.get.mockResolvedValue({ data: { required: true } });
        renderAt('/login', <Login />);

        expect(await screen.findByRole('heading', { name: 'Bem-vindo ao TestFlow' })).toBeInTheDocument();
        expect(api.get).toHaveBeenCalledWith('/setup/status');
    });

    test('o login permanece numa instalação configurada ou sem resposta', async () => {
        api.get.mockResolvedValueOnce({ data: { required: false } }).mockRejectedValueOnce(new Error('rede'));
        renderAt('/login', <Login />);
        renderAt('/login', <Login />);

        expect(await screen.findAllByRole('button', { name: 'Entrar' })).toHaveLength(2);
        expect(screen.queryByRole('heading', { name: 'Bem-vindo ao TestFlow' })).not.toBeInTheDocument();
    });

    test('sugere o usuário pelo nome, sem deixar editar', async () => {
        renderAt('/setup');
        const user = userEvent.setup();

        await user.type(screen.getByLabelText('Nome completo'), 'João Victor Santana de Mello');

        expect(screen.getByLabelText('Usuário')).toHaveValue('joao.mello');
        expect(screen.getByLabelText('Usuário')).toHaveAttribute('readonly');
    });

    test('conclui, mostra a mensagem no login e não abre sessão', async () => {
        api.post.mockResolvedValue({ data: { username: 'joao.mello' } });
        renderAt('/setup');
        const user = userEvent.setup();

        await fill(user);
        await send(user);

        expect(api.post).toHaveBeenCalledExactlyOnceWith('/setup', {
            name: 'João Victor Santana de Mello', email: 'primeiro@example.test', password,
            code: 'ABCDE-FGHJK-LMNPQ-RSTUV'
        });
        expect(await screen.findByText(/Configuração concluída. Entre com o usuário joao\.mello/)).toBeInTheDocument();
        expect(login).not.toHaveBeenCalled();
        expect(localStorage.getItem('token')).toBeNull();
    });

    test('não envia com senhas diferentes ou fracas', async () => {
        renderAt('/setup');
        const user = userEvent.setup();

        await fill(user, { confirmation: `${password}!` });
        await send(user);
        expect(screen.getByRole('alert')).toHaveTextContent('As senhas não coincidem.');

        for (const label of ['Senha', 'Confirmar senha']) {
            await user.clear(screen.getByLabelText(label));
            await user.type(screen.getByLabelText(label), 'fraca');
        }
        await send(user);
        expect(screen.getByRole('alert')).toHaveTextContent('A senha não atende aos requisitos.');
        expect(api.post).not.toHaveBeenCalled();
    });

    test('mostra a recusa e mantém o que foi digitado', async () => {
        api.post.mockRejectedValue(refusal(403, 'Código de ativação inválido ou vencido.'));
        renderAt('/setup');
        const user = userEvent.setup();

        await fill(user);
        await send(user);

        expect(await screen.findByRole('alert')).toHaveTextContent('Código de ativação inválido ou vencido.');
        expect(screen.getByLabelText('E-mail')).toHaveValue('primeiro@example.test');
        expect(screen.getByRole('button', { name: 'Concluir configuração' })).toBeEnabled();
    });

    test('volta ao login quando a instalação já foi configurada', async () => {
        api.post.mockRejectedValue(refusal(409, 'A instalação já foi configurada.'));
        renderAt('/setup');
        const user = userEvent.setup();

        await fill(user);
        await send(user);

        expect(await screen.findByText('Tela de login: A instalação já foi configurada.')).toBeInTheDocument();
    });
});
