# Pricing

- **A zero rate means the model costs nothing to run here**, not that its price is unknown. Where: `open-sse/providers/pricing.js`
- **Never write `0` to mean "cache reads are free"**: an absent `cached` rate falls back to the input rate, so a zero and an absent field read the same. Where: `open-sse/providers/pricing.js`
- **Do not invent a converted rate for an IDR-only vendor**: add the vendor's own USD rate, or leave its paid models unpriced. Where: `open-sse/providers/pricing.js`
- **A free plan with nothing published gets an explicit zero row**, so the coverage check sees a decision rather than a gap. Where: `open-sse/providers/pricing.js`
- **OpenKodo DeepSeek Flash rows use the standard rate** ($0.15 / $0.60 / $0.003 cached per 1M, from openkodo.ai/models); the 2x peak rate (Mon-Fri 01:00-04:00 and 06:00-10:00 UTC) is not modelled. Without a row the id fell through to the `deepseek-v*` pattern. Where: `open-sse/providers/pricing.js`
- **`alitp-intl` Token Plan ids bill at their model family's public list price as a stand-in** (no per-token plan rate is published): Qwen from `alibabacloud.com/help/en/model-studio/model-pricing (first input tier)`, GLM from `docs.z.ai/guides/overview/pricing`, DeepSeek from `api-docs.deepseek.com/quick_start/pricing (peak rate)`. Where: `open-sse/providers/pricing.js`
- **Kimi `k3.1-pro-highspeed` bills at the `k3.1-pro` list price as a stand-in** (no Moonshot-published highspeed rate). Where: `open-sse/providers/pricing.js`
