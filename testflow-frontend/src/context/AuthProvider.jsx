import { useCallback, useEffect, useRef, useState } from 'react';
import { jwtDecode } from 'jwt-decode';
import { toast } from 'react-hot-toast/headless';
import api, { setUnauthorizedHandler } from '../api';
import { AuthContext } from './AuthContext';

const SESSION_TOAST_ID = 'auth-session-notice';

const buildUserFromToken = (token) => {
    const decoded = jwtDecode(token);
    return {
        username: decoded.username,
        name: decoded.name,
        role: decoded.role,
        userId: decoded.userId
    };
};

const sessionNoticeForUnauthorized = (code) => {
    if (code === 'AUTH_SESSION_EXPIRED') {
        return 'Sua sessão expirou. Faça login novamente.';
    }
    return 'Sua sessão foi encerrada ou revogada. Faça login novamente.';
};

export const AuthProvider = ({ children }) => {
    const [user, setUser] = useState(null);
    const [sessionNotice, setSessionNotice] = useState('');
    const userRef = useRef(null);
    const tokenRef = useRef(null);
    // Não há restauração assíncrona: recarregar exige um novo login.

    const clearSessionNotice = useCallback(() => {
        setSessionNotice('');
    }, []);

    const expireSession = useCallback(({ message, clearStorage = true }) => {
        if (!userRef.current) return;
        userRef.current = null;
        tokenRef.current = null;
        if (clearStorage) {
            localStorage.removeItem('token');
        }
        setUser(null);
        setSessionNotice(message);
        toast.error(message, { id: SESSION_TOAST_ID });
    }, []);

    useEffect(() => {
        return setUnauthorizedHandler(({ code, token }) => {
            // O storage pode mudar antes de o evento de outra aba ser processado.
            if (!token || token !== tokenRef.current || token !== localStorage.getItem('token')) return;
            expireSession({
                message: sessionNoticeForUnauthorized(code),
                clearStorage: true
            });
        });
    }, [expireSession]);

    useEffect(() => {
        if (typeof window === 'undefined') return undefined;

        const handleStorage = (event) => {
            if (event.key !== null && event.key !== 'token') return;
            if (!userRef.current) return;

            if (!event.newValue) {
                expireSession({
                    message: 'Sua sessão foi encerrada em outra aba. Faça login novamente.',
                    clearStorage: false
                });
                return;
            }

            try {
                const nextUser = buildUserFromToken(event.newValue);
                if (nextUser.userId && nextUser.userId === userRef.current.userId) {
                    tokenRef.current = event.newValue;
                    userRef.current = nextUser;
                    setUser(nextUser);
                    return;
                }
            } catch {
                // Token inválido gravado em outra aba encerra a sessão local sem apagar o storage da outra aba.
            }

            expireSession({
                message: 'Outra conta iniciou sessão em outra aba. Faça login novamente se desejar continuar aqui.',
                clearStorage: false
            });
        };

        window.addEventListener('storage', handleStorage);
        return () => window.removeEventListener('storage', handleStorage);
    }, [expireSession]);

    const login = async (username, password) => {
        try {
            const response = await api.post('/auth/login', { username, password });
            const { token, user: loggedUser } = response.data;

            localStorage.setItem('token', token);

            const nextUser = buildUserFromToken(token);
            tokenRef.current = token;
            userRef.current = nextUser;
            setSessionNotice('');
            setUser(nextUser);

            toast.success(`Bem-vindo, ${loggedUser.username}!`);
            return true;
        } catch (error) {
            console.error('Login error', error);
            toast.error(error.response?.data?.message || 'Erro ao realizar login');
            return false;
        }
    };

    const logout = () => {
        const tokenToRevoke = localStorage.getItem('token');
        localStorage.removeItem('token');
        userRef.current = null;
        tokenRef.current = null;
        setSessionNotice('');
        setUser(null);

        if (tokenToRevoke) {
            Promise.resolve(
                api.post('/auth/logout', null, {
                    headers: { Authorization: `Bearer ${tokenToRevoke}` },
                    skipAuthHandling: true
                })
            ).catch(() => {});
        }

        toast('Você saiu do sistema.', { icon: '👋' });
    };

    const registerUser = async (userData) => {
        try {
            await api.post('/auth/register', userData);
            toast.success('Usuário criado com sucesso!');
            return true;
        } catch (error) {
            toast.error(error.response?.data?.message || 'Erro ao criar usuário');
            return false;
        }
    };

    return (
        <AuthContext.Provider value={{
            user,
            loading: false,
            sessionNotice,
            clearSessionNotice,
            login,
            logout,
            registerUser
        }}>
            {children}
        </AuthContext.Provider>
    );
};
