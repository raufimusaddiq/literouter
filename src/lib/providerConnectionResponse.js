const PROVIDER_SPECIFIC_SECRETS = ["opendesignControlKey", "dpopJwk"];

export function describeUsageLink(usageLink) {
  if (!usageLink || typeof usageLink !== "object") return {};
  return {
    usageLinked: true,
    usageLinkStatus: usageLink.status === "expired" ? "expired" : "active",
    ...(usageLink.email ? { usageLinkedEmail: usageLink.email } : {}),
  };
}

export function toProviderConnectionResponse(connection) {
  const { apiKey, accessToken, refreshToken, idToken, usageLink, ...safe } = connection || {};
  const link = describeUsageLink(usageLink);
  const psd = safe.providerSpecificData;
  const needsSecretStrip = psd && typeof psd === "object" && PROVIDER_SPECIFIC_SECRETS.some((key) => Object.hasOwn(psd, key));
  if (!needsSecretStrip && !link.usageLinked) return safe;
  const providerSpecificData = { ...(psd && typeof psd === "object" ? psd : {}) };
  for (const key of PROVIDER_SPECIFIC_SECRETS) delete providerSpecificData[key];
  return { ...safe, providerSpecificData: { ...providerSpecificData, ...link } };
}
