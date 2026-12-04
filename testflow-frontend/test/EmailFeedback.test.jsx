import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import toast from 'react-hot-toast/headless';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import api from '../src/api';
import ImportUsersModal from '../src/components/ImportUsersModal';
import UserForm from '../src/components/UserForm';
import { AuthContext } from '../src/context/AuthContext';
import UsersManager from '../src/pages/UsersManager';

const admin = { _id: 'a1', name: 'Admin', username: 'admin', role: 'admin' };
const account = { _id: 'u1', name: 'Bia Lima', username: 'bia.lima', email: 'bia@exemplo.test', role: 'viewer' };

const renderWithAdmin = (ui) => render(
    <AuthContext.Provider value={{ user: admin }}><MemoryRouter>{ui}</MemoryRouter></AuthContext.Provider>,
);

describe('o que a tela afirma sobre os e-mails', () => {
    beforeEach(() => {
        vi.spyOn(toast, 'success').mockImplementation(() => {});
        vi.spyOn(toast, 'error').mockImplementation(() => {});
    });

    afterEach(() => vi.restoreAllMocks());

    const createAccount = async (invite, message) => {
        vi.spyOn(api, 'post').mockImplementation(async (url) => (url === '/auth/register'
            ? { data: { invite, message, user: account } }
            : { data: { username: 'bia.lima' } }));
        renderWithAdmin(<UserForm isModalOpen onSaveSuccess={vi.fn()} onClose={vi.fn()} />);
        const user = userEvent.setup();
        await user.type(screen.getByLabelText('Nome'), account.name);
        await user.type(screen.getByLabelText('Email'), account.email);
        await user.click(screen.getByRole('button', { name: 'Salvar' }));
    };

    test('convite aceito pelo servidor SMTP vira aviso de sucesso com o texto da resposta', async () => {
        await createAccount('accepted', 'Conta criada. O servidor SMTP aceitou o convite.');

        await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Conta criada. O servidor SMTP aceitou o convite.'));
    });

    test.each(['pending', 'failed'])('convite %s não é anunciado como sucesso', async (invite) => {
        await createAccount(invite, 'Conta criada, convite não enviado.');

        await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Conta criada, convite não enviado.'));
        expect(toast.success).not.toHaveBeenCalled();
    });

    test('redefinição pedida pelo admin não afirma que o e-mail saiu', async () => {
        vi.spyOn(api, 'get').mockResolvedValue({ data: [account] });
        vi.spyOn(api, 'post').mockResolvedValue({ data: {} });
        renderWithAdmin(<UsersManager />);
        const user = userEvent.setup();

        await user.click(await screen.findByTitle('Resetar Senha'));
        const dialog = await screen.findByRole('dialog', { name: 'Resetar Senha' });
        await user.click(within(dialog).getByRole('button', { name: 'Resetar' }));

        await waitFor(() => expect(toast.success).toHaveBeenCalledWith(
            'Redefinição solicitada para bia.lima. O envio do e-mail não é confirmado.'));
    });

    test('importação informa as contas criadas sem afirmar a entrega dos convites', async () => {
        vi.spyOn(api, 'post').mockResolvedValue({ data: { results: { success: 1, failed: 0, details: [] } } });
        render(<ImportUsersModal isOpen closeModal={vi.fn()} onImportSuccess={vi.fn()} />);
        const user = userEvent.setup();

        const file = new File(['Bia Lima;bia@exemplo.test'], 'usuarios.csv', { type: 'text/csv' });
        await user.upload(document.querySelector('input[type="file"]'), file);
        await user.click(await screen.findByRole('button', { name: 'Importar 1 Usuários' }));

        await waitFor(() => expect(toast.success).toHaveBeenCalledWith(
            'Contas criadas: 1. Os convites estão em envio; a entrega não é confirmada.'));
    });
});
