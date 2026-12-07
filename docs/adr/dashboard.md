# Dashboard SPA

- **The topology draws its own edges instead of using the built-in edge renderer**: the built-in marches `stroke-dasharray` per edge, which is too expensive for the animated provider graph. Where: `src/web/pages/dashboard/usage/components/TopologyMotion.js`
- **Only `mark`, `ok` and `danger` carry colour, and there are no gradients**: any other colour signals state that does not exist. Where: `src/web/globals.css`
- **`prefers-reduced-motion` must unmount decorative motion, not just set `animation: none`**: CSS cannot stop an SMIL animation, and the near-zero duration rule parks the comets at their keyframe ends. Where: `src/web/pages/dashboard/usage/components/TopologyMotion.js`
- **The topology is the one maximal-motion surface**; a status change gets a hit or done effect and nothing else (no strobe, shake or turbulence). Where: `src/web/pages/dashboard/usage/components/TopologyMotion.js`
- **The glow filter uses `filterUnits="userSpaceOnUse"`**: the default `objectBoundingBox` units collapse to zero width on a straight edge, so the filter renders nothing. Where: `src/web/pages/dashboard/usage/components/TopologyMotion.js`
- **Comet tails are stacked round-capped dashes, not a gradient**: an SVG gradient cannot follow a bezier curve. Where: `src/web/pages/dashboard/usage/components/TopologyMotion.js`
- **The update banner is noticed from a header on existing API calls**, with no polling and no extra request. Where: `src/shared/components/shell/UpdateBanner.js`
- **Client-only values must match the first render** or hydration mismatches. Where: `src/web/boot.js`
- **The viewport sets `viewport-fit=cover`**: iOS reports zero safe-area insets without it, so the fixed tab bar sits under the home indicator. Where: `src/web/index.html`
- **Install icons are PNG**: iOS ignores an SVG `apple-touch-icon`, and the maskable variant keeps the mark inside the 80% safe zone. Redraw the rasters when the mark changes. Where: `src/web/head.js`
- **The og:image URL is absolute from the request host** so crawlers can fetch it without a configured public URL; `no-store` on the HTML is what makes reflecting the host safe. Where: `src/web/head.js`
- **Icon rules sit inside `@layer base`**: unlayered CSS beats layered rules regardless of source order, so an unlayered rule would silently win. Where: `src/web/globals.css`
- **Form fields are at least 16px on phones**: a sub-16px field makes iOS zoom the page on focus and it never zooms back. `maximum-scale=1` was rejected because it breaks Android. Where: `src/web/globals.css`
