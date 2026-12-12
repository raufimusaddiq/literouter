"use client";

import { useState, useEffect, useCallback, useRef, useMemo } from "react";
import ProviderIcon from "@/shared/components/ProviderIcon";
import Toggle from "@/shared/components/Toggle";
import ConnectionQuotaCard from "./ConnectionQuotaCard";
import PaginationBar from "./PaginationBar";
import ResetCreditsModal from "./ResetCreditsModal";
import {
  AUTO_PING_SETTINGS_KEYS,
  getChatgptResetCreditCount,
  providerLabel,
} from "./helpers";
import {
  parseQuotaData,
  getQuotaVisibilityKey,
  getEarliestQuotaResetTime,
  getQuotaAvailability,
  sortVisibleConnections,
  buildLoadingState,
  filterQuotaStateByConnections,
  getConnectionsEmptyMessage,
  getConnectionsPaginationSummary,
  getSafePagination,
  getSafeTotals,
  shouldResetPage,
  getPaginationPageValue,
  getProviderOptions,
  reconcileConnectionsPage,
  getQuotaCache,
  setQuotaCache,
  QUOTA_CACHE_KEY,
  REFRESH_INTERVAL_MS,
  CLAUDE_REFRESH_INTERVAL_MS,
  AUTO_REFRESH_STORAGE_KEY,
  CONNECTIONS_PAGE_SIZE,
  ACCOUNT_PAGE_SIZE_OPTIONS,
  ACCOUNT_PAGE_SIZE_MAX,
  ACCOUNT_FILTER_OPTIONS,
  getConnectionLabel,
} from "./utils";
import Card from "@/shared/components/Card";
import { Button, ConfirmModal, EditConnectionModal, OAuthModal, Select } from "@/shared/components";
import { USAGE_SUPPORTED_PROVIDERS } from "@/shared/constants/providers";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import { runWithConcurrency, withTimeout, TimeoutError } from "@/lib/asyncLimits";

const QUOTA_FETCH_CONCURRENCY = 4;
const QUOTA_FETCH_TIMEOUT_MS = 8000;
const QUOTA_STALE_MS = 30000;

