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

test('impede salvar plataformas duplicadas e reflete URLs normalizadas ao salvar', async () => {
    const user = userEvent.setup();
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => {});
    const post = vi.spyOn(api, 'post').mockResolvedValue({
        data: { data: { Redmine: 'https://redmine.example.test/issues/' } },
    });
    render(<EmailSettings />);

    const addBtn = await screen.findByRole('button', { name: '+ Adicionar Nova URL' });
    await user.click(addBtn);
    await user.click(addBtn);

    const names = screen.getAllByPlaceholderText('Plataforma (Ex: Bitrix)');
    const urls = screen.getAllByPlaceholderText('URL Base (Ex: https://bitrix.../)');
    await user.type(names[0], 'Redmine');
    await user.type(urls[0], 'https://redmine.example.test/issues');
    await user.type(names[1], 'redmine');
    await user.type(urls[1], 'https://outro.example.test/');

    const [, saveAllowlist] = screen.getAllByRole('button', { name: 'Salvar' });
    await user.click(saveAllowlist);
    expect(post).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledWith('Plataforma duplicada: redmine.');

    const removeBtns = screen.getAllByTitle('Remover regra');
    await user.click(removeBtns[1]);
    await user.click(saveAllowlist);

    expect(post).toHaveBeenCalledWith('/config/allowlist', { Redmine: 'https://redmine.example.test/issues' }, expect.anything());
    expect(await screen.findByDisplayValue('https://redmine.example.test/issues/')).toBeInTheDocument();
});
