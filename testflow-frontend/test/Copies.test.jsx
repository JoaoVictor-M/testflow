import { createElement } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, test, vi } from 'vitest';
import api from '../src/api';
import { AuthContext } from '../src/context/AuthContext';
import DemandasListPage from '../src/pages/DemandasListPage';
import ProjectsListPage from '../src/pages/ProjectsListPage';
import ScenariosListPage from '../src/pages/ScenariosListPage';

const project = { _id: 'p1', title: 'Projeto origem', status: 'Em Andamento', tags: [], versions: [], servers: [] };
const demanda = { _id: 'd1', nome: 'Demanda origem', demandaId: 'D1', status: 'Pendente', responsaveis: [] };
const scenario = {
    _id: 's1', title: 'Cenário origem', description: 'Descrição', steps: ['Abrir', 'Confirmar'],
    expectedResult: 'Pronto', demanda: 'd1', status: 'Com Erro', mantisLink: 'https://erros.example.test/1',
};

function renderPage(Page, path, route) {
    return render(<AuthContext.Provider value={{ user: { id: 'u1', role: 'admin', name: 'Admin' } }}>
        <MemoryRouter initialEntries={[path]}><Routes>
            <Route path={route} element={createElement(Page)} />
        </Routes></MemoryRouter>
    </AuthContext.Provider>);
}

afterEach(() => vi.restoreAllMocks());

describe('só o cenário pode ser copiado', () => {
    test.each([
        { Page: ProjectsListPage, path: '/projects', route: '/projects', edit: 'Editar Projeto', data: project },
        { Page: DemandasListPage, path: '/demandas/p1', route: '/demandas/:projectId', edit: 'Editar Demanda', data: demanda },
    ])('a linha com "$edit" não oferece duplicação', async ({ Page, path, route, edit, data }) => {
        vi.spyOn(api, 'get').mockResolvedValue({ data: [data] });
        renderPage(Page, path, route);

        expect(await screen.findByRole('button', { name: edit })).toBeVisible();
        expect(screen.queryByRole('button', { name: /Duplicar/ })).not.toBeInTheDocument();
    });

    test('a cópia de um cenário envia só os textos', async () => {
        vi.spyOn(api, 'get').mockResolvedValue({ data: [scenario] });
        const post = vi.spyOn(api, 'post').mockResolvedValue({ data: { ...scenario, _id: 's2' } });
        renderPage(ScenariosListPage, '/scenarios/d1', '/scenarios/:demandaId');
        const user = userEvent.setup();

        await user.click(await screen.findByRole('button', { name: 'Cenário origem' }));
        await user.click(screen.getByRole('button', { name: /Duplicar/ }));
        await user.click(await screen.findByRole('button', { name: 'Duplicar Cenário' }));

        expect(post).toHaveBeenCalledExactlyOnceWith('/scenarios', {
            title: 'Cenário origem (Cópia)', description: 'Descrição', steps: ['Abrir', 'Confirmar'],
            expectedResult: 'Pronto', demanda: 'd1', sourceId: 's1',
        });
    });
});
