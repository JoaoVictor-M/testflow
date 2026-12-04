import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import toast from 'react-hot-toast/headless';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import api from '../src/api';
import DemandaForm from '../src/components/DemandaForm';

const evidence = { _id: 'e1', filename: 'a.txt', originalName: 'a.txt' };
const demanda = (overrides = {}) => ({
    _id: 'd1', demandaId: 'PROJ-1', nome: 'Demanda sintética', tempoEstimado: 2,
    status: 'Pendente', responsaveis: [], evidences: [], ...overrides,
});

// O formulário só deixa marcar Testado quando a demanda já tem evidência.
describe('formulário de demanda: conclusão exige evidência', () => {
    let put;
    let post;
    let toastError;

    beforeEach(() => {
        vi.spyOn(api, 'get').mockImplementation(async (url) => ({ data: url === '/users/all' ? [] : {} }));
        put = vi.spyOn(api, 'put').mockResolvedValue({ data: demanda() });
        post = vi.spyOn(api, 'post').mockResolvedValue({ data: demanda() });
        toastError = vi.spyOn(toast, 'error').mockImplementation(() => {});
        vi.spyOn(toast, 'success').mockImplementation(() => {});
    });

    afterEach(() => vi.restoreAllMocks());

    async function submitWithStatus(status, props) {
        const user = userEvent.setup();
        const handlers = { onSaveSuccess: vi.fn(), onClose: vi.fn(), onOpenEvidence: vi.fn() };
        render(<DemandaForm projectId="p1" isModalOpen {...handlers} {...props} />);
        await act(async () => {});
        if (!props.demandaToEdit) {
            await user.type(screen.getByLabelText('Número da Demanda (ID)'), 'PROJ-9');
            await user.type(screen.getByLabelText('Nome da Demanda'), 'Demanda nova');
        }
        await user.selectOptions(screen.getByLabelText('Status'), status);
        await user.click(screen.getByRole('button', { name: /Demanda$/ }));
        return handlers;
    }

    test('sem evidência não salva, avisa e abre o modal de evidências', async () => {
        const handlers = await submitWithStatus('Testado', { demandaToEdit: demanda() });

        expect(put).not.toHaveBeenCalled();
        expect(toastError).toHaveBeenCalledWith('É necessário anexar evidências antes de marcar como Testado.');
        expect(handlers.onOpenEvidence).toHaveBeenCalledOnce();
        expect(handlers.onClose).not.toHaveBeenCalled();
    });

    test('com evidência envia o status Testado', async () => {
        const handlers = await submitWithStatus('Testado', { demandaToEdit: demanda({ evidences: [evidence] }) });

        await waitFor(() => expect(handlers.onSaveSuccess).toHaveBeenCalledOnce());
        expect(put).toHaveBeenCalledWith('/demandas/d1', expect.objectContaining({ status: 'Testado', demandaId: 'PROJ-1' }));
    });

    test('a lista de plataformas que chega depois não desfaz o status escolhido', async () => {
        let release;
        api.get.mockImplementation((url) => (url === '/config/allowlist'
            ? new Promise((resolve) => { release = () => resolve({ data: {} }); })
            : Promise.resolve({ data: [] })));
        const user = userEvent.setup();
        render(<DemandaForm projectId="p1" isModalOpen onSaveSuccess={vi.fn()} onClose={vi.fn()}
            demandaToEdit={demanda({ evidences: [evidence] })} />);

        await user.selectOptions(screen.getByLabelText('Status'), 'Testado');
        await act(async () => release());
        await user.click(screen.getByRole('button', { name: /Demanda$/ }));

        await waitFor(() => expect(put).toHaveBeenCalledOnce());
        expect(put).toHaveBeenCalledWith('/demandas/d1', expect.objectContaining({ status: 'Testado' }));
    });

    test('uma demanda nova não nasce Testado', async () => {
        await submitWithStatus('Testado', {});

        expect(post).not.toHaveBeenCalled();
        expect(toastError).toHaveBeenCalledOnce();
    });

    test('os demais status salvam sem evidência', async () => {
        const handlers = await submitWithStatus('Testando', { demandaToEdit: demanda() });

        await waitFor(() => expect(handlers.onSaveSuccess).toHaveBeenCalledOnce());
        expect(put).toHaveBeenCalledWith('/demandas/d1', expect.objectContaining({ status: 'Testando' }));
        expect(handlers.onOpenEvidence).not.toHaveBeenCalled();
    });
});

