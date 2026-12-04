import { useState, useEffect, useRef } from 'react';
import api from '../api';
import toast from 'react-hot-toast/headless';
import { isRequestCanceled } from '../utils/asyncList';

function EmailSettings() {
    const [loading, setLoading] = useState(true);
    const [hasLoaded, setHasLoaded] = useState(false);
    const [loadError, setLoadError] = useState(null);
    const [reloadCount, setReloadCount] = useState(0);
    const [saving, setSaving] = useState(false);
    const [testing, setTesting] = useState(false);
    const [testResult, setTestResult] = useState(null);

    const [showPassword, setShowPassword] = useState(false);

    const [formData, setFormData] = useState({
        host: '',
        port: '',
        user: '',
        pass: '',
        secure: false,
        from: ''
    });

    const [allowlist, setAllowlist] = useState([]);
    const [savingAllowlist, setSavingAllowlist] = useState(false);
    const requestIdRef = useRef(0);

    useEffect(() => {
        const controller = new AbortController();
        const requestId = ++requestIdRef.current;

        const fetchSettings = async () => {
            try {
                setLoading(true);
                setLoadError(null);
                const authConfig = {
                    headers: { Authorization: `Bearer ${localStorage.getItem('token')}` },
                    signal: controller.signal
                };
                const [emailRes, allowlistRes] = await Promise.all([
                    api.get('/config/email', authConfig),
                    api.get('/config/allowlist', authConfig)
                ]);
                if (requestId !== requestIdRef.current || controller.signal.aborted) return;

                setFormData(emailRes.data);
                if (allowlistRes.data) {
                    const list = Object.entries(allowlistRes.data).map(([k, v]) => ({ key: k, value: v }));
                    setAllowlist(list);
                } else {
                    setAllowlist([]);
                }
                setHasLoaded(true);
            } catch (error) {
                if (requestId !== requestIdRef.current || isRequestCanceled(error, controller.signal)) return;
                setLoadError('Não foi possível carregar as configurações globais.');
                toast.error('Erro ao carregar configurações globais.');
            } finally {
                if (requestId === requestIdRef.current) {
                    setLoading(false);
                }
            }
        };

        fetchSettings();
        return () => controller.abort();
    }, [reloadCount]);

    const handleChange = (e) => {
        const { name, value, type, checked } = e.target;
        setFormData(prev => ({
            ...prev,
            [name]: type === 'checkbox' ? checked : value
        }));
    };

    const handleSubmit = async (e) => {
        e.preventDefault();
        setSaving(true);
        setTestResult(null);
        try {
            await api.put('/config/email', formData, {
                headers: { Authorization: `Bearer ${localStorage.getItem('token')}` }
            });
            toast.success('Configurações salvas. O envio ainda não foi testado.');
        } catch (error) {
            toast.error(error.response?.data?.message || 'Erro ao salvar configurações.');
        } finally {
            setSaving(false);
        }
    };

    const handleTest = async () => {
        setTesting(true);
        setTestResult(null);
        try {
            const { data } = await api.post('/config/email/test', {}, {
                headers: { Authorization: `Bearer ${localStorage.getItem('token')}` }
            });
            setTestResult({ accepted: true, message: data.message });
        } catch (error) {
            setTestResult({ accepted: false, message: error.response?.data?.message || 'Erro ao testar o envio de e-mail.' });
        } finally {
            setTesting(false);
        }
    };

    const handleAddAllowlist = () => {
        setAllowlist([...allowlist, { key: '', value: '' }]);
    };

    const handleRemoveAllowlist = (index) => {
        const newList = [...allowlist];
        newList.splice(index, 1);
        setAllowlist(newList);
    };

    const handleChangeAllowlist = (index, field, val) => {
        const newList = [...allowlist];
        newList[index][field] = val;
        setAllowlist(newList);
    };

    const handleSaveAllowlist = async () => {
        setSavingAllowlist(true);
        const hasEmptyKeys = allowlist.some(item => !item.key.trim() || !item.value.trim());
        if (hasEmptyKeys) {
            toast.error('Preencha todos os campos das URLs ou remova os vazios.');
            setSavingAllowlist(false);
            return;
        }

        const seenNames = new Set();
        const dataObj = {};
        for (const item of allowlist) {
            const name = item.key.trim();
            const canonical = name.toLowerCase();
            if (seenNames.has(canonical)) {
                toast.error(`Plataforma duplicada: ${name}.`);
                setSavingAllowlist(false);
                return;
            }
            seenNames.add(canonical);
            dataObj[name] = item.value.trim();
        }

        try {
            const response = await api.post('/config/allowlist', dataObj, {
                headers: { Authorization: `Bearer ${localStorage.getItem('token')}` }
            });
            if (response?.data?.data && typeof response.data.data === 'object') {
                setAllowlist(Object.entries(response.data.data).map(([k, v]) => ({ key: k, value: v })));
            }
            toast.success('URLs salvas com sucesso!');
        } catch (error) {
            toast.error(error.response?.data?.message || 'Erro ao salvar URLs.');
        } finally {
            setSavingAllowlist(false);
        }
    };

    if (loading && !hasLoaded) {
        return <div role="status" className="text-center mt-10">Carregando...</div>;
    }

    if (loadError && !hasLoaded) {
        return (
            <div className="max-w-4xl mx-auto space-y-6">
                <h1 className="text-2xl font-bold mb-6 text-gray-800 dark:text-neutral-100">Configurações Globais</h1>
                <div
                    role="alert"
                    className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 rounded-lg border border-red-300 bg-red-50 dark:bg-red-900/20 dark:border-red-800 px-4 py-4 text-red-700 dark:text-red-300"
                >
                    <span>{loadError}</span>
                    <button
                        type="button"
                        onClick={() => setReloadCount(c => c + 1)}
                        className="px-4 py-2 text-sm font-medium bg-red-600 text-white rounded-md hover:bg-red-700 transition-colors self-start sm:self-auto"
                    >
                        Tentar novamente
                    </button>
                </div>
            </div>
        );
    }

    return (
        <div className="max-w-4xl mx-auto space-y-6">
            <h1 className="text-2xl font-bold mb-6 text-gray-800 dark:text-neutral-100">Configurações Globais</h1>

            {loadError && (
                <div
                    role="alert"
                    className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 rounded-lg border border-red-300 bg-red-50 dark:bg-red-900/20 dark:border-red-800 px-4 py-3 text-sm text-red-700 dark:text-red-300"
                >
                    <span>{loadError} Exibindo dados anteriores.</span>
                    <button
                        type="button"
                        onClick={() => setReloadCount(c => c + 1)}
                        className="px-3 py-1.5 font-medium bg-red-600 text-white rounded-md hover:bg-red-700 transition-colors self-start sm:self-auto"
                    >
                        Tentar novamente
                    </button>
                </div>
            )}

            <div className="bg-white dark:bg-neutral-900 rounded-lg shadow p-6 transition-colors border border-gray-200 dark:border-neutral-800">
                <h2 className="text-lg font-semibold mb-6 text-gray-800 dark:text-neutral-200 border-b pb-2 dark:border-neutral-800">Email (SMTP)</h2>
                <form onSubmit={handleSubmit} className="space-y-6">

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                        <div>
                            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Host SMTP</label>
                            <input
                                type="text"
                                name="host"
                                value={formData.host}
                                onChange={handleChange}
                                placeholder="smtp.example.com"
                                className="w-full input-style"
                            />
                        </div>

                        <div>
                            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Porta</label>
                            <input
                                type="text"
                                name="port"
                                value={formData.port}
                                onChange={handleChange}
                                placeholder="587"
                                className="w-full input-style"
                            />
                        </div>

                        <div>
                            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Usuário (Email)</label>
                            <input
                                type="text"
                                name="user"
                                value={formData.user}
                                onChange={handleChange}
                                placeholder="exemplo@exemplo.com"
                                className="w-full input-style"
                            />
                        </div>

                        <div>
                            <div className="flex items-center gap-1 mb-1">
                                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300">Senha</label>
                                <div className="group relative flex items-center cursor-help">
                                    <svg xmlns="http://www.w3.org/2000/svg" className="h-4 w-4 text-gray-400 hover:text-blue-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                        <path strokeLinecap="round" strokeLinejoin="round" d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                                    </svg>
                                    <div className="absolute right-0 bottom-full mb-2 hidden group-hover:block w-48 p-2 bg-gray-800 text-white text-xs rounded shadow-lg z-50">
                                        Deixe em branco para manter a senha atual.
                                    </div>
                                </div>
                            </div>
                            <div className="relative">
                                <input
                                    type={showPassword ? "text" : "password"}
                                    name="pass"
                                    value={formData.pass}
                                    onChange={handleChange}
                                    placeholder="********"
                                    className="w-full input-style pr-10"
                                />
                                {formData.pass && formData.pass !== '********' && (
                                    <button
                                        type="button"
                                        onClick={() => setShowPassword(!showPassword)}
                                        className="absolute inset-y-0 right-0 pr-3 flex items-center text-gray-400 hover:text-gray-600 focus:outline-none"
                                        tabIndex="-1"
                                    >
                                        {showPassword ? (
                                            <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
                                            </svg>
                                        ) : (
                                            <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21" />
                                            </svg>
                                        )}
                                    </button>
                                )}
                            </div>
                        </div>

                        <div className="md:col-span-2">
                            <div className="flex items-center gap-1 mb-1">
                                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300">Email de Envio (From)</label>
                                <div className="group relative flex items-center cursor-help">
                                    <svg xmlns="http://www.w3.org/2000/svg" className="h-4 w-4 text-gray-400 hover:text-blue-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                        <path strokeLinecap="round" strokeLinejoin="round" d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                                    </svg>
                                    <div className="absolute left-0 bottom-full mb-2 hidden group-hover:block w-64 p-2 bg-gray-800 text-white text-xs rounded shadow-lg z-50">
                                        Define quem aparece como remetente da mensagem. Alguns provedores exigem que seja igual ao usuário autenticado.
                                    </div>
                                </div>
                            </div>
                            <input
                                type="text"
                                name="from"
                                value={formData.from}
                                onChange={handleChange}
                                placeholder="Exemplo <exemplo@exemplo.com>"
                                className="w-full input-style"
                            />
                        </div>
                    </div>

                    <div className="flex items-center">
                        <input
                            type="checkbox"
                            name="secure"
                            id="secure"
                            checked={formData.secure}
                            onChange={handleChange}
                            className="h-4 w-4 text-blue-600 focus:ring-blue-500 border-gray-300 rounded"
                        />
                        <label htmlFor="secure" className="ml-2 block text-sm text-gray-900 dark:text-gray-200">
                            Usar conexão segura (SSL/TLS)
                        </label>
                    </div>
                    <p className="!mt-1 text-xs text-gray-500 dark:text-gray-400">
                        Marque para TLS desde o início (porta 465). Desmarcado, o STARTTLS é obrigatório (porta 587).
                    </p>

                    {testResult && (
                        <p
                            role={testResult.accepted ? 'status' : 'alert'}
                            className={`rounded-lg border px-4 py-3 text-sm ${testResult.accepted
                                ? 'border-green-300 bg-green-50 text-green-800 dark:border-green-800 dark:bg-green-900/20 dark:text-green-300'
                                : 'border-red-300 bg-red-50 text-red-700 dark:border-red-800 dark:bg-red-900/20 dark:text-red-300'}`}
                        >
                            {testResult.message}
                        </p>
                    )}

                    <div className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-3 pt-4 border-t border-gray-100 dark:border-neutral-800">
                        <span id="email-test-hint" className="text-xs text-gray-500 dark:text-gray-400 sm:mr-auto">
                            O teste usa a configuração salva e envia para o seu e-mail.
                        </span>
                        <button
                            type="button"
                            onClick={handleTest}
                            disabled={saving || testing}
                            aria-describedby="email-test-hint"
                            className="px-4 py-2 text-sm rounded-md border border-gray-300 dark:border-neutral-700 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-neutral-800 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-blue-500 disabled:opacity-70 disabled:cursor-not-allowed"
                        >
                            {testing ? 'Enviando teste...' : 'Enviar e-mail de teste'}
                        </button>
                        <button
                            type="submit"
                            disabled={saving}
                            className={`px-4 py-2 bg-blue-600 text-white rounded-md hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-blue-500 ${saving ? 'opacity-70 cursor-not-allowed' : ''}`}
                        >
                            {saving ? 'Salvando...' : 'Salvar'}
                        </button>
                    </div>

                </form>
            </div>

            <div className="bg-white dark:bg-neutral-900 rounded-lg shadow p-6 transition-colors border border-gray-200 dark:border-neutral-800">
                <div className="flex justify-between items-center mb-6 border-b pb-2 dark:border-neutral-800">
                    <h2 className="text-lg font-semibold text-gray-800 dark:text-neutral-200">URLs Permitidas</h2>
                    <button onClick={handleAddAllowlist} className="px-3 py-1 text-sm bg-green-600 text-white rounded hover:bg-green-700 transition-colors">+ Adicionar Nova URL</button>
                </div>
                <div className="space-y-4">
                    {allowlist.length === 0 && <p className="text-gray-500 text-sm">Nenhuma URL configurada.</p>}
                    {allowlist.map((item, index) => (
                        <div key={index} className="flex gap-4 items-center">
                            <input
                                type="text"
                                placeholder="Plataforma (Ex: Bitrix)"
                                value={item.key}
                                onChange={(e) => handleChangeAllowlist(index, 'key', e.target.value)}
                                className="w-1/3 input-style"
                            />
                            <input
                                type="url"
                                placeholder="URL Base (Ex: https://bitrix.../)"
                                value={item.value}
                                onChange={(e) => handleChangeAllowlist(index, 'value', e.target.value)}
                                className="w-2/3 input-style"
                            />
                            <button
                                onClick={() => handleRemoveAllowlist(index)}
                                className="text-red-500 hover:text-red-700 transition-colors"
                                title="Remover regra"
                            >
                                <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor">
                                    <path fillRule="evenodd" d="M9 2a1 1 0 00-.894.553L7.382 4H4a1 1 0 000 2v10a2 2 0 002 2h8a2 2 0 002-2V6a1 1 0 100-2h-3.382l-.724-1.447A1 1 0 0011 2H9zM7 8a1 1 0 012 0v6a1 1 0 11-2 0V8zm5-1a1 1 0 00-1 1v6a1 1 0 102 0V8a1 1 0 00-1-1z" clipRule="evenodd" />
                                </svg>
                            </button>
                        </div>
                    ))}
                    <div className="flex justify-end pt-4 mt-4 border-t border-gray-100 dark:border-neutral-800">
                        <button
                            onClick={handleSaveAllowlist}
                            disabled={savingAllowlist}
                            className={`px-4 py-2 bg-blue-600 text-white rounded-md hover:bg-blue-700 transition-colors focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-blue-500 ${savingAllowlist ? 'opacity-70 cursor-not-allowed' : ''}`}
                        >
                            {savingAllowlist ? 'Salvando...' : 'Salvar'}
                        </button>
                    </div>
                </div>
            </div>
        </div>
    );
}

export default EmailSettings;
