"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import PropTypes from "prop-types";
import { Modal, Button, Card, Input } from "@/shared/components";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import { matchesOAuthState } from "@/shared/utils/oauthCallback";

export default function OAuthModal({ isOpen, provider, providerInfo, onSuccess, onClose, oauthMeta, idcConfig, reconnectConnectionId }) {
  const [step, setStep] = useState("waiting");
  const [authData, setAuthData] = useState(null);
  const [callbackUrl, setCallbackUrl] = useState("");
  const [manualSubmitting, setManualSubmitting] = useState(false);
  const [error, setError] = useState(null);
  const [isDeviceCode, setIsDeviceCode] = useState(false);
  const [deviceData, setDeviceData] = useState(null);
  const [polling, setPolling] = useState(false);
  const popupRef = useRef(null);
  const pollingAbortRef = useRef(false);
  const pollingControllerRef = useRef(null);
  const startupControllerRef = useRef(null);
  const flowGenerationRef = useRef(0);
  const openedRef = useRef(false);
  const flowRef = useRef({ proxyStarted: false, proxyProvider: null, stopSent: false });
  const onSuccessRef = useRef(onSuccess);
  const onCloseRef = useRef(onClose);
  const isOpenRef = useRef(isOpen);
  const startOAuthFlowRef = useRef(null);
  const { copied, copy } = useCopyToClipboard();

  const [placeholderUrl] = useState(() =>
    typeof window === "undefined" ? "/callback?code=..." : `${window.location.origin}/callback?code=...`
  );
  const callbackProcessedRef = useRef(false);

  const cancelFlow = useCallback(() => {
    flowGenerationRef.current += 1;
    pollingAbortRef.current = true;
    pollingControllerRef.current?.abort();
    startupControllerRef.current?.abort();
  }, []);

  const exchangeTokens = useCallback(async (code, state, extraMeta) => {
    if (!authData) return;
    try {
      if (provider === "antigravity" && !matchesOAuthState(authData.state, state)) {
        throw new Error("Callback belongs to a different login attempt; use the latest authorization URL");
      }
      if (callbackProcessedRef.current) return;
      callbackProcessedRef.current = true;
      const meta = { ...(oauthMeta || {}), ...(extraMeta || {}) };
      const res = await fetch(`/api/oauth/${provider}/exchange`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code,
          redirectUri: authData.redirectUri,
          codeVerifier: authData.codeVerifier,
          state,
          ...(authData.systemId ? { systemId: authData.systemId } : {}),
          ...(Object.keys(meta).length ? { meta } : {}),
          ...(reconnectConnectionId ? { reconnectConnectionId } : {}),
        }),
      });

      const data = await res.json();
      if (!res.ok) throw new Error(data.error);

      setStep("success");
      onSuccessRef.current?.();
    } catch (err) {
      setError(err.message);
      setStep("error");
    }
  }, [authData, provider, oauthMeta, reconnectConnectionId]);

  const completeXaiManualCode = useCallback(async (code) => {
    if (!authData?.state) return;
    try {
      const res = await fetch("/api/oauth/xai/manual-code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, state: authData.state }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);

      setStep("success");
      onSuccessRef.current?.();
    } catch (err) {
      setError(err.message);
      setStep("error");
    }
  }, [authData]);

  const startPolling = useCallback(async (deviceCode, codeVerifier, interval, extraData, deadlineMs, generation) => {
    if (flowGenerationRef.current !== generation || !isOpenRef.current || pollingAbortRef.current) return;
    pollingControllerRef.current?.abort();
    const controller = new AbortController();
    pollingControllerRef.current = controller;
    const active = () => flowGenerationRef.current === generation && isOpenRef.current && !pollingAbortRef.current && !controller.signal.aborted;
    const stale = () => flowGenerationRef.current !== generation;
    setPolling(true);
    const startedAt = Date.now();
    const deadline = startedAt + (Number.isFinite(deadlineMs) && deadlineMs > 0 ? deadlineMs : 120_000);

    while (Date.now() < deadline) {
      if (stale()) return;
      if (!active()) {
        console.log("[OAuthModal] Polling aborted");
        setPolling(false);
        return;
      }

      await new Promise((resolve) => {
        let timer = null;
        const finish = () => {
          controller.signal.removeEventListener("abort", onAbort);
          resolve();
        };
        const onAbort = () => {
          if (timer) clearTimeout(timer);
          finish();
        };
        timer = setTimeout(finish, interval * 1000);
        controller.signal.addEventListener("abort", onAbort, { once: true });
        if (controller.signal.aborted) onAbort();
      });

      if (stale()) return;
      if (!active()) {
        console.log("[OAuthModal] Polling aborted after sleep");
        setPolling(false);
        return;
      }

      try {
        const res = await fetch(`/api/oauth/${provider}/poll`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ deviceCode, codeVerifier, extraData, ...(reconnectConnectionId ? { reconnectConnectionId } : {}) }),
          signal: controller.signal,
        });

        const data = await res.json();

        if (stale()) return;
        if (!active()) {
          setPolling(false);
          return;
        }

        if (data.success) {
          pollingAbortRef.current = true;
          setStep("success");
          setPolling(false);
          onSuccessRef.current?.();
          return;
        }

        if (data.error === "expired_token" || data.error === "access_denied") {
          throw new Error(data.errorDescription || data.error);
        }

        if (data.error === "slow_down") {
          interval = Math.min(interval + 5, 30);
        }
      } catch (err) {
        if (stale()) return;
        if (pollingAbortRef.current || controller.signal.aborted || err?.name === "AbortError") {
          setPolling(false);
          return;
        }
        setError(err.message);
        setStep("error");
        setPolling(false);
        return;
      }
    }

    if (stale()) return;
    if (!active()) {
      setPolling(false);
      return;
    }
    setError("Authorization timeout");
    setStep("error");
    setPolling(false);
  }, [provider, reconnectConnectionId]);

  const stopOwnedProxy = useCallback(() => {
    const flow = flowRef.current;
    if (flow.proxyStarted && !flow.stopSent && flow.proxyProvider) {
      flow.stopSent = true;
      fetch(`/api/oauth/${flow.proxyProvider}/stop-proxy`).catch(() => {});
    }
  }, []);

  const startProxyFlow = useCallback(async (providerId, generation, signal) => {
    const active = () => flowGenerationRef.current === generation && isOpenRef.current && !signal.aborted;
    const startRes = await fetch(`/api/oauth/${providerId}/start-proxy`, { signal });
    const startData = await startRes.json();
    if (!startRes.ok || !startData.success || !startData.callbackUrl) {
      throw new Error(startData.reason || startData.error || `Failed to start ${providerId} callback server`);
    }
    if (!active()) {
      fetch(`/api/oauth/${providerId}/stop-proxy`).catch(() => {});
      return;
    }
    flowRef.current = { proxyStarted: true, proxyProvider: providerId, stopSent: false, generation };
    const authorizeUrl = new URL(`/api/oauth/${providerId}/authorize`, window.location.origin);
    authorizeUrl.searchParams.set("redirect_uri", startData.callbackUrl);
    const authRes = await fetch(authorizeUrl, { signal });
    const authData = await authRes.json();
    if (!active()) {
      if (flowRef.current.generation === generation) stopOwnedProxy();
      return;
    }
    if (!authRes.ok) {
      stopOwnedProxy();
      throw new Error(authData.error);
    }
    const regBody = { state: authData.state };
    if (authData.codeVerifier) regBody.codeVerifier = authData.codeVerifier;
    if (authData.systemId) regBody.systemId = authData.systemId;
    const regRes = await fetch(`/api/oauth/${providerId}/register-session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(regBody),
      signal,
    });
    let regData = null;
    try {
      regData = await regRes.json();
    } catch (err) {
      if (!active()) return;
      console.error("Session registration returned no JSON:", err);
      regData = null;
    }
    if (!active()) {
      if (flowRef.current.generation === generation) stopOwnedProxy();
      return;
    }
    if (!regRes.ok || regData?.success === false) {
      stopOwnedProxy();
      throw new Error(regData?.error || "Failed to register login session; please retry");
    }
    if (!isOpenRef.current) return;
    setAuthData({ ...authData, proxyProvider: providerId });
    setStep("waiting");
    popupRef.current = window.open(authData.authUrl, "oauth_popup", "width=600,height=700");
    if (!popupRef.current) setStep("input");
  }, [stopOwnedProxy]);

  const startOAuthFlow = async () => {
    if (!provider) return;
    flowGenerationRef.current += 1;
    const generation = flowGenerationRef.current;
    pollingAbortRef.current = false;
    pollingControllerRef.current?.abort();
    startupControllerRef.current?.abort();
    stopOwnedProxy();
    flowRef.current = { proxyStarted: false, proxyProvider: null, stopSent: false };
    const controller = new AbortController();
    startupControllerRef.current = controller;
    const active = () => flowGenerationRef.current === generation && isOpenRef.current && !controller.signal.aborted;
    try {
      setError(null);
      setAuthData(null);
      setCallbackUrl("");
      setManualSubmitting(false);
      setPolling(false);
      callbackProcessedRef.current = false;

      if (provider === "zed") {
        await startProxyFlow(provider, generation, controller.signal);
        return;
      }

      const deviceCodeProviders = [
        "github",
        "kiro",
        "kimi",
        "kimi-coding",
        "kilocode",
        "codebuddy-cn",
        "codebuddy-intl",
        "qoder",
        "grok-cli",
        "opencode-go",
      ];
      if (deviceCodeProviders.includes(provider)) {
        setIsDeviceCode(true);
        setStep("waiting");

        const deviceCodeUrl = new URL(`/api/oauth/${provider}/device-code`, window.location.origin);
        if (provider === "kiro" && idcConfig?.startUrl) {
          deviceCodeUrl.searchParams.set("start_url", idcConfig.startUrl);
          if (idcConfig.region) {
            deviceCodeUrl.searchParams.set("region", idcConfig.region);
          }
          deviceCodeUrl.searchParams.set("auth_method", "idc");
        }
        const res = await fetch(deviceCodeUrl.toString(), { signal: controller.signal });
        const data = await res.json();
        if (!active()) return;
        if (!res.ok) throw new Error(data.error);

        setDeviceData(data);

        const verifyUrl = data.verification_uri_complete || data.verification_uri;
        if (!active()) return;
        if (verifyUrl) window.open(verifyUrl, "_blank", "noopener,noreferrer");

        const extraData = provider === "kiro"
          ? {
              _clientId: data._clientId,
              _clientSecret: data._clientSecret,
              _region: data._region,
              _authMethod: data._authMethod,
              _startUrl: data._startUrl,
            }
          : provider === "qoder"
          ? {
              _qoderNonce: data._qoderNonce,
              _qoderMachineId: data._qoderMachineId,
              _qoderVerifier: data.codeVerifier,
            }
          : (provider === "kimi" || provider === "kimi-coding")
          ? { _kimiDeviceId: data._kimiDeviceId }
          : null;
        startPolling(
          data.device_code,
          data.codeVerifier,
          data.interval || 5,
          extraData,
          Number.isFinite(data.expires_in) && data.expires_in > 0
            ? data.expires_in * 1000
            : undefined,
          generation,
        );
        return;
      }

      const LOOPBACK_CALLBACKS = {
        chatgpt: "http://127.0.0.1:1455/auth/callback",
        "chatgpt-usage": "http://localhost:1455/auth/callback",
        xai: "http://127.0.0.1:56121/callback",
      };
      const PROXY_PROVIDERS = new Set(["chatgpt", "chatgpt-usage", "xai"]);

      const appPort = window.location.port || (window.location.protocol === "https:" ? "443" : "80");
      let redirectUri = LOOPBACK_CALLBACKS[provider] || `http://localhost:${appPort}/callback`;

      const authorizeUrl = new URL(`/api/oauth/${provider}/authorize`, window.location.origin);
      authorizeUrl.searchParams.set("redirect_uri", redirectUri);
      if ((provider === "chatgpt" || provider === "chatgpt-usage") && reconnectConnectionId) {
        authorizeUrl.searchParams.set("reconnect_connection_id", reconnectConnectionId);
      }
      if (oauthMeta) {
        Object.entries(oauthMeta).forEach(([k, v]) => { if (v) authorizeUrl.searchParams.set(k, v); });
      }
      const res = await fetch(authorizeUrl.toString(), { signal: controller.signal });
      const data = await res.json();
      if (!active()) return;
      if (!res.ok) throw new Error(data.error);

      redirectUri = data.redirectUri || redirectUri;

      let proxyActive = false;
      let proxyServerSide = false;
      if (PROXY_PROVIDERS.has(provider)) {
        try {
          const proxyUrl = new URL(`/api/oauth/${provider}/start-proxy`, window.location.origin);
          proxyUrl.searchParams.set("app_port", appPort);
          proxyUrl.searchParams.set("state", data.state);
          if (data.codeVerifier) proxyUrl.searchParams.set("code_verifier", data.codeVerifier);
          proxyUrl.searchParams.set("redirect_uri", redirectUri);
          const proxyRes = await fetch(proxyUrl.toString(), { signal: controller.signal });
          const proxyData = await proxyRes.json();
          if (!active()) return;
          proxyActive = !!proxyData.success;
          proxyServerSide = !!proxyData.serverSide;
          if (provider === "xai" && !proxyActive && proxyData.reason === "port_busy") {
            throw new Error("Port 56121 in use; close the conflicting process and retry");
          }
        } catch (err) {
          if (!active()) return;
          if (provider === "xai" && err?.message) throw err;
          console.error(`${provider} proxy start failed:`, err);
          proxyActive = false;
        }
      }

      if (!active()) {
        if (proxyActive) fetch(`/api/oauth/${provider}/stop-proxy`).catch(() => {});
        return;
      }
      setAuthData({ ...data, redirectUri, proxyServerSide: proxyServerSide ? provider : null });

      if (proxyActive) {
        flowRef.current = { proxyStarted: true, proxyProvider: provider, stopSent: false, generation };
      }

      if (!data.authUrl) {
        if (data.flowType === "device_code") {
          throw new Error(
            `Provider ${provider} uses device-code login but is not wired in the OAuth modal device-code list`
          );
        }
        throw new Error("No authorization URL returned from OAuth provider");
      }

      if (!active()) return;
      const crossOrigin = new URL(redirectUri).origin !== window.location.origin;
      if (proxyActive || (!PROXY_PROVIDERS.has(provider) && !crossOrigin)) {
        setStep("waiting");
        popupRef.current = window.open(data.authUrl, "oauth_popup", "width=600,height=700");
        if (!popupRef.current) {
          setStep("input");
        }
      } else {
        setStep("input");
        window.open(data.authUrl, "_blank");
      }
    } catch (err) {
      if (!active() || err?.name === "AbortError") return;
      setError(err.message);
      setStep("error");
    }
  };

  useEffect(() => {
    onSuccessRef.current = onSuccess;
    onCloseRef.current = onClose;
    isOpenRef.current = isOpen;
    startOAuthFlowRef.current = startOAuthFlow;
  });

  useEffect(() => {
    if (!isOpen || !provider) return;
    if (openedRef.current) return;
    openedRef.current = true;
    setAuthData(null);
    setCallbackUrl("");
    setError(null);
    setIsDeviceCode(false);
    setDeviceData(null);
    setPolling(false);
    flowRef.current = { proxyStarted: false, proxyProvider: null, stopSent: false };
    startOAuthFlowRef.current();
  }, [isOpen, provider]);

  useEffect(() => {
    if (isOpen) return;
    cancelFlow();
    openedRef.current = false;
    setPolling(false);
    stopOwnedProxy();
    flowRef.current = { proxyStarted: false, proxyProvider: null, stopSent: false };
  }, [isOpen, provider, cancelFlow, stopOwnedProxy]);

  useEffect(() => () => {
    cancelFlow();
    openedRef.current = false;
    stopOwnedProxy();
    flowRef.current = { proxyStarted: false, proxyProvider: null, stopSent: false };
  }, [cancelFlow, stopOwnedProxy]);

  useEffect(() => {
    const pollProvider = authData?.proxyServerSide || authData?.proxyProvider || null;
    if (!isOpen || !pollProvider || !authData?.state) return;
    if (callbackProcessedRef.current) return;
    let cancelled = false;
    let timer = null;
    const controller = new AbortController();
    const POLL_INTERVAL_MS = 1500;
    const MAX_ATTEMPTS = 200;
    let attempts = 0;

    const tick = async () => {
      if (cancelled || callbackProcessedRef.current) return;
      attempts += 1;
      try {
          const res = await fetch(`/api/oauth/${pollProvider}/poll-status?state=${encodeURIComponent(authData.state)}`, {
            signal: controller.signal,
          });
        const data = await res.json();
        if (cancelled || callbackProcessedRef.current) return;
        if (data.status === "done") {
          callbackProcessedRef.current = true;
          setStep("success");
          onSuccessRef.current?.();
          return;
        }
        if (data.status === "error") {
          callbackProcessedRef.current = true;
          setError(data.error || "Authentication failed");
          setStep("error");
          return;
        }
      } catch (err) {
        if (cancelled || controller.signal.aborted || err?.name === "AbortError") return;
        if (attempts >= MAX_ATTEMPTS) console.error("OAuth status polling failed:", err);
      }
      if (cancelled) return;
      if (attempts >= MAX_ATTEMPTS) {
        callbackProcessedRef.current = true;
        setError("Authentication timeout");
        setStep("error");
        return;
      }
      timer = setTimeout(tick, POLL_INTERVAL_MS);
    };
    timer = setTimeout(tick, POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      controller.abort();
    };
  }, [authData, isOpen]);

  useEffect(() => {
    if (!authData) return;
    callbackProcessedRef.current = false;

    const handleCallback = async (data) => {
      if (callbackProcessedRef.current) return;
      if (!data || (provider === "antigravity" && !matchesOAuthState(authData.state, data.state))) return;

      const { code, token, state, error: callbackError, errorDescription, client_id: callbackClientId } = data;

      if (provider === "chatgpt" && !matchesOAuthState(authData.state, state)) {
        callbackProcessedRef.current = true;
        setError("ChatGPT callback state does not match this sign-in attempt");
        setStep("error");
        return;
      }

      if (callbackError) {
        callbackProcessedRef.current = true;
        setError(errorDescription || callbackError);
        setStep("error");
        return;
      }

      if (token || code) {
        await exchangeTokens(token || code, state, provider === "chatgpt" && callbackClientId ? { chatgptClientId: callbackClientId } : undefined);
      }
    };

    const handleMessage = (event) => {
      const callbackOrigin = authData.redirectUri ? new URL(authData.redirectUri).origin : window.location.origin;
      if (event.origin !== window.location.origin && event.origin !== callbackOrigin) return;
      
      if (event.data?.type === "oauth_callback") {
        handleCallback(event.data.data);
      }
    };
    window.addEventListener("message", handleMessage);

    let channel;
    try {
      channel = new BroadcastChannel("oauth_callback");
      channel.onmessage = (event) => handleCallback(event.data);
    } catch (e) {
      console.log("BroadcastChannel not supported");
    }

    const handleStorage = (event) => {
      if (event.key === "oauth_callback" && event.newValue) {
        try {
          const data = JSON.parse(event.newValue);
          handleCallback(data);
          localStorage.removeItem("oauth_callback");
        } catch (e) {
          console.log("Failed to parse localStorage data");
        }
      }
    };
    window.addEventListener("storage", handleStorage);

    try {
      const stored = localStorage.getItem("oauth_callback");
      if (stored) {
        const data = JSON.parse(stored);
        if (data.timestamp && Date.now() - data.timestamp < 30000) {
          handleCallback(data);
        }
        localStorage.removeItem("oauth_callback");
      }
    } catch (err) {
      console.error("Discarding unreadable oauth_callback from localStorage:", err);
    }

    return () => {
      window.removeEventListener("message", handleMessage);
      window.removeEventListener("storage", handleStorage);
      if (channel) channel.close();
    };
  }, [authData, exchangeTokens, provider]);

  const handleManualSubmit = async () => {
    try {
      setError(null);

      const input = callbackUrl.trim();

      if (provider === "google-ai-plan") {
        if (!authData?.state || !input || manualSubmitting || callbackProcessedRef.current) return;
        let code = input;
        if (input.includes("://")) {
          const callback = new URL(input);
          if (!matchesOAuthState(authData.state, callback.searchParams.get("state"))) {
            throw new Error("This callback does not match the current sign-in attempt.");
          }
          const callbackError = callback.searchParams.get("error");
          if (callbackError) throw new Error(callback.searchParams.get("error_description") || callbackError);
          code = callback.searchParams.get("code");
          if (!code) throw new Error("No authorization code found in URL");
        }
        setManualSubmitting(true);
        try {
          const meta = { ...(oauthMeta || {}) };
          const res = await fetch("/api/oauth/google-ai-plan/exchange", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              code,
              state: authData.state,
              redirectUri: authData.redirectUri,
              codeVerifier: authData.codeVerifier,
              ...(Object.keys(meta).length ? { meta } : {}),
              ...(reconnectConnectionId ? { reconnectConnectionId } : {}),
            }),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error);
          callbackProcessedRef.current = true;
          setStep("success");
          onSuccessRef.current?.();
        } finally {
          setManualSubmitting(false);
        }
        return;
      }

      if (provider === "zed" && input) {
        const res = await fetch(`/api/oauth/${provider}/exchange`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            code: input,
            state: authData?.state,
            ...(authData?.redirectUri ? { redirectUri: authData.redirectUri } : {}),
            ...(authData?.codeVerifier ? { codeVerifier: authData.codeVerifier } : {}),
            ...(authData?.systemId ? { systemId: authData.systemId } : {}),
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error);
        setStep("success");
        onSuccessRef.current?.();
        return;
      }

      if (input.startsWith("eyJ") && input.includes(".")) {
        await exchangeTokens(input, null);
        return;
      }

      if (provider === "xai" && input && !input.includes("://") && !input.includes("?") && !input.includes("code=")) {
        await completeXaiManualCode(input);
        return;
      }

      if (provider === "kimchi" && input && !input.includes("://") && !input.includes("?")) {
        await exchangeTokens(input, null);
        return;
      }

      const url = new URL(input);
      const code = url.searchParams.get("code");
      const token = url.searchParams.get("token");
      const state = url.searchParams.get("state");
      const errorParam = url.searchParams.get("error");
      const issuedClientId = url.searchParams.get("client_id");

      if ((provider === "chatgpt" || provider === "chatgpt-usage") && (url.origin + url.pathname !== authData?.redirectUri || url.username || url.password || url.hash)) {
        throw new Error("Paste the full callback URL from this ChatGPT sign-in");
      }
      if ((provider === "chatgpt" || provider === "chatgpt-usage") && !matchesOAuthState(authData?.state, state)) {
        throw new Error("ChatGPT callback state does not match this sign-in attempt");
      }

      if (errorParam) {
        throw new Error(url.searchParams.get("error_description") || errorParam);
      }

      if (!code && !token) {
        throw new Error(
          provider === "xai"
            ? "Paste the callback URL or copied xAI code"
            : provider === "kimchi"
              ? "No Kimchi token found in URL"
              : "No authorization code found in URL"
        );
      }

      await exchangeTokens(token || code, state, provider === "chatgpt" ? { chatgptClientId: issuedClientId } : undefined);
    } catch (err) {
      if (provider === "google-ai-plan") {
        setError(err.message);
        return;
      }
      setError(err.message);
      setStep("error");
    }
  };

  const handleClose = useCallback(() => {
    cancelFlow();
    setPolling(false);
    stopOwnedProxy();
    flowRef.current = { proxyStarted: false, proxyProvider: null, stopSent: false };
    onCloseRef.current();
  }, [cancelFlow, stopOwnedProxy]);

  if (!provider || !providerInfo) return null;
  const isXaiProvider = provider === "xai";
  const isKimchiProvider = provider === "kimchi";
  const isGoogleAiPlan = provider === "google-ai-plan";
  const deviceLoginUrl = deviceData?.verification_uri_complete || deviceData?.verification_uri || "";
  const modalTitle = reconnectConnectionId
    ? `Reconnect ${providerInfo.name}`
    : isXaiProvider ? "Connect Grok Build OAuth" : `Connect ${providerInfo.name}`;
  const manualPlaceholder = isXaiProvider
    ? "http://127.0.0.1:56121/callback?code=... or copied code"
    : isKimchiProvider
      ? `${placeholderUrl.replace("code=...", "token=...")} or copied token`
      : isGoogleAiPlan
        ? `${authData?.redirectUri ? `${authData.redirectUri}?code=...` : placeholderUrl} or copied code`
        : authData?.redirectUri ? `${authData.redirectUri}?code=...` : placeholderUrl;

  return (
    <Modal isOpen={isOpen} title={modalTitle} onClose={handleClose} size="lg">
      <div className="flex flex-col gap-4">
        {provider === "zed" && (step === "waiting" || step === "input") && (
          <>
            {step === "waiting" && (
              <div className="flex items-center gap-2 rounded-md border border-line bg-bg px-3 py-2.5">
                <span aria-hidden="true" className="material-symbols-outlined animate-spin text-[18px] text-ink">progress_activity</span>
                <span className="text-sm text-ink">Waiting for browser authorization…</span>
              </div>
            )}
            {step === "input" && (
              <div className="space-y-3">
                <p className="text-sm text-muted">
                  Popup was blocked. After authorizing in the browser, paste the full callback URL here:
                </p>
                <Input
                  value={callbackUrl}
                  onChange={(e) => setCallbackUrl(e.target.value)}
                  placeholder="http://127.0.0.1:.../callback?..."
                  inputClassName="font-mono text-xs"
                />
                <div className="flex gap-2">
                  <Button onClick={handleManualSubmit} fullWidth disabled={!callbackUrl}>Connect</Button>
                  <Button onClick={handleClose} variant="ghost" fullWidth>Cancel</Button>
                </div>
              </div>
            )}
          </>
        )}

        {(step === "waiting" || step === "input") && !isDeviceCode && provider !== "zed" && (
          <>
            <div className="flex items-center gap-2 rounded-md border border-line bg-bg px-3 py-2.5">
              <span aria-hidden="true" className="material-symbols-outlined animate-spin text-[18px] text-ink">
                progress_activity
              </span>
              <span className="text-sm text-ink">
                {isXaiProvider ? "Waiting for Grok Build OAuth…" : "Waiting for popup authorization…"}
              </span>
            </div>

            <div className="my-1 flex items-center gap-3">
              <div className="h-px flex-1 bg-line" />
              <span className="text-xs text-faint">Or paste callback URL manually</span>
              <div className="h-px flex-1 bg-line" />
            </div>

            <div className="space-y-4">
              <div>
                <p className="mb-2 text-sm font-medium text-ink">
                  Step 1: Open this {isXaiProvider ? "Grok Build OAuth URL" : "URL"} in your browser
                </p>
                <div className="flex gap-2">
                  <Input value={authData?.authUrl || ""} readOnly className="flex-1" inputClassName="font-mono text-xs" />
                  <Button variant="secondary" size="lg" icon={copied === "auth_url" ? "check" : "content_copy"} onClick={() => copy(authData?.authUrl, "auth_url")} disabled={!authData?.authUrl} className="whitespace-nowrap">
                    Copy
                  </Button>
                </div>
              </div>

              <div>
                <p className="mb-1 text-sm font-medium text-ink">
                  Step 2: Paste the {provider === "xai" ? "callback URL or copied code" : isKimchiProvider ? "callback URL or copied token" : isGoogleAiPlan ? "callback URL or authorization code" : "callback URL"} here
                </p>
                <p className="mb-2 text-xs text-muted">
                  {provider === "xai"
                    ? "If xAI shows a code instead of redirecting, paste that code here."
                    : isKimchiProvider
                      ? "After authorization, copy the full callback URL or token from your browser."
                      : isGoogleAiPlan
                        ? "After authorization, copy the full callback URL or authorization code from your browser."
                        : "After authorization, copy the full URL from your browser."}
                </p>
                <Input
                  value={callbackUrl}
                  onChange={(e) => setCallbackUrl(e.target.value)}
                  placeholder={manualPlaceholder}
                  inputClassName="font-mono text-xs"
                />
                {error && <p role="alert" className="mt-2 text-sm text-danger">{error}</p>}
              </div>
            </div>

            <div className="flex gap-2">
              <Button onClick={handleManualSubmit} fullWidth disabled={!callbackUrl || (isGoogleAiPlan && manualSubmitting)}>
                {isGoogleAiPlan && manualSubmitting ? "Connecting..." : "Connect"}
              </Button>
              <Button onClick={handleClose} variant="ghost" fullWidth>
                Cancel
              </Button>
            </div>
          </>
        )}

        {step === "waiting" && isDeviceCode && deviceData && (
          <>
            <div className="space-y-3 py-2 text-center">
              <p className="text-sm text-muted">
                Visit the login URL below and authorize:
              </p>
              <Card variant="raised" padding="sm" className="text-left">
                <p className="mb-1 text-xs text-muted">Login URL</p>
                <div className="flex items-center gap-2">
                  <code className="flex-1 break-all font-mono text-xs text-ink">{deviceLoginUrl}</code>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={copied === "login_url" ? "check" : "content_copy"}
                    onClick={() => copy(deviceLoginUrl, "login_url")}
                    disabled={!deviceLoginUrl}
                    aria-label="Copy login URL"
                  />
                  <Button
                    size="sm"
                    variant="secondary"
                    icon="open_in_new"
                    onClick={() => window.open(deviceLoginUrl, "_blank", "noopener,noreferrer")}
                    disabled={!deviceLoginUrl}
                    className="whitespace-nowrap"
                  >
                    Open
                  </Button>
                </div>
              </Card>
              <Card variant="raised" padding="sm">
                <p className="mb-1 text-xs text-muted">Your Code</p>
                <div className="flex items-center justify-center gap-2">
                  <p className="font-mono text-2xl font-semibold tracking-wider text-ink">{deviceData.user_code}</p>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={copied === "user_code" ? "check" : "content_copy"}
                    onClick={() => copy(deviceData.user_code, "user_code")}
                    aria-label="Copy device code"
                  />
                </div>
              </Card>
            </div>
            {polling && (
              <div className="flex items-center justify-center gap-2 text-sm text-muted">
                <span aria-hidden="true" className="material-symbols-outlined animate-spin text-[18px]">progress_activity</span>
                Waiting for authorization...
              </div>
            )}
          </>
        )}

        {step === "success" && (
          <div className="py-6 text-center">
            <div className="mx-auto mb-4 flex size-14 items-center justify-center rounded-lg border border-ok/30 bg-ok/10">
              <span aria-hidden="true" className="material-symbols-outlined text-2xl text-ok">check_circle</span>
            </div>
            <h3 className="mb-1.5 text-base font-semibold text-ink">Connected Successfully!</h3>
            <p className="mb-4 text-sm text-muted">
              Your {providerInfo.name} account has been connected.
            </p>
            <Button onClick={handleClose} fullWidth>
              Done
            </Button>
          </div>
        )}

        {step === "error" && (
          <div className="py-6 text-center">
            <div className="mx-auto mb-4 flex size-14 items-center justify-center rounded-lg border border-danger/30 bg-danger/10">
              <span aria-hidden="true" className="material-symbols-outlined text-2xl text-danger">error</span>
            </div>
            <h3 className="mb-1.5 text-base font-semibold text-ink">Connection Failed</h3>
            <p className="mb-4 text-sm text-danger">{error}</p>
            <div className="flex gap-2">
              <Button onClick={startOAuthFlow} variant="secondary" fullWidth>
                Try Again
              </Button>
              <Button onClick={handleClose} variant="ghost" fullWidth>
                Cancel
              </Button>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}

OAuthModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  provider: PropTypes.string,
  providerInfo: PropTypes.shape({ name: PropTypes.string }),
  onSuccess: PropTypes.func,
  onClose: PropTypes.func.isRequired,
  oauthMeta: PropTypes.object,
  idcConfig: PropTypes.shape({
    startUrl: PropTypes.string,
    region: PropTypes.string,
  }),
  reconnectConnectionId: PropTypes.string,
};
