import { useState, useRef, useContext, useEffect, Fragment } from 'react';
import { Dialog, Transition } from '@headlessui/react';
import toast from 'react-hot-toast/headless';
import api from '../api';
import ConfirmationModal from './ConfirmationModal';
import { AuthContext } from '../context/AuthContext';

const MAX_FILE_SIZE_BYTES = 50 * 1024 * 1024;
const DOWNLOAD_URL_REVOKE_DELAY_MS = 60_000;

const formatUploadError = (err, filename) => {
    if (!err?.response) {
        return `Falha de rede ao enviar "${filename}". Verifique a conexão e tente novamente.`;
    }
    const { status, data } = err.response;
    if (status === 413) {
        return `O arquivo "${filename}" excede o limite de 50MB.`;
    }
    if (data?.category === 'validation') {
        return `Extensão não suportada: "${filename}"`;
    }
    return data?.message || `Erro ao salvar "${filename}".`;
};

const DownloadIcon = () => (
    <svg xmlns="http://www.w3.org/2000/svg" className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
    </svg>
);

const UploadIcon = () => (
    <svg xmlns="http://www.w3.org/2000/svg" className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12" />
    </svg>
);

const EvidenceModalContent = ({ isOpen, onClose, demanda, onUpdate }) => {
    const { user } = useContext(AuthContext);
    const canEdit = user?.role === 'admin' || user?.role === 'analyst';
    const [isUploading, setIsUploading] = useState(false);
    const [selectedEvidences, setSelectedEvidences] = useState([]);
    const [previewItem, setPreviewItem] = useState(null);
    const [previewUrl, setPreviewUrl] = useState(null);
    const [pendingFiles, setPendingFiles] = useState([]);
    const [showUnsavedWarning, setShowUnsavedWarning] = useState(false);

    const [showStatusRevertWarning, setShowStatusRevertWarning] = useState(false);
    const [evidenceToDelete, setEvidenceToDelete] = useState(null);
    const [showTooltip, setShowTooltip] = useState(false);

    const fileInputRef = useRef(null);
    const nextPendingIdRef = useRef(0);
    const previewUrlRef = useRef(null);
    const previewAbortRef = useRef(null);
    const isMountedRef = useRef(true);

    const revokePreviewUrl = () => {
        if (previewUrlRef.current) {
            window.URL.revokeObjectURL(previewUrlRef.current);
            previewUrlRef.current = null;
        }
    };

    useEffect(() => {
        isMountedRef.current = true;
        return () => {
            isMountedRef.current = false;
            previewAbortRef.current?.abort();
            previewAbortRef.current = null;
            revokePreviewUrl();
        };
    }, []);

    const handleFileSelection = (e) => {
        const files = Array.from(e.target.files || []);
        if (files.length === 0) return;

        const validEntries = [];

        files.forEach((file) => {
            if (file.size === 0) {
                toast.error(`O arquivo "${file.name}" está vazio.`);
            } else if (file.size > MAX_FILE_SIZE_BYTES) {
                toast.error(`O arquivo "${file.name}" excede o limite de 50MB.`);
            } else {
                nextPendingIdRef.current += 1;
                validEntries.push({ id: nextPendingIdRef.current, file, error: null });
            }
        });

        if (validEntries.length > 0) {
            setPendingFiles((prev) => [...prev, ...validEntries]);
        }

        if (fileInputRef.current) fileInputRef.current.value = '';
    };

    const handleCloseRequest = () => {
        if (pendingFiles.length > 0) {
            setShowUnsavedWarning(true);
        } else {
            onClose();
        }
    };

    const handleConfirmClose = () => {
        setPendingFiles([]);
        setShowUnsavedWarning(false);
        onClose();
    };

    const handleRemovePending = (id) => {
        if (isUploading) return;
        setPendingFiles((prev) => prev.filter((item) => item.id !== id));
    };

    const handleSave = async () => {
        if (isUploading || pendingFiles.length === 0) return;

        const batch = pendingFiles;
        const targetDemandaId = demanda._id;
        setIsUploading(true);
        let successCount = 0;
        let failCount = 0;

        try {
            for (const entry of batch) {
                if (!isMountedRef.current) break;

                const formData = new FormData();
                formData.append('file', entry.file);

                try {
                    const response = await api.post(`/demandas/${targetDemandaId}/evidence`, formData);
                    successCount += 1;
                    // Notifica o pai mesmo após unmount para manter a lista sincronizada; o pai protege a demanda aberta por ID.
                    onUpdate(response.data);
                    if (isMountedRef.current) {
                        setPendingFiles((prev) => prev.filter((item) => item.id !== entry.id));
                    }
                } catch (err) {
                    console.error(`Erro ao subir arquivo ${entry.file.name}:`, err);
                    failCount += 1;
                    const message = formatUploadError(err, entry.file.name);
                    toast.error(message);
                    if (isMountedRef.current) {
                        setPendingFiles((prev) =>
                            prev.map((item) => (item.id === entry.id ? { ...item, error: message } : item))
                        );
                    }
                }
            }

            if (successCount > 0 && failCount === 0) {
                toast.success(`${successCount} evidência(s) salva(s) com sucesso!`);
            } else if (successCount > 0 && failCount > 0) {
                toast(`${successCount} evidência(s) salva(s); ${failCount} falhou(aram) e permanece(m) na fila.`, { icon: '⚠️' });
            }
        } catch (error) {
            console.error('Erro geral no upload:', error);
            toast.error('Erro ao processar uploads.');
        } finally {
            if (isMountedRef.current) {
                setIsUploading(false);
            }
        }
    };

    const handleDeleteRequest = (evidenceId) => {
        const isLastEvidence = demanda.evidences.length === 1;
        const isTested = demanda.status === 'Testado';

        if (isLastEvidence && isTested) {
            setEvidenceToDelete(evidenceId);
            setShowStatusRevertWarning(true);
        } else {
            handleDelete(evidenceId);
        }
    };

    const handleConfirmStatusRevert = async () => {
        if (evidenceToDelete) {
            await handleDelete(evidenceToDelete);
            if (isMountedRef.current) {
                setEvidenceToDelete(null);
                setShowStatusRevertWarning(false);
            }
        }
    };

    const handleDelete = async (evidenceId) => {
        const targetDemandaId = demanda._id;
        const previousStatus = demanda.status;
        try {
            const response = await api.delete(`/demandas/${targetDemandaId}/evidence/${evidenceId}`);
            toast.success('Evidência removida.');
            if (response.data.status === 'Pendente' && previousStatus === 'Testado') {
                toast('Status da demanda revertido para Pendente', { icon: 'ℹ️' });
            }
            onUpdate(response.data);
            if (isMountedRef.current) {
                setSelectedEvidences((prev) => prev.filter((id) => id !== evidenceId));
            }
        } catch (error) {
            console.error(error);
            toast.error('Erro ao remover evidência.');
        }
    };

    // Downloads são independentes do ciclo de vida das prévias para não interromper transferências ativas.
    const handleDownload = async (evidenceId, filename) => {
        const targetDemandaId = demanda._id;
        try {
            const response = await api.get(`/demandas/${targetDemandaId}/evidence/${evidenceId}/file`, {
                responseType: 'blob'
            });
            const url = window.URL.createObjectURL(new Blob([response.data]));
            const link = document.createElement('a');
            link.href = url;
            link.setAttribute('download', filename);
            document.body.appendChild(link);
            link.click();
            link.parentNode.removeChild(link);
            window.setTimeout(() => {
                if (typeof window.URL?.revokeObjectURL === 'function') {
                    window.URL.revokeObjectURL(url);
                }
            }, DOWNLOAD_URL_REVOKE_DELAY_MS);
        } catch (error) {
            console.error(error);
            toast.error('Erro ao baixar arquivo.');
        }
    };

    const handleBatchDownload = () => {
        if (selectedEvidences.length === 0) return;
        selectedEvidences.forEach((evId) => {
            const ev = demanda.evidences.find((e) => e._id === evId);
            if (ev) handleDownload(evId, ev.originalName);
        });
    };

    const toggleSelection = (id) => {
        setSelectedEvidences((prev) =>
            prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
        );
    };

    const closePreview = () => {
        previewAbortRef.current?.abort();
        previewAbortRef.current = null;
        setPreviewItem(null);
        setPreviewUrl(null);
        revokePreviewUrl();
    };

    const fetchMediaBlob = async (evidence) => {
        previewAbortRef.current?.abort();
        const controller = new AbortController();
        previewAbortRef.current = controller;

        try {
            const response = await api.get(`/demandas/${demanda._id}/evidence/${evidence._id}/file`, {
                responseType: 'blob',
                signal: controller.signal
            });
            if (controller.signal.aborted || !isMountedRef.current) return;
            const url = window.URL.createObjectURL(new Blob([response.data], { type: evidence.mimetype }));
            revokePreviewUrl();
            previewUrlRef.current = url;
            setPreviewUrl(url);
            setPreviewItem(evidence);
        } catch (error) {
            if (controller.signal.aborted || error?.code === 'ERR_CANCELED' || error?.name === 'CanceledError') {
                return;
            }
            console.error(error);
            toast.error('Erro ao carregar visualização.');
        } finally {
            if (previewAbortRef.current === controller) {
                previewAbortRef.current = null;
            }
        }
    };

    const handlePreview = (evidence) => {
        const mime = evidence.mimetype || '';
        if (mime.startsWith('video/') || mime.startsWith('audio/') || mime.startsWith('image/') || mime === 'application/pdf') {
            fetchMediaBlob(evidence);
        } else {
            handleDownload(evidence._id, evidence.originalName);
        }
    };

    return (
        <>
            <Transition appear show={isOpen} as={Fragment}>
                <Dialog as="div" className="relative z-10" onClose={() => { }}>
                    <Transition.Child
                        as={Fragment}
                        enter="ease-out duration-300"
                        enterFrom="opacity-0"
                        enterTo="opacity-100"
                        leave="ease-in duration-200"
                        leaveFrom="opacity-100"
                        leaveTo="opacity-0"
                    >
                        <div className="fixed inset-0 bg-black/30" />
                    </Transition.Child>

                    <div className="fixed inset-0 overflow-y-auto">
                        <div className="flex min-h-full items-center justify-center p-4 text-center">
                            <Transition.Child
                                as={Fragment}
                                enter="ease-out duration-300"
                                enterFrom="opacity-0 scale-95"
                                enterTo="opacity-100 scale-100"
                                leave="ease-in duration-200"
                                leaveFrom="opacity-100 scale-100"
                                leaveTo="opacity-0 scale-95"
                            >
                                <Dialog.Panel className="w-full max-w-3xl transform overflow-visible rounded-2xl bg-white dark:bg-neutral-800 p-6 text-left align-middle shadow-xl transition-all border border-gray-100 dark:border-neutral-700">
                                    <div className="flex justify-between items-center mb-4">
                                        <div className="flex items-center gap-2">
                                            <Dialog.Title as="h3" className="text-lg font-medium leading-6 text-gray-900 dark:text-gray-100">
                                                Evidências de Teste - {demanda.nome}
                                            </Dialog.Title>
                                            <div className="relative flex items-center">
                                                <span
                                                    className="cursor-help text-gray-400 hover:text-blue-500 transition-colors"
                                                    onMouseEnter={() => setShowTooltip(true)}
                                                    onMouseLeave={() => setShowTooltip(false)}
                                                >
                                                    <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                                                    </svg>
                                                </span>
                                                {showTooltip && (
                                                    <div className="absolute left-0 top-full mt-2 w-64 p-4 bg-gray-900 dark:bg-neutral-900 text-white text-xs rounded-lg shadow-xl z-50 border border-gray-700 dark:border-neutral-700">
                                                        <span className="font-bold mb-2 block text-sm text-blue-200">Formatos permitidos: </span>
                                                        <ul className="space-y-1 text-gray-300">
                                                            <li className="flex items-center gap-2"><div className="w-1 h-1 bg-blue-400 rounded-full"></div>Docs: .csv, .xlsx, .docx, .doc, .pdf, .txt, .log</li>
                                                            <li className="flex items-center gap-2"><div className="w-1 h-1 bg-blue-400 rounded-full"></div>Imagens: .png, .jpg, .jpeg</li>
                                                            <li className="flex items-center gap-2"><div className="w-1 h-1 bg-blue-400 rounded-full"></div>Vídeos: .mp4, .mkv</li>
                                                            <li className="flex items-center gap-2"><div className="w-1 h-1 bg-blue-400 rounded-full"></div>Áudios: .mp3, .wav</li>
                                                        </ul>
                                                    </div>
                                                )}
                                            </div>
                                        </div>
                                        <button onClick={handleCloseRequest} className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 transition-colors">
                                            <span className="sr-only">Fechar</span>
                                            <svg className="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                                            </svg>
                                        </button>
                                    </div>

                                    <div className="mt-4 min-h-[300px] max-h-[500px] overflow-y-auto border border-gray-200 dark:border-neutral-700 rounded-lg p-2 bg-gray-50 dark:bg-neutral-900/50">
                                        {demanda.evidences && demanda.evidences.length > 0 ? (
                                            <ul className="space-y-2">
                                                {demanda.evidences.map((ev) => (
                                                    <li key={ev._id} className="flex items-center justify-between p-3 bg-white dark:bg-neutral-800 rounded-lg shadow-sm border border-gray-100 dark:border-neutral-700 hover:bg-gray-50 dark:hover:bg-neutral-700/50 transition-colors">
                                                        <div className="flex items-center gap-3 overflow-hidden">
                                                            <input
                                                                type="checkbox"
                                                                checked={selectedEvidences.includes(ev._id)}
                                                                onChange={() => toggleSelection(ev._id)}
                                                                className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
                                                            />
                                                            <div className="flex items-center gap-2 cursor-pointer min-w-0" onClick={() => handlePreview(ev)}>
                                                                <span className="text-gray-500">
                                                                    {ev.mimetype.includes('image') ? '🖼️' :
                                                                        ev.mimetype.includes('video') ? '🎥' :
                                                                            ev.mimetype.includes('audio') ? '🎵' :
                                                                                ev.mimetype.includes('pdf') ? '📄' : '📎'}
                                                                </span>
                                                                <span className="text-sm font-medium text-gray-700 dark:text-gray-300 truncate" title={ev.originalName}>
                                                                    {ev.originalName}
                                                                </span>
                                                                <span className="text-xs text-gray-400">({(ev.size / 1024).toFixed(1)} KB)</span>
                                                            </div>
                                                        </div>
                                                        <div className="flex items-center gap-2 shrink-0">
                                                            {canEdit && (
                                                                <button
                                                                    onClick={() => handleDeleteRequest(ev._id)}
                                                                    className="text-red-500 hover:text-red-700 p-1 hover:bg-red-50 dark:hover:bg-red-900/20 rounded transition-colors"
                                                                    title="Excluir"
                                                                >
                                                                    <svg xmlns="http://www.w3.org/2000/svg" className="h-4 w-4" viewBox="0 0 20 20" fill="currentColor">
                                                                        <path fillRule="evenodd" d="M9 2a1 1 0 00-.894.553L7.382 4H4a1 1 0 000 2v10a2 2 0 002 2h8a2 2 0 002-2V6a1 1 0 100-2h-3.382l-.724-1.447A1 1 0 0011 2H9zM7 8a1 1 0 012 0v6a1 1 0 11-2 0V8zm5-1a1 1 0 00-1 1v6a1 1 0 102 0V8a1 1 0 00-1-1z" clipRule="evenodd" />
                                                                    </svg>
                                                                </button>
                                                            )}
                                                        </div>
                                                    </li>
                                                ))}
                                            </ul>
                                        ) : null}

                                        {pendingFiles.length > 0 ? (
                                            <ul className="space-y-2 mt-2">
                                                {pendingFiles.map((item) => (
                                                    <li
                                                        key={item.id}
                                                        className={`flex flex-col p-3 rounded-lg shadow-sm border ${item.error
                                                            ? 'bg-red-50 dark:bg-red-900/20 border-red-200 dark:border-red-800/40'
                                                            : 'bg-yellow-50 dark:bg-yellow-900/20 border-yellow-200 dark:border-yellow-800/30'
                                                        }`}
                                                    >
                                                        <div className="flex items-center justify-between gap-2">
                                                            <div className="flex items-center gap-3 overflow-hidden">
                                                                <span className={item.error ? 'text-red-500 flex items-center justify-center w-4' : 'text-yellow-500 flex items-center justify-center w-4'} title={item.error ? 'Falha no envio' : 'Não salvo'}>
                                                                    {item.error ? '❌' : '⚠️'}
                                                                </span>
                                                                <div className="flex items-center gap-2 min-w-0">
                                                                    <span className="text-gray-500">📎</span>
                                                                    <span className="text-sm font-medium text-gray-700 dark:text-gray-300 truncate" title={item.file.name}>
                                                                        {item.file.name}
                                                                    </span>
                                                                    <span className="text-xs text-gray-400">({(item.file.size / 1024).toFixed(1)} KB)</span>
                                                                    <span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${item.error
                                                                        ? 'text-red-700 dark:text-red-300 bg-red-100 dark:bg-red-900/50'
                                                                        : 'text-yellow-600 dark:text-yellow-400 bg-yellow-100 dark:bg-yellow-900/50'
                                                                    }`}>
                                                                        {item.error ? 'Falhou' : 'Não salvo'}
                                                                    </span>
                                                                </div>
                                                            </div>
                                                            <div className="flex items-center gap-2 shrink-0">
                                                                <button
                                                                    onClick={() => handleRemovePending(item.id)}
                                                                    disabled={isUploading}
                                                                    className="text-red-500 hover:text-red-700 p-1 hover:bg-red-50 dark:hover:bg-red-900/20 rounded transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                                                                    title="Remover da lista"
                                                                >
                                                                    <svg xmlns="http://www.w3.org/2000/svg" className="h-4 w-4" viewBox="0 0 20 20" fill="currentColor">
                                                                        <path fillRule="evenodd" d="M4.293 4.293a1 1 0 011.414 0L10 8.586l4.293-4.293a1 1 0 111.414 1.414L11.414 10l4.293 4.293a1 1 0 01-1.414 1.414L10 11.414l-4.293 4.293a1 1 0 01-1.414-1.414L8.586 10 4.293 5.707a1 1 0 010-1.414z" clipRule="evenodd" />
                                                                    </svg>
                                                                </button>
                                                            </div>
                                                        </div>
                                                        {item.error && (
                                                            <p role="alert" className="mt-1 pl-7 text-xs text-red-700 dark:text-red-300">
                                                                {item.error}
                                                            </p>
                                                        )}
                                                    </li>
                                                ))}
                                            </ul>
                                        ) : null}

                                        {(!demanda.evidences || demanda.evidences.length === 0) && pendingFiles.length === 0 && (
                                            <div className="h-full flex flex-col items-center justify-center text-gray-500 dark:text-gray-400 py-12">
                                                <svg className="h-12 w-12 mb-2 text-gray-300 dark:text-neutral-600" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1} d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12" />
                                                </svg>
                                                <p>Nenhuma evidência anexada.</p>
                                            </div>
                                        )}
                                    </div>

                                    <div className="mt-6 flex justify-between items-center bg-gray-50 dark:bg-neutral-900/30 p-4 rounded-lg border border-gray-100 dark:border-neutral-800">
                                        <div className="text-sm text-gray-500 dark:text-gray-400">
                                            {pendingFiles.length > 0
                                                ? `${pendingFiles.length} arquivos aguardando salvar`
                                                : selectedEvidences.length > 0
                                                    ? `${selectedEvidences.length} selecionado(s)`
                                                    : 'Nenhum arquivo pendente'}
                                        </div>
                                        <div className="flex gap-3">
                                            {selectedEvidences.length > 0 && (
                                                <button
                                                    onClick={handleBatchDownload}
                                                    className="px-4 py-2 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg shadow-sm transition-colors flex items-center gap-2"
                                                >
                                                    <DownloadIcon />
                                                    Download
                                                </button>
                                            )}

                                            {canEdit && (
                                                <>
                                                    <input
                                                        type="file"
                                                        multiple
                                                        ref={fileInputRef}
                                                        onChange={handleFileSelection}
                                                        className="hidden"
                                                        accept="image/*,video/*,audio/*,.pdf,.csv,.xlsx,.docx,.doc,.txt,.log"
                                                    />

                                                    <button
                                                        onClick={() => fileInputRef.current?.click()}
                                                        disabled={isUploading}
                                                        className="px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-200 bg-white dark:bg-neutral-800 border border-gray-300 dark:border-neutral-600 hover:bg-gray-50 dark:hover:bg-neutral-700 rounded-lg shadow-sm transition-colors flex items-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed"
                                                        title="Carregar Arquivos"
                                                    >
                                                        <UploadIcon />
                                                        Upload
                                                    </button>
                                                </>
                                            )}

                                            {pendingFiles.length > 0 && (
                                                <button
                                                    onClick={handleSave}
                                                    disabled={isUploading}
                                                    className="px-4 py-2 text-sm font-medium text-white bg-green-600 hover:bg-green-700 rounded-lg shadow-sm transition-colors flex items-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed"
                                                >
                                                    {isUploading ? (
                                                        <svg className="animate-spin h-4 w-4 text-white" fill="none" viewBox="0 0 24 24">
                                                            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                                                            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                                                        </svg>
                                                    ) : (
                                                        <svg xmlns="http://www.w3.org/2000/svg" className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                                                        </svg>
                                                    )}
                                                    Salvar ({pendingFiles.length})
                                                </button>
                                            )}
                                        </div>
                                    </div>
                                </Dialog.Panel>
                            </Transition.Child>
                        </div>
                    </div>
                </Dialog>
            </Transition>

            <ConfirmationModal
                isOpen={showUnsavedWarning}
                onClose={() => setShowUnsavedWarning(false)}
                onConfirm={handleConfirmClose}
                title="Dados não salvos"
                message="Você tem arquivos na lista de espera que não foram salvos. Se sair agora, eles serão descartados. Deseja sair mesmo assim?"
                confirmText="Sair sem salvar"
                cancelText="Voltar"
            />

            <ConfirmationModal
                isOpen={showStatusRevertWarning}
                onClose={() => setShowStatusRevertWarning(false)}
                onConfirm={handleConfirmStatusRevert}
                title="Alteração de Status"
                message="Esta é a última evidência desta demanda e ela está marcada como 'Testado'. Ao excluir esta evidência, o status da demanda voltará automaticamente para 'Pendente'. Deseja continuar?"
                confirmText="Sim, excluir e reverter"
                cancelText="Cancelar"
            />

            <Transition appear show={!!previewItem} as={Fragment}>
                <Dialog as="div" className="relative z-50" onClose={closePreview}>
                    <Transition.Child
                        as={Fragment}
                        enter="ease-out duration-300"
                        enterFrom="opacity-0"
                        enterTo="opacity-100"
                        leave="ease-in duration-200"
                        leaveFrom="opacity-100"
                        leaveTo="opacity-0"
                    >
                        <div className="fixed inset-0 bg-black/80" />
                    </Transition.Child>

                    <div className="fixed inset-0 overflow-y-auto">
                        <div className="flex min-h-full items-center justify-center p-4 text-center">
                            <Transition.Child
                                as={Fragment}
                                enter="ease-out duration-300"
                                enterFrom="opacity-0 scale-95"
                                enterTo="opacity-100 scale-100"
                                leave="ease-in duration-200"
                                leaveFrom="opacity-100 scale-100"
                                leaveTo="opacity-0 scale-95"
                            >
                                <Dialog.Panel className="w-full max-w-5xl transform overflow-hidden rounded-2xl bg-black p-1 shadow-2xl transition-all relative">
                                    <button onClick={closePreview} className="absolute top-4 right-4 text-white hover:text-gray-300 z-10 bg-black/50 rounded-full p-2">
                                        <span className="sr-only">Fechar prévia</span>
                                        <svg className="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                                        </svg>
                                    </button>

                                    <div className="flex items-center justify-center min-h-[50vh] max-h-[85vh]">
                                        {previewItem && previewUrl && (
                                            <>
                                                {previewItem.mimetype.startsWith('image/') && (
                                                    <img
                                                        src={previewUrl}
                                                        alt={previewItem.originalName}
                                                        className="max-w-full max-h-[85vh] object-contain"
                                                    />
                                                )}
                                                {previewItem.mimetype.startsWith('video/') && (
                                                    <video controls className="max-w-full max-h-[85vh]">
                                                        <source src={previewUrl} type={previewItem.mimetype} />
                                                        Seu navegador não suporta a visualização deste vídeo.
                                                    </video>
                                                )}
                                                {previewItem.mimetype.startsWith('audio/') && (
                                                    <audio controls className="w-full max-w-md">
                                                        <source src={previewUrl} type={previewItem.mimetype} />
                                                        Seu navegador não suporta a visualização deste áudio.
                                                    </audio>
                                                )}
                                                {previewItem.mimetype === 'application/pdf' && (
                                                    <iframe
                                                        src={previewUrl}
                                                        className="w-full h-[85vh]"
                                                        title="PDF Preview"
                                                    />
                                                )}
                                            </>
                                        )}
                                    </div>
                                    {previewItem && (
                                        <div className="text-white text-center py-2 text-sm">
                                            {previewItem.originalName}
                                        </div>
                                    )}
                                </Dialog.Panel>
                            </Transition.Child>
                        </div>
                    </div>
                </Dialog>
            </Transition>
        </>
    );
};

const EvidenceModal = ({ isOpen, onClose, demanda, onUpdate }) => {
    if (!isOpen || !demanda) return null;
    return (
        <EvidenceModalContent
            key={demanda._id}
            isOpen={isOpen}
            onClose={onClose}
            demanda={demanda}
            onUpdate={onUpdate}
        />
    );
};

export default EvidenceModal;
