import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import api from '../api';
import { PASSWORD_HINT, PASSWORD_MAX_LENGTH, passwordProblem } from '../utils/password';
import Field from './Field';

const RECOVERY_COMMAND = 'docker compose exec backend-service node recovery-code.js SEU_USUARIO';
const EMPTY_FORM = { username: '', code: '', password: '', confirmation: '' };
const SUCCESS_MESSAGE = 'Senha redefinida. Entre com a nova senha e confira o e-mail do seu cadastro em Gerenciamento > Usuários.';

// Recuperação sem e-mail: o código vem de quem administra o servidor.
const LocalRecoveryForm = () => {
    const [form, setForm] = useState(EMPTY_FORM);
    const [error, setError] = useState('');
    const [submitting, setSubmitting] = useState(false);
    const errorRef = useRef(null);
    const navigate = useNavigate();

    useEffect(() => {
        if (error) errorRef.current?.focus();
    }, [error]);

    const bind = (field) => ({
        value: form[field],
        onChange: (event) => setForm((current) => ({ ...current, [field]: event.target.value })),
        required: true
    });

    const handleSubmit = async (event) => {
        event.preventDefault();
        const problem = passwordProblem(form.password, form.confirmation);
        setError(problem);
        if (problem) return;

        setSubmitting(true);
        try {
            const { username, code, password } = form;
            await api.post('/auth/local-recovery', { username, code, newPassword: password });
            navigate('/login', { replace: true, state: { resetSuccessMessage: SUCCESS_MESSAGE } });
        } catch (failure) {
            setError(failure.response?.data?.message || 'Não foi possível conectar ao servidor. Tente novamente.');
            setSubmitting(false);
        }
    };

    return (
        <form onSubmit={handleSubmit} className="space-y-4">
            {error && (
                <div role="alert" ref={errorRef} tabIndex={-1} className="bg-red-50 dark:bg-red-900/30 text-red-700 dark:text-red-300 p-3 rounded-lg text-sm border border-red-100 dark:border-red-900/50 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500">
                    {error}
                </div>
            )}

            <Field label="Usuário" autoComplete="username" autoFocus {...bind('username')} />
            <Field label="Código de recuperação" autoComplete="off" spellCheck={false} {...bind('code')} />
            <p className="text-xs text-gray-600 dark:text-gray-400">
                Peça o código ao responsável pelo servidor. Ele vale por 15 minutos e é gerado com:
                <code className="mt-1 block break-words rounded-md bg-gray-100 dark:bg-neutral-800 px-2 py-1.5 text-gray-800 dark:text-gray-200">{RECOVERY_COMMAND}</code>
            </p>
            <Field label="Nova senha" type="password" autoComplete="new-password" maxLength={PASSWORD_MAX_LENGTH}
                hint={PASSWORD_HINT} {...bind('password')} />
            <Field label="Confirmar senha" type="password" autoComplete="new-password" maxLength={PASSWORD_MAX_LENGTH} {...bind('confirmation')} />

            <button
                type="submit"
                disabled={submitting}
                aria-busy={submitting}
                className="w-full py-2.5 px-4 bg-blue-600 hover:bg-blue-700 text-white font-semibold rounded-lg shadow-md transition-colors focus:outline-none focus-visible:ring-4 focus-visible:ring-blue-500/50 disabled:opacity-70 disabled:cursor-not-allowed"
            >
                {submitting ? 'Redefinindo...' : 'Redefinir senha'}
            </button>
        </form>
    );
};

export default LocalRecoveryForm;
