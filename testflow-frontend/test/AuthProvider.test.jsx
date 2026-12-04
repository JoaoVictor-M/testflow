import { act, render, renderHook, screen } from '@testing-library/react';
import { StrictMode, useContext } from 'react';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { toast } from 'react-hot-toast/headless';
import { afterEach, describe, expect, test, vi } from 'vitest';
import api from '../src/api';
import PrivateRoute from '../src/components/PrivateRoute';
import { AuthContext } from '../src/context/AuthContext';
import { AuthProvider } from '../src/context/AuthProvider';
import Login from '../src/pages/Login';
import { fakeToken } from './support/token';

const claims = { userId: 'u1', username: 'ana', name: 'Ana Analista', role: 'analyst' };
const viewerClaims = { userId: 'u1', username: 'vitoria.viewer', name: 'Vitoria Viewer', role: 'viewer', sessionVersion: 0 };
const otherClaims = { userId: 'u2', username: 'bruno.admin', name: 'Bruno Admin', role: 'admin', sessionVersion: 0 };

// StrictMode executa os efeitos de mount duas vezes, o que expõe qualquer restauração de sessão.
const wrapper = ({ children }) => <StrictMode><AuthProvider>{children}</AuthProvider></StrictMode>;
const mountProvider = () => renderHook(() => useContext(AuthContext), { wrapper });

function RouteProbe({ label, onContext }) {
    const auth = useContext(AuthContext);
    const navigate = useNavigate();
    onContext(auth, navigate);
    return <p>{label}</p>;
}

function mountApp(initialPath = '/login') {
    let latestAuth = null;
    let navigate = null;
    const capture = (auth, nextNavigate) => {
        latestAuth = auth;
        navigate = nextNavigate;
    };

    const view = render(
        <StrictMode>
            <AuthProvider>
                <MemoryRouter initialEntries={[initialPath]}>
                    <Routes>
                        <Route path="/login" element={<><RouteProbe label="Tela de login" onContext={capture} /><Login /></>} />
                        <Route element={<PrivateRoute />}>
                            <Route path="/" element={<RouteProbe label="Área protegida" onContext={capture} />} />
                        </Route>
                    </Routes>
                </MemoryRouter>
            </AuthProvider>
        </StrictMode>
    );

    return { view, getAuth: () => latestAuth, navigate: (path) => navigate(path) };
}

afterEach(() => vi.restoreAllMocks());

describe('efeitos de mount do AuthProvider', () => {
    test('não restaura a sessão de um token guardado no localStorage', async () => {
        const token = fakeToken(claims);
        localStorage.setItem('token', token);
        const request = vi.spyOn(api, 'request');

        const { result } = mountProvider();
        await act(async () => {});

        expect(result.current.user).toBeNull();
        expect(result.current.loading).toBe(false);
        expect(request).not.toHaveBeenCalled();
        expect(localStorage.getItem('token')).toBe(token);
    });
});

describe('login e logout no DOM', () => {
    test('login guarda o token e expõe o usuário decodificado', async () => {
        const token = fakeToken(claims);
        vi.spyOn(api, 'post').mockResolvedValue({ data: { token, user: { username: 'ana' } } });
        const { result } = mountProvider();

        let success;
        await act(async () => { success = await result.current.login('ana', 'segredo'); });

        expect(api.post).toHaveBeenCalledWith('/auth/login', { username: 'ana', password: 'segredo' });
        expect(success).toBe(true);
        expect(localStorage.getItem('token')).toBe(token);
        expect(result.current.user).toEqual(claims);
    });

    test('login recusado não guarda token nem usuário', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(api, 'post').mockRejectedValue({ response: { data: { message: 'Credenciais inválidas' } } });
        const { result } = mountProvider();

        let success;
        await act(async () => { success = await result.current.login('ana', 'errada'); });

        expect(success).toBe(false);
        expect(localStorage.getItem('token')).toBeNull();
        expect(result.current.user).toBeNull();
    });

    test('logout remove o token e limpa o usuário', async () => {
        vi.spyOn(api, 'post').mockResolvedValue({ data: { token: fakeToken(claims), user: { username: 'ana' } } });
        const { result } = mountProvider();
        await act(async () => { await result.current.login('ana', 'segredo'); });

        act(() => result.current.logout());

        expect(localStorage.getItem('token')).toBeNull();
        expect(result.current.user).toBeNull();
    });
});