describe('formulário de demanda: catálogo de plataformas, carga tardia e link legado', () => {
    let put;
    let toastError;

    beforeEach(() => {
        put = vi.spyOn(api, 'put').mockResolvedValue({ data: demanda() });
        toastError = vi.spyOn(toast, 'error').mockImplementation(() => {});
        vi.spyOn(toast, 'success').mockImplementation(() => {});
    });

    afterEach(() => vi.restoreAllMocks());

    test('preserva link legado quando plataforma foi removida e só limpa após escolha explícita', async () => {
        vi.spyOn(api, 'get').mockImplementation(async (url) => ({
            data: url === '/config/allowlist' ? { Nova: 'https://nova.example.test/issues/' } : [],
        }));
        const user = userEvent.setup();
        const legacyUrl = 'https://antiga.example.test/tickets/900';

        render(
            <DemandaForm
                projectId="p1"
                isModalOpen
                onSaveSuccess={vi.fn()}
                onClose={vi.fn()}
                demandaToEdit={demanda({ linkDemanda: legacyUrl })}
            />
        );

        expect(await screen.findByText(legacyUrl)).toBeInTheDocument();
        await user.clear(screen.getByLabelText('Nome da Demanda'));
        await user.type(screen.getByLabelText('Nome da Demanda'), 'Demanda atualizada');
        await user.click(screen.getByRole('button', { name: 'Atualizar Demanda' }));

        await waitFor(() => expect(put).toHaveBeenCalledOnce());
        expect(put).toHaveBeenCalledWith('/demandas/d1', expect.objectContaining({
            nome: 'Demanda atualizada',
            linkDemanda: legacyUrl,
        }));

        // Remoção explícita envia link vazio.
        await user.click(screen.getByRole('button', { name: 'Remover link' }));
        expect(screen.queryByText(legacyUrl)).not.toBeInTheDocument();
        await user.click(screen.getByRole('button', { name: 'Atualizar Demanda' }));

        await waitFor(() => expect(put).toHaveBeenCalledTimes(2));
        expect(put).toHaveBeenLastCalledWith('/demandas/d1', expect.objectContaining({ linkDemanda: '' }));
    });

    test('carga tardia da allowlist não apaga rascunho nem link existente salvo antes da resposta', async () => {
        let release;
        vi.spyOn(api, 'get').mockImplementation((url) => (url === '/config/allowlist'
            ? new Promise((resolve) => { release = () => resolve({ data: { Redmine: 'https://redmine.example.test/issues/' } }); })
            : Promise.resolve({ data: [] })));
        const user = userEvent.setup();
        const existingLink = 'https://redmine.example.test/issues/404';

        render(
            <DemandaForm
                projectId="p1"
                isModalOpen
                onSaveSuccess={vi.fn()}
                onClose={vi.fn()}
                demandaToEdit={demanda({ linkDemanda: existingLink })}
            />
        );

        await user.clear(screen.getByLabelText('Nome da Demanda'));
        await user.type(screen.getByLabelText('Nome da Demanda'), 'Rascunho em edição');
        await user.click(screen.getByRole('button', { name: 'Atualizar Demanda' }));

        await waitFor(() => expect(put).toHaveBeenCalledOnce());
        expect(put).toHaveBeenCalledWith('/demandas/d1', expect.objectContaining({
            nome: 'Rascunho em edição',
            linkDemanda: existingLink,
        }));

        await act(async () => release());
        expect(screen.getByLabelText('Nome da Demanda')).toHaveValue('Rascunho em edição');
        expect(screen.getByLabelText('Plataforma do link')).toHaveValue('Redmine');
        expect(screen.getByLabelText('ID ou complemento do ticket')).toHaveValue('404');
    });

    test('acompanha troca de registro e rejeita complemento inválido (traversal)', async () => {
        vi.spyOn(api, 'get').mockImplementation(async (url) => ({
            data: url === '/config/allowlist' ? { Redmine: 'https://redmine.example.test/issues/' } : [],
        }));
        const user = userEvent.setup();

        const { rerender } = render(
            <DemandaForm
                projectId="p1"
                isModalOpen
                onSaveSuccess={vi.fn()}
                onClose={vi.fn()}
                demandaToEdit={demanda({ _id: 'd1', nome: 'Primeira', linkDemanda: 'https://redmine.example.test/issues/10' })}
            />
        );

        await waitFor(() => expect(screen.getByLabelText('ID ou complemento do ticket')).toHaveValue('10'));

        rerender(
            <DemandaForm
                projectId="p1"
                isModalOpen
                onSaveSuccess={vi.fn()}
                onClose={vi.fn()}
                demandaToEdit={demanda({ _id: 'd2', nome: 'Segunda', linkDemanda: 'https://redmine.example.test.evil.test/issues/10' })}
            />
        );

        expect(await screen.findByText('https://redmine.example.test.evil.test/issues/10')).toBeInTheDocument();
        expect(screen.getByLabelText('Nome da Demanda')).toHaveValue('Segunda');
        expect(screen.getByLabelText('Plataforma do link')).toHaveValue('');

        await user.selectOptions(screen.getByLabelText('Plataforma do link'), 'Redmine');
        await user.type(screen.getByLabelText('ID ou complemento do ticket'), '../admin');
        await user.click(screen.getByRole('button', { name: 'Atualizar Demanda' }));

        expect(put).not.toHaveBeenCalled();
        expect(toastError).toHaveBeenCalled();
    });
});
