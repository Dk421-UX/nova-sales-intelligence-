import React from 'react';

interface LazyBoundaryState {
  hasError: boolean;
  errorMessage: string | null;
  isChunkError: boolean;
}

function isDynamicChunkLoadError(error: Error | null | undefined): boolean {
  const msg = String(error?.message || '');
  return /Failed to fetch dynamically imported module|Importing a module script failed|Loading chunk|ChunkLoadError/i.test(msg);
}

export class LazyBoundary extends React.Component<
  { children: React.ReactNode; label?: string; resetKey?: string },
  LazyBoundaryState
> {
  constructor(props: { children: React.ReactNode; label?: string; resetKey?: string }) {
    super(props);
    this.state = { hasError: false, errorMessage: null, isChunkError: false };
  }

  static getDerivedStateFromError(error: Error): LazyBoundaryState {
    return {
      hasError: true,
      errorMessage: error?.message || 'Unable to load workspace module.',
      isChunkError: isDynamicChunkLoadError(error),
    };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error(`[LazyBoundary:${this.props.label || 'section'}] Render error:`, error, info.componentStack);
  }

  componentDidUpdate(prevProps: { resetKey?: string }) {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, errorMessage: null, isChunkError: false });
    }
  }

  render() {
    if (this.state.hasError) {
      return (
        <div
          role="alert"
          style={{
            background: 'var(--bg-surface)',
            border: '1px solid rgba(239, 68, 68, 0.35)',
            borderRadius: 'var(--radius-md)',
            padding: '1.25rem',
            display: 'flex',
            flexDirection: 'column',
            gap: '0.65rem',
          }}
        >
          <strong style={{ color: '#fca5a5' }}>
            Unable to load {this.props.label || 'this workspace section'}
          </strong>
          <div style={{ fontSize: '0.84rem', color: 'var(--text-secondary)' }}>
            {this.state.errorMessage}
          </div>
          <div>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => {
                if (this.state.isChunkError) {
                  window.location.reload();
                } else {
                  this.setState({ hasError: false, errorMessage: null, isChunkError: false });
                }
              }}
            >
              {this.state.isChunkError ? 'Reload Latest Version' : 'Retry Loading Section'}
            </button>
          </div>
        </div>
      );
    }

    return (
      <React.Suspense
        fallback={
          <div
            aria-busy="true"
            style={{
              background: 'var(--bg-surface)',
              border: '1px solid var(--border-subtle)',
              borderRadius: 'var(--radius-md)',
              padding: '1.5rem',
              color: 'var(--text-muted)',
              fontSize: '0.88rem',
            }}
          >
            Loading {this.props.label || 'workspace'}…
          </div>
        }
      >
        {this.props.children}
      </React.Suspense>
    );
  }
}
