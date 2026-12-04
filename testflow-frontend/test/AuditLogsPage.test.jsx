import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, test, vi } from 'vitest';
import api from '../src/api';
import AuditLogsPage from '../src/pages/AuditLogsPage';

const entry = (overrides) => ({
    _id: 'log-1', action: 'UPDATE', entity: 'Allowlist', createdAt: '2026-01-02T10:00:00.000Z',
    details: { old: {}, new: { Mantis: 'https://mantis.example.test/' } },
    ...overrides
});

const showLogs = (logs) => {
    vi.spyOn(api, 'get').mockImplementation(async (url) => ({
        data: url === '/audit' ? { data: logs, pages: 1 } : []
    }));
    render(<AuditLogsPage />);
};

const rows = async () => {
    await screen.findAllByRole('button', { name: 'Ver Detalhes' });
    return screen.getAllByRole('row').slice(1);
};

afterEach(() => vi.restoreAllMocks());

test('mostra o autor registrado no evento, mesmo que a conta tenha mudado', async () => {
    showLogs([entry({
        actor: { name: 'Nome na Época', username: 'nome.epoca' },
        user: { name: 'Nome Atual', username: 'nome.atual' }
    })]);

    const [row] = await rows();

    expect(within(row).getByText('Nome na Época')).toBeInTheDocument();
    expect(within(row).getByText('@nome.epoca')).toBeInTheDocument();
    expect(within(row).queryByText('Nome Atual')).not.toBeInTheDocument();
});

test('sem registro nem conta, não atribui o evento a ninguém', async () => {
    showLogs([entry({ user: null })]);

    const [row] = await rows();

    expect(within(row).getByText('Autor não identificado')).toBeInTheDocument();
    expect(row).not.toHaveTextContent(/Sistema|@admin|@/);
});

test('nomeia allowlist e evidência, sem mostrar ID que o evento não tem', async () => {
    showLogs([
        entry({ user: null }),
        entry({ _id: 'log-2', action: 'CREATE', entity: 'Evidence', entityId: 'e1', user: null, details: { new: { name: 'tela.png' } } })
    ]);

    const [allowlist, evidence] = await rows();
    expect(within(allowlist).getByText('URLs permitidas')).toBeInTheDocument();
    expect(within(evidence).getByText('Evidências')).toBeInTheDocument();

    await userEvent.click(within(allowlist).getByRole('button', { name: 'Ver Detalhes' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Alterado Mantis de vazio para https://mantis.example.test/');
    expect(dialog).not.toHaveTextContent('ID da Entidade');
});
