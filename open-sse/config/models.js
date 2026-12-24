export const AG_HELIUM_LEVELS = ["low", "medium", "high", "xhigh"];
export const AG_HELIUM_MODELS = AG_HELIUM_LEVELS.map((level) => {
  const id = `gemini-helium-${level}`;
  const label = level === "xhigh" ? "XHigh" : level[0].toUpperCase() + level.slice(1);
  return { id, name: `Gemini Helium (${label})`, upstreamModelId: `${id}(${level})` };
});
export const AG_HELIUM_DEFAULT = AG_HELIUM_MODELS.find(({ id }) => id.endsWith("-high"));