describe('tratamento centralizado de expiração, 401, 403, rede e múltiplas abas', () => {
    test.each(['antes', 'depois'])('401 antigo %s do evento storage preserva o novo login da mesma conta', async (storageTiming) => {
        const token = fakeToken(viewerClaims);
        const renewedToken = fakeToken({ ...viewerClaims, sessionVersion: 1 });
        const toastError = vi.spyOn(toast, 'error');
        const removeToken = vi.spyOn(Storage.prototype, 'removeItem');
        const originalAdapter = api.defaults.adapter;
        let rejectPending;
        let requestStarted;
        const started = new Promise((resolve) => { requestStarted = resolve; });

        api.defaults.adapter = (config) => {
            // O login consulta a primeira configuração ao montar; não é a requisição em teste.
            if (config.url === '/setup/status') {
                return Promise.resolve({ data: { required: false }, status: 200, statusText: 'OK', headers: {}, config });
            }
            if (config.url === '/auth/login') {
                return Promise.resolve({
                    data: { token, user: viewerClaims },
                    status: 200,
                    statusText: 'OK',
                    headers: {},
                    config
                });
            }
            return new Promise((resolve, reject) => {
                rejectPending = () => {
                    const error = new Error('Unauthorized');
                    error.config = config;
                    error.response = { status: 401, data: { code: 'AUTH_SESSION_REVOKED' } };
                    reject(error);
                };
                requestStarted(config);
            });
        };

        try {
            const { getAuth, navigate } = mountApp();
            await act(async () => { await getAuth().login(viewerClaims.username, 'senha'); });
            act(() => navigate('/'));
            expect(screen.getByText('Área protegida')).toBeInTheDocument();

            const pending = Promise.allSettled([api.get('/projects')]);
            const request = await started;
            expect(request.headers.Authorization).toBe(`Bearer ${token}`);

            const notifyOtherTabLogin = () => window.dispatchEvent(new StorageEvent('storage', {
                key: 'token', oldValue: token, newValue: renewedToken
            }));
            localStorage.setItem('token', renewedToken);
            if (storageTiming === 'depois') act(notifyOtherTabLogin);

            await act(async () => {
                rejectPending();
                const results = await pending;
                expect(results[0].status).toBe('rejected');
            });
            if (storageTiming === 'antes') act(notifyOtherTabLogin);

            expect(getAuth().user).toEqual(expect.objectContaining({ userId: viewerClaims.userId }));
            expect(localStorage.getItem('token')).toBe(renewedToken);
            expect(removeToken).not.toHaveBeenCalled();
            expect(toastError).not.toHaveBeenCalled();
            expect(screen.getByText('Área protegida')).toBeInTheDocument();
            expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        } finally {
            api.defaults.adapter = originalAdapter;
        }
    });

    test.each([
        ['AUTH_SESSION_EXPIRED', 'Sua sessão expirou. Faça login novamente.'],
        ['AUTH_SESSION_REVOKED', 'Sua sessão foi encerrada ou revogada. Faça login novamente.'],
    ])('401 %s em rota protegida limpa sessão, redireciona para login com aviso e deduplica rajada', async (code, message) => {
        const token = fakeToken(viewerClaims);
        const toastError = vi.spyOn(toast, 'error');
        const originalAdapter = api.defaults.adapter;

        api.defaults.adapter = vi.fn(async (config) => {
            if (config.url === '/auth/login') {
                return {
                    data: { token, user: { username: viewerClaims.username, name: viewerClaims.name, role: viewerClaims.role } },
                    status: 200,
                    statusText: 'OK',
                    headers: {},
                    config
                };
            }
            const err = new Error('Unauthorized');
            err.config = config;
            err.response = {
                status: 401,
                data: { code, message: 'Token inválido ou expirado.' }
            };
            throw err;
        });

        try {
            const { getAuth, navigate } = mountApp('/login');
            await act(async () => {
                await getAuth().login('vitoria.viewer', 'senha');
            });

            expect(localStorage.getItem('token')).toBe(token);
            act(() => navigate('/'));
            expect(screen.getByText('Área protegida')).toBeInTheDocument();
            expect(screen.queryByRole('button', { name: 'Entrar' })).not.toBeInTheDocument();

            await act(async () => {
                await Promise.allSettled([
                    api.get('/projects'),
                    api.get('/stats'),
                    api.get('/responsaveis')
                ]);
            });

            expect(localStorage.getItem('token')).toBeNull();
            expect(getAuth().user).toBeNull();
            expect(toastError).toHaveBeenCalledTimes(1);
            expect(toastError).toHaveBeenCalledWith(message, { id: 'auth-session-notice' });
            expect(screen.getByText('Tela de login')).toBeInTheDocument();
            expect(screen.queryByText('Área protegida')).not.toBeInTheDocument();
            expect(screen.getByRole('button', { name: 'Entrar' })).toBeInTheDocument();
            expect(screen.getByRole('alert')).toHaveTextContent(message);
        } finally {
            api.defaults.adapter = originalAdapter;
        }
    });

    test('403 por permissão insuficiente, erro de rede e 503 não encerram a sessão', async () => {
        const token = fakeToken(viewerClaims);
        const originalAdapter = api.defaults.adapter;

        api.defaults.adapter = vi.fn(async (config) => {
            if (config.url === '/auth/login') {
                return {
                    data: { token, user: { username: viewerClaims.username, name: viewerClaims.name, role: viewerClaims.role } },
                    status: 200,
                    statusText: 'OK',
                    headers: {},
                    config
                };
            }
            if (config.url === '/audit') {
                const err = new Error('Forbidden');
                err.config = config;
                err.response = { status: 403, data: { message: 'Acesso Proibido' } };
                throw err;
            }
            if (config.url === '/projects') {
                const err = new Error('Network Error');
                err.code = 'ERR_NETWORK';
                err.config = config;
                throw err;
            }
            const err = new Error('Service Unavailable');
            err.config = config;
            err.response = { status: 503, data: { code: 'AUTH_SERVICE_UNAVAILABLE', message: 'Indisponível' } };
            throw err;
        });

        try {
            const { getAuth } = mountApp('/login');
            await act(async () => {
                await getAuth().login('vitoria.viewer', 'senha');
            });

            await act(async () => {
                await Promise.allSettled([
                    api.get('/audit'),
                    api.get('/projects'),
                    api.get('/stats')
                ]);
            });

            expect(getAuth().user).toEqual(expect.objectContaining({ userId: 'u1', role: 'viewer' }));
            expect(localStorage.getItem('token')).toBe(token);
            expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        } finally {
            api.defaults.adapter = originalAdapter;
        }
    });

    test('múltiplas abas: logout em outra aba encerra sessão local com aviso', async () => {
        const token = fakeToken(viewerClaims);
        vi.spyOn(api, 'post').mockResolvedValue({
            data: { token, user: { username: viewerClaims.username, name: viewerClaims.name, role: viewerClaims.role } }
        });

        const { getAuth } = mountApp('/login');
        await act(async () => {
            await getAuth().login('vitoria.viewer', 'senha');
        });

        act(() => {
            window.dispatchEvent(new StorageEvent('storage', {
                key: 'token',
                oldValue: token,
                newValue: null
            }));
        });

        expect(getAuth().user).toBeNull();
        expect(screen.getByRole('alert')).toHaveTextContent(/outra aba/i);
    });

    test('múltiplas abas: login de outra conta encerra aba atual sem apagar token da nova aba', async () => {
        const token1 = fakeToken(viewerClaims);
        const token2 = fakeToken(otherClaims);
        vi.spyOn(api, 'post').mockResolvedValue({
            data: { token: token1, user: { username: viewerClaims.username, name: viewerClaims.name, role: viewerClaims.role } }
        });

        const { getAuth } = mountApp('/login');
        await act(async () => {
            await getAuth().login('vitoria.viewer', 'senha');
        });

        localStorage.setItem('token', token2);
        act(() => {
            window.dispatchEvent(new StorageEvent('storage', {
                key: 'token',
                oldValue: token1,
                newValue: token2
            }));
        });

        expect(getAuth().user).toBeNull();
        expect(localStorage.getItem('token')).toBe(token2);
        expect(screen.getByRole('alert')).toHaveTextContent(/outra conta|outra aba/i);
    });

    test('múltiplas abas: novo login da mesma conta preserva aba ativa e aba deslogada não entra sozinha', async () => {
        const token1 = fakeToken(viewerClaims);
        const updatedToken = fakeToken({ ...viewerClaims, name: 'Vitoria Atualizada' });

        const guest = mountApp('/login');
        localStorage.setItem('token', token1);
        act(() => {
            window.dispatchEvent(new StorageEvent('storage', {
                key: 'token',
                oldValue: null,
                newValue: token1
            }));
        });
        expect(guest.getAuth().user).toBeNull();
        guest.view.unmount();

        vi.spyOn(api, 'post').mockResolvedValue({
            data: { token: token1, user: { username: viewerClaims.username, name: viewerClaims.name, role: viewerClaims.role } }
        });
        const logged = mountApp('/login');
        await act(async () => {
            await logged.getAuth().login('vitoria.viewer', 'senha');
        });

        localStorage.setItem('token', updatedToken);
        act(() => {
            window.dispatchEvent(new StorageEvent('storage', {
                key: 'token',
                oldValue: token1,
                newValue: updatedToken
            }));
        });

        expect(logged.getAuth().user).toEqual(expect.objectContaining({
            userId: 'u1',
            name: 'Vitoria Atualizada'
        }));
    });

    test('401 no login por credenciais inválidas não exibe alerta de sessão expirada', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const originalAdapter = api.defaults.adapter;

        api.defaults.adapter = vi.fn(async (config) => {
            const err = new Error('Unauthorized');
            err.config = config;
            err.response = { status: 401, data: { message: 'Credenciais inválidas' } };
            throw err;
        });

        try {
            const { getAuth } = mountApp('/login');
            let ok;
            await act(async () => {
                ok = await getAuth().login('vitoria.viewer', 'errada');
            });

            expect(ok).toBe(false);
            expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        } finally {
            api.defaults.adapter = originalAdapter;
        }
    });

    test('logout explícito revoga token no servidor sem disparar aviso de expiração mesmo se servidor responder 401', async () => {
        const token = fakeToken(viewerClaims);
        const toastError = vi.spyOn(toast, 'error');
        const originalAdapter = api.defaults.adapter;
        const calls = [];

        api.defaults.adapter = vi.fn(async (config) => {
            calls.push({ url: config.url, auth: config.headers?.Authorization, skip: config.skipAuthHandling });
            if (config.url === '/auth/login') {
                return {
                    data: { token, user: { username: viewerClaims.username, name: viewerClaims.name, role: viewerClaims.role } },
                    status: 200,
                    statusText: 'OK',
                    headers: {},
                    config
                };
            }
            const err = new Error('Already expired');
            err.config = config;
            err.response = { status: 401, data: { code: 'AUTH_SESSION_EXPIRED' } };
            throw err;
        });

        try {
            const { getAuth } = mountApp('/login');
            await act(async () => {
                await getAuth().login('vitoria.viewer', 'senha');
            });

            await act(async () => {
                getAuth().logout();
            });

            expect(localStorage.getItem('token')).toBeNull();
            expect(getAuth().user).toBeNull();
            expect(calls.some((c) => c.url === '/auth/logout' && c.auth === `Bearer ${token}`)).toBe(true);
            expect(toastError).not.toHaveBeenCalled();
            expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        } finally {
            api.defaults.adapter = originalAdapter;
        }
    });
});
