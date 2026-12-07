# Pricing

- **A zero rate means the model costs nothing to run here**, not that its price is unknown. Where: `open-sse/providers/pricing.js`
- **Never write `0` to mean "cache reads are free"**: an absent `cached` rate falls back to the input rate, so a zero and an absent field read the same. Where: `open-sse/providers/pricing.js`
- **Do not invent a converted rate for an IDR-only vendor**: add the vendor's own USD rate, or leave its paid models unpriced. Where: `open-sse/providers/pricing.js`
- **A free plan with nothing published gets an explicit zero row**, so the coverage check sees a decision rather than a gap. Where: `open-sse/providers/pricing.js`
