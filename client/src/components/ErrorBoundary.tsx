import { Component, type ErrorInfo, type ReactNode } from 'react';
import { logger } from '../utils/logger';

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
}

export default class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    logger.error('Uncaught render error:', error, info.componentStack);
  }

  handleReload = (): void => {
    window.location.reload();
  };

  render(): ReactNode {
    if (this.state.hasError) {
      return (
        <main className="route-loading">
          <div role="alert" className="error-boundary-fallback">
            <h1>Something went wrong</h1>
            <p>
              This page failed to load. Reloading usually resolves the issue, especially after a new
              site update.
            </p>
            <button type="button" className="primary-btn" onClick={this.handleReload}>
              Reload Page
            </button>
          </div>
        </main>
      );
    }

    return this.props.children;
  }
}
