import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import toast from 'react-hot-toast/headless';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import api from '../src/api';
import EvidenceModal from '../src/components/EvidenceModal';
import { AuthContext } from '../src/context/AuthContext';
import DemandasListPage from '../src/pages/DemandasListPage';
import { fakeToken } from './support/token';

const demanda = { _id: 'd1', demandaId: 'PROJ-1', nome: 'Demanda sintética', evidences: [] };
const failure = (status, data) => Object.assign(new Error('falha'), { response: { status, data } });
const renderAs = (role, shown = demanda) => render(
    <AuthContext.Provider value={{ user: { role } }}>
        <EvidenceModal isOpen onClose={vi.fn()} demanda={shown} onUpdate={vi.fn()} />
    </AuthContext.Provider>
);

describe('modal de evidências: aviso de falha no upload', () => {
    let toastError;

    beforeEach(() => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        toastError = vi.spyOn(toast, 'error').mockImplementation(() => {});
    });

    afterEach(() => vi.restoreAllMocks());

    async function uploadRejectedBy(error) {
        vi.spyOn(api, 'post').mockRejectedValue(error);
        const user = userEvent.setup();
        renderAs('analyst');
        await user.upload(document.querySelector('input[type="file"]'), new File(['x'], 'sintetico.txt', { type: 'text/plain' }));
        await user.click(await screen.findByRole('button', { name: /^Salvar/ }));
        await waitFor(() => expect(toastError).toHaveBeenCalled());
    }

    test('categoria validation mostra extensão não suportada, mesmo com mensagem genérica', async () => {
        await uploadRejectedBy(failure(400, { message: 'Arquivo ou requisição inválida.', category: 'validation' }));
        expect(toastError).toHaveBeenCalledWith('Extensão não suportada: "sintetico.txt"');
    });

    test('arquivo acima do limite mostra o limite de tamanho', async () => {
        await uploadRejectedBy(failure(413, { message: 'Arquivo ou requisição inválida.', category: 'validation' }));
        expect(toastError).toHaveBeenCalledWith('O arquivo "sintetico.txt" excede o limite de 50MB.');
    });

    test('outras categorias mostram a mensagem fixa do servidor', async () => {
        await uploadRejectedBy(failure(500, { message: 'Não foi possível armazenar o arquivo.', category: 'file' }));
        expect(toastError).toHaveBeenCalledWith('Não foi possível armazenar o arquivo.');
    });
});

