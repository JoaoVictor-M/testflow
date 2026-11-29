import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import toast from 'react-hot-toast/headless';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import api from '../src/api';
import UserForm from '../src/components/UserForm';
import { AuthContext } from '../src/context/AuthContext';

const account = { _id: 'u1', name: 'João Melo', username: 'joao.melo1', email: 'joao@exemplo.test', role: 'viewer' };

const renderForm = (userToEdit) => render(
    <AuthContext.Provider value={{ user: { role: 'admin' } }}>
        <UserForm isModalOpen userToEdit={userToEdit} onSaveSuccess={vi.fn()} onClose={vi.fn()} />
    </AuthContext.Provider>,
);

const field = (label) => screen.getByLabelText(label);

describe('usuário de login no formulário', () => {
    let previews;

    beforeEach(() => {
        previews = [];
        vi.spyOn(api, 'post').mockImplementation((url, body) => new Promise((resolve) => {
            previews.push({ body, answer: (username) => act(async () => resolve({ data: { username } })) });
        }));
        vi.spyOn(api, 'put').mockResolvedValue({ data: { user: { ...account, username: 'joao.santana' } } });
        vi.spyOn(toast, 'success').mockImplementation(() => {});
    });

    afterEach(() => vi.restoreAllMocks());

    const rename = async (user, name) => {
        await user.clear(field('Nome'));
        await user.type(field('Nome'), name);
    };

    const previewFor = (name) => waitFor(() => {
        const preview = previews.find((item) => item.body.name === name);
        expect(preview).toBeDefined();
        return preview;
    }, { timeout: 2000 });

    test('ao abrir a edição mostra o usuário atual sem consultar o servidor', () => {
        renderForm(account);

        expect(field('Usuário')).toHaveValue('joao.melo1');
        expect(screen.getByRole('status')).toHaveTextContent('');
        expect(api.post).not.toHaveBeenCalled();
    });

    test('nome alterado mostra a sugestão do servidor e avisa a troca de login', async () => {
        renderForm(account);
        const user = userEvent.setup();
        await rename(user, 'João Santana');

        const preview = await previewFor('João Santana');
        expect(preview.body).toEqual({ name: 'João Santana', userId: 'u1' });
        await preview.answer('joao.santana');

        expect(field('Usuário')).toHaveValue('joao.santana');
        expect(screen.getByRole('status')).toHaveTextContent('O login passará de "joao.melo1" para "joao.santana"');
    });

    test('resposta atrasada de um nome anterior não substitui a do nome atual', async () => {
        renderForm();
        const user = userEvent.setup();
        await rename(user, 'Ana Souza');
        const first = await previewFor('Ana Souza');
        await rename(user, 'Bia Lima');
        const second = await previewFor('Bia Lima');

        await second.answer('bia.lima');
        await first.answer('ana.souza');

        expect(field('Usuário')).toHaveValue('bia.lima');
    });

    test('voltar ao nome original restaura o usuário atual', async () => {
        renderForm(account);
        const user = userEvent.setup();
        await rename(user, 'João Santana');
        await (await previewFor('João Santana')).answer('joao.santana');

        await rename(user, 'João Melo');

        expect(field('Usuário')).toHaveValue('joao.melo1');
        expect(screen.getByRole('status')).toHaveTextContent('');
    });

    test('salvar envia o e-mail sem o usuário e informa o novo login', async () => {
        renderForm(account);
        const user = userEvent.setup();
        await rename(user, 'João Santana');
        await user.clear(field('Email'));
        await user.type(field('Email'), 'novo@exemplo.test');
        await user.click(screen.getByRole('button', { name: 'Salvar' }));

        await waitFor(() => expect(toast.success).toHaveBeenCalled());
        expect(api.put.mock.calls[0][1]).toEqual({ name: 'João Santana', email: 'novo@exemplo.test', role: 'viewer' });
        expect(toast.success).toHaveBeenCalledWith('Usuário atualizado. O login agora é "joao.santana".');
    });
});
