import m001 from "./001-initial.js";
import m002 from "./002-purge-mitm-alias.js";
import m003 from "./003-fingerprint-usage-api-keys.js";
import m004 from "./004-usage-history-apikey-index.js";
import m005 from "./005-usage-rollup.js";
import m006 from "./006-key-budgets.js";
import m007 from "./007-key-limits.js";
import m008 from "./008-usage-event-id.js";
import m009 from "./009-usage-tenant.js";

export const MIGRATIONS = [m001, m002, m003, m004, m005, m006, m007, m008, m009].sort((a, b) => a.version - b.version);

export function latestVersion() {
  return MIGRATIONS.length ? MIGRATIONS[MIGRATIONS.length - 1].version : 0;
}
