"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { Button, Input, Modal } from "@/shared/components";
import { translate } from "@/i18n/runtime";

const POLL_MS = 2000;
const MODES = [
  { id: "claude-login", label: "Claude login", hint: "claude auth login --claudeai" },
  { id: "setup-token", label: "Setup token", hint: "claude setup-token" },
];

export default function ClaudeCodeLoginModal({ isOpen, connection, onClose, onDone }) {
  const [mode, setMode] = useState("claude-login");
  const [runtime, setRuntime] = useState(null);
  const [job, setJob] = useState(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const notifiedRef = useRef(false);

  const post = useCallback(async (path, body) => {
    const res = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(data?.error || `Request failed (${res.status})`);
    return data;
  }, []);

  const refreshRuntime = useCallback(async () => {
    const res = await fetch("/api/claude-agent/status", { cache: "no-store" });
    const data = await res.json();
    setRuntime(data);
    return data;
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    setMode("claude-login");
    setJob(null);
    setCode("");
    setError("");
    notifiedRef.current = false;
    (async () => {
      try {
        const status = await refreshRuntime();
        if (status && !status.installed) await post("/api/claude-agent/install", {});
      } catch {
        setError(translate("Runtime status unavailable"));
      }
    })();
  }, [isOpen, refreshRuntime, post]);

  useEffect(() => {
    if (!isOpen || !runtime || runtime.installed) return undefined;
    const timer = setInterval(async () => {
      try {
        await refreshRuntime();
      } catch {}
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [isOpen, runtime, refreshRuntime]);

  useEffect(() => {
    if (!isOpen || !job?.running || !job.connectionId) return undefined;
    const timer = setInterval(async () => {
      try {
        const res = await fetch(`/api/claude-agent/login/status?connectionId=${encodeURIComponent(job.connectionId)}`, { cache: "no-store" });
        const data = await res.json();
        if (data && data.found !== false) setJob(data);
      } catch {}
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [isOpen, job]);

  useEffect(() => {
    if (!job?.signedIn || notifiedRef.current) return;
    notifiedRef.current = true;
    onDone?.();
    onClose?.();
  }, [job, onDone, onClose]);

  const start = async () => {
    setBusy(true);
    setError("");
    try {
      const data = await post("/api/claude-agent/login", { connectionId: connection?.id ?? null, mode });
      if (data && data.installed === false) {
        setError(translate("Claude Code runtime is not installed yet — installing it now, retry shortly"));
        await refreshRuntime();
      } else {
        setJob(data);
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const submit = async (event) => {
    event.preventDefault();
    const trimmed = code.trim();
    if (!trimmed || !job?.connectionId) return;
    setBusy(true);
    setError("");
    try {
      setJob(await post("/api/claude-agent/login/code", { connectionId: job.connectionId, code: trimmed }));
      setCode("");
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    setBusy(true);
    setError("");
    try {
      setJob(await post("/api/claude-agent/login/cancel", { connectionId: job.connectionId }));
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const cancelJobQuietly = async () => {
    if (!job?.connectionId) return;
    try {
      await post("/api/claude-agent/login/cancel", { connectionId: job.connectionId });
    } catch {}
  };

  const startOver = async () => {
    await cancelJobQuietly();
    setJob(null);
  };

  const close = () => {
    cancelJobQuietly();
    onClose();
  };

  const jobError = job?.error || error;
  const statusText = job
    ? job.signedIn
      ? translate("Signed in")
      : job.stopped
        ? translate("Cancelled")
        : job.timedOut
          ? translate("Timed out")
          : job.error
            ? translate("Sign-in failed")
            : translate("Waiting for Claude Code…")
    : null;

  const runtimeMissing = runtime !== null && !runtime.installed;

  return (
    <Modal isOpen={isOpen} onClose={close} title={translate("Sign in with Claude Code")} size="lg">
      <div className="flex flex-col gap-4">
        {runtime === null ? (
          <p className="text-sm text-muted">{translate("Checking the Claude Code runtime…")}</p>
        ) : runtimeMissing ? (
          <div className="flex flex-col items-start gap-2 rounded-md border border-line-strong bg-raise p-3">
            <p className="text-sm text-ink">
              {runtime.installing
                ? translate("Installing the Claude Code runtime…")
                : translate("Claude Code runtime is not installed — install it to sign in.")}
            </p>
            {!runtime.installing && (
              <Button
                size="sm"
                onClick={async () => {
                  try {
                    await post("/api/claude-agent/install", {});
                  } catch (err) {
                    setError(err.message);
                  }
                  await refreshRuntime();
                }}
              >
                {translate("Install")}
              </Button>
            )}
          </div>
        ) : !job ? (
          <>
            <p className="text-sm text-muted">{translate("Choose how Claude Code signs this connection in.")}</p>
            <div className="flex flex-col gap-2">
              {MODES.map((entry) => (
                <button
                  key={entry.id}
                  type="button"
                  onClick={() => setMode(entry.id)}
                  aria-pressed={mode === entry.id}
                  className={`flex flex-col items-start gap-0.5 rounded-md border px-3 py-2 text-left transition-colors ${
                    mode === entry.id ? "border-mark-line bg-raise" : "border-line-strong hover:bg-raise"
                  }`}
                >
                  <span className="text-sm font-medium text-ink">{translate(entry.label)}</span>
                  <code className="font-mono text-xs text-muted">{entry.hint}</code>
                </button>
              ))}
            </div>
            <Button onClick={start} loading={busy} icon="login" className="w-fit">
              {translate("Start sign-in")}
            </Button>
          </>
        ) : (
          <div className="flex flex-col gap-3">
            <p className="flex items-center gap-2 text-sm font-medium text-ink">
              {job.running && (
                <span aria-hidden="true" className="material-symbols-outlined animate-spin text-[16px] text-muted">progress_activity</span>
              )}
              {statusText}
            </p>
            {job.url && (
              <a
                href={job.url}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex w-fit items-center gap-1 text-sm font-medium text-ink underline underline-offset-[3px]"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[15px]">open_in_new</span>
                {translate("Open the sign-in page")}
              </a>
            )}
            {job.running && (
              <form onSubmit={submit} className="flex items-end gap-2">
                <Input
                  label={translate("Paste the code")}
                  value={code}
                  onChange={(event) => setCode(event.target.value)}
                  className="flex-1"
                />
                <Button type="submit" loading={busy} disabled={!code.trim()}>
                  {translate("Send code")}
                </Button>
              </form>
            )}
            {job.output && (
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md border border-line bg-raise p-3 font-mono text-[11px] leading-5 text-muted">
                {job.output}
              </pre>
            )}
            {jobError && <p className="text-xs text-danger">{translate(jobError)}</p>}
            {job.running ? (
              <Button variant="ghost" icon="stop" onClick={cancel} loading={busy} className="w-fit">
                {translate("Cancel sign-in")}
              </Button>
            ) : (
              <Button variant="secondary" onClick={startOver} className="w-fit">
                {translate("Start over")}
              </Button>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}

ClaudeCodeLoginModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  connection: PropTypes.shape({ id: PropTypes.string.isRequired }),
  onClose: PropTypes.func.isRequired,
  onDone: PropTypes.func,
};