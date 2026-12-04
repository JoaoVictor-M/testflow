import { useState, useEffect, Fragment, useContext, useRef } from 'react';
import { AuthContext } from '../context/AuthContext';
import api from '../api';
import { Link, useParams, useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast/headless';
import { Dialog, Transition, Popover } from '@headlessui/react';
import DemandaForm from '../components/DemandaForm';
import ConfirmationModal from '../components/ConfirmationModal';
import EvidenceModal from '../components/EvidenceModal';
import { clampPage, isRequestCanceled, loadViewContext, saveViewContext } from '../utils/asyncList';

const ITEMS_PER_PAGE = 10;

// --- ÍCONES ---
const EditIcon = () => (
  <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor">
    <path d="M13.586 3.586a2 2 0 112.828 2.828l-.793.793-2.828-2.828.793-.793zM11.379 5.793L3 14.172V17h2.828l8.38-8.379-2.83-2.828z" />
  </svg>
);
const FilterIcon = () => (
  <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
    <path strokeLinecap="round" strokeLinejoin="round" d="M3 4a1 1 0 011-1h16a1 1 0 011 1v2.586a1 1 0 01-.293.707l-6.414 6.414a1 1 0 00-.293.707V17l-4 4v-6.586a1 1 0 00-.293-.707L3.293 7.293A1 1 0 013 6.586V4z" />
  </svg>
);
const LinkIcon = () => (
  <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
    <path strokeLinecap="round" strokeLinejoin="round" d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899l4-4a4 4 0 000-5.656 4 4 0 00-5.656 0l-1.102 1.101" />
  </svg>
);
const ArrowLeftIcon = () => (
  <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
    <path strokeLinecap="round" strokeLinejoin="round" d="M10 19l-7-7m0 0l7-7m-7 7h18" />
  </svg>
);
const ArrowRightIcon = () => (
  <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
    <path strokeLinecap="round" strokeLinejoin="round" d="M14 5l7 7m0 0l-7 7m7-7H3" />
  </svg>
);
const SortIcon = () => (
  <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
    <path strokeLinecap="round" strokeLinejoin="round" d="M3 4h13M3 8h9m-9 4h6m4 0l4-4m0 0l4 4m-4-4v12" />
  </svg>
);
const TrashIcon = () => (
  <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor">
    <path fillRule="evenodd" d="M9 2a1 1 0 00-.894.553L7.382 4H4a1 1 0 000 2v10a2 2 0 002 2h8a2 2 0 002-2V6a1 1 0 100-2h-3.382l-.724-1.447A1 1 0 0011 2H9zM7 8a1 1 0 012 0v6a1 1 0 11-2 0V8zm5-1a1 1 0 00-1 1v6a1 1 0 102 0V8a1 1 0 00-1-1z" clipRule="evenodd" />
  </svg>
);
const PaperClipIcon = () => (
  <svg xmlns="http://www.w3.org/2000/svg" className="h-4 w-4" viewBox="0 0 20 20" fill="currentColor">
    <path fillRule="evenodd" d="M8 4a3 3 0 00-3 3v4a5 5 0 0010 0V7a1 1 0 112 0v4a7 7 0 11-14 0V7a5 5 0 0110 0v4a3 3 0 11-6 0V7a1 1 0 012 0v4a1 1 0 102 0V7a3 3 0 00-3-3z" clipRule="evenodd" />
  </svg>
);
const DuplicateIcon = () => (
  <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor">
    <path d="M7 9a2 2 0 012-2h6a2 2 0 012 2v6a2 2 0 01-2 2H9a2 2 0 01-2-2V9z" />
    <path d="M5 3a2 2 0 00-2 2v6a2 2 0 002 2V5h8a2 2 0 00-2-2H5z" />
  </svg>
);
// --- FIM DOS ÍCONES ---

const getDemandaStatusClasses = (status) => {
  switch (status) {
    case 'Testado':
      return 'bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300';
    case 'Testando':
      return 'bg-blue-100 text-blue-800 dark:bg-blue-900/30 dark:text-blue-300';
    case 'Aguardando Correção':
      return 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900/30 dark:text-yellow-300';
    default: // Pendente
      return 'bg-gray-100 text-gray-800 dark:bg-neutral-700 dark:text-gray-300';
  }
};

function DemandasListContent({ projectId }) {
  const contextKey = `demandas:${projectId}`;
  const initialContext = loadViewContext(contextKey, {
    searchTerm: '',
    statusFilter: 'Todos',
    responsavelFilter: 'Todos',
    sortOrder: localStorage.getItem('demandasSortOrder') || 'creation',
    currentPage: 1,
  });

  const [demandas, setDemandas] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState(null);
  const [reloadCount, setReloadCount] = useState(0);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [demandaToEdit, setDemandaToEdit] = useState(null);
  const [searchTerm, setSearchTerm] = useState(initialContext.searchTerm);
  const [statusFilter, setStatusFilter] = useState(initialContext.statusFilter);
  const [responsavelFilter, setResponsavelFilter] = useState(initialContext.responsavelFilter);
  const [currentPage, setCurrentPage] = useState(initialContext.currentPage);
  const [sortOrder, setSortOrder] = useState(initialContext.sortOrder);
  const [isClone, setIsClone] = useState(false);

  const [isDeleteModalOpen, setIsDeleteModalOpen] = useState(false);
  const [demandaToDelete, setDemandaToDelete] = useState(null);

  const [isEvidenceModalOpen, setIsEvidenceModalOpen] = useState(false);
  const [demandaForEvidence, setDemandaForEvidence] = useState(null);

  const { user } = useContext(AuthContext);
  const navigate = useNavigate();
  const requestIdRef = useRef(0);

  const closeModal = () => {
    setIsModalOpen(false);
  };
  const openCreateModal = () => {
    setDemandaToEdit(null);
    setIsClone(false);
    setIsModalOpen(true);
  };
  const openEditModal = (demanda) => {
    setDemandaToEdit(demanda);
    setIsClone(false);
    setIsModalOpen(true);
  };
  const openCloneModal = (demanda) => {
    setDemandaToEdit(demanda);
    setIsClone(true);
    setIsModalOpen(true);
  };

  const openDeleteModal = (demanda) => {
    setDemandaToDelete(demanda);
    setIsDeleteModalOpen(true);
  };
  const closeDeleteModal = () => {
    setIsDeleteModalOpen(false);
  };

  const openEvidenceModal = (demanda) => {
    setDemandaForEvidence(demanda);
    setIsEvidenceModalOpen(true);
  };

  const closeEvidenceModal = () => {
    setIsEvidenceModalOpen(false);
    setDemandaForEvidence(null);
  };

  const handleEvidenceUpdate = (updatedDemanda) => {
    if (!updatedDemanda?._id) return;
    setDemandas((prev) => prev.map((d) => (d._id === updatedDemanda._id ? updatedDemanda : d)));
    setDemandaForEvidence((prev) => (prev?._id === updatedDemanda._id ? updatedDemanda : prev));
    setDemandaToEdit((prev) => (prev?._id === updatedDemanda._id ? updatedDemanda : prev));
  };

  useEffect(() => {
    const controller = new AbortController();
    const requestId = ++requestIdRef.current;

    const fetchDemandas = async () => {
      try {
        setIsLoading(true);
        setError(null);
        const response = await api.get(`/demandas?projectId=${projectId}`, { signal: controller.signal });
        if (requestId !== requestIdRef.current || controller.signal.aborted) return;
        setDemandas(Array.isArray(response.data) ? response.data : []);
      } catch (err) {
        if (requestId !== requestIdRef.current || isRequestCanceled(err, controller.signal)) return;
        setError('Não foi possível carregar as demandas.');
        console.error(err);
      } finally {
        if (requestId === requestIdRef.current) {
          setIsLoading(false);
        }
      }
    };

    fetchDemandas();
    return () => controller.abort();
  }, [projectId, reloadCount]);

  useEffect(() => {
    localStorage.setItem('demandasSortOrder', sortOrder);
  }, [sortOrder]);

  const allResponsaveis = [...new Set(demandas.flatMap(d => (Array.isArray(d.responsaveis) ? d.responsaveis.map(r => r.name) : [])))].sort();
  const allStatus = ['Pendente', 'Testando', 'Aguardando Correção', 'Testado'];

  const filteredDemandas = demandas.filter(demanda => {
    const term = searchTerm.toLowerCase();
    const idMatch = demanda.demandaId && demanda.demandaId.toLowerCase().includes(term);
    const nomeMatch = demanda.nome && demanda.nome.toLowerCase().includes(term);
    const statusMatch = statusFilter === 'Todos' || demanda.status === statusFilter;
    const responsavelMatch = responsavelFilter === 'Todos' || (Array.isArray(demanda.responsaveis) && demanda.responsaveis.some(r => r.name === responsavelFilter));
    return (idMatch || nomeMatch) && statusMatch && responsavelMatch;
  });

  const sortedDemandas = [...filteredDemandas].sort((a, b) => {
    if (sortOrder === 'alpha') {
      return (a.nome || '').localeCompare(b.nome || '');
    }
    return (b._id || '').localeCompare(a._id || '');
  });

  const pageCount = Math.ceil(sortedDemandas.length / ITEMS_PER_PAGE);
  const effectivePage = (isLoading || (error && demandas.length === 0))
    ? currentPage
    : clampPage(currentPage, sortedDemandas.length, ITEMS_PER_PAGE);
  const startIndex = (effectivePage - 1) * ITEMS_PER_PAGE;
  const endIndex = startIndex + ITEMS_PER_PAGE;
  const paginatedDemandas = sortedDemandas.slice(startIndex, endIndex);

  useEffect(() => {
    saveViewContext(contextKey, {
      searchTerm,
      statusFilter,
      responsavelFilter,
      sortOrder,
      currentPage: effectivePage,
    });
  }, [contextKey, searchTerm, statusFilter, responsavelFilter, sortOrder, effectivePage]);

  const handleSearchChange = (value) => {
    setSearchTerm(value);
    setCurrentPage(1);
  };
  const handleStatusFilterChange = (value) => {
    setStatusFilter(value);
    setCurrentPage(1);
  };
  const handleResponsavelFilterChange = (value) => {
    setResponsavelFilter(value);
    setCurrentPage(1);
  };
  const toggleSortOrder = () => {
    setSortOrder(current => (current === 'alpha' ? 'creation' : 'alpha'));
    setCurrentPage(1);
  };
  const clearFilters = () => {
    setSearchTerm('');
    setStatusFilter('Todos');
    setResponsavelFilter('Todos');
    setCurrentPage(1);
  };

  const handleConfirmDelete = async () => {
    if (!demandaToDelete) return;
    try {
      await api.delete(`/demandas/${demandaToDelete._id}`);
      const nextFilteredCount = Math.max(0, filteredDemandas.length - 1);
      setDemandas(prev => prev.filter(d => d._id !== demandaToDelete._id));
      setCurrentPage(prev => clampPage(prev, nextFilteredCount, ITEMS_PER_PAGE));
      toast.success('Demanda deletada com sucesso!');
    } catch (err) {
      toast.error('Erro ao deletar a demanda.');
      console.error(err);
      throw err;
    }
  };

  const handleSaveSuccess = (savedDemanda, mode) => {
    if (mode === 'create') {
      setDemandas(prev => [savedDemanda, ...prev]);
    } else if (mode === 'update') {
      setDemandas(prev =>
        prev.map(d => (d._id === savedDemanda._id ? savedDemanda : d))
      );
    }
  };

  const handleNextPage = () => {
    setCurrentPage(Math.min(effectivePage + 1, Math.max(1, pageCount)));
  };
  const handlePrevPage = () => {
    setCurrentPage(Math.max(effectivePage - 1, 1));
  };

  const activePopoverFilters = [
    statusFilter !== 'Todos' && `Status: ${statusFilter}`,
    responsavelFilter !== 'Todos' && `Analista: ${responsavelFilter}`,
  ].filter(Boolean);
  const hasAnyFilter = Boolean(searchTerm.trim()) || activePopoverFilters.length > 0;

  if (isLoading && demandas.length === 0) {
    return (
      <div>
        <nav className="mb-6 flex items-center justify-between">
          <div className="text-sm font-medium text-gray-600 dark:text-gray-400">
            <Link to="/projects" className="hover:text-blue-600 dark:hover:text-blue-400">Projetos</Link>
            <span className="mx-2">/</span>
            <span className="text-gray-800 dark:text-gray-200">Demandas</span>
          </div>
        </nav>
        <div role="status" className="flex justify-center items-center h-64">
          <div className="animate-spin rounded-full h-16 w-16 border-t-2 border-b-2 border-blue-500"></div>
        </div>
      </div>
    );
  }

  if (error && demandas.length === 0) {
    return (
      <div>
        <nav className="mb-6 flex items-center justify-between">
          <div className="text-sm font-medium text-gray-600 dark:text-gray-400">
            <Link to="/projects" className="hover:text-blue-600 dark:hover:text-blue-400">Projetos</Link>
            <span className="mx-2">/</span>
            <span className="text-gray-800 dark:text-gray-200">Demandas</span>
          </div>
        </nav>
        <div
          className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 bg-red-100 dark:bg-red-900/20 border border-red-400 dark:border-red-800 text-red-700 dark:text-red-300 px-4 py-3 rounded"
          role="alert"
        >
          <span>{error}</span>
          <button
            type="button"
            onClick={() => setReloadCount(c => c + 1)}
            className="px-3 py-1.5 text-sm font-medium bg-red-600 text-white rounded-md hover:bg-red-700 transition-colors self-start sm:self-auto"
          >
            Tentar novamente
          </button>
        </div>
        <div className="mt-6">
          <button
            onClick={() => navigate('/projects')}
            className="flex items-center gap-1.5 px-3 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 bg-white dark:bg-neutral-800 rounded-md border border-gray-300 dark:border-neutral-600 hover:bg-gray-50 dark:hover:bg-neutral-700 transition-colors"
          >
            <ArrowLeftIcon />
            Voltar
          </button>
        </div>
      </div>
    );
  }

  return (
    <div>
      {/* --- Navegação "Migalha de Pão" --- */}
      <nav className="mb-6 flex items-center justify-between">
        <div className="text-sm font-medium text-gray-600 dark:text-gray-400">
          <Link to="/projects" className="hover:text-blue-600 dark:hover:text-blue-400">Projetos</Link>
          <span className="mx-2">/</span>
          <span className="text-gray-800 dark:text-gray-200">Demandas</span>
        </div>
      </nav>

      {/* --- CABEÇALHO --- */}
      <h1 className="text-3xl font-bold text-gray-800 dark:text-gray-100 mb-6">Demandas</h1>

      {/* --- BARRA DE AÇÕES --- */}
      <div className="flex flex-col md:flex-row gap-4 mb-6 items-center">
        <div className="w-full md:w-1/2">
          <input
            type="text"
            placeholder="Pesquisar por ID ou nome..."
            className="w-full input-style"
            value={searchTerm}
            onChange={(e) => handleSearchChange(e.target.value)}
          />
        </div>

        <button
          onClick={toggleSortOrder}
          title={sortOrder === 'alpha' ? 'Ordenado por A-Z (clique para ordenar por criação)' : 'Ordenado por Criação (clique para ordenar por A-Z)'}
          className="flex w-full md:w-auto items-center justify-center gap-2 px-4 py-2 border rounded-lg shadow-sm text-sm font-medium bg-white text-gray-700 border-gray-300 hover:bg-gray-50 dark:bg-neutral-800 dark:text-gray-200 dark:border-neutral-600 dark:hover:bg-neutral-700 transition-colors"
        >
          <SortIcon />
        </button>

        <Popover className="relative w-full md:w-auto">
          {({ open }) => (
            <>
              <Popover.Button className={`flex w-full md:w-auto items-center justify-center gap-2 px-4 py-2 border rounded-lg shadow-sm text-sm font-medium transition-colors ${open || activePopoverFilters.length > 0 ? 'bg-blue-50 text-blue-700 border-blue-300 dark:bg-blue-900/30 dark:text-blue-300 dark:border-blue-700' : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50 dark:bg-neutral-800 dark:text-gray-200 dark:border-neutral-600 dark:hover:bg-neutral-700'}`}>
                <FilterIcon /> Filtros
                {activePopoverFilters.length > 0 && (
                  <span className="ml-1 inline-flex items-center justify-center rounded-full bg-blue-600 px-2 py-0.5 text-xs font-semibold text-white">
                    {activePopoverFilters.length}
                  </span>
                )}
              </Popover.Button>
              <Transition as={Fragment} enter="transition ease-out duration-200" enterFrom="opacity-0 translate-y-1" enterTo="opacity-100 translate-y-0" leave="transition ease-in duration-150" leaveFrom="opacity-100 translate-y-0" leaveTo="opacity-0 translate-y-1">
                <Popover.Panel className="absolute z-10 right-0 mt-2 w-72 p-4 bg-white dark:bg-neutral-800 shadow-lg rounded-lg border border-gray-200 dark:border-neutral-700">
                  <div className="grid grid-cols-1 gap-4">
                    <div>
                      <label htmlFor="filter-status" className="block text-sm font-medium text-gray-700 dark:text-gray-300">Status</label>
                      <select id="filter-status" className="w-full input-style" value={statusFilter} onChange={(e) => handleStatusFilterChange(e.target.value)}>
                        <option>Todos</option>
                        {allStatus.map(status => (<option key={status} value={status}>{status}</option>))}
                      </select>
                    </div>
                    <div>
                      <label htmlFor="filter-responsavel" className="block text-sm font-medium text-gray-700 dark:text-gray-300">Analista</label>
                      <select id="filter-responsavel" className="w-full input-style" value={responsavelFilter} onChange={(e) => handleResponsavelFilterChange(e.target.value)}>
                        <option>Todos</option>
                        {allResponsaveis.map(resp => (<option key={resp} value={resp}>{resp}</option>))}
                      </select>
                    </div>
                  </div>
                </Popover.Panel>
              </Transition>
            </>
          )}
        </Popover>

        {(user?.role === 'admin' || user?.role === 'analyst') && (
          <button
            onClick={openCreateModal}
            className="w-full md:w-auto md:ml-auto px-3 py-2 bg-blue-600 text-white font-semibold rounded-lg shadow-md hover:bg-blue-700"
          >
            + Nova Demanda
          </button>
        )}
      </div>

      {hasAnyFilter && (
        <div className="mb-4 flex flex-wrap items-center gap-2 text-sm">
          {searchTerm.trim() && (
            <span className="inline-flex items-center rounded-full bg-blue-50 dark:bg-blue-900/30 px-3 py-1 text-blue-700 dark:text-blue-300">
              Busca: {searchTerm.trim()}
            </span>
          )}
          {activePopoverFilters.map(label => (
            <span key={label} className="inline-flex items-center rounded-full bg-blue-50 dark:bg-blue-900/30 px-3 py-1 text-blue-700 dark:text-blue-300">
              {label}
            </span>
          ))}
          <button
            type="button"
            onClick={clearFilters}
            className="text-blue-600 dark:text-blue-400 font-medium hover:underline"
          >
            Limpar filtros
          </button>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="mb-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4 rounded-lg border border-red-300 bg-red-50 dark:bg-red-900/20 dark:border-red-800 px-4 py-3 text-red-700 dark:text-red-300"
        >
          <span>{error} Exibindo dados anteriores.</span>
          <button
            type="button"
            onClick={() => setReloadCount(c => c + 1)}
            className="px-3 py-1.5 text-sm font-medium bg-red-600 text-white rounded-md hover:bg-red-700 transition-colors self-start sm:self-auto"
          >
            Tentar novamente
          </button>
        </div>
      )}

      {!isLoading && !error && demandas.length === 0 && (
        <p className="text-gray-600 dark:text-gray-400 col-span-3">
          {(user?.role === 'admin' || user?.role === 'analyst')
            ? 'Nenhuma demanda encontrada. Clique em "Nova Demanda" para começar.'
            : 'Nenhuma Demanda Encontrada.'}
        </p>
      )}
      {!isLoading && !error && demandas.length > 0 && filteredDemandas.length === 0 && (
        <p className="text-gray-600 dark:text-gray-400 col-span-3">Nenhuma demanda encontrada para os filtros aplicados.</p>
      )}

      {filteredDemandas.length > 0 && (
        <div className="bg-white dark:bg-neutral-900 shadow border border-gray-200 dark:border-neutral-800 rounded-lg overflow-hidden transition-colors">
          <div className="overflow-x-auto">
            <table className="w-full text-left">
              <thead className="bg-gray-50 dark:bg-neutral-950/50 text-gray-700 dark:text-gray-300 border-b border-gray-200 dark:border-neutral-700">
                <tr>
                  <th scope="col" className="px-6 py-3 font-semibold text-sm w-48 text-center">Status</th>
                  <th scope="col" className="px-6 py-3 font-semibold text-sm w-24 text-center">ID</th>
                  <th scope="col" className="px-6 py-3 font-semibold text-sm">Demanda</th>
                  <th scope="col" className="px-6 py-3 font-semibold text-sm text-center">Analista(s)</th>
                  <th scope="col" className="px-6 py-3 font-semibold text-sm text-right">Ações</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-neutral-700">
                {paginatedDemandas.map((demanda) => (
                  <tr
                    key={demanda._id}
                    onClick={() => navigate(`/demanda/${demanda._id}/scenarios`)}
                    className="hover:bg-gray-50 dark:hover:bg-neutral-800/50 transition-colors group cursor-pointer"
                  >
                    <td className="px-6 py-4 text-center">
                      <span className={`inline-block px-3 py-1 text-xs font-semibold rounded-full whitespace-nowrap ${getDemandaStatusClasses(demanda.status)}`}>
                        {demanda.status}
                      </span>
                    </td>
                    <td className="px-6 py-4 font-semibold text-blue-600 dark:text-blue-400 text-center">
                      [{demanda.demandaId}]
                    </td>
                    <td className="px-6 py-4">
                      <button
                        type="button"
                        aria-label={`Abrir demanda ${demanda.nome}`}
                        onClick={(event) => { event.stopPropagation(); navigate(`/demanda/${demanda._id}/scenarios`); }}
                        className="text-left font-medium text-gray-900 dark:text-gray-100 hover:text-blue-600 dark:hover:text-blue-400 rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
                      >
                        {demanda.nome}
                      </button>
                    </td>
                    <td className="px-6 py-4 text-center">
                      {Array.isArray(demanda.responsaveis) && demanda.responsaveis.length > 0 ? (
                        <div className="flex flex-wrap gap-1 justify-center">
                          {demanda.responsaveis.map((resp) => (
                            <span key={resp._id} className="px-2 py-1 bg-indigo-100 dark:bg-indigo-900/30 text-indigo-800 dark:text-indigo-300 text-xs font-medium rounded-full capitalize">
                              {resp.name}
                            </span>
                          ))}
                        </div>
                      ) : (
                        <span className="text-sm text-gray-400">N/D</span>
                      )}
                    </td>
                    <td className="px-6 py-4 text-right">
                      <div className="flex justify-end gap-2">
                        {demanda.linkDemanda && (
                          <a href={demanda.linkDemanda} target="_blank" rel="noopener noreferrer" title="Abrir link da demanda"
                            className="p-1.5 rounded-full text-gray-400 hover:text-blue-600 hover:bg-blue-100 dark:hover:bg-blue-900/30 transition-colors"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <LinkIcon />
                          </a>
                        )}
                        <button onClick={(e) => { e.stopPropagation(); openEvidenceModal(demanda); }} title="Evidências"
                          className="p-1.5 rounded-full text-gray-400 hover:text-green-600 hover:bg-green-100 dark:text-gray-500 dark:hover:bg-green-900/30 dark:hover:text-green-400 transition-colors">
                          <PaperClipIcon />
                        </button>
                        {(user?.role === 'admin' || user?.role === 'analyst') && (
                          <>
                            <button onClick={(e) => { e.stopPropagation(); openEditModal(demanda); }} title="Editar Demanda"
                              className="p-1.5 rounded-full text-gray-400 hover:text-blue-600 hover:bg-blue-100 dark:hover:bg-blue-900/30 transition-colors">
                              <EditIcon />
                            </button>
                            <button onClick={(e) => { e.stopPropagation(); openCloneModal(demanda); }} title="Duplicar Demanda"
                              className="p-1.5 rounded-full text-gray-400 hover:text-purple-600 hover:bg-purple-100 dark:hover:bg-purple-900/30 transition-colors">
                              <DuplicateIcon />
                            </button>
                            <button onClick={(e) => { e.stopPropagation(); openDeleteModal(demanda); }} title="Deletar Demanda"
                              className="p-1.5 rounded-full text-gray-400 hover:text-red-600 hover:bg-red-100 dark:hover:bg-red-900/30 transition-colors">
                              <TrashIcon />
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* --- CONTROLES DE PAGINAÇÃO (COM BOTÃO VOLTAR) --- */}
      <div className="flex items-center justify-between mt-8">
        <div className="flex gap-2">
          <button
            onClick={() => navigate('/projects')}
            className="flex items-center gap-1.5 px-3 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 bg-white dark:bg-neutral-800 rounded-md border border-gray-300 dark:border-neutral-600 hover:bg-gray-50 dark:hover:bg-neutral-700 transition-colors"
          >
            <ArrowLeftIcon />
            Voltar
          </button>
          {pageCount > 1 && (
            <button
              onClick={handlePrevPage}
              disabled={effectivePage === 1}
              className="flex items-center gap-2 px-4 py-2 bg-white dark:bg-neutral-800 text-sm font-medium text-gray-700 dark:text-gray-300 rounded-lg border border-gray-300 dark:border-neutral-600 hover:bg-gray-50 dark:hover:bg-neutral-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              Anterior
            </button>
          )}
        </div>

        {pageCount > 1 && (
          <span className="text-sm text-gray-700 dark:text-gray-400">
            Página <span className="font-semibold">{effectivePage}</span> de <span className="font-semibold">{pageCount}</span>
          </span>
        )}

        {pageCount > 1 && (
          <button
            onClick={handleNextPage}
            disabled={effectivePage === pageCount}
            className="flex items-center gap-2 px-4 py-2 bg-white dark:bg-neutral-800 text-sm font-medium text-gray-700 dark:text-gray-300 rounded-lg border border-gray-300 dark:border-neutral-600 hover:bg-gray-50 dark:hover:bg-neutral-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            Próxima <ArrowRightIcon />
          </button>
        )}
      </div>

      {/* --- MODAL DA DEMANDA --- */}
      <Transition appear show={isModalOpen} as={Fragment} afterLeave={() => setDemandaToEdit(null)}>
        <Dialog as="div" className="relative z-10" onClose={() => { }}>
          <Transition.Child as={Fragment} enter="ease-out duration-300" enterFrom="opacity-0" enterTo="opacity-100" leave="ease-in duration-200" leaveFrom="opacity-100" leaveTo="opacity-0">
            <div className="fixed inset-0 bg-black/30" />
          </Transition.Child>
          <div className="fixed inset-0 overflow-y-auto">
            <div className="flex min-h-full items-center justify-center p-4 text-center">
              <Transition.Child as={Fragment} enter="ease-out duration-300" enterFrom="opacity-0 scale-95" enterTo="opacity-100 scale-100" leave="ease-in duration-200" leaveFrom="opacity-100 scale-100" leaveTo="opacity-0 scale-95">
                <Dialog.Panel className="w-full max-w-lg transform overflow-hidden rounded-2xl bg-white dark:bg-neutral-800 p-6 text-left align-middle shadow-xl transition-all border border-gray-100 dark:border-neutral-700">
                  <Dialog.Title as="h3" className="text-lg font-medium leading-6 text-gray-900 dark:text-white mb-4">
                    {demandaToEdit ? (isClone ? 'Duplicar Demanda' : 'Editar Demanda') : 'Adicionar Nova Demanda'}
                  </Dialog.Title>
                  <DemandaForm
                    projectId={projectId}
                    demandaToEdit={demandaToEdit}
                    onSaveSuccess={handleSaveSuccess}
                    onClose={closeModal}
                    isModalOpen={isModalOpen}
                    onOpenEvidence={() => openEvidenceModal(demandaToEdit)}
                    isClone={isClone}
                  />
                </Dialog.Panel>
              </Transition.Child>
            </div>
          </div>
        </Dialog>
      </Transition>

      {/* --- MODAL DE DELEÇÃO --- */}
      <ConfirmationModal
        isOpen={isDeleteModalOpen}
        onClose={closeDeleteModal}
        onConfirm={handleConfirmDelete}
        title="Deletar Demanda"
        message={`Tem certeza que deseja deletar a demanda "${demandaToDelete?.nome}"? TODOS os seus cenários serão apagados permanentemente.`}
        afterLeave={() => setDemandaToDelete(null)}
      />

      {/* --- EVIDENCE MODAL --- */}
      <EvidenceModal
        isOpen={isEvidenceModalOpen}
        onClose={closeEvidenceModal}
        demanda={demandaForEvidence}
        onUpdate={handleEvidenceUpdate}
      />
    </div>
  );
}

function DemandasListPage() {
  const { projectId } = useParams();
  return <DemandasListContent key={projectId} projectId={projectId} />;
}

export default DemandasListPage;
