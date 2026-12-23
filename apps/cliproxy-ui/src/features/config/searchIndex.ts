// Search index for the visual config editor's global "jump to field" search.
//
// IMPORTANT: this index is maintained by hand and is NOT what drives field
// rendering — it only powers search. When you add, remove, or move a field in
// components/sections/*.tsx (or fields/sharedFields.tsx), update the matching
// entry here, wrap the field's JSX in <FieldAnchor fieldId="..."> with the same
// `fieldId`, and map it in constants.ts FIELD_VALUE_KEYS.
// tests/configFieldParity.test.ts enforces the three-way parity — a missing or
// extra entry anywhere fails CI.

import { ADDITION_FIELDS } from './visualConfigAdditions';
import { SERVER_FIELDS } from './visualConfigServer';

export type VisualSectionId =
  'connectivity' | 'network' | 'logging' | 'quota' | 'streaming' | 'advanced' | 'payload';

export interface ConfigFieldSearchEntry {
  /** Stable anchor id; matches FieldAnchor's `fieldId` and the rendered DOM id. */
  fieldId: string;
  sectionId: VisualSectionId;
  /** i18n key resolved with t() at search time so matching follows the active language. */
  labelKey: string;
  /** Optional secondary i18n key shown next to the label to disambiguate duplicates
   *  (e.g. Claude vs Codex "User-Agent"). Also searchable. */
  qualifierKey?: string;
  /** Optional hint i18n key — searchable but not shown in results. */
  hintKey?: string;
  /** Backend YAML key aliases, e.g. ['proxy-url']. Static strings (language-agnostic). */
  yamlKeys?: string[];
  /** Extra synonyms to match against (language-agnostic, lowercase). */
  keywords?: string[];
}

/** DOM id for a field anchor — kept in one place so the index and the anchors agree. */
export const configFieldDomId = (fieldId: string) => `cfg-field-${fieldId}`;

type Translate = (key: string) => string;

// Compact helper: every label/hint key lives under config_management.visual.
const L = (key: string) => `config_management.visual.${key}`;

const field = (
  fieldId: string,
  sectionId: VisualSectionId,
  label: string,
  yamlPath: string,
  extra: { qualifier?: string; hint?: string; keywords?: string[] } = {}
): ConfigFieldSearchEntry => ({
  fieldId,
  sectionId,
  labelKey: L(label),
  ...(extra.qualifier && { qualifierKey: L(extra.qualifier) }),
  ...(extra.hint && { hintKey: L(extra.hint) }),
  yamlKeys: yamlPath.split('.'),
  ...(extra.keywords && { keywords: extra.keywords }),
});

/** Fields whose id, YAML path and translations all follow from the table that reads them. */
const fromTable = (
  fields: ReadonlyArray<{ key: string; path: readonly string[] }>,
  sectionOf: (path: readonly string[]) => VisualSectionId,
  group: string
) =>
  fields.map(({ key, path }) =>
    field(key, sectionOf(path), `${group}.${key}.label`, path.join('.'), {
      hint: `${group}.${key}.hint`,
    })
  );

