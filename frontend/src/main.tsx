import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import App from './App';
import { AuthProvider } from './components/AuthProvider';
import { createQueryClient } from './lib/queryClient';
import './index.css';

// Reads retry on no answer or a 5xx; writes never retry (lib/queryClient.ts).
const queryClient = createQueryClient();

// "Back" from another site can bring this page back exactly as it was left, from the browser's
// memory: with the cache and the token of whoever used it then, though they may have logged out
// since. `persisted` says that happened; a real page load asks who is logged in now.
window.addEventListener('pageshow', (event) => {
  if (event.persisted) {
    window.location.reload();
  }
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <AuthProvider>
          <App />
        </AuthProvider>
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);
