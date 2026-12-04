import { useState, useEffect, useRef } from 'react';
import api from '../api';
import toast from 'react-hot-toast/headless';
import Select from 'react-select';
import { composePlatformUrl, matchPlatformUrl } from '../utils/platformLinks';

// --- ESTILOS ---
const customSelectStyles = {
  valueContainer: (provided) => ({
    ...provided,
    maxHeight: '100px',
    overflowY: 'auto',
    padding: '6px'
  }),
  menuPortal: (base) => ({
    ...base,
    zIndex: 9999
  }),
  menu: (provided) => ({
    ...provided,
    zIndex: 9999
  }),
  menuList: (provided) => ({
    ...provided,
    maxHeight: '160px',
    overflowY: 'auto',
  }),
};

// --- SELETOR DE RESPONSÁVEIS ---
const ResponsavelSelector = ({ value, onChange, isModalOpen }) => {
  const [options, setOptions] = useState([]);
  const [isLoading, setIsLoading] = useState(false);

  useEffect(() => {
    const fetchResponsaveis = async () => {
      try {
        setIsLoading(true);
        const response = await api.get('/users/all');
        const validUsers = response.data.filter(u => (u.role === 'admin' || u.role === 'analyst') && u.username !== 'admin');
        const fetchedOptions = validUsers.map(u => ({
          value: u.name || u.username,
          label: u.name || u.username
        }));
        setOptions(fetchedOptions);
      } catch (err) {
        console.error("Erro ao buscar responsáveis", err);
      } finally {
        setIsLoading(false);
      }
    };
    if (isModalOpen) {
      fetchResponsaveis();
    }
  }, [isModalOpen]);

  // Merge currently selected values that might not be in the filtered list (e.g. viewers)
  const combinedOptions = [...options];
  if (value && Array.isArray(value)) {
    value.forEach(selectedOption => {
      if (!combinedOptions.some(opt => opt.value === selectedOption.value)) {
        combinedOptions.push(selectedOption);
      }
    });
  }

  return (
    <Select
      isMulti
      isLoading={isLoading}
      options={combinedOptions}
      value={value}
      onChange={onChange}
      placeholder="Selecione analistas ou administradores..."
      noOptionsMessage={() => "Nenhum usuário encontrado"}
      classNamePrefix="react-select"
      styles={customSelectStyles}
      menuPortalTarget={document.body}
    />
  );
};


