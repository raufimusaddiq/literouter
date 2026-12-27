export default {
  id: "typesafe",
  priority: 130,
  alias: "typesafe",
  display: {
    name: "TypeSafe AI",
    icon: "account_tree",
    color: "#E551BA",
    textIcon: "TS",
    website: "https://typesafe.ai",
    description: "Typed decision questions answered from a state document.",
    docsUrl: "https://docs.typesafe.ai/api",
    notice: {
      apiKeyUrl: "https://console.typesafe.ai",
    },
  },
  category: "apikey",
  transport: {
    baseUrl: "https://api.typesafe.ai/v1/systemone",
    format: "systemone",
    timeoutMs: 10000,
  },
  models: [
    { id: "jev-latest", name: "Jev (latest)", kind: "systemone" },
    { id: "jev-preview", name: "Jev (preview)", kind: "systemone" },
    { id: "jev-1.16.0", name: "Jev 1.16", kind: "systemone" },
    { id: "jev-1.14.0", name: "Jev 1.14", kind: "systemone" },
    { id: "jev-1.13.0", name: "Jev 1.13", kind: "systemone" },
  ],
  serviceKinds: ["systemone"],
};
