"use client";

import { useCallback, useEffect, useState } from "react";
import Card from "@/shared/components/Card";
import Button from "@/shared/components/Button";
import { translate } from "@/i18n/runtime";

const INSTALL_POLL_MS = 3000;

const STATE_VIEWS = {
  installed: { dot: "bg-ok", label: "Installed" },
  installing: { dot: "bg-warning animate-pulse", label: "Installing…" },
  missing: { dot: "bg-muted", label: "Not installed" },
};

export default function ClaudeAgentCard() {
  const [status, setStatus] = useState(null);
  const [statusError, setStatusError] = useState("");
  const [installError, setInstallError] = useState("");
  const [installing, setInstalling] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch("/api/claude-agent/status", { cache: "no-store" });
      if (!res.ok) throw new Error(`status ${res.status}`);
      setStatus(await res.json());
      setStatusError("");
    } catch {
      setStatusError("Runtime status unavailable");
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const serverInstalling = Boolean(status?.installing);
  const poll = serverInstalling || (!status && statusError !== "");
  useEffect(() => {
    if (!poll) return;
    const timer = setInterval(refresh, INSTALL_POLL_MS);
    return () => clearInterval(timer);
  }, [poll, refresh]);

  const runInstall = useCallback(async (payload) => {
    setInstalling(true);
    setInstallError("");
    try {
      const res = await fetch("/api/claude-agent/install", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        setInstallError(data?.error || "Install failed");
      }
    } catch {
      setInstallError("Install failed");
    } finally {
      setInstalling(false);
    }
    await refresh();
  }, [refresh]);

  if (!status && !statusError && !installError) return null;

  const error = installError || statusError;
  const busy = installing || serverInstalling;
  const view = STATE_VIEWS[busy ? "installing" : status?.installed ? "installed" : "missing"];
  const logTail = String(status?.logTail || "").trim();
  const tested = status?.tested || null;
  const canUpdate = Boolean(status?.updateAvailable && status.latest);
  const canRollback = Boolean(tested && status?.chosenVersion && status.chosenVersion !== tested.highest);

  return (
    <Card
      title={translate("Claude Code runtime")}
      icon="smart_toy"
      subtitle={translate("OAuth claude connections are served by the Claude Agent SDK.")}
      action={
        <div className="flex flex-wrap items-center justify-end gap-2">
          {canUpdate && (
            <span className="inline-flex items-center gap-1.5">
              {status.latestUntested && (
                <span className="text-[11px] font-medium text-warning">{translate("untested")}</span>
              )}
              <Button size="sm" loading={busy} onClick={() => runInstall({ version: status.latest })}>
                {translate("Update")}
              </Button>
            </span>
          )}
          {canRollback && (
            <Button size="sm" variant="secondary" loading={busy} onClick={() => runInstall({ version: tested.highest })}>
              {translate("Roll back")}
            </Button>
          )}
          <Button size="sm" variant="secondary" icon="refresh" loading={busy} onClick={() => runInstall({ force: true })}>
            {status?.installed ? translate("Reinstall") : translate("Install")}
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-2.5">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
          <span className="inline-flex items-center gap-1.5 font-medium text-ink">
            <span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${view.dot}`} />
            {translate(view.label)}
          </span>
          {status?.installed && status.sdkVersion && (
            <span className="text-muted">{translate("SDK v")}{status.sdkVersion}</span>
          )}
          {status?.installed && status.claudeVersion && (
            <span className="text-muted">{`${translate("claude")} ${status.claudeVersion}`}</span>
          )}
          {canUpdate && (
            <span className="text-muted">{`${translate("latest v")}${status.latest}`}</span>
          )}
        </div>
        {error && <p className="text-xs text-danger">{translate(error)}</p>}
        {logTail && (
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md border border-line bg-raise p-3 font-mono text-[11px] leading-5 text-muted">
            {logTail}
          </pre>
        )}
      </div>
    </Card>
  );
}