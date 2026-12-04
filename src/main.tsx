import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import App from './App';
import { seedDatabase } from './db/schema';

// Seed platform settings placeholders on first run (idempotent).
void seedDatabase().catch((err) => {
  console.error('Account Pool: database seed failed', err);
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
