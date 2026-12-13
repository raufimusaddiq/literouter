"use client";

import PropTypes from "prop-types";

const fmt = (n) => new Intl.NumberFormat().format(n || 0);
const compact = (n) => new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(n || 0);
const cost = (n) => {
  const v = n || 0;
  return Math.abs(v) < 1000 ? `~$${v.toFixed(2)}` : `~$${compact(v)}`;
};
const pct = (v) => (v == null || Number.isNaN(v) ? "—" : `${Math.round(v * 100)}%`);

function Figure({ value, label, note }) {
  return (
    <div className="min-w-0">
      <div className="truncate text-[30px] leading-[32px] font-semibold tracking-[-0.03em] text-ink tabular-nums sm:text-[34px] sm:leading-[36px]">
        {value}
      </div>
      <div className="mt-0.5 text-[13px] text-muted">{label}</div>
      {note ? <div className="mt-0.5 truncate text-[12px] text-faint tabular-nums">{note}</div> : null}
    </div>
  );
}

Figure.propTypes = {
  value: PropTypes.node,
  label: PropTypes.string,
  note: PropTypes.node,
};

function Meter({ value, share, legend }) {
  return (
    <div>
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-[13px] text-muted">{value.label}</span>
        <strong className="text-[24px] leading-none font-semibold tracking-[-0.02em] text-ink tabular-nums">
          {pct(share)}
        </strong>
      </div>
      <div className="mt-2 flex h-[8px] w-full overflow-hidden bg-line" role="img" aria-label={`${pct(share)} ${value.label.toLowerCase()}`}>
        {value.segments.map((segment) => (
          <div
            key={segment.key}
            className={segment.tone}
            style={{ width: `${segment.share * 100}%` }}
          />
        ))}
      </div>
      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-muted tabular-nums">
        {legend}
      </div>
    </div>
  );
}

Meter.propTypes = {
  value: PropTypes.shape({
    label: PropTypes.string.isRequired,
    segments: PropTypes.arrayOf(PropTypes.shape({
      key: PropTypes.string.isRequired,
      tone: PropTypes.string.isRequired,
      share: PropTypes.number.isRequired,
    })).isRequired,
  }).isRequired,
  share: PropTypes.number,
  legend: PropTypes.node,
};

