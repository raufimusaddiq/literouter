import initializeApp from "./initializeApp.js";

if (typeof window === "undefined" && !global.__appBootstrapped) {
  global.__appBootstrapped = true;
  initializeApp().catch((e) => console.error("[Bootstrap] init failed:", e.message));
}