describe('modal de evidências: ações por perfil', () => {
    const saved = {
        ...demanda,
        evidences: [{ _id: 'e1', originalName: 'sintetico.txt', mimetype: 'text/plain', size: 10 }]
    };

    test.each(['admin', 'analyst'])('%s pode enviar e excluir', (role) => {
        renderAs(role, saved);
        expect(screen.getByRole('button', { name: 'Upload' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Excluir' })).toBeInTheDocument();
    });

    test('viewer consulta a lista sem ações de envio ou exclusão', () => {
        renderAs('viewer', saved);
        expect(screen.getByText('sintetico.txt')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Upload' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Excluir' })).not.toBeInTheDocument();
        expect(document.querySelector('input[type="file"]')).toBeNull();
    });
});

describe('modal de evidências: leitura do arquivo com a sessão', () => {
    const token = fakeToken({ userId: 'u1', role: 'viewer' });
    const evidences = [
        { _id: 'e1', originalName: 'laudo.pdf', mimetype: 'application/pdf', size: 10 },
        { _id: 'e2', originalName: 'tela.png', mimetype: 'image/png', size: 10 },
        { _id: 'e3', originalName: 'fluxo.mp4', mimetype: 'video/mp4', size: 10 },
    ];
    const originalAdapter = api.defaults.adapter;
    let requests;

    beforeEach(() => {
        localStorage.setItem('token', token);
        requests = [];
        // Troca só o transporte, para o pedido passar pelos interceptors da aplicação.
        api.defaults.adapter = async (config) => {
            requests.push(config);
            return { data: new Blob(['bytes sinteticos']), status: 200, statusText: 'OK', headers: {}, config };
        };
        // O jsdom não implementa object URLs.
        window.URL.createObjectURL = vi.fn(() => 'blob:evidencia');
        window.URL.revokeObjectURL = vi.fn();
    });

    afterEach(() => {
        api.defaults.adapter = originalAdapter;
        delete window.URL.createObjectURL;
        delete window.URL.revokeObjectURL;
        vi.restoreAllMocks();
    });

    const open = () => {
        renderAs('viewer', { ...demanda, evidences });
        return userEvent.setup();
    };

    const textOf = (blob) => new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.readAsText(blob);
    });

    async function expectAuthorizedBlob(evidenceId) {
        expect(requests).toHaveLength(1);
        expect(requests[0].url).toBe(`/demandas/d1/evidence/${evidenceId}/file`);
        expect(requests[0].responseType).toBe('blob');
        expect(requests[0].headers.Authorization).toBe(`Bearer ${token}`);
        expect(await textOf(window.URL.createObjectURL.mock.calls[0][0])).toBe('bytes sinteticos');
    }

    test.each([
        ['PDF', evidences[0], () => screen.findByTitle('PDF Preview')],
        ['imagem', evidences[1], () => screen.findByRole('img', { name: 'tela.png' })],
        ['vídeo', evidences[2], () => waitFor(() => {
            const source = document.querySelector('video source');
            expect(source).not.toBeNull();
            return source;
        })],
    ])('a prévia de %s pede o arquivo com o token e mostra o blob recebido', async (_, evidence, findPreview) => {
        const user = open();

        await user.click(screen.getByText(evidence.originalName));

        expect(await findPreview()).toHaveAttribute('src', 'blob:evidencia');
        await expectAuthorizedBlob(evidence._id);
        expect(window.URL.createObjectURL.mock.calls[0][0].type).toBe(evidence.mimetype);
    });

    test('o download pede o arquivo com o token e entrega o blob com o nome original', async () => {
        const clicked = [];
        vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () {
            clicked.push([this.getAttribute('href'), this.getAttribute('download')]);
        });
        const user = open();

        await user.click(screen.getAllByRole('checkbox')[0]);
        await user.click(screen.getByRole('button', { name: 'Download' }));

        await waitFor(() => expect(clicked).toEqual([['blob:evidencia', 'laudo.pdf']]));
        await expectAuthorizedBlob('e1');
    });
});

