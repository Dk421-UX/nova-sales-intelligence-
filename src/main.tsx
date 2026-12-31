import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App.tsx';
import './index.css';

const CHUNK_RELOAD_GUARD_KEY = 'viyaan_chunk_reload_once';

function triggerOnceChunkRecovery(prevent?: () => void) {
  try {
    if (!sessionStorage.getItem(CHUNK_RELOAD_GUARD_KEY)) {
      sessionStorage.setItem(CHUNK_RELOAD_GUARD_KEY, String(Date.now()));
      prevent?.();
      window.location.reload();
    }
  } catch {
    // Ignore storage access errors in restricted private browsing modes
  }
}

function sanitizeUiErrorMessage(rawMessage: unknown): string {
  const text = typeof rawMessage === 'string' ? rawMessage.trim() : '';
  if (!text) return 'An unexpected application error occurred. Please reload to continue.';
  const looksInternal =
    /sqlite|postgres|syntax error|undefined is not|cannot read properties|chunkloaderror|loading chunk|failed to fetch dynamically imported module|\/api\/|bearer\s+/i.test(
      text
    );
  if (looksInternal || text.length > 220) {
    return 'Something went wrong while rendering this view. Please reload the page to recover.';
  }
  return text;
}

// Recover gracefully (at most once per session) if a deployment replaced hashed JS/CSS chunks
window.addEventListener('vite:preloadError', event => {
  triggerOnceChunkRecovery(() => event.preventDefault());
});

// Safe global unhandled promise rejection handler (auto-recovers chunk drift once; never leaks secrets)
window.addEventListener('unhandledrejection', event => {
  const reasonMsg =
    event.reason instanceof Error
      ? event.reason.message
      : typeof event.reason === 'string'
        ? event.reason
        : '';
  if (/failed to fetch dynamically imported module|importing a module script failed|chunkloaderror/i.test(reasonMsg)) {
    triggerOnceChunkRecovery(() => event.preventDefault());
  }
});

class RootErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { hasError: boolean; message: string }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: Error) {
    return {
      hasError: true,
      message: sanitizeUiErrorMessage(error?.message),
    };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div
          role="alert"
          style={{
            minHeight: '100vh',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '2rem',
            background: '#0a0d12',
            color: '#f8fafc',
            fontFamily: 'system-ui, -apple-system, sans-serif',
          }}
        >
          <div
            style={{
              maxWidth: '480px',
              width: '100%',
              background: '#111827',
              border: '1px solid rgba(239, 68, 68, 0.35)',
              borderRadius: '12px',
              padding: '1.5rem',
            }}
          >
            <h1 style={{ fontSize: '1.15rem', margin: '0 0 0.5rem 0', color: '#fca5a5' }}>
              Unable to render application
            </h1>
            <p style={{ fontSize: '0.9rem', color: '#cbd5e1', margin: '0 0 1rem 0' }}>
              {this.state.message}
            </p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              style={{
                padding: '0.55rem 1rem',
                borderRadius: '8px',
                border: '1px solid rgba(148, 163, 184, 0.3)',
                background: '#1e293b',
                color: '#f8fafc',
                cursor: 'pointer',
              }}
            >
              Reload Application
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <RootErrorBoundary>
      <App />
    </RootErrorBoundary>
  </React.StrictMode>
);