export default function ProviderLimits() {
  const { copied, copy } = useCopyToClipboard();
  const [connections, setConnections] = useState([]);
  const [quotaData, setQuotaData] = useState({});
  const [loading, setLoading] = useState({});
  const [errors, setErrors] = useState({});
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [autoPingMaps, setAutoPingMaps] = useState({ claude: {} });
  const [hasHydratedAutoRefresh, setHasHydratedAutoRefresh] = useState(false);
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [countdown, setCountdown] = useState(60);
  const [connectionsLoading, setConnectionsLoading] = useState(true);
  const [deletingId, setDeletingId] = useState(null);
  const [togglingId, setTogglingId] = useState(null);
  const [resettingLimitId, setResettingLimitId] = useState(null);
  const [resetConfirmState, setResetConfirmState] = useState(null);
  const pendingRedeemIdsRef = useRef(new Map());
  const [fetchedCreditCounts, setFetchedCreditCounts] = useState({});
  const creditCountRequestedRef = useRef(new Set());
  const [resetCreditsState, setResetCreditsState] = useState(null);
  const [showEditModal, setShowEditModal] = useState(false);
  const [usageLinkConnection, setUsageLinkConnection] = useState(null);
  const [selectedConnection, setSelectedConnection] = useState(null);
  const [proxyPools, setProxyPools] = useState([]);
  const [providerFilter, setProviderFilter] = useState("all");
  const [providerOptions, setProviderOptions] = useState([]);
  const [accountFilter, setAccountFilter] = useState("all");
  const [quotaVisibility, setQuotaVisibility] = useState({});
  const [expiringFirst, setExpiringFirst] = useState(false);
  const [providerMenuOpen, setProviderMenuOpen] = useState(false);
  const [bulkToggling, setBulkToggling] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(CONNECTIONS_PAGE_SIZE);
  const [customPageSizeInput, setCustomPageSizeInput] = useState(
    String(CONNECTIONS_PAGE_SIZE),
  );
  const [pagination, setPagination] = useState({
    page: 1,
    pageSize: CONNECTIONS_PAGE_SIZE,
    total: 0,
    totalPages: 1,
  });
  const [totals, setTotals] = useState({
    eligibleConnections: 0,
    providerFilteredConnections: 0,
  });

  const intervalRef = useRef(null);
  const countdownRef = useRef(null);
  const tickCountRef = useRef(0);
  const lastFetchedRef = useRef({});

  const fetchConnections = useCallback(
    async (targetPage = page) => {
      try {
        const params = new URLSearchParams({
          page: String(targetPage),
          pageSize: String(pageSize),
          accountStatus: accountFilter,
          sort: "priority",
        });

        if (providerFilter !== "all") {
          params.set("provider", providerFilter);
        }

        const response = await fetch(
          `/api/providers/client?${params.toString()}`,
        );
        if (!response.ok) throw new Error("Failed to fetch connections");

        const data = await response.json();
        const connectionList = data.connections || [];
        const nextPagination = getSafePagination(data.pagination, pageSize);
        const nextTotals = getSafeTotals(data.totals, connectionList.length);

        setConnections(connectionList);
        setProviderOptions(getProviderOptions(data.providerOptions));
        setPagination(nextPagination);
        setTotals(nextTotals);
        setPage(getPaginationPageValue(data.pagination, targetPage));
        return connectionList;
      } catch (error) {
        console.error("Error fetching connections:", error);
        setConnections([]);
        setProviderOptions([]);
        setPagination({ page: 1, pageSize, total: 0, totalPages: 1 });
        setTotals({ eligibleConnections: 0, providerFilteredConnections: 0 });
        return [];
      }
    },
    [accountFilter, expiringFirst, page, pageSize, providerFilter],
  );

  const fetchQuota = useCallback(async (connectionId, provider, { force = false } = {}) => {
    setLoading((prev) => ({ ...prev, [connectionId]: true }));
    setErrors((prev) => ({ ...prev, [connectionId]: null }));

    try {
      console.log(
        `[ProviderLimits] Fetching quota for ${provider} (${connectionId})`,
      );
      const url = `/api/usage/${connectionId}${force ? "?force=1" : ""}`;
      const response = await withTimeout(
        (signal) => fetch(url, { signal }),
        QUOTA_FETCH_TIMEOUT_MS,
        "Quota request",
      );

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        const errorMsg = errorData.error || response.statusText;

        if (response.status === 404) {
          console.warn(
            `[ProviderLimits] Connection not found for ${provider}, skipping`,
          );
          return;
        }

        if (response.status === 401) {
          console.warn(
            `[ProviderLimits] Auth error for ${provider}:`,
            errorMsg,
          );
          const quotaEntry = {
            quotas: [],
            message: errorMsg,
          };
          setQuotaData((prev) => ({
            ...prev,
            [connectionId]: quotaEntry,
          }));
          setQuotaCache(connectionId, quotaEntry);
          return;
        }

        throw new Error(`HTTP ${response.status}: ${errorMsg}`);
      }

      const data = await response.json();
      console.log(`[ProviderLimits] Got quota for ${provider}:`, data);

      const parsedQuotas = parseQuotaData(provider, data);

      const quotaEntry = {
        quotas: parsedQuotas,
        plan: data.plan || null,
        message: data.message || null,
        raw: data,
      };

      setQuotaData((prev) => ({
        ...prev,
        [connectionId]: quotaEntry,
      }));
      setQuotaCache(connectionId, quotaEntry);
    } catch (error) {
      console.error(
        `[ProviderLimits] Error fetching quota for ${provider} (${connectionId}):`,
        error,
      );
      setErrors((prev) => ({
        ...prev,
        [connectionId]:
          error instanceof TimeoutError
            ? "Timed out"
            : error.message || "Failed to fetch quota",
      }));
    } finally {
      lastFetchedRef.current[connectionId] = Date.now();
      setLoading((prev) => ({ ...prev, [connectionId]: false }));
    }
  }, []);

  const refreshProvider = useCallback(
    async (connectionId, provider) => {
      await fetchQuota(connectionId, provider, { force: true });
    },
    [fetchQuota],
  );

  const handleResetChatgptLimit = useCallback(
    async (connectionId, provider) => {
      if (provider !== "chatgpt" || resettingLimitId) return;

      setResettingLimitId(connectionId);
      setErrors((prev) => ({ ...prev, [connectionId]: null }));

      try {
        const pending = pendingRedeemIdsRef.current;
        const redeemRequestId = pending.get(connectionId) || crypto.randomUUID();
        pending.set(connectionId, redeemRequestId);
        const response = await fetch(`/api/usage/${connectionId}/chatgpt-reset-credits`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ redeemRequestId }),
        });
        const result = await response.json().catch(() => ({}));

        if (response.ok || (response.status === 409 && result.code === "no_credit")) pending.delete(connectionId);
        creditCountRequestedRef.current.delete(connectionId);
        setFetchedCreditCounts((prev) => {
          const next = { ...prev };
          delete next[connectionId];
          return next;
        });
        if (!response.ok) {
          throw new Error(result.message || result.error || result.code || "Failed to reset limit");
        }

        await fetchQuota(connectionId, provider, { force: true });
      } catch (error) {
        setErrors((prev) => ({ ...prev, [connectionId]: error.message || "Failed to reset limit" }));
      } finally {
        setResettingLimitId(null);
      }
    },
    [fetchQuota, resettingLimitId],
  );

  const handleViewResetCredits = useCallback(async (connection) => {
    setResetCreditsState({ connection, loading: true, error: null, data: null });
    try {
      const response = await fetch(`/api/usage/${connection.id}/chatgpt-reset-credits`, { cache: "no-store" });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(result.error || result.message || "Failed to load reset credits");
      }
      const credits = Array.isArray(result.credits) ? [...result.credits] : [];
      credits.sort((a, b) => {
        const aTime = a.expiresAt ? new Date(a.expiresAt).getTime() : Number.POSITIVE_INFINITY;
        const bTime = b.expiresAt ? new Date(b.expiresAt).getTime() : Number.POSITIVE_INFINITY;
        return aTime - bTime;
      });
      setResetCreditsState({ connection, loading: false, error: null, data: { ...result, credits } });
      const count = Number(result.availableCount);
      if (Number.isFinite(count)) setFetchedCreditCounts((prev) => ({ ...prev, [connection.id]: Math.max(0, count) }));
    } catch (error) {
      setResetCreditsState({ connection, loading: false, error: error.message || "Failed to load reset credits", data: null });
    }
  }, []);

  useEffect(() => {
    for (const conn of connections) {
      const quota = quotaData[conn.id];
      if (conn.provider !== "chatgpt" || quota?.raw?.usageLinkStatus !== "active") continue;
      if (getChatgptResetCreditCount(quota) !== null) continue;
      if (creditCountRequestedRef.current.has(conn.id)) continue;
      creditCountRequestedRef.current.add(conn.id);
      fetch(`/api/usage/${conn.id}/chatgpt-reset-credits`, { cache: "no-store" })
        .then((response) => (response.ok ? response.json() : null))
        .then((result) => {
          const count = Number(result?.availableCount);
          setFetchedCreditCounts((prev) => ({ ...prev, [conn.id]: Number.isFinite(count) ? Math.max(0, count) : "error" }));
        })
        .catch(() => setFetchedCreditCounts((prev) => ({ ...prev, [conn.id]: "error" })));
    }
  }, [connections, quotaData]);

  const handleDeleteConnection = useCallback(
    async (id) => {
      if (!confirm("Delete this connection?")) return;
      setDeletingId(id);
      try {
        const res = await fetch(`/api/providers/${id}`, { method: "DELETE" });
        if (res.ok) {
          setQuotaData((prev) => {
            const next = { ...prev };
            delete next[id];
            return next;
          });
          setLoading((prev) => {
            const next = { ...prev };
            delete next[id];
            return next;
          });
          setErrors((prev) => {
            const next = { ...prev };
            delete next[id];
            return next;
          });

          if (typeof window !== "undefined") {
            try {
              const cache = getQuotaCache();
              if (cache[id]) {
                delete cache[id];
                window.localStorage.setItem(
                  QUOTA_CACHE_KEY,
                  JSON.stringify(cache),
                );
              }
            } catch (e) {
              console.error("Error deleting cache entry:", e);
            }
          }

          await reconcileConnectionsPage(fetchConnections, page);
        }
      } catch (error) {
        console.error("Error deleting connection:", error);
      } finally {
        setDeletingId(null);
      }
    },
    [fetchConnections, page],
  );

  const handleToggleConnectionActive = useCallback(
    async (id, isActive) => {
      setTogglingId(id);
      try {
        const res = await fetch(`/api/providers/${id}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ isActive }),
        });
        if (res.ok) {
          setQuotaData((prev) => {
            const next = { ...prev };
            return next;
          });
          await reconcileConnectionsPage(fetchConnections, page);
        }
      } catch (error) {
        console.error("Error updating connection status:", error);
      } finally {
        setTogglingId(null);
      }
    },
    [fetchConnections, page],
  );

  const handleUpdateConnection = useCallback(
    async (formData) => {
      if (!selectedConnection?.id) return;
      const connectionId = selectedConnection.id;
      const provider = selectedConnection.provider;
      try {
        const res = await fetch(`/api/providers/${connectionId}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(formData),
        });
        if (res.ok) {
          await fetchConnections();
          setShowEditModal(false);
          setSelectedConnection(null);
          if (USAGE_SUPPORTED_PROVIDERS.includes(provider)) {
            await fetchQuota(connectionId, provider);
          }
        }
      } catch (error) {
        console.error("Error saving connection:", error);
      }
    },
    [selectedConnection, fetchConnections, fetchQuota],
  );

  const refreshAfterUsageLink = useCallback(
    async (connectionId, provider) => {
      await fetchConnections(page);
      if (USAGE_SUPPORTED_PROVIDERS.includes(provider)) {
        await fetchQuota(connectionId, provider, { force: true });
      }
    },
    [fetchConnections, fetchQuota, page],
  );

  const handleUsageLinkSuccess = useCallback(async () => {
    const target = usageLinkConnection;
    setUsageLinkConnection(null);
    if (target) await refreshAfterUsageLink(target.id, target.provider);
  }, [usageLinkConnection, refreshAfterUsageLink]);

  const handleUnlinkUsage = useCallback(
    async (conn) => {
      try {
        const res = await fetch("/api/oauth/chatgpt-usage/unlink", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ connectionId: conn.id }),
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          console.error("Error unlinking ChatGPT usage:", data?.error || res.statusText);
          return;
        }
        await refreshAfterUsageLink(conn.id, conn.provider);
      } catch (error) {
        console.error("Error unlinking ChatGPT usage:", error);
      }
    },
    [refreshAfterUsageLink],
  );

  useEffect(() => {
    let cancelled = false;
    fetch("/api/proxy-pools?isActive=true", { cache: "no-store" })
      .then((res) => res.json())
      .then((data) => {
        if (!cancelled && data?.proxyPools) {
          setProxyPools(data.proxyPools);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const refreshAll = useCallback(async (force = false) => {
    if (refreshingAll) return;

    setRefreshingAll(true);
    setCountdown(60);

    const tick = (tickCountRef.current += 1);
    const claudeEvery = Math.round(CLAUDE_REFRESH_INTERVAL_MS / REFRESH_INTERVAL_MS);
    const shouldFetch = (conn) =>
      force || conn.provider !== "claude" || tick % claudeEvery === 0;

    try {
      const visibleConnections = await fetchConnections(page);

      setErrors((prev) =>
        filterQuotaStateByConnections(prev, visibleConnections),
      );
      setQuotaData((prev) =>
        filterQuotaStateByConnections(prev, visibleConnections),
      );

      const now = Date.now();
      const isStale = (conn) =>
        force || now - (lastFetchedRef.current[conn.id] || 0) >= QUOTA_STALE_MS;
      await runWithConcurrency(
        visibleConnections.filter(shouldFetch).filter(isStale),
        QUOTA_FETCH_CONCURRENCY,
        (conn) => fetchQuota(conn.id, conn.provider),
      );
    } catch (error) {
      console.error("Error refreshing all providers:", error);
    } finally {
      setRefreshingAll(false);
    }
  }, [refreshingAll, fetchConnections, fetchQuota, page]);

  useEffect(() => {
    const initializeData = async () => {
      setConnectionsLoading(true);
      const visibleConnections = await fetchConnections(page);
      setConnectionsLoading(false);

      setLoading(buildLoadingState(visibleConnections));
      setErrors((prev) =>
        filterQuotaStateByConnections(prev, visibleConnections),
      );
      setQuotaData((prev) =>
        filterQuotaStateByConnections(prev, visibleConnections),
      );

      await runWithConcurrency(
        visibleConnections,
        QUOTA_FETCH_CONCURRENCY,
        (conn) => fetchQuota(conn.id, conn.provider),
      );
    };

    initializeData();
  }, [fetchConnections, fetchQuota, page]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const stored = window.localStorage.getItem(AUTO_REFRESH_STORAGE_KEY);
    setAutoRefresh(stored === null ? true : stored === "true");
    setHasHydratedAutoRefresh(true);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || !hasHydratedAutoRefresh) return;
    window.localStorage.setItem(AUTO_REFRESH_STORAGE_KEY, String(autoRefresh));
  }, [autoRefresh, hasHydratedAutoRefresh]);

  useEffect(() => {
    fetch("/api/settings", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : {}))
      .then((s) => {
        setAutoPingMaps({
          claude: s?.claudeAutoPing?.connections || {},
        });
        setQuotaVisibility(s?.quotaVisibility || {});
      })
      .catch(() => {});
  }, []);

  const toggleAutoPing = useCallback(async (connectionId, provider, on) => {
    const settingsKey = AUTO_PING_SETTINGS_KEYS[provider];
    if (!settingsKey) return;

    const previous = autoPingMaps;
    const nextProviderMap = { ...(autoPingMaps[provider] || {}), [connectionId]: on };
    const nextMaps = { ...autoPingMaps, [provider]: nextProviderMap };
    setAutoPingMaps(nextMaps);
    try {
      const r = await fetch("/api/settings", { cache: "no-store" });
      const s = r.ok ? await r.json() : {};
      const cfg = { ...(s[settingsKey] || {}), connections: nextProviderMap };
      await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ [settingsKey]: cfg }),
      });
    } catch {
      setAutoPingMaps(previous);
    }
  }, [autoPingMaps]);

  const updateQuotaVisibility = useCallback(async (nextVisibility, previousVisibility) => {
    setQuotaVisibility(nextVisibility);
    try {
      const response = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ quotaVisibility: nextVisibility }),
      });
      if (!response.ok) throw new Error("Failed to update quota visibility");
    } catch (error) {
      console.error("Error updating quota visibility:", error);
      setQuotaVisibility(previousVisibility);
    }
  }, []);

  const handleHideQuota = useCallback((provider, quota) => {
    const key = getQuotaVisibilityKey(quota);
    if (!provider || !key) return;

    const previous = quotaVisibility;
    const providerVisibility = previous[provider] || {};
    const hidden = new Set(providerVisibility.hidden || []);
    hidden.add(key);
    if (provider === "antigravity") {
      if (key === "gemini") {
        for (const k of hidden) {
          if (k.startsWith("gemini-") && !k.includes("image")) hidden.delete(k);
        }
      } else if (key === "claude") {
        for (const k of hidden) {
          if (k.startsWith("claude-")) hidden.delete(k);
        }
      }
    }
    const next = {
      ...previous,
      [provider]: {
        ...providerVisibility,
        hidden: [...hidden],
      },
    };
    updateQuotaVisibility(next, previous);
  }, [quotaVisibility, updateQuotaVisibility]);

  const handleShowQuota = useCallback((provider, quota) => {
    const key = getQuotaVisibilityKey(quota);
    if (!provider || !key) return;

    const previous = quotaVisibility;
    const providerVisibility = previous[provider] || {};
    const hidden = new Set(providerVisibility.hidden || []);
    hidden.delete(key);
    if (provider === "antigravity") {
      if (key === "gemini") {
        for (const k of hidden) {
          if (k.startsWith("gemini-") && !k.includes("image")) hidden.delete(k);
        }
      } else if (key === "claude") {
        for (const k of hidden) {
          if (k.startsWith("claude-")) hidden.delete(k);
        }
      }
    }
    const next = {
      ...previous,
      [provider]: {
        ...providerVisibility,
        hidden: [...hidden],
      },
    };
    updateQuotaVisibility(next, previous);
  }, [quotaVisibility, updateQuotaVisibility]);

  useEffect(() => {
    if (!hasHydratedAutoRefresh || !autoRefresh) {
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
      if (countdownRef.current) {
        clearInterval(countdownRef.current);
        countdownRef.current = null;
      }
      return;
    }

    const clearTimers = () => {
      clearInterval(intervalRef.current);
      clearInterval(countdownRef.current);
    };

    if (document.hidden) return clearTimers;

    intervalRef.current = setInterval(() => {
      refreshAll();
    }, REFRESH_INTERVAL_MS);

    countdownRef.current = setInterval(() => {
      setCountdown((prev) => {
        if (prev <= 1) return 60;
        return prev - 1;
      });
    }, 1000);

    return clearTimers;
  }, [autoRefresh, refreshAll, hasHydratedAutoRefresh]);

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.hidden) {
        if (intervalRef.current) {
          clearInterval(intervalRef.current);
          intervalRef.current = null;
        }
        if (countdownRef.current) {
          clearInterval(countdownRef.current);
          countdownRef.current = null;
        }
      } else if (autoRefresh && hasHydratedAutoRefresh) {
        clearInterval(intervalRef.current);
        clearInterval(countdownRef.current);
        intervalRef.current = setInterval(() => refreshAll(), REFRESH_INTERVAL_MS);
        countdownRef.current = setInterval(() => {
          setCountdown((prev) => (prev <= 1 ? 60 : prev - 1));
        }, 1000);
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [autoRefresh, refreshAll, hasHydratedAutoRefresh]);

  const sortedConnections = useMemo(
    () =>
      sortVisibleConnections(
        connections,
        quotaData,
        expiringFirst,
      ),
    [connections, quotaData, expiringFirst],
  );

  const bulkSetActive = useCallback(
    async (targetIds, isActive) => {
      if (!targetIds.length || bulkToggling) return;
      setBulkToggling(true);
      try {
        await Promise.all(
          targetIds.map((id) =>
            fetch(`/api/providers/${id}`, {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ isActive }),
            }),
          ),
        );
        await reconcileConnectionsPage(fetchConnections, page);
      } catch (error) {
        console.error("Error bulk toggling connections:", error);
      } finally {
        setBulkToggling(false);
      }
    },
    [bulkToggling, fetchConnections, page],
  );

  const depletedIds = sortedConnections
    .filter((conn) => conn.isActive !== false && getQuotaAvailability(quotaData[conn.id]?.quotas) === "depleted")
    .map((conn) => conn.id);
  const availableIds = sortedConnections
    .filter((conn) => conn.isActive === false && getQuotaAvailability(quotaData[conn.id]?.quotas) === "available")
    .map((conn) => conn.id);
  const hasQuotaReset = sortedConnections.some((conn) => Number.isFinite(getEarliestQuotaResetTime(quotaData[conn.id]?.quotas)));

  const selectedProviderLabel =
    providerFilter === "all" ? "All providers" : providerLabel(providerFilter);
  const hasEligibleConnections = totals.eligibleConnections > 0;
  const hasVisibleConnections = sortedConnections.length > 0;
  const emptyState = getConnectionsEmptyMessage(
    totals,
    providerFilter,
    accountFilter,
  );
  const connectionsPageSummary = getConnectionsPaginationSummary(pagination);
  const isCustomPageSize = !ACCOUNT_PAGE_SIZE_OPTIONS.includes(pageSize);

  if (!connectionsLoading && !hasEligibleConnections) {
    return (
      <Card padding="lg">
        <div className="text-center py-12">
          <span aria-hidden="true" className="material-symbols-outlined text-[64px] text-faint opacity-40">
            cloud_off
          </span>
          <h2 className="mt-4 text-lg font-semibold text-ink">
            No Providers Connected
          </h2>
          <p className="mt-2 text-sm text-muted max-w-md mx-auto">
            Connect to providers with OAuth to track your API quota limits and
            usage.
          </p>
        </div>
      </Card>
    );
  }

  if (!connectionsLoading && !hasVisibleConnections) {
    return (
      <Card padding="lg">
        <div className="text-center py-12">
          <span aria-hidden="true" className="material-symbols-outlined text-[64px] text-faint opacity-40">
            {emptyState.icon}
          </span>
          <h2 className="mt-4 text-lg font-semibold text-ink">
            {emptyState.title}
          </h2>
          <p className="mt-2 text-sm text-muted max-w-md mx-auto">
            {emptyState.description}
          </p>
        </div>
      </Card>
    );
  }

  const menuItemClass = (selected) =>
    `flex w-full items-center gap-3 rounded-md px-3 py-2 text-left text-sm transition-colors ${selected ? "bg-bg text-ink" : "text-muted hover:bg-bg hover:text-ink"}`;

  const commitPageSize = () => {
    const parsedValue = Number.parseInt(customPageSizeInput, 10);
    if (!Number.isFinite(parsedValue)) {
      setCustomPageSizeInput(String(pageSize));
      return;
    }
    const nextPageSize = Math.min(ACCOUNT_PAGE_SIZE_MAX, Math.max(1, parsedValue));
    setPage(1);
    setPageSize(nextPageSize);
    setCustomPageSizeInput(String(nextPageSize));
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-end">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Button
              variant="secondary"
              size="lg"
              onClick={() => setProviderMenuOpen((prev) => !prev)}
              aria-haspopup="menu"
              aria-expanded={providerMenuOpen}
              title="Filter quota providers"
            >
              {providerFilter === "all" ? (
                <span aria-hidden="true" className="material-symbols-outlined text-[16px] text-muted">
                  apps
                </span>
              ) : (
                <ProviderIcon
                  src={`/providers/${providerFilter}.png`}
                  alt={providerFilter}
                  size={18}
                  className="size-[18px] rounded object-contain"
                  fallbackText={providerFilter.slice(0, 2).toUpperCase()}
                />
              )}
              <span className="hidden truncate lg:inline">
                {selectedProviderLabel}
              </span>
              <span aria-hidden="true" className="material-symbols-outlined text-[16px] text-muted">
                expand_more
              </span>
            </Button>

            {providerMenuOpen && (
              <>
                <button
                  type="button"
                  className="fixed inset-0 z-30 bg-transparent"
                  aria-label="Close provider filter"
                  onClick={() => setProviderMenuOpen(false)}
                />
                <div className="absolute left-0 z-40 mt-2 w-64 overflow-hidden rounded-lg border border-line-strong bg-raise p-1 shadow-[var(--shadow-float)] sm:w-72">
                  <button
                    type="button"
                    onClick={() => {
                      if (shouldResetPage(providerFilter, "all")) {
                        setPage(1);
                      }
                      setProviderFilter("all");
                      setProviderMenuOpen(false);
                    }}
                    className={menuItemClass(providerFilter === "all")}
                  >
                    <span aria-hidden="true" className="material-symbols-outlined text-[20px]">
                      apps
                    </span>
                    <span className="font-medium">All providers</span>
                    {providerFilter === "all" && (
                      <span aria-hidden="true" className="material-symbols-outlined ml-auto text-[18px]">
                        check
                      </span>
                    )}
                  </button>
                  <div className="my-1 h-px bg-line" />
                  <div className="max-h-72 overflow-y-auto pr-1">
                    {providerOptions.map((provider) => (
                      <button
                        key={provider}
                        type="button"
                        onClick={() => {
                          if (shouldResetPage(providerFilter, provider)) {
                            setPage(1);
                          }
                          setProviderFilter(provider);
                          setProviderMenuOpen(false);
                        }}
                        className={menuItemClass(providerFilter === provider)}
                      >
                        <ProviderIcon
                          src={`/providers/${provider}.png`}
                          alt={provider}
                          size={24}
                          className="size-6 rounded-md object-contain"
                          fallbackText={provider.slice(0, 2).toUpperCase()}
                        />
                        <span className="font-medium">
                          {providerLabel(provider)}
                        </span>
                        {providerFilter === provider && (
                          <span aria-hidden="true" className="material-symbols-outlined ml-auto text-[18px]">
                            check
                          </span>
                        )}
                      </button>
                    ))}
                  </div>
                </div>
              </>
            )}
          </div>
          <Select
            value={accountFilter}
            onChange={(event) => {
              const nextValue = event.target.value;
              if (shouldResetPage(accountFilter, nextValue)) {
                setPage(1);
              }
              setAccountFilter(nextValue);
            }}
            options={ACCOUNT_FILTER_OPTIONS}
            aria-label="Filter accounts by status"
          />

          <Button
            variant={expiringFirst ? "primary" : "secondary"}
            size="lg"
            icon="hourglass_top"
            onClick={() => setExpiringFirst((prev) => !prev)}
            disabled={!expiringFirst && !hasQuotaReset}
            aria-pressed={expiringFirst}
            title="Sort accounts by earliest quota reset time"
          >
            <span className="hidden sm:inline">Expiring first</span>
          </Button>

          <Button
            variant="secondary"
            size="lg"
            icon="block"
            onClick={() => bulkSetActive(depletedIds, false)}
            disabled={bulkToggling || !depletedIds.length}
            title="Disable connections with depleted quota on the current page"
          >
            <span className="hidden sm:inline">Turn off Empty</span>
          </Button>

          <Button
            variant="secondary"
            size="lg"
            icon="check_circle"
            onClick={() => bulkSetActive(availableIds, true)}
            disabled={bulkToggling || !availableIds.length}
            title="Enable connections that still have quota on the current page"
          >
            <span className="hidden sm:inline">Turn on Available</span>
          </Button>

          <label
            className="flex h-9 shrink-0 cursor-pointer items-center gap-2 px-1"
            title={autoRefresh ? "Disable auto-refresh" : "Enable auto-refresh"}
          >
            <Toggle
              size="sm"
              checked={autoRefresh}
              onChange={() => setAutoRefresh((prev) => !prev)}
              aria-label="Toggle auto-refresh"
            />
            <span className="hidden text-xs text-ink sm:inline">Auto-refresh</span>
            {autoRefresh && (
              <span className="font-mono text-[11px] tabular-nums text-muted">
                ({countdown}s)
              </span>
            )}
          </label>

          <Button
            variant="secondary"
            size="lg"
            icon="refresh"
            onClick={() => refreshAll(true)}
            loading={refreshingAll}
            aria-label="Refresh all"
            title="Refresh all"
          />
        </div>
      </div>

      {expiringFirst && (
        <div className="rounded-lg border border-line-strong bg-raise px-3 py-2 text-xs text-muted">
          Expiring-first currently reorders accounts inside the current page.
          Cross-page ordering still follows backend pagination.
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {sortedConnections.map((conn) => (
          <ConnectionQuotaCard
            key={conn.id}
            conn={conn}
            quota={quotaData[conn.id]}
            isLoading={loading[conn.id]}
            error={errors[conn.id]}
            deletingId={deletingId}
            togglingId={togglingId}
            resettingLimitId={resettingLimitId}
            quotaVisibility={quotaVisibility}
            autoPingMaps={autoPingMaps}
            copied={copied}
            copy={copy}
            onResetConfirm={setResetConfirmState}
            knownResetCreditCount={fetchedCreditCounts[conn.id] ?? null}
            onViewResetCredits={handleViewResetCredits}
            onToggleAutoPing={toggleAutoPing}
            onRefreshProvider={refreshProvider}
            onEditConnection={(connection) => {
              setSelectedConnection(connection);
              setShowEditModal(true);
            }}
            onDeleteConnection={handleDeleteConnection}
            onToggleConnectionActive={handleToggleConnectionActive}
            onHideQuota={handleHideQuota}
            onShowQuota={handleShowQuota}
            usageLink={conn.provider === "chatgpt" ? {
              linked: conn.providerSpecificData?.usageLinked === true,
              status: conn.providerSpecificData?.usageLinkStatus || "active",
              email: conn.providerSpecificData?.usageLinkedEmail || null,
            } : null}
            onLinkUsage={setUsageLinkConnection}
            onUnlinkUsage={handleUnlinkUsage}
          />
        ))}
      </div>

      <PaginationBar
        connectionsPageSummary={connectionsPageSummary}
        isCustomPageSize={isCustomPageSize}
        pageSize={pageSize}
        customPageSizeInput={customPageSizeInput}
        setCustomPageSizeInput={setCustomPageSizeInput}
        commitPageSize={commitPageSize}
        setPage={setPage}
        setPageSize={setPageSize}
        pagination={pagination}
        connectionsLoading={connectionsLoading}
        refreshingAll={refreshingAll}
      />

      <EditConnectionModal
        isOpen={showEditModal}
        connection={selectedConnection}
        proxyPools={proxyPools}
        onSave={handleUpdateConnection}
        onClose={() => {
          setShowEditModal(false);
          setSelectedConnection(null);
        }}
      />

      <ConfirmModal
        isOpen={Boolean(resetConfirmState)}
        onClose={() => {
          if (!resettingLimitId) setResetConfirmState(null);
        }}
        onConfirm={async () => {
          const connection = resetConfirmState?.connection;
          if (!connection) return;
          await handleResetChatgptLimit(connection.id, connection.provider);
          setResetConfirmState(null);
        }}
        title="Reset limit?"
        message={`Use 1 reset credit for ${getConnectionLabel(resetConfirmState?.connection || {}) || "this account"}. This cannot be undone. Remaining credits: ${resetConfirmState?.resetCreditCount ?? 0}.`}
        confirmText="Reset limit"
        cancelText="Cancel"
        variant="danger"
        loading={Boolean(resettingLimitId)}
      />

      <ResetCreditsModal
        resetCreditsState={resetCreditsState}
        onClose={() => setResetCreditsState(null)}
      />

      <OAuthModal
        isOpen={!!usageLinkConnection}
        provider="chatgpt-usage"
        providerInfo={{ name: "Codex usage account" }}
        reconnectConnectionId={usageLinkConnection?.id}
        onSuccess={handleUsageLinkSuccess}
        onClose={() => setUsageLinkConnection(null)}
      />
    </div>
  );
}
