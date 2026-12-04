import { useState, useEffect, Fragment } from 'react';
import { Dialog, Transition } from '@headlessui/react';
import api from '../api';
import { extractErrorMessage } from '../utils/asyncList';
import { composePlatformUrl } from '../utils/platformLinks';

function MantisModal({ isOpen, onClose, onSubmit }) {
  const [allowlist, setAllowlist] = useState({});
  const [catalogStatus, setCatalogStatus] = useState('idle');
  const [reloadCount, setReloadCount] = useState(0);
  const [platform, setPlatform] = useState('');
  const [complement, setComplement] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    if (!isOpen) return;
    let active = true;
    setCatalogStatus('loading');
    api.get('/config/allowlist')
      .then((res) => {
        if (!active) return;
        const catalog = res?.data && typeof res.data === 'object' ? res.data : {};
        setAllowlist(catalog);
        setCatalogStatus('loaded');
      })
      .catch(() => {
        if (!active) return;
        setAllowlist({});
        setCatalogStatus('error');
      });
    return () => { active = false; };
  }, [isOpen, reloadCount]);

  const platformKeys = Object.keys(allowlist);
  const preview = platform && complement.trim()
    ? composePlatformUrl(allowlist[platform], complement)
    : null;

  const resetForm = () => {
    setError(null);
    setPlatform('');
    setComplement('');
  };

  const handleClose = () => {
    if (isSubmitting) return;
    resetForm();
    onClose();
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (isSubmitting) return;
    if (catalogStatus !== 'loaded' || platformKeys.length === 0) {
      setError('Nenhuma plataforma autorizada disponível para registrar o erro.');
      return;
    }
    if (!platform) {
      setError('Selecione uma plataforma autorizada.');
      return;
    }
    const composed = composePlatformUrl(allowlist[platform], complement);
    if (!composed.ok) {
      setError(composed.message);
      return;
    }

    setIsSubmitting(true);
    setError(null);
    try {
      const result = await onSubmit(composed.url);
      if (result === false) {
        setError('Não foi possível salvar o link do erro.');
        return;
      }
      resetForm();
      onClose();
    } catch (err) {
      setError(extractErrorMessage(err, 'Não foi possível salvar o link do erro.'));
    } finally {
      setIsSubmitting(false);
    }
  };

  const submitDisabled = isSubmitting || catalogStatus !== 'loaded' || platformKeys.length === 0;

  return (
    <Transition appear show={isOpen} as={Fragment} afterLeave={() => setError(null)}>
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
              <Dialog.Panel className="w-full max-w-md transform overflow-hidden rounded-2xl bg-white dark:bg-neutral-800 p-6 text-left align-middle shadow-xl transition-all border border-gray-100 dark:border-neutral-700">
                <Dialog.Title
                  as="h3"
                  className="text-lg font-medium leading-6 text-gray-900 dark:text-white"
                >
                  Registrar Erro
                </Dialog.Title>
                <form onSubmit={handleSubmit}>
                  <div className="mt-4 space-y-4">
                    {catalogStatus === 'loading' && (
                      <p role="status" className="text-sm text-gray-500 dark:text-gray-400">
                        Carregando plataformas autorizadas...
                      </p>
                    )}

                    {catalogStatus === 'error' && (
                      <div
                        role="alert"
                        className="rounded-md border border-red-200 bg-red-50 dark:bg-red-900/20 dark:border-red-800 px-3 py-2 text-sm text-red-700 dark:text-red-300 flex items-center justify-between gap-2"
                      >
                        <span>Não foi possível carregar o catálogo de plataformas.</span>
                        <button
                          type="button"
                          onClick={() => setReloadCount((c) => c + 1)}
                          className="shrink-0 px-2 py-1 text-xs font-medium rounded bg-red-600 text-white hover:bg-red-700"
                        >
                          Tentar novamente
                        </button>
                      </div>
                    )}

                    {catalogStatus === 'loaded' && platformKeys.length === 0 && (
                      <div
                        role="alert"
                        className="rounded-md border border-amber-300 bg-amber-50 dark:bg-amber-900/20 dark:border-amber-800 px-3 py-2 text-sm text-amber-800 dark:text-amber-200"
                      >
                        Nenhuma plataforma autorizada configurada em Configurações Globais.
                      </div>
                    )}

                    <div>
                      <label htmlFor="errorPlatform" className="block text-sm font-medium text-gray-700 dark:text-gray-300">
                        Plataforma
                      </label>
                      <select
                        id="errorPlatform"
                        className="mt-1 block w-full input-style"
                        value={platform}
                        onChange={(e) => {
                          setPlatform(e.target.value);
                          setError(null);
                        }}
                        disabled={isSubmitting || catalogStatus !== 'loaded' || platformKeys.length === 0}
                        required
                      >
                        <option value="">Selecione...</option>
                        {platformKeys.map((key) => (
                          <option key={key} value={key}>{key}</option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label htmlFor="errorTicket" className="block text-sm font-medium text-gray-700 dark:text-gray-300">
                        Link do erro (identificador ou complemento)
                      </label>
                      <input
                        type="text"
                        id="errorTicket"
                        className="mt-1 block w-full input-style"
                        placeholder="Ex: 1234"
                        value={complement}
                        onChange={(e) => {
                          setComplement(e.target.value);
                          setError(null);
                        }}
                        disabled={isSubmitting || !platform}
                        required
                      />
                    </div>

                    {preview?.ok && (
                      <p className="text-xs text-gray-600 dark:text-gray-400 break-all">
                        <span className="font-medium">Link do erro:</span> {preview.url}
                      </p>
                    )}
                  </div>

                  {error && (
                    <div
                      role="alert"
                      className="mt-4 rounded-md border border-red-200 bg-red-50 dark:bg-red-900/20 dark:border-red-800 px-3 py-2 text-sm text-red-700 dark:text-red-300"
                    >
                      {error}
                    </div>
                  )}

                  <div className="mt-6 flex justify-end gap-3">
                    <button
                      type="button"
                      disabled={isSubmitting}
                      className="px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-200 bg-gray-100 dark:bg-neutral-700 rounded-md hover:bg-gray-200 dark:hover:bg-neutral-600 disabled:opacity-60 disabled:cursor-not-allowed transition-colors"
                      onClick={handleClose}
                    >
                      Cancelar
                    </button>
                    <button
                      type="submit"
                      disabled={submitDisabled}
                      className="px-4 py-2 text-sm font-medium text-white bg-red-600 rounded-md hover:bg-red-700 disabled:opacity-60 disabled:cursor-not-allowed"
                    >
                      {isSubmitting ? 'Salvando...' : 'Salvar Erro'}
                    </button>
                  </div>
                </form>
              </Dialog.Panel>
            </Transition.Child>
          </div>
        </div>
      </Dialog>
    </Transition>
  );
}

export default MantisModal;
