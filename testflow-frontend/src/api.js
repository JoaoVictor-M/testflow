import axios from 'axios';

// O '/api' é a "chave" que o nginx.conf procura.
// Em produção (docker-compose), ele vai usar /api
// Em dev (npm run dev), ele vai usar a VITE_API_URL
const API_URL = import.meta.env.VITE_API_URL || '/api';

const PUBLIC_AUTH_PATHS = [
  '/auth/login',
  '/auth/logout',
  '/auth/forgot-password',
  '/auth/reset-password',
  '/auth/validate-reset-token',
];

let unauthorizedHandler = null;

export const setUnauthorizedHandler = (handler) => {
  unauthorizedHandler = handler;
  return () => {
    if (unauthorizedHandler === handler) {
      unauthorizedHandler = null;
    }
  };
};

const isPublicAuthRequest = (url = '') => {
  const normalized = String(url).replace(/^\/api(?=\/)/, '');
  return PUBLIC_AUTH_PATHS.some(
    (path) => normalized === path || normalized.startsWith(`${path}/`) || normalized.startsWith(`${path}?`)
  );
};

const api = axios.create({
  baseURL: API_URL
});

// Adiciona o token em todas as requisições
api.interceptors.request.use((config) => {
  const token = localStorage.getItem('token');
  if (token && !config.headers?.Authorization) {
    config.headers = config.headers || {};
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

api.interceptors.response.use(
  (response) => response,
  (error) => {
    const status = error?.response?.status;
    const config = error?.config || {};

    if (
      status === 401 &&
      !config.skipAuthHandling &&
      !isPublicAuthRequest(config.url) &&
      typeof unauthorizedHandler === 'function'
    ) {
      unauthorizedHandler({
        status,
        token: config.headers?.get?.('Authorization')?.match(/^Bearer (.+)$/i)?.[1],
        code: error.response?.data?.code,
        message: error.response?.data?.message,
      });
    }

    return Promise.reject(error);
  }
);

export default api;
