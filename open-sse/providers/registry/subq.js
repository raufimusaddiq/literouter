export default {
  id: "subq",
  priority: 132,
  alias: "subq",
  aliases: [
    "subquadratic",
  ],
  uiAlias: "subq",
  display: {
    name: "SubQ",
    icon: "apps",
    color: "#0834BC",
    textIcon: "SQ",
    website: "https://subq.ai",
    description: "Subquadratic's 4M-context Savant model and Snap decision model.",
    notice: {
      text: "SubQ Savant reads up to 4M tokens and always reasons. Snap answers typed decision questions. GET /v1/models lists the models your key can call.",
      apiKeyUrl: "https://console.subq.ai",
    },
    docsUrl: "https://docs.subq.ai",
  },
  category: "apikey",
  authType: "apikey",
  authModes: [
    "apikey",
  ],
  transport: {
    baseUrl: "https://api.subq.ai/v1/chat/completions",
    validateUrl: "https://api.subq.ai/v1/models",
    thinkingFormat: "openai",
    auth: { combined: true, header: "Authorization", scheme: "bearer" },
  },
  transports: [
    {
      format: "openai",
      baseUrl: "https://api.subq.ai/v1/chat/completions",
      auth: { combined: true, header: "Authorization", scheme: "bearer" },
    },
    {
      format: "openai-responses",
      baseUrl: "https://api.subq.ai/v1/responses",
      auth: { combined: true, header: "Authorization", scheme: "bearer" },
    },
  ],
  systemOneTransport: {
    baseUrl: "https://api.subq.ai/v1/systemone",
  },
  models: [
    { id: "subq-savant-1.4", name: "SubQ Savant 1.4", noSamplingControls: true },
    { id: "subq-savant-1.5", name: "SubQ Savant 1.5", noSamplingControls: true },
    { id: "subq-savant-latest", name: "SubQ Savant Latest", noSamplingControls: true },
    { id: "subq-snap-1.3", name: "SubQ Snap 1.3", kind: "systemone" },
    { id: "subq-snap-latest", name: "SubQ Snap Latest", kind: "systemone" },
  ],
  serviceKinds: ["llm", "systemone"],
  passthroughModels: true,
};
