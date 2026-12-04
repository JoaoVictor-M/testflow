import { useId, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import api from '../api';
import { PASSWORD_MAX_LENGTH, PASSWORD_REGEX } from '../utils/password';
import { previewUsername } from '../utils/username';

const SETUP_COMMAND = 'docker compose exec backend-service node setup-code.js';
const EMPTY_FORM = { name: '', email: '', password: '', confirmation: '', code: '' };

const Field = ({ label, hint, ...input }) => {
    const id = useId();
    const hintId = useId();
    return (
        <div>
            <label htmlFor={id} className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{label}</label>
            <input id={id} aria-describedby={hint ? hintId : undefined} className="input-style py-2.5 text-sm read-only:opacity-70" {...input} />
            {hint && <p id={hintId} className="mt-1 text-xs text-gray-600 dark:text-gray-400">{hint}</p>}
        </div>
    );
};

const problemWith = ({ password, confirmation }) => {
    if (password !== confirmation) return 'As senhas não coincidem.';
    return PASSWORD_REGEX.test(password) ? '' : 'A senha não atende aos requisitos.';
};

const SetupPage = () => {
    const [form, setForm] = useState(EMPTY_FORM);
    const [error, setError] = useState('');
    const [submitting, setSubmitting] = useState(false);
    const navigate = useNavigate();

    const bind = (field) => ({
        value: form[field],
        onChange: (event) => setForm((current) => ({ ...current, [field]: event.target.value })),
        required: true
    });

    const goToLogin = (message) => navigate('/login', { replace: true, state: { resetSuccessMessage: message } });

    const handleSubmit = async (event) => {
        event.preventDefault();
        const problem = problemWith(form);
        setError(problem);
        if (problem) return;

        setSubmitting(true);
        try {
            const { name, email, password, code } = form;
            const { data } = await api.post('/setup', { name, email, password, code });
            goToLogin(`Configuração concluída. Entre com o usuário ${data.username} e a senha que você criou.`);
        } catch (failure) {
            const { status, data } = failure.response ?? {};
            if (status === 409) {
                goToLogin(data.message);
                return;
            }
            setError(data?.message || 'Não foi possível conectar ao servidor. Tente novamente.');
            setSubmitting(false);
        }
    };

    return (
        <div className="min-h-screen flex items-center justify-center bg-gray-50 dark:bg-neutral-950 px-4 py-8 transition-colors">
            <div className="w-full max-w-md bg-white dark:bg-neutral-900 rounded-xl shadow-lg border border-gray-200 dark:border-neutral-800 p-8">
                <h1 className="text-2xl font-bold text-center text-gray-900 dark:text-white">Bem-vindo ao TestFlow</h1>
                <p className="mt-2 mb-6 text-sm text-center text-gray-600 dark:text-gray-400">
                    Crie a conta do primeiro Administrador desta instalação.
                </p>

                <form onSubmit={handleSubmit} className="space-y-4">
                    <Field label="Nome completo" autoComplete="name" maxLength={100} autoFocus {...bind('name')} />
                    <Field label="Usuário" value={previewUsername(form.name)} readOnly hint="Gerado a partir do nome; é com ele que você entra." />
                    <Field label="E-mail" type="email" autoComplete="email" {...bind('email')} />
                    <Field label="Senha" type="password" autoComplete="new-password" maxLength={PASSWORD_MAX_LENGTH}
                        hint="Ao menos 8 caracteres, com maiúscula, minúscula, número e um destes: @ $ ! % * ? &" {...bind('password')} />
                    <Field label="Confirmar senha" type="password" autoComplete="new-password" maxLength={PASSWORD_MAX_LENGTH} {...bind('confirmation')} />
                    <Field label="Código de ativação" autoComplete="off" spellCheck={false} {...bind('code')} />
                    <p className="text-xs text-gray-600 dark:text-gray-400">
                        Quem administra o servidor gera o código, válido por 15 minutos, com:
                        <code className="mt-1 block break-words rounded-md bg-gray-100 dark:bg-neutral-800 px-2 py-1.5 text-gray-800 dark:text-gray-200">{SETUP_COMMAND}</code>
                    </p>

                    {error && (
                        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-800 dark:border-red-800 dark:bg-red-900/20 dark:text-red-300">
                            {error}
                        </div>
                    )}

                    <button
                        type="submit"
                        disabled={submitting}
                        aria-busy={submitting}
                        className="w-full py-2.5 px-4 bg-blue-600 hover:bg-blue-700 rounded-lg text-white font-semibold shadow-md transition-colors focus:outline-none focus-visible:ring-4 focus-visible:ring-blue-500/50 disabled:opacity-70 disabled:cursor-not-allowed"
                    >
                        {submitting ? 'Concluindo...' : 'Concluir configuração'}
                    </button>
                </form>
            </div>
        </div>
    );
};

export default SetupPage;
