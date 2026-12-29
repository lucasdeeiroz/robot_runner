import React from "react";
import "./i18n/config";
import ReactDOM from "react-dom/client";
import App from "./App";
import { SettingsProvider } from "@/lib/settings";
import { AuthProvider } from "./lib/authStore";
import { CloudSyncProvider } from "./lib/cloudSync/CloudSyncProvider";

window.addEventListener("error", (event) => {
  console.error("Fatal Startup Error:", event.message, "at", event.filename, ":", event.lineno);
});
window.addEventListener("unhandledrejection", (event) => {
  console.error("Unhandled Promise Rejection:", event.reason);
});

class GlobalErrorBoundary extends React.Component<{ children: React.ReactNode }, { hasError: boolean, error: Error | null }> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, error: null };
  }
  static getDerivedStateFromError(error: Error) {
    return { hasError: true, error };
  }
  render() {
    if (this.state.hasError) {
      return (
        <div style={{ padding: 20, color: 'red', fontFamily: 'monospace', background: '#222', height: '100vh', width: '100vw' }}>
          <h2>Application Crashed</h2>
          <pre style={{ whiteSpace: 'pre-wrap' }}>{this.state.error?.toString()}</pre>
          <pre style={{ whiteSpace: 'pre-wrap', marginTop: 10 }}>{this.state.error?.stack}</pre>
        </div>
      );
    }
    return this.props.children;
  }
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <GlobalErrorBoundary>
    <SettingsProvider>
      <AuthProvider>
        <CloudSyncProvider>
          <App />
        </CloudSyncProvider>
      </AuthProvider>
    </SettingsProvider>
  </GlobalErrorBoundary>,
);