export const CONFIG_FIELD_SEARCH_INDEX: ConfigFieldSearchEntry[] = [
  ...fromTable(ADDITION_FIELDS, ([top]) => (top === 'oauth' ? 'advanced' : 'network'), 'additions'),
  field(
    'codexLiveMediaRelayICEServers',
    'advanced',
    'additions.codexLiveMediaRelayICEServers.label',
    'oauth.providers.codex.live-media-relay.ice-servers',
    {
      hint: 'additions.codexLiveMediaRelayICEServers.hint',
      keywords: ['stun', 'turn', 'urls', 'username', 'credential'],
    }
  ),
  ...fromTable(SERVER_FIELDS, () => 'connectivity', 'serverExtras'),
  // connectivity
  field('host', 'connectivity', 'sections.server.host', 'server.host'),
  field('port', 'connectivity', 'sections.server.port', 'server.port'),
  field('authDir', 'connectivity', 'sections.auth.auth_dir', 'oauth.auth-dir', {
    hint: 'sections.auth.auth_dir_hint',
  }),
  field('apiKeys', 'connectivity', 'api_keys.label', 'access.api-keys', {
    keywords: ['api key', 'apikey', 'token'],
  }),
  field('tlsEnable', 'connectivity', 'sections.tls.enable', 'server.tls', {
    hint: 'sections.tls.enable_desc',
    keywords: ['tls', 'ssl', 'https'],
  }),
  field('tlsCert', 'connectivity', 'sections.tls.cert', 'server.tls.cert', {
    keywords: ['tls', 'ssl', 'certificate'],
  }),
  field('tlsKey', 'connectivity', 'sections.tls.key', 'server.tls.key', {
    keywords: ['tls', 'ssl', 'private key'],
  }),
  field(
    'rmAllowRemote',
    'connectivity',
    'sections.remote.allow_remote',
    'management.allow-remote',
    { hint: 'sections.remote.allow_remote_desc' }
  ),
  field(
    'rmDisableControlPanel',
    'connectivity',
    'sections.remote.disable_panel',
    'management.disable-control-panel'
  ),
  field(
    'rmDisableAutoUpdatePanel',
    'connectivity',
    'sections.remote.disable_auto_update_panel',
    'management.disable-auto-update-panel'
  ),
  field('rmSecretKey', 'connectivity', 'sections.remote.secret_key', 'management.secret-key'),
  field(
    'rmPanelRepo',
    'connectivity',
    'sections.remote.panel_repo',
    'management.panel-github-repository'
  ),
  // network
  field('proxyUrl', 'network', 'sections.network.proxy_url', 'requests.proxy-url'),
  field('requestRetry', 'network', 'sections.network.request_retry', 'routing.retry.request-retry'),
  field(
    'maxRetryCredentials',
    'network',
    'sections.network.max_retry_credentials',
    'routing.retry.max-retry-credentials',
    { hint: 'sections.network.max_retry_credentials_hint' }
  ),
  field(
    'maxRetryInterval',
    'network',
    'sections.network.max_retry_interval',
    'routing.retry.max-retry-interval',
    { hint: 'sections.network.max_retry_interval_hint' }
  ),
  field(
    'authAutoRefreshWorkers',
    'network',
    'sections.network.auth_auto_refresh_workers',
    'oauth.auth-auto-refresh-workers',
    { hint: 'sections.network.auth_auto_refresh_workers_hint' }
  ),
  field('routingStrategy', 'network', 'sections.network.routing_strategy', 'routing.strategy', {
    hint: 'sections.network.routing_strategy_hint',
    keywords: ['round-robin', 'weighted-round-robin', 'wrr', 'fill-first', 'expiring-first'],
  }),
  field(
    'disableImageGeneration',
    'network',
    'sections.network.disable_image_generation',
    'multimedia.disable-image-generation',
    {
      hint: 'sections.network.disable_image_generation_hint',
      keywords: ['false', 'true', 'chat', 'passthrough'],
    }
  ),
  field(
    'gptImage2BaseModel',
    'network',
    'sections.network.gpt_image_2_base_model',
    'multimedia.gpt-image-2-base-model',
    { hint: 'sections.network.gpt_image_2_base_model_hint' }
  ),
  field(
    'routingSessionAffinityTTL',
    'network',
    'sections.network.session_affinity_ttl',
    'routing.session-affinity-ttl'
  ),
  field(
    'forceModelPrefix',
    'network',
    'sections.network.force_model_prefix',
    'routing.force-model-prefix',
    { hint: 'sections.network.force_model_prefix_desc' }
  ),
  field(
    'passthroughHeaders',
    'network',
    'sections.network.passthrough_headers',
    'requests.passthrough-headers',
    { hint: 'sections.network.passthrough_headers_desc' }
  ),
  field(
    'disableCooling',
    'network',
    'sections.network.disable_cooling',
    'routing.cooldown.disable-cooling',
    { hint: 'sections.network.disable_cooling_desc' }
  ),
  field(
    'routingSessionAffinity',
    'network',
    'sections.network.session_affinity',
    'routing.session-affinity'
  ),
  field('wsAuth', 'network', 'sections.network.ws_auth', 'oauth.providers.aistudio.ws-auth', {
    hint: 'sections.network.ws_auth_desc',
    keywords: ['websocket'],
  }),
  // logging
  field('debug', 'logging', 'sections.system.debug', 'observability.logs.debug', {
    hint: 'sections.system.debug_desc',
  }),
  field('commercialMode', 'logging', 'sections.system.commercial_mode', 'server.commercial-mode', {
    hint: 'sections.system.commercial_mode_desc',
  }),
  field(
    'loggingToFile',
    'logging',
    'sections.system.logging_to_file',
    'observability.logs.logging-to-file',
    { hint: 'sections.system.logging_to_file_desc' }
  ),
  field(
    'logsMaxTotalSizeMb',
    'logging',
    'sections.system.logs_max_size',
    'observability.logs.logs-max-total-size-mb'
  ),
  field(
    'errorLogsMaxFiles',
    'logging',
    'sections.system.error_logs_max_files',
    'observability.logs.error-logs-max-files'
  ),
  field(
    'redisUsageQueueRetentionSeconds',
    'logging',
    'sections.system.redis_usage_retention',
    'observability.usage.redis-usage-queue-retention-seconds',
    { hint: 'sections.system.redis_usage_retention_hint' }
  ),
  field(
    'usageStatisticsEnabled',
    'logging',
    'sections.system.usage_statistics_enabled',
    'observability.usage.usage-statistics-enabled',
    { hint: 'sections.system.usage_statistics_enabled_desc' }
  ),
  // quota
  field(
    'quotaSwitchProject',
    'quota',
    'sections.quota.switch_project',
    'quota-exceeded.switch-project',
    { hint: 'sections.quota.switch_project_desc' }
  ),
  field(
    'quotaSwitchPreviewModel',
    'quota',
    'sections.quota.switch_preview_model',
    'quota-exceeded.switch-preview-model',
    { hint: 'sections.quota.switch_preview_model_desc' }
  ),
  field(
    'quotaAntigravityCredits',
    'quota',
    'sections.quota.antigravity_credits',
    'oauth.providers.antigravity.antigravity-credits'
  ),
  // streaming
  field(
    'streamingKeepaliveSeconds',
    'streaming',
    'sections.streaming.keepalive_seconds',
    'requests.streaming.keepalive-seconds',
    { hint: 'sections.streaming.keepalive_hint' }
  ),
  field(
    'streamingBootstrapRetries',
    'streaming',
    'sections.streaming.bootstrap_retries',
    'requests.streaming.bootstrap-retries',
    { hint: 'sections.streaming.bootstrap_hint' }
  ),
  field(
    'streamingNonstreamKeepalive',
    'streaming',
    'sections.streaming.nonstream_keepalive',
    'requests.nonstream-keepalive-interval',
    { hint: 'sections.streaming.nonstream_keepalive_hint' }
  ),
  // advanced
  field('pluginsEnabled', 'advanced', 'sections.system.plugins_enabled', 'plugins', {
    hint: 'sections.system.plugins_enabled_desc',
  }),
  field(
    'pluginStoreSources',
    'advanced',
    'sections.system.plugin_store_sources',
    'plugins.store-sources',
    { hint: 'sections.system.plugin_store_sources_hint' }
  ),
  field('pluginStoreAuth', 'advanced', 'sections.system.plugin_store_auth', 'plugins.store-auth', {
    hint: 'sections.system.plugin_store_auth_hint',
  }),
  field(
    'antigravitySensitiveWords',
    'advanced',
    'sections.system.antigravity_sensitive_words',
    'oauth.providers.antigravity.sensitive-words',
    {
      hint: 'sections.system.antigravity_sensitive_words_desc',
      keywords: ['antigravity', 'obfuscate', 'zero-width'],
    }
  ),
  field(
    'devinSensitiveWords',
    'advanced',
    'sections.system.devin_sensitive_words',
    'oauth.providers.devin.sensitive-words',
    {
      hint: 'sections.system.devin_sensitive_words_desc',
      keywords: ['devin', 'system prompt', 'remove line', 'obfuscate', 'zero-width'],
    }
  ),
  field(
    'antigravitySignatureCacheEnabled',
    'advanced',
    'sections.system.antigravity_signature_cache',
    'oauth.providers.antigravity.signature-cache-enabled',
    { hint: 'sections.system.antigravity_signature_cache_desc' }
  ),
  field(
    'antigravitySignatureBypassStrict',
    'advanced',
    'sections.system.antigravity_signature_strict',
    'oauth.providers.antigravity.signature-bypass-strict',
    { hint: 'sections.system.antigravity_signature_strict_desc' }
  ),
  field(
    'claudeHeaderUserAgent',
    'advanced',
    'sections.headers.user_agent',
    'oauth.providers.claude.header-defaults.user-agent',
    { qualifier: 'sections.headers.claude_title', keywords: ['claude'] }
  ),
  field(
    'claudeHeaderPackageVersion',
    'advanced',
    'sections.headers.package_version',
    'oauth.providers.claude.header-defaults.package-version',
    { qualifier: 'sections.headers.claude_title', keywords: ['claude'] }
  ),
  field(
    'claudeHeaderRuntimeVersion',
    'advanced',
    'sections.headers.runtime_version',
    'oauth.providers.claude.header-defaults.runtime-version',
    { qualifier: 'sections.headers.claude_title', keywords: ['claude'] }
  ),
  field(
    'claudeHeaderOs',
    'advanced',
    'sections.headers.os',
    'oauth.providers.claude.header-defaults.os',
    { qualifier: 'sections.headers.claude_title', keywords: ['claude'] }
  ),
  field(
    'claudeHeaderArch',
    'advanced',
    'sections.headers.arch',
    'oauth.providers.claude.header-defaults.arch',
    { qualifier: 'sections.headers.claude_title', keywords: ['claude'] }
  ),
  field(
    'claudeHeaderTimeout',
    'advanced',
    'sections.headers.timeout',
    'oauth.providers.claude.header-defaults.timeout',
    { qualifier: 'sections.headers.claude_title', keywords: ['claude'] }
  ),
  field(
    'claudeHeaderStabilizeDeviceProfile',
    'advanced',
    'sections.headers.stabilize_device',
    'oauth.providers.claude.header-defaults.stabilize-device-profile',
    {
      qualifier: 'sections.headers.claude_title',
      hint: 'sections.headers.stabilize_device_desc',
      keywords: ['claude'],
    }
  ),
  field(
    'codexHeaderUserAgent',
    'advanced',
    'sections.headers.user_agent',
    'oauth.providers.codex.header-defaults.user-agent',
    { qualifier: 'sections.headers.codex_title', keywords: ['codex'] }
  ),
  field(
    'codexHeaderBetaFeatures',
    'advanced',
    'sections.headers.beta_features',
    'oauth.providers.codex.header-defaults.beta-features',
    { qualifier: 'sections.headers.codex_title', keywords: ['codex'] }
  ),
  // payload
  field(
    'payloadDefaultRules',
    'payload',
    'sections.payload.default_rules',
    'requests.payload.default',
    { hint: 'sections.payload.default_rules_desc', keywords: ['payload', 'rule'] }
  ),
  field(
    'payloadDefaultRawRules',
    'payload',
    'sections.payload.default_raw_rules',
    'requests.payload.default-raw',
    { hint: 'sections.payload.default_raw_rules_desc', keywords: ['payload', 'rule', 'json'] }
  ),
  field(
    'payloadOverrideRules',
    'payload',
    'sections.payload.override_rules',
    'requests.payload.override',
    { hint: 'sections.payload.override_rules_desc', keywords: ['payload', 'rule'] }
  ),
  field(
    'payloadOverrideRawRules',
    'payload',
    'sections.payload.override_raw_rules',
    'requests.payload.override-raw',
    { hint: 'sections.payload.override_raw_rules_desc', keywords: ['payload', 'rule', 'json'] }
  ),
  field(
    'payloadFilterRules',
    'payload',
    'sections.payload.filter_rules',
    'requests.payload.filter',
    { hint: 'sections.payload.filter_rules_desc', keywords: ['payload', 'rule', 'filter'] }
  ),
];