export default function OverviewCards({ stats, periodLabel = "" }) {
  if (!stats) return null;

  const totalRequests = stats.totalRequests || 0;
  const read = stats.totalCacheReadTokens || 0;
  const written = stats.totalCacheCreationTokens || 0;
  const input = stats.totalPromptTokens || 0;
  const fresh = Math.max(0, input - read - written);
  const cacheable = read + written;
  const readShare = cacheable > 0 ? read / cacheable : null;

  const claudeShare = stats.claudeCacheEfficiency;
  const claudeRead = stats.claudeCacheReadTokens || 0;
  const claudeWritten = stats.claudeCacheCreationTokens || 0;
  const claudeTotal = claudeRead + claudeWritten || 1;

  const gptShare = stats.gptCacheEfficiency;
  const gptInput = stats.gptCacheInputTokens || 0;
  const gptRead = Math.min(gptInput, stats.gptCacheReadTokens || 0);
  const gptFresh = gptInput - gptRead;

  const models = Object.entries(stats.byModel || {})
    .map(([key, entry]) => ({
      key,
      name: entry.rawModel || key,
      provider: entry.provider || "",
      requests: entry.requests || 0,
      share: totalRequests > 0 ? (entry.requests || 0) / totalRequests : 0,
    }))
    .sort((a, b) => b.requests - a.requests)
    .slice(0, 5);

  const top = models[0];
  const finding = totalRequests === 0
    ? "No traffic in this period."
    : [
      readShare == null ? null : `Cache serves ${pct(readShare)} of cacheable input;`,
      top ? `${top.name} takes ${pct(top.share)} of requests;` : null,
      claudeShare == null ? null : `Claude reads ${pct(claudeShare)}.`,
      gptShare == null ? null : `GPT serves ${pct(gptShare)} of input from cache.`,
    ].filter(Boolean).join(" ");

  const cacheSegments = [
    { key: "read", tone: "bg-mark", share: read / (cacheable || 1) },
    { key: "written", tone: "bg-bar", share: written / (cacheable || 1) },
  ];

  return (
    <section aria-label="Usage summary" className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
        <p className="max-w-[86ch] text-[14px] leading-6 text-muted">{finding}</p>
        {periodLabel ? <span className="text-[12px] text-faint">{periodLabel}</span> : null}
      </div>

      <div className="grid gap-x-10 gap-y-5 lg:grid-cols-[minmax(0,1fr)_minmax(380px,440px)]">
        <div className="grid grid-cols-2 gap-x-6 gap-y-4">
          <Figure value={fmt(totalRequests)} label="requests" />
          <Figure value={compact(input)} label="tokens in" note={`${compact(stats.totalCachedTokens)} cached`} />
          <Figure value={compact(stats.totalCompletionTokens)} label="tokens out" />
          <Figure value={cost(stats.totalCost)} label="estimated cost" />
        </div>

        <div className="flex min-w-0 flex-col gap-4 lg:border-l lg:border-line lg:pl-6">
          <Meter
            value={{
              label: "Cache efficiency",
              segments: cacheSegments,
            }}
            share={readShare}
            legend={(
              <>
                <span className="inline-flex items-center gap-1.5"><span aria-hidden="true" className="size-[7px] bg-mark" />{compact(read)} read</span>
                <span className="inline-flex items-center gap-1.5"><span aria-hidden="true" className="size-[7px] bg-bar" />{compact(written)} written</span>
                <span>{compact(fresh)} fresh</span>
              </>
            )}
          />
          {claudeShare == null ? null : (
            <Meter
              value={{
                label: "Claude cache",
                segments: [
                  { key: "read", tone: "bg-mark", share: claudeRead / claudeTotal },
                  { key: "written", tone: "bg-bar", share: claudeWritten / claudeTotal },
                ],
              }}
              share={claudeShare}
              legend={(
                <>
                  <span className="inline-flex items-center gap-1.5"><span aria-hidden="true" className="size-[7px] bg-mark" />{compact(claudeRead)} read</span>
                  <span className="inline-flex items-center gap-1.5"><span aria-hidden="true" className="size-[7px] bg-bar" />{compact(claudeWritten)} written</span>
                </>
              )}
            />
          )}
          {gptShare == null ? null : (
            <Meter
              value={{
                label: "GPT Cache",
                segments: [
                  { key: "read", tone: "bg-mark", share: gptShare },
                ],
              }}
              share={gptShare}
              legend={(
                <>
                  <span className="inline-flex items-center gap-1.5"><span aria-hidden="true" className="size-[7px] bg-mark" />{compact(gptRead)} cached</span>
                  <span>{compact(gptFresh)} fresh input</span>
                </>
              )}
            />
          )}
        </div>
      </div>

      <div className="border-t border-line pt-4">
        <div className="flex items-baseline justify-between gap-3">
          <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-ink">Most used models</h3>
          <span className="text-[12px] text-faint">requests · share</span>
        </div>
        {models.length === 0 ? (
          <p className="mt-3 text-[13px] text-muted">No model usage in this period.</p>
        ) : (
          <div className="mt-3 grid grid-cols-1 gap-x-6 gap-y-4 sm:grid-cols-2 lg:grid-cols-5">
            {models.map((model, index) => (
              <div key={model.key} className="min-w-0">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="truncate text-[13px] text-ink">{model.name}</span>
                  <span className="shrink-0 text-[12px] text-faint tabular-nums">{pct(model.share)}</span>
                </div>
                <div className="mt-0.5 truncate text-[11.5px] text-faint tabular-nums">
                  {model.provider ? `${model.provider} · ` : ""}{fmt(model.requests)} requests
                </div>
                <div className="mt-2 h-[3px] w-full bg-line">
                  <div
                    className={`h-full ${index === 0 ? "bg-mark" : "bg-bar"}`}
                    style={{ width: `${Math.max(2, model.share * 100)}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

OverviewCards.propTypes = {
  stats: PropTypes.shape({
    totalRequests: PropTypes.number,
    totalPromptTokens: PropTypes.number,
    totalCompletionTokens: PropTypes.number,
    totalCachedTokens: PropTypes.number,
    totalCost: PropTypes.number,
    totalCacheReadTokens: PropTypes.number,
    totalCacheCreationTokens: PropTypes.number,
    cacheEfficiency: PropTypes.number,
    claudeCacheEfficiency: PropTypes.number,
    claudeCacheReadTokens: PropTypes.number,
    claudeCacheCreationTokens: PropTypes.number,
    gptCacheEfficiency: PropTypes.number,
    gptCacheReadTokens: PropTypes.number,
    gptCacheInputTokens: PropTypes.number,
    byModel: PropTypes.object,
  }),
  periodLabel: PropTypes.string,
};
