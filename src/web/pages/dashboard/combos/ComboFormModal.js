"use client";

import { useState, useEffect } from "react";
import { DndContext, closestCenter, KeyboardSensor, PointerSensor, useSensor, useSensors } from "@dnd-kit/core";
import { arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { restrictToVerticalAxis, restrictToParentElement } from "@dnd-kit/modifiers";
import { Button, Modal, Input, ModelSelectModal } from "@/shared/components";
import { useModelCaps } from "@/shared/hooks/useModelCaps";

const VALID_NAME_REGEX = /^[a-zA-Z0-9_.\-]+$/;

function formatTokens(value) {
  if (!Number.isFinite(value)) return null;
  return value >= 1000 ? `${Math.round(value / 1000)}k` : String(value);
}

function seatMeta(model, caps) {
  const parts = [];
  if (!model.includes("/")) parts.push("all providers");
  if (caps) {
    const ctx = formatTokens(caps.contextWindow);
    const out = formatTokens(caps.maxOutput);
    if (ctx) parts.push(`${ctx} ctx`);
    if (out) parts.push(`${out} out`);
    if (caps.vision) parts.push("vision");
    if (caps.reasoning) parts.push("reasoning");
    if (caps.search) parts.push("search");
  }
  return parts.join(" · ");
}

function ModelItem({ id, index, model, caps, isFirst, isLast, onEdit, onMoveUp, onMoveDown, onRemove }) {
  const { attributes, listeners, setNodeRef, transform, isDragging } = useSortable({ id });
  const style = {
    transform: CSS.Transform.toString(transform),
    opacity: isDragging ? 0.4 : 1,
    zIndex: isDragging ? 999 : undefined,
  };
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(model);
  const meta = seatMeta(model, caps);
  const commit = () => {
    const trimmed = draft.trim();
    if (trimmed && trimmed !== model) onEdit(trimmed);
    else setDraft(model);
    setEditing(false);
  };

  const handleKeyDown = (e) => {
    if (e.key === "Enter") commit();
    if (e.key === "Escape") { setDraft(model); setEditing(false); }
  };

  return (
    <div
      ref={setNodeRef}
      style={style}
      className={`group flex min-w-0 items-center gap-1.5 border-b border-line bg-raise px-1 py-1 transition-colors hover:bg-line/40 ${isDragging ? "rounded-md border border-line-strong shadow-float" : ""}`}
    >
      <button
        {...attributes}
        {...listeners}
        type="button"
        className="shrink-0 cursor-grab touch-none rounded p-0.5 text-faint transition-colors hover:text-ink active:cursor-grabbing focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-mark-line"
        title="Drag to reorder"
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
          <circle cx="9" cy="4" r="2"/><circle cx="15" cy="4" r="2"/>
          <circle cx="9" cy="12" r="2"/><circle cx="15" cy="12" r="2"/>
          <circle cx="9" cy="20" r="2"/><circle cx="15" cy="20" r="2"/>
        </svg>
      </button>

      <span className="w-3 shrink-0 text-center font-mono text-[11px] tabular-nums text-faint">{index + 1}</span>

      {editing ? (
        <input
          autoFocus
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={handleKeyDown}
          className="min-w-0 flex-1 rounded border border-mark-line bg-bg px-1.5 py-0.5 font-mono text-xs text-ink outline-none"
        />
      ) : (
        <div className="min-w-0 flex-1">
          <div
            className="min-w-0 cursor-text truncate rounded px-1.5 py-0.5 font-mono text-xs text-ink transition-colors hover:bg-line/60"
            onClick={() => setEditing(true)}
            title="Click to edit"
          >
            {model}
          </div>
          {meta && <p className="truncate px-1.5 text-[10px] text-faint">{meta}</p>}
        </div>
      )}

      <div className="flex shrink-0 items-center gap-0.5">
        <button
          onClick={onMoveUp}
          disabled={isFirst}
          aria-label="Move model up"
          className={`rounded p-0.5 ${isFirst ? "cursor-not-allowed text-line-strong" : "text-muted transition-colors hover:bg-line/60 hover:text-ink"}`}
          title="Move up"
        >
          <span aria-hidden="true" className="material-symbols-outlined text-[12px]">arrow_upward</span>
        </button>
        <button
          onClick={onMoveDown}
          disabled={isLast}
          aria-label="Move model down"
          className={`rounded p-0.5 ${isLast ? "cursor-not-allowed text-line-strong" : "text-muted transition-colors hover:bg-line/60 hover:text-ink"}`}
          title="Move down"
        >
          <span aria-hidden="true" className="material-symbols-outlined text-[12px]">arrow_downward</span>
        </button>
      </div>

      <button
        onClick={onRemove}
        aria-label="Remove model"
        className="inline-flex min-h-11 min-w-11 items-center justify-center rounded text-muted transition-colors hover:bg-danger/10 hover:text-danger"
        title="Remove"
      >
        <span aria-hidden="true" className="material-symbols-outlined text-[12px]">close</span>
      </button>
    </div>
  );
}

export default function ComboFormModal({ isOpen, combo, onClose, onSave, activeProviders, kindFilter = null }) {
  const [name, setName] = useState(combo?.name || "");
  const [models, setModels] = useState(combo?.models || []);
  const [showModelSelect, setShowModelSelect] = useState(false);
  const [saving, setSaving] = useState(false);
  const [nameError, setNameError] = useState("");
  const [modelAliases, setModelAliases] = useState({});
  const { getCaps } = useModelCaps();

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );

  const modelItems = models.map((model, i) => ({ uid: `item-${i}`, model, caps: getCaps(model) }));

  const handleDragEnd = (event) => {
    const { active, over } = event;
    if (over && active.id !== over.id) {
      const oldIndex = modelItems.findIndex((m) => m.uid === active.id);
      const newIndex = modelItems.findIndex((m) => m.uid === over.id);
      if (oldIndex !== -1 && newIndex !== -1) {
        setModels((prev) => arrayMove(prev, oldIndex, newIndex));
      }
    }
  };

  const fetchModalData = async () => {
    try {
      const aliasesRes = await fetch("/api/models/alias");
      if (!aliasesRes.ok) return;
      const aliasesData = await aliasesRes.json();
      setModelAliases(aliasesData.aliases || {});
    } catch (error) {
      console.error("Error fetching modal data:", error);
    }
  };

  useEffect(() => {
    if (isOpen) fetchModalData();
  }, [isOpen]);

  const validateName = (value) => {
    if (!value.trim()) {
      setNameError("Name is required");
      return false;
    }
    if (!VALID_NAME_REGEX.test(value)) {
      setNameError("Only letters, numbers, -, _ and . allowed");
      return false;
    }
    setNameError("");
    return true;
  };

  const handleNameChange = (e) => {
    const value = e.target.value;
    setName(value);
    if (value) validateName(value);
    else setNameError("");
  };

  const handleAddModel = (model) => {
    if (!models.includes(model.value)) {
      setModels([...models, model.value]);
    }
  };

  const handleDeselectModel = (model) => {
    setModels(models.filter((m) => m !== model.value));
  };

  const handleRemoveModel = (index) => {
    setModels(models.filter((_, i) => i !== index));
  };

  const handleMoveUp = (index) => {
    if (index === 0) return;
    const newModels = [...models];
    [newModels[index - 1], newModels[index]] = [newModels[index], newModels[index - 1]];
    setModels(newModels);
  };

  const handleMoveDown = (index) => {
    if (index === models.length - 1) return;
    const newModels = [...models];
    [newModels[index], newModels[index + 1]] = [newModels[index + 1], newModels[index]];
    setModels(newModels);
  };

  const handleSave = async () => {
    if (!validateName(name)) return;
    setSaving(true);
    await onSave({ name: name.trim(), models });
    setSaving(false);
  };

  const isEdit = !!combo;

  return (
    <>
      <Modal
        isOpen={isOpen}
        onClose={onClose}
        title={isEdit ? "Edit Combo" : "Create Combo"}
      >
        <div className="flex flex-col gap-3">
          <div>
            <Input
              label="Combo Name"
              value={name}
              onChange={handleNameChange}
              placeholder="my-combo"
              error={nameError}
            />
            <p className="mt-0.5 text-xs text-muted">
              Only letters, numbers, -, _ and . allowed
            </p>
          </div>

          <div>
            <label className="mb-1.5 block text-[13px] font-medium text-ink">Models</label>

            {models.length === 0 ? (
              <div className="rounded-md border border-dashed border-line-strong py-4 text-center">
                <span aria-hidden="true" className="material-symbols-outlined mb-1 text-xl text-faint">layers</span>
                <p className="text-xs text-muted">No models added yet</p>
              </div>
            ) : (
            <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd} modifiers={[restrictToVerticalAxis, restrictToParentElement]}>
              <SortableContext items={modelItems.map((m) => m.uid)} strategy={verticalListSortingStrategy}>
                <div className="flex max-h-[55vh] min-w-0 flex-col gap-1 overflow-y-auto sm:max-h-[350px]">
                  {modelItems.map(({ uid, model, caps }, index) => (
                    <ModelItem
                      key={uid}
                      id={uid}
                      index={index}
                      model={model}
                      caps={caps}
                      isFirst={index === 0}
                      isLast={index === modelItems.length - 1}
                      onEdit={(newVal) => {
                        const updated = [...models];
                        updated[index] = newVal;
                        setModels(updated);
                      }}
                      onMoveUp={() => handleMoveUp(index)}
                      onMoveDown={() => handleMoveDown(index)}
                      onRemove={() => handleRemoveModel(index)}
                    />
                  ))}
                </div>
              </SortableContext>
            </DndContext>
            )}

            <Button
              onClick={() => setShowModelSelect(true)}
              variant="outline"
              size="sm"
              icon="add"
              fullWidth
              className="mt-2 border-dashed"
            >
              Add Model
            </Button>
          </div>

          <div className="flex flex-col gap-2 pt-1 sm:flex-row">
            <Button onClick={onClose} variant="ghost" fullWidth size="sm">
              Cancel
            </Button>
            <Button
              onClick={handleSave}
              fullWidth
              size="sm"
              disabled={!name.trim() || !!nameError || saving}
            >
              {saving ? "Saving..." : isEdit ? "Save" : "Create"}
            </Button>
          </div>
        </div>
      </Modal>

      {showModelSelect && (
        <ModelSelectModal
          isOpen={showModelSelect}
          onClose={() => setShowModelSelect(false)}
          onSelect={handleAddModel}
          onDeselect={handleDeselectModel}
          activeProviders={activeProviders}
          modelAliases={modelAliases}
          title="Add Model to Combo"
          kindFilter={kindFilter}
          addedModelValues={models}
          closeOnSelect={false}
        />
      )}
    </>
  );
}
