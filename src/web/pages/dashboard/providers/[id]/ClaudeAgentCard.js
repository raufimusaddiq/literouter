"use client";

import { useCallback, useEffect, useState } from "react";
import Card from "@/shared/components/Card";
import Button from "@/shared/components/Button";

const INSTALL_POLL_MS = 3000;
const LOG_LINES = 8;

const STATE_VIEWS = {
  installed: { dot: "bg-ok", label: "Installed" },
  installing: { dot: "bg-warning animate-pulse", label: "Installing…" },
  missing: { dot: "bg-muted", label: "Not installed" },
};

export default function ClaudeAgentCard() {
  const [status, setStatus] = useState(null);
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    const res = await fetch("/api/claude-agent/status", { cache: "no-store" });
    if (res.ok) setStatus(await res.json());
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const serverInstalling = Boolean(status?.installing);
  useEffect(() => {
    if (!serverInstalling) return;
    const timer = setInterval(refresh, INSTALL_POLL_MS);
    return () => clearInterval(timer);
  }, [serverInstalling, refresh]);

  const install = useCallback(async () => {
    setInstalling(true);
    setError("");
    try {
      const res = await fetch("/api/claude-agent/install", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ force: true }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        setError(data?.error || "Install failed");
      }
      await refresh();
    } catch {
      setError("Install failed");
    } finally {
      setInstalling(false);
    }
  }, [refresh]);

  if (!status) return null;

  const busy = installing || Boolean(status.installing);
  const view = STATE_VIEWS[busy ? "installing" : status.installed ? "installed" : "missing"];
  const logLines = String(status.logTail || "").split("\n").filter(Boolean).slice(-LOG_LINES);

  return (
    <Card
      title="Claude Code runtime"
      icon="smart_toy"
      subtitle="OAuth claude connections are served by the Claude Agent SDK."
      action={
        <Button size="sm" variant="secondary" icon="refresh" loading={busy} onClick={install}>
          {status.installed ? "Reinstall" : "Install"}
        </Button>
      }
    >
      <div className="flex flex-col gap-2.5">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
          <span className="inline-flex items-center gap-1.5 font-medium text-ink">
            <span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${view.dot}`} />
            {view.label}
          </span>
          {status.installed && status.sdkVersion && (
            <span className="text-muted">SDK v{status.sdkVersion}</span>
          )}
          {status.installed && status.claudeVersion && (
            <span className="text-muted">claude {status.claudeVersion}</span>
          )}
        </div>
        {error && <p className="text-xs text-danger">{error}</p>}
        {logLines.length > 0 && (
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md border border-line bg-raise p-3 font-mono text-[11px] leading-5 text-muted">
            {logLines.join("\n")}
          </pre>
        )}
      </div>
    </Card>
  );
}