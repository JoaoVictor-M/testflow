import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import toast from 'react-hot-toast/headless';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import api from '../src/api';
import EmailSettings from '../src/pages/EmailSettings';

const settings = { host: 'smtp.example.test', port: '587', user: '', pass: '', secure: false, from: '' };

beforeEach(() => {
    vi.spyOn(api, 'get').mockImplementation(async (url) => ({ data: url === '/config/email' ? settings : {} }));
});

afterEach(() => vi.restoreAllMocks());

const testButton = () => screen.findByRole('button', { name: 'Enviar e-mail de teste' });

test('salvar avisa que o envio não foi testado', async () => {
    vi.spyOn(api, 'put').mockResolvedValue({ data: {} });
    const success = vi.spyOn(toast, 'success');
    render(<EmailSettings />);

    // O primeiro "Salvar" é o do e-mail; o outro é o das URLs.
    const [saveEmail] = await screen.findAllByRole('button', { name: 'Salvar' });
    await userEvent.click(saveEmail);

    expect(success).toHaveBeenCalledWith('Configurações salvas. O envio ainda não foi testado.');
});

test('o teste mostra a mensagem aceita pelo servidor e a falha como alerta', async () => {
    const post = vi.spyOn(api, 'post')
        .mockResolvedValueOnce({ data: { result: 'accepted', message: 'O servidor aceitou.' } })
        .mockRejectedValueOnce({ response: { data: { result: 'auth', message: 'Usuário ou senha recusados.' } } });
    render(<EmailSettings />);

    await userEvent.click(await testButton());
    expect(await screen.findByRole('status')).toHaveTextContent('O servidor aceitou.');
    expect(post).toHaveBeenCalledWith('/config/email/test', {}, expect.anything());

    await userEvent.click(await testButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('Usuário ou senha recusados.');
    expect(screen.queryByText('O servidor aceitou.')).not.toBeInTheDocument();
});

test('falha ao salvar não escreve no console a requisição com a senha', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failure = Object.assign(new Error('400'), {
        config: { data: '{"pass":"segredo-sintetico"}' },
        response: { data: { message: 'Servidor não permitido.' } }
    });
    vi.spyOn(api, 'put').mockRejectedValue(failure);
    const toastError = vi.spyOn(toast, 'error');
    render(<EmailSettings />);

    const [saveEmail] = await screen.findAllByRole('button', { name: 'Salvar' });
    await userEvent.click(saveEmail);

    expect(toastError).toHaveBeenCalledWith('Servidor não permitido.');
    expect(log).not.toHaveBeenCalled();
});
