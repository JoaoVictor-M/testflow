import { createElement, useState } from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, test, vi } from 'vitest';
import api from '../src/api';
import { AuthContext } from '../src/context/AuthContext';
import AboutModal from '../src/components/AboutModal';
import DocumentationModal from '../src/components/DocumentationModal';
import ReleaseNotes from '../src/components/ReleaseNotes';
import ProjectsListPage from '../src/pages/ProjectsListPage';
import DemandasListPage from '../src/pages/DemandasListPage';
import ScenariosListPage from '../src/pages/ScenariosListPage';
import UsersManager from '../src/pages/UsersManager';
import AuditLogsPage from '../src/pages/AuditLogsPage';
import ConfirmationModal from '../src/components/ConfirmationModal';
import BaseModal from '../src/components/BaseModal';
import DeveloperCreditsModal from '../src/components/DeveloperCreditsModal';
import MantisModal from '../src/components/MantisModal';
import ImportUsersModal from '../src/components/ImportUsersModal';

const admin = { id: 'u1', role: 'admin', name: 'Admin' };
const project = { _id: 'p1', title: 'Projeto teclado', status: 'Em Andamento', tags: [], versions: [], servers: [] };
const demand = { _id: 'd1', nome: 'Demanda teclado', demandaId: 'D1', status: 'Pendente', responsaveis: [] };
const scenario = { _id: 's1', title: 'Cenário teclado', description: 'Descrição do cenário', steps: ['Abrir'], expectedResult: 'Pronto', status: 'Aguardando', mantisLink: 'https://example.test/bug' };

function renderPage(ui, path = '/projects', route = '/projects') {
    return render(<AuthContext.Provider value={{ user: admin }}>
        <MemoryRouter initialEntries={[path]}><Routes>
            <Route path={route} element={ui} />
            <Route path="/project/p1/demandas" element={<h1>Demandas abertas</h1>} />
            <Route path="/demanda/d1/scenarios" element={<h1>Cenários abertos</h1>} />
        </Routes></MemoryRouter>
    </AuthContext.Provider>);
}

function ModalTrigger({ Modal }) {
    const [open, setOpen] = useState(false);
    return <><button onClick={() => setOpen(true)}>Abrir ajuda</button>
        <button>Fora do modal</button>
        {createElement(Modal, { isOpen: open, onClose: () => setOpen(false), version: '1.0.1' })}
    </>;
}

afterEach(() => vi.restoreAllMocks());

describe('modais de informação', () => {
    test.each([
        { Modal: AboutModal, title: 'O que é o TestFlow?' },
        { Modal: DocumentationModal, title: 'Introdução' },
        { Modal: ReleaseNotes, title: 'TestFlow 1.0.1' },
    ])('$title: prende foco e o devolve ao gatilho', async ({ Modal, title }) => {
        const user = userEvent.setup();
        render(<ModalTrigger Modal={Modal} />);
        const trigger = screen.getByRole('button', { name: 'Abrir ajuda' });
        await user.tab();
        await user.keyboard('{Enter}');
        const dialog = await screen.findByRole('dialog', { name: title });
        const close = within(dialog).getByRole('button', { name: 'Fechar' });
        await waitFor(() => expect(close).toHaveFocus());
        await user.tab();
        expect(dialog).toContainElement(document.activeElement);
        await user.tab({ shift: true });
        expect(close).toHaveFocus();
        await user.keyboard('{Escape}');
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
        await waitFor(() => expect(trigger).toHaveFocus());
        await user.keyboard(' ');
        await user.click(await screen.findByRole('button', { name: 'Fechar' }));
        await waitFor(() => expect(trigger).toHaveFocus());
    });
});

describe('controles operacionais de teclado', () => {
    test.each(['{Enter}', ' '])('abre projeto com %s e mantém a semântica da tabela', async (key) => {
        vi.spyOn(api, 'get').mockResolvedValue({ data: [project] });
        renderPage(<ProjectsListPage />);
        const user = userEvent.setup();
        const open = await screen.findByRole('button', { name: 'Abrir projeto Projeto teclado' });
        expect(open.closest('tr')).toHaveRole('row');
        open.focus();
        await user.keyboard(key);
        expect(await screen.findByRole('heading', { name: 'Demandas abertas' })).toBeVisible();
    });

    test('abre demanda com teclado sem acionar a edição', async () => {
        vi.spyOn(api, 'get').mockImplementation(async (url) => ({ data: url === '/projects/p1' ? project : [demand] }));
        renderPage(<DemandasListPage />, '/demandas/p1', '/demandas/:projectId');
        const user = userEvent.setup();
        const open = await screen.findByRole('button', { name: 'Abrir demanda Demanda teclado' });
        open.focus();
        await user.keyboard(' ');
        expect(await screen.findByRole('heading', { name: 'Cenários abertos' })).toBeVisible();
    });

    test('expande e recolhe cenário com Enter/Espaço e mantém link independente', async () => {
        vi.spyOn(api, 'get').mockResolvedValue({ data: [scenario] });
        renderPage(<ScenariosListPage />, '/scenarios/d1', '/scenarios/:demandaId');
        const user = userEvent.setup();
        const toggle = await screen.findByRole('button', { name: 'Cenário teclado' });
        expect(toggle).toHaveAttribute('aria-expanded', 'false');
        toggle.focus();
        await user.keyboard('{Enter}');
        expect(toggle).toHaveAttribute('aria-expanded', 'true');
        expect(document.getElementById(toggle.getAttribute('aria-controls'))).toBeVisible();
        await user.keyboard(' ');
        expect(toggle).toHaveAttribute('aria-expanded', 'false');
        await user.tab();
        expect(screen.getByRole('link', { name: 'Ver bug no Mantis' })).toHaveFocus();
        await user.keyboard('{Enter}');
        expect(toggle).toHaveAttribute('aria-expanded', 'false');
    });

    test('UserForm prende foco, preserva rascunho no Escape e retorna ao cancelar', async () => {
        vi.spyOn(api, 'get').mockResolvedValue({ data: [] });
        renderPage(<UsersManager />);
        const user = userEvent.setup();
        const trigger = await screen.findByRole('button', { name: /Novo Usuário/ });
        trigger.focus();
        await user.keyboard('{Enter}');
        const dialog = await screen.findByRole('dialog', { name: 'Novo Usuário' });
        const name = within(dialog).getByLabelText('Nome');
        await waitFor(() => expect(name).toHaveFocus());
        await user.type(name, 'Rascunho');
        await user.keyboard('{Escape}');
        expect(name).toHaveValue('Rascunho');
        const cancel = within(dialog).getByRole('button', { name: 'Cancelar' });
        const save = within(dialog).getByRole('button', { name: 'Salvar' });
        save.focus();
        await user.tab();
        expect(dialog).toContainElement(document.activeElement);
        name.focus();
        await user.tab({ shift: true });
        expect(dialog).toContainElement(document.activeElement);
        await user.click(cancel);
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
        await waitFor(() => expect(trigger).toHaveFocus());
    });
});


