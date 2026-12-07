export const KNOWN_FREE_OPENCODE_MODELS = ["big-pickle"];

export function isOpencodeFreeModelId(id) {
  return typeof id === "string" && (id.endsWith("-free") || KNOWN_FREE_OPENCODE_MODELS.includes(id));
}

export function parseOpencodeFreeModels(data) {
  const raw = Array.isArray(data?.models) ? data.models : Array.isArray(data?.data) ? data.data : [];
  return raw
    .map((m) => ({ m, id: m?.id || m?.name }))
    .filter(({ id }) => isOpencodeFreeModelId(id))
    .map(({ m, id }) => {
      const caps = {};
      if (m.limit?.context > 0) caps.contextWindow = m.limit.context;
      if (m.limit?.output > 0) caps.maxOutput = m.limit.output;
      if (m.capabilities?.reasoning?.supported) caps.reasoning = true;
      if (m.capabilities?.tools?.supported) caps.tools = true;
      return { id, name: m.name || id, capabilities: Object.keys(caps).length ? caps : undefined };
    });
}

