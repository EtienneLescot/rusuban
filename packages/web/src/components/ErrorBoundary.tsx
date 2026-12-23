import { Component, type ErrorInfo, type ReactNode } from "react";

interface ErrorBoundaryProps {
	resetKey: string;
	onReset?: () => void;
	children: ReactNode;
}

interface ErrorBoundaryState {
	error: Error | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
	state: ErrorBoundaryState = { error: null };

	static getDerivedStateFromError(error: Error): ErrorBoundaryState {
		return { error };
	}

	componentDidUpdate(prevProps: ErrorBoundaryProps) {
		if (prevProps.resetKey !== this.props.resetKey && this.state.error) {
			this.setState({ error: null });
		}
	}

	componentDidCatch(error: Error, info: ErrorInfo) {
		console.error("[rusuban-web] render boundary caught error:", error, info.componentStack);
	}

	render() {
		if (this.state.error) {
			return (
				<section className="card-panel" role="alert" style={{ maxWidth: 640 }}>
					<div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
						<span className="tag red">Erreur d&apos;affichage</span>
						<strong style={{ color: "var(--text-hi)" }}>
							Cette vue a rencontré un état inattendu
						</strong>
					</div>
					<p style={{ margin: "0 0 12px", color: "var(--text-2)", fontSize: 12.5 }}>
						{this.state.error.message}
					</p>
					<div style={{ display: "flex", gap: 8 }}>
						<button
							type="button"
							className="btn btn-primary btn-sm"
							onClick={() => {
								this.setState({ error: null });
								this.props.onReset?.();
							}}
						>
							Réessayer
						</button>
					</div>
				</section>
			);
		}
		return this.props.children;
	}
}
