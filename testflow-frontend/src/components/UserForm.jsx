import { useState, useEffect, useContext, useId, useRef } from 'react';
import { AuthContext } from '../context/AuthContext';
import api from '../api';
import toast from 'react-hot-toast/headless';

const UserForm = ({ userToEdit, onSaveSuccess, onClose, isModalOpen }) => {
    const { user } = useContext(AuthContext);

    const [formData, setFormData] = useState({
        name: '',
        username: '',
        email: '',
        role: 'viewer'
    });
    const [isSubmitting, setIsSubmitting] = useState(false);
    const nameRef = useRef(null);
    const nameId = useId();
    const usernameId = useId();
    const emailId = useId();
    const roleId = useId();

    useEffect(() => {
        if (isModalOpen) {
            if (userToEdit) {
                setFormData({
                    name: userToEdit.name || '',
                    username: userToEdit.username || '',
                    email: userToEdit.email || '',
                    role: userToEdit.role || 'viewer'
                });
            } else {
                setFormData({
                    name: '',
                    username: '',
                    email: '',
                    role: 'viewer'
                });
            }
        }
    }, [userToEdit, isModalOpen]);

    // Debounce timer
    const [typingTimeout, setTypingTimeout] = useState(null);

    const handleNameChange = (e) => {
        const newName = e.target.value;

        // Update name immediately
        setFormData(prev => ({ ...prev, name: newName }));

        // 1. Optimistic Update (Client-side generation)
        // This restores fluidity by attempting to guess the username instantly
        try {
            if (newName && newName.trim()) {
                const parts = newName.trim().split(/\s+/);
                if (parts.length > 0) {
                    const first = parts[0];
                    const last = parts.length > 1 ? parts[parts.length - 1] : '';

                    const normalize = (str) => {
                        // Same logic as backend to minimize jumps
                        return str ? str.normalize('NFD').replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "") : "";
                    };

                    let generated = normalize(first);
                    if (last) {
                        generated += `.${normalize(last)}`;
                    }

                    if (generated) {
                        // Set the "guess" immediately
                        setFormData(prev => ({ ...prev, username: generated }));
                    }
                }
            } else {
                setFormData(prev => ({ ...prev, username: '' }));
            }
        } catch (err) {
            console.error("Erro na geração otimista:", err);
        }

        // Clear previous timeout
        if (typingTimeout) {
            clearTimeout(typingTimeout);
        }

        // 2. Background Validation (Server-side uniqueness check)
        // Only call API if name has valid length
        if (newName && newName.trim().length > 2) {
            const timeoutId = setTimeout(async () => {
                try {
                    const token = localStorage.getItem('token');
                    const config = { headers: { Authorization: `Bearer ${token}` } };
                    const response = await api.post(
                        '/users/generate-username',
                        { name: newName },
                        config
                    );

                    // Only update if server returns something different (collision handled)
                    if (response.data && response.data.username) {
                        setFormData(prev => {
                            // If the user hasn't typed something completely different in the meantime...
                            // (Simple check: simplistic approach rely on React state consistency)
                            return { ...prev, username: response.data.username };
                        });
                    }
                } catch (error) {
                    console.error("Erro ao validar usuário:", error);
                }
            }, 600); // 600ms debounce
            setTypingTimeout(timeoutId);
        }
    };

    const handleSubmit = async (e) => {
        e.preventDefault();
        setIsSubmitting(true);

        try {
            const token = localStorage.getItem('token');
            const config = { headers: { Authorization: `Bearer ${token}` } };

            let response;
            if (userToEdit) {
                response = await api.put(`/users/${userToEdit._id}`, formData, config);
                toast.success('Usuário atualizado com sucesso!');
                onSaveSuccess(response.data.user, 'update');
            } else {
                response = await api.post('/auth/register', formData, config);
                toast.success('Usuário criado com sucesso!');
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
                    type="text"
                    value={formData.name}
                    onChange={handleNameChange}
                    className="mt-1 w-full input-style"
                    required
                    maxLength={100}
                />
            </div>

            <div>
                <div className="flex items-center gap-1 mb-1">
                    <label htmlFor={usernameId} className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">Usuário</label>
                    {!userToEdit && (
                        <div className="group relative flex items-center cursor-help">
                            <svg xmlns="http://www.w3.org/2000/svg" className="h-4 w-4 text-gray-400 hover:text-blue-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                <path strokeLinecap="round" strokeLinejoin="round" d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                            </svg>
                            <div className="absolute left-full top-1/2 -translate-y-1/2 ml-2 hidden group-hover:block w-64 p-2 bg-gray-800 text-white text-xs rounded shadow-lg z-50">
                                Um link de definição de senha será enviado para o email cadastrado.
                            </div>
                        </div>
                    )}
                </div>
                <input
                    id={usernameId}
                    type="text"
                    value={formData.username}
                    readOnly
                    className="mt-1 w-full input-style bg-gray-100 text-gray-500 cursor-not-allowed dark:bg-neutral-900 dark:text-gray-400 dark:border-neutral-600"
                />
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
