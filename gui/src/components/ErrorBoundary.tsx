import { Component, type ReactNode } from "react";
import { ChunkLoadError } from "../lib/chunk-recovery";
import { resetFailedLazyRoutes } from "../lib/retryable-lazy";
import { ChunkLoadNotice } from "./chunk-load-notice";

interface ErrorBoundaryProps {
  children: ReactNode;
  pageName: string;
  title: string;
  message: string;
  detailsLabel: string;
  reloadLabel: string;
  recoveryHref?: string;
  recoveryLabel?: string;
  recoveryNewTab?: boolean;
  onErrorCaught?: () => void;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export default class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }

  componentDidCatch() {
    this.props.onErrorCaught?.();
  }

  componentWillUnmount() {
    if (this.state.error) {
      resetFailedLazyRoutes();
    }
  }

  private reload = () => {
    resetFailedLazyRoutes();
    this.setState({ error: null });
  };

  render() {
    if (!this.state.error) return this.props.children;
    if (this.state.error instanceof ChunkLoadError) {
      return <ChunkLoadNotice pageName={this.props.pageName} reason={this.state.error.reason} onRetry={this.reload} />;
    }

    return (
      <section
        className="card"
        role="alert"
        style={{ maxWidth: 720, padding: "var(--space-6)" }}
      >
        <h2 style={{ margin: "0 0 var(--space-2)", fontSize: "var(--text-title)" }}>
          {this.props.pageName}: {this.props.title}
        </h2>
        <p className="muted" style={{ margin: "0 0 var(--space-4)" }}>
          {this.props.message}
        </p>
        <p style={{ margin: "0 0 var(--space-5)", overflowWrap: "anywhere" }}>
          <strong>{this.props.detailsLabel}:</strong> {this.state.error.message}
        </p>
        <div className="chunk-load-notice-actions">
          <button type="button" className="btn btn-primary" onClick={this.reload}>
            {this.props.reloadLabel}
          </button>
          {this.props.recoveryHref && this.props.recoveryLabel && (
            <a
              href={this.props.recoveryHref}
              target={this.props.recoveryNewTab ? "_blank" : undefined}
              rel={this.props.recoveryNewTab ? "noreferrer" : undefined}
            >
              {this.props.recoveryLabel}
            </a>
          )}
        </div>
      </section>
    );
  }
}
