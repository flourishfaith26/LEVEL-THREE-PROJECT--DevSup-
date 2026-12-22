import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Auth0Provider } from '@auth0/auth0-react';
import App from './App.jsx';
import './index.css';
import { globalStyles } from './stitches.config.js';
import { attemptChunkReload } from './utils/lazyWithRetry.js';

globalStyles();

// Automatically reload once when Vite fails to load a stale chunk hash after a new deploy
window.addEventListener('vite:preloadError', (event) => {
  event.preventDefault();
  attemptChunkReload('vite-preload');
});

createRoot(document.getElementById('root')).render(
    <App />
);
