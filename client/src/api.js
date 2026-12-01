import axios from 'axios';

const api = axios.create({ baseURL: '/api' });

api.interceptors.request.use((config) => {
  const token = localStorage.getItem('token');
  if (token) config.headers.Authorization = `Bearer ${token}`;
  return config;
});

api.interceptors.response.use(
  (r) => r,
  (err) => {
    if (err.response?.status === 401) {
      localStorage.removeItem('token');
      // 账户到期被退出时，把原因带到登录页显示
      if (err.response.data?.expired) {
        try { sessionStorage.setItem('logoutReason', err.response.data.error); } catch {}
        window.dispatchEvent(new CustomEvent('logout-reason', { detail: err.response.data.error })); // 已在登录页时直接显示
      }
      if (!location.pathname.startsWith('/login')) location.href = '/login';
    }
    return Promise.reject(err);
  }
);

export default api;
