import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import toast from 'react-hot-toast/headless';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import api from '../src/api';
import EvidenceModal from '../src/components/EvidenceModal';
import { AuthContext } from '../src/context/AuthContext';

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
