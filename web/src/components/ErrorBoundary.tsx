import { Component, type ErrorInfo, type ReactNode } from 'react';
import { RefreshCw } from 'lucide-react';

interface Props { children: ReactNode; fallback?: ReactNode }
interface State { error: Error | null }

export default class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[ErrorBoundary]', error, info);
  }

  render() {
    if (this.state.error) {
      if (this.props.fallback) return this.props.fallback;
      return (
        <div style={{
          padding: '2rem', background: 'var(--danger-soft)', border: '1px solid #fca5a5',
          borderRadius: 10, margin: '1rem', color: 'var(--danger)',
        }}>
          <strong>Something went wrong.</strong>
          <pre style={{ fontSize: '.8125rem', marginTop: '.5rem', whiteSpace: 'pre-wrap' }}>
            {this.state.error.message}
          </pre>
          <button
            onClick={() => this.setState({ error: null })}
            style={{
              marginTop: '.75rem', cursor: 'pointer', display: 'flex', alignItems: 'center',
              gap: 6, background: 'var(--danger)', border: 'none', borderRadius: 6,
              color: '#fff', padding: '.5rem 1rem', fontWeight: 600,
            }}
          >
            <RefreshCw size={14} /> Try again
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