describe('modal de evidências: upload parcial, retry, cabeçalhos e ciclo de vida das prévias', () => {
    const token = fakeToken({ userId: 'u1', role: 'analyst' });
    let toastError;
    let toastSuccess;

    beforeEach(() => {
        localStorage.setItem('token', token);
        vi.spyOn(console, 'error').mockImplementation(() => {});
        toastError = vi.spyOn(toast, 'error').mockImplementation(() => {});
        toastSuccess = vi.spyOn(toast, 'success').mockImplementation(() => {});
    });

    afterEach(() => {
        delete window.URL.createObjectURL;
        delete window.URL.revokeObjectURL;
        vi.restoreAllMocks();
    });

    test('dois válidos e um inválido persistem os dois e mantêm só o falho com mensagem para retry', async () => {
        const sentNames = [];
        const onUpdate = vi.fn();
        let persisted = [];

        const postSpy = vi.spyOn(api, 'post').mockImplementation(async (_url, formData) => {
            const file = formData.get('file');
            sentNames.push(file.name);
            if (file.name === 'invalido.png' && sentNames.filter((n) => n === 'invalido.png').length === 1) {
                throw failure(400, { message: 'Arquivo ou requisição inválida.', category: 'validation' });
            }
            persisted = [...persisted, { _id: `ev-${persisted.length + 1}`, originalName: file.name, mimetype: file.type || 'text/plain', size: file.size }];
            return { data: { ...demanda, evidences: persisted } };
        });

        const user = userEvent.setup();
        const { rerender } = render(
            <AuthContext.Provider value={{ user: { role: 'analyst' } }}>
                <EvidenceModal isOpen onClose={vi.fn()} demanda={demanda} onUpdate={(updated) => {
                    onUpdate(updated);
                    rerender(
                        <AuthContext.Provider value={{ user: { role: 'analyst' } }}>
                            <EvidenceModal isOpen onClose={vi.fn()} demanda={updated} onUpdate={onUpdate} />
                        </AuthContext.Provider>
                    );
                }} />
            </AuthContext.Provider>
        );

        await user.upload(document.querySelector('input[type="file"]'), [
            new File(['ok-1'], 'valido1.txt', { type: 'text/plain' }),
            new File(['fake'], 'invalido.png', { type: 'image/png' }),
            new File(['ok-2'], 'valido2.txt', { type: 'text/plain' }),
        ]);

        await user.click(await screen.findByRole('button', { name: /^Salvar \(3\)/ }));

        await waitFor(() => expect(postSpy).toHaveBeenCalledTimes(3));
        expect(onUpdate).toHaveBeenCalled();
        expect(onUpdate.mock.calls.at(-1)[0].evidences.map((e) => e.originalName)).toEqual(['valido1.txt', 'valido2.txt']);
        expect(toastSuccess).not.toHaveBeenCalled();
        expect(toastError).toHaveBeenCalledWith('Extensão não suportada: "invalido.png"');
        expect(await screen.findByText('Extensão não suportada: "invalido.png"')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /Salvar \(1\)/ })).toBeInTheDocument();

        // Retry envia somente o arquivo que falhou.
        await user.click(screen.getByRole('button', { name: /Salvar \(1\)/ }));

        await waitFor(() => expect(postSpy).toHaveBeenCalledTimes(4));
        expect(sentNames).toEqual(['valido1.txt', 'invalido.png', 'valido2.txt', 'invalido.png']);
        expect(toastSuccess).toHaveBeenCalledWith('1 evidência(s) salva(s) com sucesso!');
        expect(screen.queryByRole('button', { name: /Salvar/ })).not.toBeInTheDocument();
    });

    test('rede interrompida preserva o arquivo na fila com mensagem compreensível', async () => {
        vi.spyOn(api, 'post').mockRejectedValueOnce(new Error('Network Error'));
        const user = userEvent.setup();
        renderAs('analyst');

        await user.upload(document.querySelector('input[type="file"]'), new File(['abc'], 'rede.txt', { type: 'text/plain' }));
        await user.click(await screen.findByRole('button', { name: /^Salvar \(1\)/ }));

        await waitFor(() => expect(toastError).toHaveBeenCalledWith(expect.stringMatching(/rede/i)));
        expect(screen.getByText('rede.txt')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /Salvar \(1\)/ })).toBeInTheDocument();
    });

    test('arquivo vazio é recusado na seleção sem bloquear arquivos válidos', async () => {
        const user = userEvent.setup();
        renderAs('analyst');

        await user.upload(document.querySelector('input[type="file"]'), [
            new File([], 'vazio.txt', { type: 'text/plain' }),
            new File(['ok'], 'valido.txt', { type: 'text/plain' }),
        ]);

        expect(toastError).toHaveBeenCalledWith('O arquivo "vazio.txt" está vazio.');
        expect(screen.queryByText('vazio.txt')).not.toBeInTheDocument();
        expect(screen.getByText('valido.txt')).toBeInTheDocument();
    });

    test('upload com demanda e arquivo não ASCII não envia cabeçalhos livres de nome ou ID', async () => {
        const originalAdapter = api.defaults.adapter;
        const captured = [];
        api.defaults.adapter = async (config) => {
            captured.push(config);
            return { data: { ...unicodeDemanda, evidences: [] }, status: 201, statusText: 'Created', headers: {}, config };
        };
        const unicodeDemanda = {
            _id: 'd-uni',
            demandaId: 'DEM—01',
            nome: 'Demanda — “Ação” 🚀',
            evidences: []
        };

        try {
            const user = userEvent.setup();
            renderAs('analyst', unicodeDemanda);

            await user.upload(
                document.querySelector('input[type="file"]'),
                new File(['conteudo'], 'evidência ação — nº 1.txt', { type: 'text/plain' })
            );
            await user.click(await screen.findByRole('button', { name: /^Salvar \(1\)/ }));

            await waitFor(() => expect(captured).toHaveLength(1));
            const headerKeys = Object.keys(captured[0].headers || {}).map((k) => k.toLowerCase());
            expect(headerKeys).not.toContain('x-demanda-nome');
            expect(headerKeys).not.toContain('x-demanda-id');
            expect(captured[0].data.get('file').name).toBe('evidência ação — nº 1.txt');
        } finally {
            api.defaults.adapter = originalAdapter;
        }
    });

    test('prévia libera blob ao fechar modal, trocar demanda ou desmontar sem afetar download ativo', async () => {
        let blobCounter = 0;
        window.URL.createObjectURL = vi.fn(() => `blob:obj-${++blobCounter}`);
        window.URL.revokeObjectURL = vi.fn();

        let resolveDownload;
        const downloadStarted = new Promise((resolve) => {
            resolveDownload = resolve;
        });
        const clicked = [];
        vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () {
            clicked.push([this.getAttribute('href'), this.getAttribute('download')]);
        });

        let previewCallCount = 0;
        vi.spyOn(api, 'get').mockImplementation((url) => {
            if (url.endsWith('/e-dl/file')) {
                return downloadStarted.then(() => ({ data: new Blob(['download-bytes']) }));
            }
            previewCallCount += 1;
            return Promise.resolve({ data: new Blob([`preview-${previewCallCount}`]) });
        });

        const demandaA = {
            _id: 'dA',
            demandaId: 'A-1',
            nome: 'Demanda A',
            evidences: [
                { _id: 'e-pdf', originalName: 'laudo.pdf', mimetype: 'application/pdf', size: 10 },
                { _id: 'e-dl', originalName: 'relatorio.txt', mimetype: 'text/plain', size: 10 },
            ]
        };
        const demandaB = {
            _id: 'dB',
            demandaId: 'B-1',
            nome: 'Demanda B',
            evidences: [
                { _id: 'e-img', originalName: 'tela.png', mimetype: 'image/png', size: 10 },
            ]
        };

        const user = userEvent.setup();
        const { rerender, unmount } = render(
            <AuthContext.Provider value={{ user: { role: 'analyst' } }}>
                <EvidenceModal isOpen onClose={vi.fn()} demanda={demandaA} onUpdate={vi.fn()} />
            </AuthContext.Provider>
        );

        // Inicia download em andamento e abre prévia de PDF em seguida.
        await user.click(screen.getAllByRole('checkbox')[1]);
        await user.click(screen.getByRole('button', { name: 'Download' }));

        await user.click(screen.getByText('laudo.pdf'));
        expect(await screen.findByTitle('PDF Preview')).toHaveAttribute('src', 'blob:obj-1');

        // Troca de demanda revoga a prévia anterior, sem cancelar nem revogar o download em curso.
        rerender(
            <AuthContext.Provider value={{ user: { role: 'analyst' } }}>
                <EvidenceModal isOpen onClose={vi.fn()} demanda={demandaB} onUpdate={vi.fn()} />
            </AuthContext.Provider>
        );
        expect(window.URL.revokeObjectURL).toHaveBeenCalledWith('blob:obj-1');

        // Download conclui mesmo após a troca de demanda.
        resolveDownload();
        await waitFor(() => expect(clicked).toEqual([['blob:obj-2', 'relatorio.txt']]));
        expect(window.URL.revokeObjectURL).not.toHaveBeenCalledWith('blob:obj-2');

        // Abre prévia na demanda B e fecha o modal -> revoga blob da prévia B.
        await user.click(screen.getByText('tela.png'));
        expect(await screen.findByRole('img', { name: 'tela.png' })).toHaveAttribute('src', 'blob:obj-3');

        rerender(
            <AuthContext.Provider value={{ user: { role: 'analyst' } }}>
                <EvidenceModal isOpen={false} onClose={vi.fn()} demanda={demandaB} onUpdate={vi.fn()} />
            </AuthContext.Provider>
        );
        expect(window.URL.revokeObjectURL).toHaveBeenCalledWith('blob:obj-3');

        // Reabre, abre nova prévia e desmonta -> revoga também no unmount.
        rerender(
            <AuthContext.Provider value={{ user: { role: 'analyst' } }}>
                <EvidenceModal isOpen onClose={vi.fn()} demanda={demandaB} onUpdate={vi.fn()} />
            </AuthContext.Provider>
        );
        await user.click(screen.getByText('tela.png'));
        expect(await screen.findByRole('img', { name: 'tela.png' })).toHaveAttribute('src', 'blob:obj-4');
        unmount();
        expect(window.URL.revokeObjectURL).toHaveBeenCalledWith('blob:obj-4');
    });

    test('prévia em andamento é abortada ao fechar o modal sem vazar object URL', async () => {
        window.URL.createObjectURL = vi.fn(() => 'blob:vazado');
        window.URL.revokeObjectURL = vi.fn();

        let capturedSignal;
        let resolveRequest;
        vi.spyOn(api, 'get').mockImplementation((_url, config) => {
            capturedSignal = config?.signal;
            return new Promise((resolve) => {
                resolveRequest = resolve;
            });
        });

        const withPdf = {
            ...demanda,
            evidences: [{ _id: 'e-pdf', originalName: 'laudo.pdf', mimetype: 'application/pdf', size: 10 }]
        };
        const user = userEvent.setup();
        const { rerender } = render(
            <AuthContext.Provider value={{ user: { role: 'viewer' } }}>
                <EvidenceModal isOpen onClose={vi.fn()} demanda={withPdf} onUpdate={vi.fn()} />
            </AuthContext.Provider>
        );

        await user.click(screen.getByText('laudo.pdf'));
        expect(capturedSignal).toBeDefined();

        rerender(
            <AuthContext.Provider value={{ user: { role: 'viewer' } }}>
                <EvidenceModal isOpen={false} onClose={vi.fn()} demanda={withPdf} onUpdate={vi.fn()} />
            </AuthContext.Provider>
        );
        expect(capturedSignal.aborted).toBe(true);

        resolveRequest({ data: new Blob(['late']) });
        await Promise.resolve();
        expect(window.URL.createObjectURL).not.toHaveBeenCalled();
    });

    test('upload pendente em A com troca para B antes da resposta preserva B e atualiza A na lista', async () => {
        const demandaA = {
            _id: 'dA',
            demandaId: 'DEM-A',
            nome: 'Demanda A',
            status: 'Pendente',
            responsaveis: [],
            evidences: []
        };
        const demandaB = {
            _id: 'dB',
            demandaId: 'DEM-B',
            nome: 'Demanda B',
            status: 'Pendente',
            responsaveis: [],
            evidences: []
        };
        const updatedDemandaA = {
            ...demandaA,
            status: 'Testado',
            evidences: [{ _id: 'ev-a1', originalName: 'arquivo-a1.txt', mimetype: 'text/plain', size: 6 }]
        };

        vi.spyOn(api, 'get').mockImplementation((url) => {
            if (url.startsWith('/demandas?projectId=')) {
                return Promise.resolve({ data: [demandaA, demandaB] });
            }
            return Promise.resolve({ data: [] });
        });

        let resolveUploadA;
        const postSpy = vi.spyOn(api, 'post').mockImplementation(() => new Promise((resolve) => {
            resolveUploadA = resolve;
        }));

        const user = userEvent.setup();
        render(
            <AuthContext.Provider value={{ user: { id: 'u1', name: 'Analista', role: 'analyst' } }}>
                <MemoryRouter initialEntries={['/project/p1/demandas']}>
                    <Routes>
                        <Route path="/project/:projectId/demandas" element={<DemandasListPage />} />
                    </Routes>
                </MemoryRouter>
            </AuthContext.Provider>
        );

        const rowA = (await screen.findByText('Demanda A')).closest('tr');
        const rowB = screen.getByText('Demanda B').closest('tr');

        // Abre modal de A, inicia upload com dois arquivos e fecha antes da resposta.
        await user.click(within(rowA).getByTitle('Evidências'));
        expect(await screen.findByText('Evidências de Teste - Demanda A')).toBeInTheDocument();

        await user.upload(document.querySelector('input[type="file"]'), [
            new File(['file-a1'], 'arquivo-a1.txt', { type: 'text/plain' }),
            new File(['file-a2'], 'arquivo-a2.txt', { type: 'text/plain' }),
        ]);
        await user.click(await screen.findByRole('button', { name: /^Salvar \(2\)/ }));
        expect(postSpy).toHaveBeenCalledTimes(1);
        expect(postSpy).toHaveBeenCalledWith('/demandas/dA/evidence', expect.any(FormData));

        await user.click(screen.getByRole('button', { name: 'Fechar' }));
        await user.click(await screen.findByRole('button', { name: 'Sair sem salvar' }));
        await waitFor(() => expect(screen.queryByText('Evidências de Teste - Demanda A')).not.toBeInTheDocument());

        // Abre modal de B e adiciona arquivo pendente em B.
        await user.click(within(rowB).getByTitle('Evidências'));
        expect(await screen.findByText('Evidências de Teste - Demanda B')).toBeInTheDocument();

        await user.upload(
            document.querySelector('input[type="file"]'),
            new File(['file-b'], 'arquivo-b.txt', { type: 'text/plain' })
        );
        expect(screen.getByText('arquivo-b.txt')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /^Salvar \(1\)/ })).toBeInTheDocument();

        // Resposta tardia do upload de A chega enquanto B está aberto.
        await act(async () => {
            resolveUploadA({ data: updatedDemandaA });
        });

        await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith('1 evidência(s) salva(s) com sucesso!'));

        // Modal permanece em B sem remontar nem descartar o arquivo pendente de B, e o 2º arquivo de A não é enviado.
        expect(screen.getByText('Evidências de Teste - Demanda B')).toBeInTheDocument();
        expect(screen.queryByText('Evidências de Teste - Demanda A')).not.toBeInTheDocument();
        expect(screen.getByText('arquivo-b.txt')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /^Salvar \(1\)/ })).toBeInTheDocument();
        expect(postSpy).toHaveBeenCalledTimes(1);

        // Fecha B e abre A: a lista foi atualizada com a evidência salva de A.
        await user.click(screen.getByRole('button', { name: 'Fechar' }));
        await user.click(await screen.findByRole('button', { name: 'Sair sem salvar' }));
        await waitFor(() => expect(screen.queryByText('Evidências de Teste - Demanda B')).not.toBeInTheDocument());

        const updatedRowA = screen.getByText('Demanda A').closest('tr');
        expect(within(updatedRowA).getByText('Testado')).toBeInTheDocument();
        await user.click(within(updatedRowA).getByTitle('Evidências'));
        expect(await screen.findByText('Evidências de Teste - Demanda A')).toBeInTheDocument();
        expect(screen.getByText('arquivo-a1.txt')).toBeInTheDocument();
    });
});
