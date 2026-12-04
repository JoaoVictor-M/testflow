import { useState, useEffect, useContext, useId, useRef } from 'react';
import { AuthContext } from '../context/AuthContext';
import api from '../api';
import toast from 'react-hot-toast/headless';

const UserForm = ({ userToEdit, onSaveSuccess, onClose, isModalOpen }) => {
    const { user } = useContext(AuthContext);

    const [formData, setFormData] = useState({
        name: '',
        email: '',
        role: 'viewer'
    });
    const [suggestion, setSuggestion] = useState({ name: '', username: '' });
    const [isSubmitting, setIsSubmitting] = useState(false);
    const nameRef = useRef(null);
    const nameId = useId();
    const usernameId = useId();
    const loginChangeId = useId();
    const emailId = useId();
    const roleId = useId();
    const helpId = useId();
    const [helpOpen, setHelpOpen] = useState(false);

    useEffect(() => {
        if (isModalOpen) {
            if (userToEdit) {
                setFormData({
                    name: userToEdit.name || '',
                    email: userToEdit.email || '',
                    role: userToEdit.role || 'viewer'
                });
            } else {
                setFormData({
                    name: '',
                    email: '',
                    role: 'viewer'
                });
            }
        }
    }, [userToEdit, isModalOpen]);

    // O servidor deriva o usuário do nome; aqui só se antecipa o resultado.
    const name = formData.name.trim();
    const userId = userToEdit?._id;
    const keepsUsername = Boolean(userToEdit) && name === (userToEdit.name || '').trim();

    useEffect(() => {
        if (!isModalOpen || !name || keepsUsername) return undefined;
        let outdated = false; // resposta atrasada não substitui a do nome atual
        const timeoutId = setTimeout(async () => {
            try {
                const { data } = await api.post('/users/generate-username', { name, userId });
                if (!outdated) setSuggestion({ name, username: data.username });
            } catch (error) {
                console.error('Erro ao sugerir usuário:', error);
            }
        }, 600);
        return () => {
            outdated = true;
            clearTimeout(timeoutId);
        };
    }, [isModalOpen, name, userId, keepsUsername]);

    // A sugestão só vale para o nome que a pediu.
    const suggested = suggestion.name === name ? suggestion.username : '';
    const username = keepsUsername ? userToEdit.username : suggested;
    const loginChange = userToEdit && username && username !== userToEdit.username
        ? `O login passará de "${userToEdit.username}" para "${username}". Avise a pessoa.`
        : '';

    const handleSubmit = async (e) => {
        e.preventDefault();
        setIsSubmitting(true);

        try {
            const token = localStorage.getItem('token');
            const config = { headers: { Authorization: `Bearer ${token}` } };

            let response;
            if (userToEdit) {
                response = await api.put(`/users/${userToEdit._id}`, formData, config);
                const saved = response.data.user.username;
                toast.success(saved === userToEdit.username
                    ? 'Usuário atualizado com sucesso!'
                    : `Usuário atualizado. O login agora é "${saved}".`);
                onSaveSuccess(response.data.user, 'update');
            } else {
                response = await api.post('/auth/register', formData, config);
                const { invite, message } = response.data;
                (invite === 'accepted' ? toast.success : toast.error)(message);
                onSaveSuccess(response.data.user, 'create');
            }
            onClose();
        } catch (error) {
            console.error(error);
            const msg = error.response?.data?.message || 'Erro ao salvar usuário';
            toast.error(msg);
            nameRef.current?.focus();
        } finally {
            setIsSubmitting(false);
        }
    };

    return (
        <form onSubmit={handleSubmit} className="space-y-4">
            <div>
                <label htmlFor={nameId} className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">Nome</label>
                <input
                    id={nameId}
                    ref={nameRef}
                    data-autofocus
                    type="text"
                    value={formData.name}
                    onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                    className="mt-1 w-full input-style"
                    required
                    maxLength={100}
                />
            </div>

            <div>
                <div className="flex items-center gap-1 mb-1">
                    <label htmlFor={usernameId} className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">Usuário</label>
                    {!userToEdit && (
                        <div
                            className="relative flex items-center"
                            onMouseEnter={() => setHelpOpen(true)}
                            onMouseLeave={(event) => { if (!event.currentTarget.contains(document.activeElement)) setHelpOpen(false); }}
                        >
                            <button
                                type="button"
                                aria-label="Ajuda sobre o usuário"
                                aria-expanded={helpOpen}
                                aria-controls={helpOpen ? helpId : undefined}
                                aria-describedby={helpOpen ? helpId : undefined}
                                onFocus={() => setHelpOpen(true)}
                                onBlur={() => setHelpOpen(false)}
                                onClick={() => setHelpOpen(true)}
                                onKeyDown={(event) => {
                                    if (event.key === 'Escape' && helpOpen) {
                                        event.stopPropagation();
                                        setHelpOpen(false);
                                    }
                                }}
                                className="p-1 rounded text-gray-500 hover:text-blue-500 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
                            >
                                <svg aria-hidden="true" xmlns="http://www.w3.org/2000/svg" className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                    <path strokeLinecap="round" strokeLinejoin="round" d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                                </svg>
                            </button>
                            {helpOpen && (
                                <div id={helpId} role="tooltip" className="absolute left-0 top-full mt-2 w-64 p-2 bg-gray-800 text-white text-xs rounded shadow-lg z-50">
                                    Um link de definição de senha será enviado para o email cadastrado.
                                </div>
                            )}
                        </div>
                    )}
                </div>
                <input
                    id={usernameId}
                    type="text"
                    value={username}
                    readOnly
                    placeholder="Gerado a partir do nome"
                    aria-describedby={loginChangeId}
                    className="mt-1 w-full input-style bg-gray-100 text-gray-500 cursor-not-allowed dark:bg-neutral-900 dark:text-gray-400 dark:border-neutral-600"
                />
                <p id={loginChangeId} role="status" className="mt-1 text-sm text-amber-700 dark:text-amber-400">{loginChange}</p>
            </div>

            <div>
                <label htmlFor={emailId} className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">Email</label>
                <input
                    id={emailId}
                    type="email"
                    value={formData.email}
                    onChange={(e) => setFormData({ ...formData, email: e.target.value })}
                    className="mt-1 w-full input-style"
                    required
                />
            </div>

            <div>
                <label htmlFor={roleId} className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">Perfil</label>
                <select
                    id={roleId}
                    value={formData.role}
                    onChange={(e) => setFormData({ ...formData, role: e.target.value })}
                    className="mt-1 w-full input-style"
                >
                    <option value="viewer">Visualizador</option>
                    <option value="analyst">Analista</option>
                    {user?.role === 'admin' && (
                        <option value="admin">Administrador</option>
                    )}
                </select>
            </div>

            <div className="flex justify-end gap-3 mt-6 pt-4">
                <button
                    type="button"
                    onClick={onClose}
                    className="px-4 py-2 text-sm font-medium text-gray-700 bg-white dark:bg-neutral-800 dark:text-gray-200 border border-gray-300 dark:border-neutral-600 rounded-md hover:bg-gray-50 dark:hover:bg-neutral-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-blue-500 transition-colors"
                >
                    Cancelar
                </button>
                <button
                    type="submit"
                    disabled={isSubmitting}
                    aria-busy={isSubmitting}
                    className="px-4 py-2 text-sm font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-blue-500 disabled:opacity-50"
                >
                    {isSubmitting ? 'Salvando...' : 'Salvar'}
                </button>
            </div>
        </form>
    );
};

export default UserForm;