const MAX_RESULTS = 8;

export function findConfigFieldById(
  fieldId: string | null | undefined
): ConfigFieldSearchEntry | undefined {
  if (!fieldId) return undefined;
  return CONFIG_FIELD_SEARCH_INDEX.find((entry) => entry.fieldId === fieldId);
}

/**
 * Lowercase substring search over label + qualifier + hint + YAML keys + keywords.
 * Returns the best ~8 matches, label/qualifier hits ranked above alias-only hits.
 */
export function searchConfigFields(query: string, t: Translate): ConfigFieldSearchEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];

  const scored: { entry: ConfigFieldSearchEntry; score: number }[] = [];

  for (const entry of CONFIG_FIELD_SEARCH_INDEX) {
    const label = t(entry.labelKey).toLowerCase();
    const qualifier = entry.qualifierKey ? t(entry.qualifierKey).toLowerCase() : '';
    const hint = entry.hintKey ? t(entry.hintKey).toLowerCase() : '';
    const yaml = (entry.yamlKeys ?? []).join('.').toLowerCase();
    const keywords = (entry.keywords ?? []).join(' ').toLowerCase();

    let score = Number.POSITIVE_INFINITY;
    if (label.startsWith(q)) score = 0;
    else if (label.includes(q)) score = 1;
    else if (qualifier.includes(q) || keywords.includes(q)) score = 2;
    else if (yaml.includes(q)) score = 3;
    else if (hint.includes(q)) score = 4;

    if (Number.isFinite(score)) scored.push({ entry, score });
  }

  scored.sort((a, b) => a.score - b.score);
  return scored.slice(0, MAX_RESULTS).map((item) => item.entry);
}
