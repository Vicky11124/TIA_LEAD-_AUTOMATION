import React from 'react';
import ReactDOM from 'react-dom/client';
import axios from 'axios';
import './index.css';
import App from './App';

const apiBaseUrl = (process.env.REACT_APP_API_URL || '').trim().replace(/\/+$/, '');
if (apiBaseUrl) {
  axios.defaults.baseURL = apiBaseUrl;
}

// Guard against static SPA hosts (e.g. Vercel) rewriting /api/* to index.html with HTTP 200
axios.interceptors.response.use((response) => {
  const url = String(response.config?.url || '');
  const contentType = String(response.headers?.['content-type'] || '').toLowerCase();
  if (
    url.includes('/api/') &&
    (contentType.includes('text/html') ||
      (typeof response.data === 'string' && /^\s*<(?:!doctype|html)/i.test(response.data)))
  ) {
    return Promise.reject(
      new Error('Backend API unavailable at this origin (received HTML instead of JSON). Start the backend server or configure REACT_APP_API_URL.')
    );
  }
  return response;
});

const root = ReactDOM.createRoot(
  document.getElementById('root') as HTMLElement
);
root.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
