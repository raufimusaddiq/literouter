"use client";

import { useState, useEffect } from "react";
import { Button, Input, Modal, CardSkeleton, ConfirmModal } from "@/shared/components";
import PageHeader from "@/shared/components/shell/PageHeader";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import EndpointStrip from "./components/EndpointStrip";
import KeysTable from "./components/KeysTable";
import KeyLimitFields from "./components/KeyLimitFields";
import { limitFormFromKey, limitFormError, limitPayloadFromForm } from "./keyLimitForm";
import { API_KEY_NAME_MAX_LENGTH, API_KEY_NOTE_MAX_LENGTH } from "@/shared/constants/apiKeys.js";
export default function APIPageClient() {
  const [keys, setKeys] = useState([]);
  const [loading, setLoading] = useState(true);
  const [showAddModal, setShowAddModal] = useState(false);
  const [newKeyName, setNewKeyName] = useState("");
  const [newKeyLimits, setNewKeyLimits] = useState(() => limitFormFromKey(null));
  const [createError, setCreateError] = useState("");
  const [createdKey, setCreatedKey] = useState(null);
  const [confirmState, setConfirmState] = useState(null);
  const [editKey, setEditKey] = useState(null);
  const [editName, setEditName] = useState("");
  const [editNote, setEditNote] = useState("");
  const [editLimits, setEditLimits] = useState(() => limitFormFromKey(null));
  const [editError, setEditError] = useState("");

  const [requireApiKey, setRequireApiKey] = useState(false);
  const [requireLogin, setRequireLogin] = useState(true);
  const [hasPassword, setHasPassword] = useState(true);

  const [usage, setUsage] = useState({});
  const [usageState, setUsageState] = useState("loading");

  const [isRemoteHost, setIsRemoteHost] = useState(false);
  useEffect(() => {
    const id = window.setTimeout(() => {
      setIsRemoteHost(!["localhost", "127.0.0.1", "::1"].includes(window.location.hostname));
    }, 0);
    return () => window.clearTimeout(id);
  }, []);

  const { copied, copy } = useCopyToClipboard();

  const isLoginUnsafe = !requireLogin || !hasPassword;

  const loadSettings = async () => {
    try {
      const settingsRes = await fetch("/api/settings");
      if (settingsRes.ok) {
        const data = await settingsRes.json();
        setRequireApiKey(data.requireApiKey || false);
        setRequireLogin(data.requireLogin !== false);
        setHasPassword(data.hasPassword || false);
      }
    } catch (error) {
      console.log("Error loading settings:", error);
    }
  };

  const handleRequireApiKey = async (value) => {
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ requireApiKey: value }),
      });
      if (res.ok) setRequireApiKey(value);
    } catch (error) {
      console.log("Error updating requireApiKey:", error);
    }
  };

  const fetchData = async () => {
    try {
      const fetchKeys = async () => {
        const res = await fetch("/api/keys");
        if (!res.ok) return [];
        const data = await res.json();
        return data.keys || [];
      };

      let existing = await fetchKeys();
      if (existing.length === 0) {
        try {
          const createRes = await fetch("/api/keys", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: "Default Key" }),
          });
          if (createRes.ok) existing = await fetchKeys();
        } catch {}
      }
      setKeys(existing);
    } catch (error) {
      console.log("Error fetching data:", error);
    } finally {
      setLoading(false);
    }
  };

  const fetchUsage = async () => {
    try {
      const res = await fetch("/api/usage/keys");
      if (!res.ok) throw new Error(String(res.status));
      setUsage((await res.json()).usage || {});
      setUsageState("ready");
    } catch {
      setUsageState("error");
    }
  };

  useEffect(() => {
    const id = window.setTimeout(() => {
      fetchData();
      fetchUsage();
      loadSettings();
    }, 0);
    return () => window.clearTimeout(id);
  }, []);

  const closeAddModal = () => {
    setShowAddModal(false);
    setNewKeyName("");
    setNewKeyLimits(limitFormFromKey(null));
    setCreateError("");
  };

  const handleCreateKey = async () => {
    if (!newKeyName.trim()) return;
    const invalid = limitFormError(newKeyLimits);
    if (invalid) {
      setCreateError(invalid);
      return;
    }

    try {
      const res = await fetch("/api/keys", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: newKeyName.trim(), ...limitPayloadFromForm(newKeyLimits) }),
      });
      const data = await res.json().catch(() => ({}));

      if (res.ok) {
        setCreatedKey(data.key);
        await fetchData();
        fetchUsage();
        closeAddModal();
      } else {
        setCreateError(data.error || "Failed to create key");
      }
    } catch (error) {
      console.log("Error creating key:", error);
      setCreateError("Failed to create key");
    }
  };

  const handleDeleteKey = async ({ id, name }) => {
    setConfirmState({
      title: "Delete API key",
      message: `Delete API key "${name}"? Clients using it will stop working immediately.`,
      onConfirm: async () => {
        setConfirmState(null);
        try {
          const res = await fetch(`/api/keys/${id}`, { method: "DELETE" });
          if (res.ok) {
            setKeys((prev) => prev.filter((k) => k.id !== id));
          }
        } catch (error) {
          console.log("Error deleting key:", error);
        }
      }
    });
  };

  const handleToggleKey = async (id, isActive) => {
    try {
      const res = await fetch(`/api/keys/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isActive }),
      });
      if (res.ok) {
        setKeys(prev => prev.map(k => k.id === id ? { ...k, isActive } : k));
      }
    } catch (error) {
      console.log("Error toggling key:", error);
    }
  };

  const handleUpdateKeyAccess = async (id, access) => {
    try {
      const res = await fetch(`/api/keys/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ access }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.key) {
        setKeys(prev => prev.map(k => k.id === id ? { ...k, access: data.key.access } : k));
      } else {
        console.log("Error updating key access:", data.error || res.status);
      }
    } catch (error) {
      console.log("Error updating key access:", error);
    }
  };

  const handleUpdateKeyBudget = async (id, budget) => {
    try {
      const res = await fetch(`/api/keys/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ budget }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.key) {
        setKeys(prev => prev.map(k => k.id === id ? { ...k, budget: data.key.budget, budgetUsage: data.key.budgetUsage } : k));
        return null;
      }
      return data.error || `Failed to update budget (${res.status})`;
    } catch (error) {
      console.log("Error updating key budget:", error);
      return "Failed to update budget";
    }
  };

  const handleEditKey = (key) => {
    setEditKey(key);
    setEditName(key.name || "");
    setEditNote(key.note || "");
    setEditLimits(limitFormFromKey(key));
    setEditError("");
  };

  const handleSaveKeyEdit = async () => {
    if (!editKey || !editName.trim()) return;
    const invalid = limitFormError(editLimits);
    if (invalid) {
      setEditError(invalid);
      return;
    }
    try {
      const res = await fetch(`/api/keys/${editKey.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: editName.trim(), note: editNote.trim(), ...limitPayloadFromForm(editLimits) }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.key) {
        await fetchData();
        fetchUsage();
        setEditKey(null);
        setEditError("");
      } else {
        setEditError(data.error || "Failed to save key");
      }
    } catch (error) {
      console.log("Error updating key:", error);
      setEditError("Failed to save key");
    }
  };

  const handleToggleRequest = (key, checked) => {
    if (key.isActive !== false && !checked) {
      setConfirmState({
        title: "Pause API key",
        message: `Pause API key "${key.name}"?

This key will stop working immediately but can be resumed later.`,
        onConfirm: async () => {
          setConfirmState(null);
          handleToggleKey(key.id, checked);
        },
      });
    } else {
      handleToggleKey(key.id, checked);
    }
  };

  const handleRequestRestrict = (key) => setConfirmState({
    title: "Restrict API key",
    message: `Restrict API key "${key.name}"?

It will only be able to call the combos and models you add. Until you add one, it can call nothing.`,
    onConfirm: async () => {
      setConfirmState(null);
      handleUpdateKeyAccess(key.id, { restricted: true, allow: key.access?.allow || [] });
    },
  });

  const [baseUrl, setBaseUrl] = useState("/v1");

  useEffect(() => {
    if (typeof window !== "undefined") {
      const id = window.setTimeout(() => setBaseUrl(`${window.location.origin}/v1`), 0);
      return () => window.clearTimeout(id);
    }
  }, []);

  if (loading) {
    return (
      <div className="flex flex-col gap-8">
        <CardSkeleton />
        <CardSkeleton />
      </div>
    );
  }

  const endpointSecure = requireApiKey && !isLoginUnsafe;

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <PageHeader
        title="Endpoint & keys"
        description={`${keys.length} ${keys.length === 1 ? "key" : "keys"} · ${keys.filter((k) => k.isActive !== false).length} active`}
        actions={<Button icon="add" onClick={() => setShowAddModal(true)}>Create key</Button>}
      />

      <EndpointStrip
        baseUrl={baseUrl}
        copied={copied}
        onCopy={copy}
        requireApiKey={requireApiKey}
        onRequireApiKey={handleRequireApiKey}
        isLoginUnsafe={isLoginUnsafe}
        requireLogin={requireLogin}
        isRemoteHost={isRemoteHost}
        secure={endpointSecure}
      />

      <KeysTable
        keys={keys}
        usage={usage}
        usageState={usageState}
        copied={copied}
        onCopy={copy}
        onCreate={() => setShowAddModal(true)}
        onEdit={handleEditKey}
        onToggle={handleToggleRequest}
        onDelete={handleDeleteKey}
        onUpdateAccess={handleUpdateKeyAccess}
        onUpdateBudget={handleUpdateKeyBudget}
        onRequestRestrict={handleRequestRestrict}
      />

      <Modal
        isOpen={showAddModal}
        title="Create API key"
        onClose={closeAddModal}
      >
        <form
          className="flex flex-col gap-4 pb-1"
          onSubmit={(e) => { e.preventDefault(); handleCreateKey(); }}
        >
          <Input
            label="Key name"
            value={newKeyName}
            onChange={(e) => setNewKeyName(e.target.value)}
            placeholder="Production Key"
            maxLength={API_KEY_NAME_MAX_LENGTH}
            autoFocus
          />
          <div className="border-t border-line pt-4">
            <KeyLimitFields
              idPrefix="new-key"
              value={newKeyLimits}
              onChange={(v) => { setNewKeyLimits(v); setCreateError(""); }}
            />
          </div>
          {createError && <p role="alert" className="text-xs text-danger">{createError}</p>}
          <div className="flex gap-2">
            <Button type="submit" fullWidth disabled={!newKeyName.trim()}>
              Create
            </Button>
            <Button
              onClick={closeAddModal}
              type="button"
              variant="ghost"
              fullWidth
            >
              Cancel
            </Button>
          </div>
        </form>
      </Modal>

      <Modal
        isOpen={!!editKey}
        title="Edit API key"
        onClose={() => setEditKey(null)}
      >
        <form
          className="flex flex-col gap-4 pb-1"
          onSubmit={(e) => { e.preventDefault(); handleSaveKeyEdit(); }}
        >
          <Input
            label="Key name"
            value={editName}
            onChange={(e) => setEditName(e.target.value)}
            placeholder="Production Key"
            maxLength={API_KEY_NAME_MAX_LENGTH}
            required
            autoFocus
          />
          <div className="flex flex-col gap-1.5">
            <label htmlFor="key-note" className="text-[13px] font-medium text-ink">Note</label>
            <textarea
              id="key-note"
              rows={3}
              value={editNote}
              onChange={(e) => setEditNote(e.target.value)}
              placeholder="What is this key used for?"
              maxLength={API_KEY_NOTE_MAX_LENGTH}
              className="w-full min-h-20 resize-y rounded-md border border-line-strong bg-raise px-3 py-2 text-[16px] text-ink placeholder:text-faint transition-[border-color,box-shadow] duration-150 focus:outline-none focus:ring-2 focus:ring-mark-line focus:border-mark-line sm:text-sm"
            />
            <p className="text-xs text-muted">{editNote.length}/{API_KEY_NOTE_MAX_LENGTH}</p>
          </div>
          <div className="border-t border-line pt-4">
            <KeyLimitFields
              idPrefix="edit-key"
              value={editLimits}
              onChange={(v) => { setEditLimits(v); setEditError(""); }}
            />
          </div>
          {editError && <p role="alert" className="text-xs text-danger">{editError}</p>}
          <div className="flex gap-2">
            <Button type="submit" fullWidth disabled={!editName.trim()}>
              Save
            </Button>
            <Button type="button" onClick={() => setEditKey(null)} variant="ghost" fullWidth>
              Cancel
            </Button>
          </div>
        </form>
      </Modal>

      <Modal
        isOpen={!!createdKey}
        title="API Key Created"
        onClose={() => setCreatedKey(null)}
      >
        <div className="flex flex-col gap-4">
          <div className="rounded-md border border-warning/30 bg-warning/10 p-4">
            <p className="mb-2 flex items-center gap-2 text-sm font-medium text-warning">
              <span aria-hidden="true" className="material-symbols-outlined text-[18px]">key</span>
              Save this key now!
            </p>
            <p className="text-sm text-muted">
              This is the only time you will see this key. Store it securely.
            </p>
          </div>
          <div className="flex min-w-0 flex-wrap gap-2 sm:flex-nowrap">
            <Input
              value={createdKey || ""}
              readOnly
              aria-label="Created API key"
              className="min-w-0 flex-1 basis-full font-mono text-sm sm:basis-auto"
            />
            <Button
              variant="secondary"
              icon={copied === "created_key" ? "check" : "content_copy"}
              onClick={() => copy(createdKey, "created_key")}
            >
              {copied === "created_key" ? "Copied!" : "Copy"}
            </Button>
          </div>
          <Button onClick={() => setCreatedKey(null)} fullWidth>
            Done
          </Button>
        </div>
      </Modal>

      <ConfirmModal
        isOpen={!!confirmState}
        onClose={() => setConfirmState(null)}
        onConfirm={confirmState?.onConfirm}
        title={confirmState?.title || "Confirm"}
        message={confirmState?.message}
        variant="danger"
      />
    </div>
  );
}

