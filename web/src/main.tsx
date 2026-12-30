import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/global.css';
import App from './App';
import { initSentry } from './lib/sentry';

// Initialise Sentry before the first render.
// When VITE_SENTRY_DSN is unset (local dev), this is a no-op.
initSentry();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
