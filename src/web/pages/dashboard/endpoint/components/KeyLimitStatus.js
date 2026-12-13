"use client";

import PropTypes from "prop-types";
import { KEY_LIMIT_RESETS, KEY_LIMIT_WARN_RATIO } from "@/shared/constants/apiKeys.js";
import { formatLimitAmount } from "@/shared/utils/keyLimits.js";

const fmtDate = (iso) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });
const fmtFullDate = (iso) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

export function KeyLimitBadge({ status }) {
  if (!status?.expired && !status?.blocked) return null;
  return (
    <span className="rounded-full bg-danger/10 px-2 py-0.5 text-[10px] font-medium text-danger">
      {status.expired ? "Expired" : "Limit reached"}
    </span>
  );
}

export function KeyLimitMeter({ status }) {
  if (!status) return null;
  const { limit, used, ratio, resetsAt, expiresAt, expired } = status;
  const pct = limit ? Math.max(0, Math.min(100, Math.round(ratio * 100))) : 0;
  const barColor = !limit ? "" : ratio >= 1 ? "bg-danger" : ratio >= KEY_LIMIT_WARN_RATIO ? "bg-warning" : "bg-ok";
  const resetLabel = limit && (resetsAt ? `resets ${fmtDate(resetsAt)}` : KEY_LIMIT_RESETS.find((r) => r.value === limit.reset)?.per);

  return (
    <>
      {limit && (
        <span
          className="flex min-w-0 items-center gap-2 text-xs text-muted"
          title={`${formatLimitAmount(limit.type, used)} of ${formatLimitAmount(limit.type, limit.value)} used (${pct}%)`}
        >
          <span
            role="progressbar"
            aria-label="Usage limit"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={pct}
            className="h-1.5 w-16 shrink-0 overflow-hidden rounded-full bg-line"
          >
            <span className={`block h-full rounded-full ${barColor}`} style={{ width: `${pct}%` }} />
          </span>
          <span className="truncate tabular-nums">
            {formatLimitAmount(limit.type, used, { unit: false })} / {formatLimitAmount(limit.type, limit.value)}
          </span>
          <span className="shrink-0">· {resetLabel}</span>
        </span>
      )}
      {expiresAt && (
        <span className={`text-xs ${expired ? "text-danger" : "text-muted"}`}>
          {expired ? "Expired" : "Expires"} {fmtFullDate(expiresAt)}
        </span>
      )}
    </>
  );
}

const statusShape = PropTypes.shape({
  expired: PropTypes.bool,
  blocked: PropTypes.bool,
  expiresAt: PropTypes.string,
  limit: PropTypes.shape({ type: PropTypes.string, value: PropTypes.number, reset: PropTypes.string }),
  used: PropTypes.number,
  ratio: PropTypes.number,
  resetsAt: PropTypes.string,
});
KeyLimitBadge.propTypes = { status: statusShape };
KeyLimitMeter.propTypes = { status: statusShape };
