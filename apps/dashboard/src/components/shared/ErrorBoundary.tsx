import { Component, type ErrorInfo, type ReactNode } from "react";
import { Button, ErrorState } from "@agency_hub_core/ui";

interface ErrorBoundaryProps {
  children: ReactNode;
  /** Going to another screen clears the error. */
  resetKey?: string;
}

interface ErrorBoundaryState {
  hasError: boolean;
}

/** A broken screen does not take the menu with it: this sits inside `<main>`. */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  componentDidUpdate(previous: ErrorBoundaryProps) {
    if (this.state.hasError && previous.resetKey !== this.props.resetKey) this.setState({ hasError: false });
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Unhandled error rendering dashboard:", error, info);
  }

  render() {
    if (!this.state.hasError) return this.props.children;
    return (
      <ErrorState
        className="ui-card"
        title="Не удалось открыть экран"
        action={<Button size="sm" onClick={() => window.location.reload()}>Перезагрузить</Button>}
      >
        Произошла ошибка интерфейса. Загрузите экран заново.
      </ErrorState>
    );
  }
}
