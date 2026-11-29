import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import toast from 'react-hot-toast/headless';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import api from '../src/api';
import EvidenceModal from '../src/components/EvidenceModal';
import { AuthContext } from '../src/context/AuthContext';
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