test('a confirmação inicia em Cancelar sem executar ação destrutiva', async () => {
    const confirm = vi.fn();
    function ConfirmationTrigger() {
        const [open, setOpen] = useState(false);
        return <><button onClick={() => setOpen(true)}>Excluir</button>
            <ConfirmationModal isOpen={open} onClose={() => setOpen(false)} onConfirm={confirm} />
        </>;
    }
    render(<ConfirmationTrigger />);
    const user = userEvent.setup();
    const trigger = screen.getByRole('button', { name: 'Excluir' });
    await user.click(trigger);
    const cancel = await screen.findByRole('button', { name: 'Cancelar' });
    await waitFor(() => expect(cancel).toHaveFocus());
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(confirm).not.toHaveBeenCalled();
});

test('detalhes da auditoria prendem foco e retornam ao registro', async () => {
    vi.spyOn(api, 'get').mockImplementation(async (url) => ({ data: url === '/users' ? [] : {
        pages: 1, data: [{ _id: 'log1', action: 'CREATE', entity: 'Project', entityId: 'p1',
            menu: 'Projetos', createdAt: '2026-01-01T12:00:00Z', details: { summary: 'Projeto criado' } }],
    } }));
    renderPage(<AuditLogsPage />);
    const user = userEvent.setup();
    const trigger = await screen.findByRole('button', { name: 'Ver Detalhes' });
    await user.click(trigger);
    const dialog = await screen.findByRole('dialog', { name: 'Detalhes da Ação' });
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Fechar' })).toHaveFocus());
    await user.tab();
    expect(dialog).toContainElement(document.activeElement);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(trigger).toHaveFocus());
});

test.each([
    { Page: ProjectsListPage, title: 'Editar Projeto', path: '/projects', route: '/projects', data: project },
    { Page: DemandasListPage, title: 'Editar Demanda', path: '/demandas/p1', route: '/demandas/:projectId', data: demand },
])('$title pelo teclado não aciona navegação da linha', async ({ Page, title, path, route, data }) => {
    vi.spyOn(api, 'get').mockResolvedValue({ data: [data] });
    renderPage(createElement(Page), path, route);
    const user = userEvent.setup();
    const edit = await screen.findByRole('button', { name: title });
    edit.focus();
    await user.keyboard('{Enter}');
    const dialog = await screen.findByRole('dialog', { name: title });
    await waitFor(() => expect(dialog).toContainElement(document.activeElement));
    await user.keyboard('{Escape}');
    expect(dialog).toBeVisible();
    await user.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
    await waitFor(() => expect(edit).toHaveFocus());
});


test.each([
    { title: 'modal base', build: (open, close) => <BaseModal isOpen={open} onClose={close} title="Ajuda" showCloseButton><p>Ajuda operacional</p></BaseModal> },
    { title: 'créditos', build: (open, close) => <DeveloperCreditsModal isOpen={open} onClose={close} /> },
    { title: 'link do Mantis', build: (open, close) => <MantisModal isOpen={open} onClose={close} onSubmit={vi.fn()} /> },
    { title: 'importação de usuários', build: (open, close) => <ImportUsersModal isOpen={open} closeModal={close} onSuccess={vi.fn()} /> },
])('$title mantém foco interno e retorna ao fechar', async ({ build }) => {
    function Trigger() {
        const [open, setOpen] = useState(false);
        return <><button onClick={() => setOpen(true)}>Abrir modal</button>
            <button>Controle externo</button>{build(open, () => setOpen(false))}</>;
    }
    render(<Trigger />);
    const user = userEvent.setup();
    const trigger = screen.getByRole('button', { name: 'Abrir modal' });
    await user.click(trigger);
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveAccessibleName();
    await waitFor(() => expect(dialog).toContainElement(document.activeElement));
    for (let i = 0; i < 8; i += 1) {
        await user.tab();
        expect(dialog).toContainElement(document.activeElement);
    }
    await user.tab({ shift: true });
    expect(dialog).toContainElement(document.activeElement);
    await user.click(within(dialog).getByRole('button', { name: /^(Cancelar|Fechar)$/ }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(trigger).toHaveFocus());
});
