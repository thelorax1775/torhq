import { Component, type ErrorInfo, type ReactNode } from "react";
import { Button, Card } from "./ui.js";

interface Props { children: ReactNode }
interface State { error: Error | null }

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // eslint-disable-next-line no-console
    console.error("[TorHQ] render failed:", error, info.componentStack);
  }

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <Card title="This page failed to render" icon="alert">
        <div className="stack">
          <p className="muted small">
            Something in the data this page received was not what it expected. The rest of TorHQ is
            unaffected — pick another page from the sidebar, or reload once the cause is fixed.
          </p>
          <pre className="mono small break">{error.message}</pre>
          <div className="row">
            <Button icon="refresh" onClick={() => this.setState({ error: null })}>Try again</Button>
            <Button variant="ghost" onClick={() => window.location.reload()}>Reload TorHQ</Button>
          </div>
        </div>
      </Card>
    );
  }
}
