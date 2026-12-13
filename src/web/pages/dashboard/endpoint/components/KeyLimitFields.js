"use client";

import PropTypes from "prop-types";
import { Input, Select, SegmentedControl } from "@/shared/components";
import {
  KEY_LIMIT_RESETS,
  KEY_EXPIRY_PRESETS,
} from "@/shared/constants/apiKeys.js";
import { NO_LIMIT, toDateInput, limitSummary } from "../keyLimitForm";

const MODE_OPTIONS = [
  { value: NO_LIMIT, label: "No limit" },
  { value: "usd", label: "USD" },
  { value: "tokens", label: "Tokens" },
];
const RESET_OPTIONS = KEY_LIMIT_RESETS.map(({ value, label }) => ({ value, label }));
const EXPIRY_OPTIONS = KEY_EXPIRY_PRESETS.map(({ value, label }) => ({ value, label }));

export default function KeyLimitFields({ value, onChange, idPrefix }) {
  const set = (patch) => onChange({ ...value, ...patch });
  const hasLimit = value.mode !== NO_LIMIT;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-1.5">
        <span className="text-[13px] font-medium text-ink">Usage limit</span>
        <SegmentedControl
          size="sm"
          options={MODE_OPTIONS}
          value={value.mode}
          onChange={(mode) => set({ mode, amount: mode === value.mode ? value.amount : "" })}
          className="self-start"
        />
      </div>

      {hasLimit && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Input
            id={`${idPrefix}-limit-amount`}
            label={value.mode === "usd" ? "Amount (USD)" : "Amount (tokens)"}
            type="number"
            inputMode={value.mode === "usd" ? "decimal" : "numeric"}
            min="0"
            step={value.mode === "usd" ? "0.01" : "1000"}
            icon={value.mode === "usd" ? "attach_money" : "data_usage"}
            placeholder={value.mode === "usd" ? "10.00" : "1000000"}
            value={value.amount}
            onChange={(e) => set({ amount: e.target.value })}
          />
          <Select
            id={`${idPrefix}-limit-reset`}
            label="Resets"
            options={RESET_OPTIONS}
            value={value.reset}
            onChange={(e) => set({ reset: e.target.value })}
          />
        </div>
      )}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Select
          id={`${idPrefix}-expiry`}
          label="Expires"
          options={EXPIRY_OPTIONS}
          value={value.expiry}
          onChange={(e) => set({ expiry: e.target.value })}
        />
        {value.expiry === "custom" && (
          <Input
            id={`${idPrefix}-expiry-date`}
            label="Expiry date"
            type="date"
            min={toDateInput(new Date())}
            value={value.customDate}
            onChange={(e) => set({ customDate: e.target.value })}
          />
        )}
      </div>

      <p className="text-xs text-muted">{limitSummary(value)}</p>
    </div>
  );
}

KeyLimitFields.propTypes = {
  value: PropTypes.shape({
    mode: PropTypes.string.isRequired,
    amount: PropTypes.string.isRequired,
    reset: PropTypes.string.isRequired,
    expiry: PropTypes.string.isRequired,
    customDate: PropTypes.string.isRequired,
    originalExpiresAt: PropTypes.string,
  }).isRequired,
  onChange: PropTypes.func.isRequired,
  idPrefix: PropTypes.string.isRequired,
};