function DemandaForm({ projectId, demandaToEdit, onSaveSuccess, onClose, isModalOpen, onOpenEvidence }) {

  const [demandaId, setDemandaId] = useState('');
  const [nome, setNome] = useState('');
  // --- MUDANÇA: 'tempoEstimado' agora é um número ---
  const [tempoEstimado, setTempoEstimado] = useState(0);
  const [status, setStatus] = useState('Pendente');
  const [responsaveis, setResponsaveis] = useState([]);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const [allowlist, setAllowlist] = useState({});
  const [allowlistStatus, setAllowlistStatus] = useState('idle');
  const [linkPlataforma, setLinkPlataforma] = useState('');
  const [ticketId, setTicketId] = useState('');
  const [preservedLink, setPreservedLink] = useState('');
  const [linkTouched, setLinkTouched] = useState(false);
  const [linkError, setLinkError] = useState(null);

  const isEditing = Boolean(demandaToEdit);
  const editRecordId = demandaToEdit?._id ?? null;
  const sessionKey = isModalOpen ? (editRecordId ?? 'new') : 'closed';
  const demandaRef = useRef(demandaToEdit);
  demandaRef.current = demandaToEdit;

  useEffect(() => {
    if (!isModalOpen) return;
    let active = true;
    setAllowlistStatus('loading');
    api.get('/config/allowlist')
      .then((res) => {
        if (!active) return;
        const catalog = res?.data && typeof res.data === 'object' ? res.data : {};
        setAllowlist(catalog);
        setAllowlistStatus('loaded');
      })
      .catch(() => {
        if (!active) return;
        setAllowlist({});
        setAllowlistStatus('error');
      });
    return () => { active = false; };
  }, [isModalOpen]);

  // Reinicializa o rascunho apenas quando o modal abre/fecha ou troca o registro em edição.
  useEffect(() => {
    const current = demandaRef.current;
    setLinkTouched(false);
    setLinkError(null);
    if (isModalOpen && current) {
      setDemandaId(current.demandaId || '');
      setNome(current.nome || '');
      setTempoEstimado(current.tempoEstimado || 0);
      setStatus(current.status || 'Pendente');

      const safeResponsaveis = Array.isArray(current.responsaveis) ? current.responsaveis : [];
      setResponsaveis(safeResponsaveis.map(r => ({
        value: r.name,
        label: r.name
      })));

      const initialLink = current.linkDemanda || '';
      setLinkPlataforma('');
      setTicketId('');
      setPreservedLink(initialLink);
    } else {
      setDemandaId('');
      setNome('');
      setTempoEstimado(0);
      setLinkPlataforma('');
      setTicketId('');
      setPreservedLink('');
      setStatus('Pendente');
      setResponsaveis([]);
    }
  }, [sessionKey, isModalOpen]);

  // Reconcilia o link existente quando o catálogo chega, sem sobrescrever rascunho nem apagar link legado.
  useEffect(() => {
    if (!isModalOpen || allowlistStatus !== 'loaded' || linkTouched || !preservedLink) return;
    const match = matchPlatformUrl(preservedLink, allowlist);
    if (match) {
      setLinkPlataforma(match.platform);
      setTicketId(match.complement);
      setPreservedLink('');
    }
  }, [isModalOpen, allowlistStatus, allowlist, linkTouched, preservedLink]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setLinkError(null);
    setIsSubmitting(true);

    const responsavelNames = responsaveis.map(r => r.value);

    // Validação de Evidência para Conclusão
    if (status === 'Testado') {
      if (!isEditing) {
        toast.error("Para marcar como Testado, crie a demanda primeiro, anexe evidências e depois atualize o status.");
        setIsSubmitting(false);
        return;
      }

      const hasEvidence = demandaToEdit.evidences && demandaToEdit.evidences.length > 0;
      if (!hasEvidence) {
        toast.error("É necessário anexar evidências antes de marcar como Testado.");
        if (onOpenEvidence) onOpenEvidence(); // Abre o modal de evidências
        setIsSubmitting(false);
        return;
      }
    }

    let finalLinkDemanda = '';
    if (linkPlataforma) {
      const composed = composePlatformUrl(allowlist[linkPlataforma], ticketId);
      if (!composed.ok) {
        setLinkError(composed.message);
        toast.error(composed.message);
        setIsSubmitting(false);
        return;
      }
      finalLinkDemanda = composed.url;
    } else if (preservedLink) {
      finalLinkDemanda = preservedLink;
    }

    const demandaData = {
      demandaId,
      nome,
      tempoEstimado: Number(tempoEstimado),
      linkDemanda: finalLinkDemanda,
      status,
      responsaveis: responsavelNames,
      project: projectId
    };

    try {
      let response;
      if (isEditing) {
        response = await api.put(`/demandas/${demandaToEdit._id}`, demandaData);
        toast.success('Demanda atualizada com sucesso!');
        onSaveSuccess(response.data, 'update');
      } else {
        response = await api.post('/demandas', demandaData);
        toast.success('Demanda criada com sucesso!');
        onSaveSuccess(response.data, 'create');
      }
      onClose();
    } catch (error) {
      toast.error(error.response?.data?.message || 'Erro ao salvar demanda.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <form onSubmit={handleSubmit}>
      <div className="space-y-4">

        {/* Número da Demanda (NOVO) */}
        <div>
          <label htmlFor="dem-id" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">Número da Demanda (ID)</label>
          <input
            type="text"
            id="dem-id"
            className="mt-1 block w-full input-style"
            placeholder="Ex: PROJ-123"
            value={demandaId}
            onChange={(e) => setDemandaId(e.target.value)}
            required
          />
        </div>

        {/* Nome (Obrigatório) */}
        <div>
          <label htmlFor="dem-nome" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">Nome da Demanda</label>
          <input
            type="text"
            id="dem-nome"
            className="mt-1 block w-full input-style"
            placeholder="Ex: Implementar novo checkout"
            value={nome}
            onChange={(e) => setNome(e.target.value)}
            required
          />
        </div>

        {/* Status (Obrigatório) */}
        <div>
          <label htmlFor="dem-status" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">Status</label>
          <select
            id="dem-status"
            className="mt-1 block w-full input-style"
            value={status}
            onChange={(e) => setStatus(e.target.value)}
          >
            <option>Pendente</option>
            <option>Testando</option>
            <option>Aguardando Correção</option>
            <option>Testado</option>
          </select>
        </div>

        {/* Responsáveis */}
        <div>
          <label htmlFor="dem-responsaveis" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">Analista(s)</label>
          <ResponsavelSelector
            value={responsaveis}
            onChange={(selectedOptions) => setResponsaveis(selectedOptions)}
            isModalOpen={isModalOpen}
          />
        </div>

        {/* --- TEMPO ESTIMADO (ATUALIZADO) --- */}
        <div>
          <label htmlFor="dem-tempo" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">Tempo Estimado (em horas)</label>
          <input
            type="number" // Garante que só números sejam digitados
            id="dem-tempo"
            className="mt-1 block w-full input-style"
            placeholder="Ex: 8"
            value={tempoEstimado}
            // Garante que o estado seja atualizado como número
            onChange={(e) => setTempoEstimado(e.target.value === '' ? 0 : parseInt(e.target.value, 10))}
            min="0"
          />
        </div>

        {/* Link da Demanda (Opcional) */}
        <div>
          <label htmlFor="dem-link-plataforma" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">Plataforma e Ticket (Opcional)</label>
          {preservedLink && !linkPlataforma && (
            <div className="mb-2 rounded-md border border-amber-300 bg-amber-50 dark:bg-amber-900/20 dark:border-amber-800 px-3 py-2 text-xs text-amber-800 dark:text-amber-200 flex items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="font-medium">
                  {allowlistStatus === 'loaded'
                    ? 'Link legado preservado (plataforma fora do catálogo atual):'
                    : 'Link atual preservado:'}
                </p>
                <p className="truncate" title={preservedLink}>{preservedLink}</p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setLinkTouched(true);
                  setPreservedLink('');
                  setLinkPlataforma('');
                  setTicketId('');
                  setLinkError(null);
                }}
                className="shrink-0 px-2 py-1 rounded bg-amber-200/80 dark:bg-amber-800/60 hover:bg-amber-300 dark:hover:bg-amber-700 text-amber-900 dark:text-amber-100 font-medium"
              >
                Remover link
              </button>
            </div>
          )}
          <div className="flex gap-2">
            <select
              id="dem-link-plataforma"
              aria-label="Plataforma do link"
              className="mt-1 block w-1/3 input-style"
              value={linkPlataforma}
              onChange={(e) => {
                const nextPlatform = e.target.value;
                setLinkTouched(true);
                setLinkError(null);
                setLinkPlataforma(nextPlatform);
                if (!nextPlatform) {
                  setTicketId('');
                }
              }}
            >
              <option value="">Selecione...</option>
              {Object.keys(allowlist).map((key) => (
                <option key={key} value={key}>{key}</option>
              ))}
            </select>
            <input
              id="dem-link-ticket"
              type="text"
              aria-label="ID ou complemento do ticket"
              className="mt-1 block w-2/3 input-style"
              placeholder="ID do Ticket"
              value={ticketId}
              onChange={(e) => {
                setLinkTouched(true);
                setLinkError(null);
                setTicketId(e.target.value);
              }}
              disabled={!linkPlataforma}
            />
          </div>
          {allowlistStatus === 'error' && (
            <p role="alert" className="mt-1 text-xs text-red-600 dark:text-red-400">
              Catálogo de plataformas indisponível no momento.
            </p>
          )}
          {linkError && (
            <p role="alert" className="mt-1 text-xs text-red-600 dark:text-red-400">
              {linkError}
            </p>
          )}
        </div>

        {/* Botões */}
        <div className="mt-6 flex justify-end gap-3">
          <button
            type="button"
            className="px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-200 bg-gray-100 dark:bg-neutral-700 rounded-md hover:bg-gray-200 dark:hover:bg-neutral-600 transition-colors"
            onClick={onClose}
          >
            Cancelar
          </button>
          <button
            type="submit"
            disabled={isSubmitting}
            className="px-4 py-2 text-sm font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-50"
          >
            {isSubmitting ? 'Salvando...' : (isEditing ? 'Atualizar Demanda' : 'Salvar Demanda')}
          </button>
        </div>
      </div>
    </form>
  );
}

export default DemandaForm;