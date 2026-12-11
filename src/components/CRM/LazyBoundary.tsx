import React from 'react';

interface LazyBoundaryState {
  hasError: boolean;
  errorMessage: string | null;
}

export class LazyBoundary extends React.Component<
  { children: React.ReactNode; label?: string },
  LazyBoundaryState
> {
  constructor(props: { children: React.ReactNode; label?: string }) {
    super(props);
    this.state = { hasError: false, errorMessage: null };
  }

  static getDerivedStateFromError(error: Error): LazyBoundaryState {
    return {
      hasError: true,
      errorMessage: error?.message || 'Unable to load workspace module.',
    };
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
              onClick={() => this.setState({ hasError: false, errorMessage: null })}
            >
              Retry Loading Section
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
