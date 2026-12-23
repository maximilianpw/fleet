import { useCallback, useMemo, useReducer } from 'react';
import { isMap, isScalar, isSeq, parse as parseYaml, parseDocument } from 'yaml';
import type { Node, Pair, YAMLMap, YAMLSeq } from 'yaml';
import type {
  StreamingConfig,
  DisableImageGenerationMode,
  PluginStoreAuthApplyTo,
  PluginStoreAuthRule,
  PluginStoreAuthType,
  PayloadFilterRule,
  PayloadHeaderEntry,
  PayloadParamEntry,
  PayloadParamValueType,
  PayloadRule,
  RoutingStrategy,
  VisualConfigValues,
  VisualConfigValidationErrors,
  PayloadParamValidationErrorCode,
} from '@/types/visualConfig';
import { DEFAULT_VISUAL_VALUES } from '@/types/visualConfig';
import { assertConfigListsUnchanged, ConfigDraftConflictError } from '@/services/api/configPatch';
import {
  ICE_KEY,
  readVisualAdditions,
  writeVisualAdditions,
  writeICEServers,
  validateVisualAdditions,
} from '@/features/config/visualConfigAdditions';

import {
  readVisualServer,
  writeVisualServer,
  validateVisualServer,
} from '@/features/config/visualConfigServer';

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

type YamlDocument = ReturnType<typeof parseDocument>;
type YamlPath = string[];

function ensureMapInDoc(doc: YamlDocument, path: YamlPath): void {
  const existing = doc.getIn(path, true);
  if (isMap(existing)) return;
  // Use a YAML node here; plain objects are not treated as collections by subsequent `setIn`.
  doc.setIn(path, doc.createNode({}));
}

function deleteIfMapEmpty(doc: YamlDocument, path: YamlPath): void {
  const value = doc.getIn(path, true);
  if (!isMap(value)) return;
  if (value.items.length === 0) deletePathInDoc(doc, path);
}

/** Prune only ancestors made empty by this deletion; keep unknown sibling nodes. */
function deletePathInDoc(doc: YamlDocument, path: YamlPath): void {
  doc.deleteIn(path);
  if (path.length > 1) deleteIfMapEmpty(doc, path.slice(0, -1));
}

function setInDoc(doc: YamlDocument, path: YamlPath, value: unknown): void {
  // Callers only write dirty fields. Explicit false must override backend defaults
  // even when the original document omitted the key (for example, ws-auth).
  doc.setIn(path, value);
}

function setStringInDoc(doc: YamlDocument, path: YamlPath, value: string): void {
  if (value.trim()) doc.setIn(path, value);
  // Preserve existing empty-string keys to avoid dropping template blocks/comments.
  else if (doc.hasIn(path)) doc.setIn(path, '');
}

function setStringListInDoc(doc: YamlDocument, path: YamlPath, values: string[]): void {
  const next = parseStringList(values);
  if (next.length > 0) doc.setIn(path, next);
  else if (doc.hasIn(path)) deletePathInDoc(doc, path);
}

function setIntFromStringInDoc(doc: YamlDocument, path: YamlPath, value: string): void {
  if (!value.trim()) {
    if (doc.hasIn(path)) deletePathInDoc(doc, path);
  } else if (!getIntegerError(value)) {
    doc.setIn(path, Number(value));
  }
}

/** Unlike the setters above, an emptied list leaves its (possibly empty) parent in place. */
function setListOrDeleteInDoc(doc: YamlDocument, path: YamlPath, items: unknown[]): void {
  if (items.length > 0) doc.setIn(path, items);
  else if (doc.hasIn(path)) doc.deleteIn(path);
}

const PAYLOAD_FIELDS = [
  { field: 'payloadDefaultRules', section: 'default' },
  { field: 'payloadDefaultRawRules', section: 'default-raw' },
  { field: 'payloadOverrideRules', section: 'override' },
  { field: 'payloadOverrideRawRules', section: 'override-raw' },
  { field: 'payloadFilterRules', section: 'filter' },
] as const;

function hasPayloadDirtyFields(dirtyFields: Set<string>): boolean {
  return PAYLOAD_FIELDS.some(({ field }) => dirtyFields.has(field));
}

function getIntegerError(value: string): 'integer' | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return /^-?\d+$/.test(trimmed) && Number.isSafeInteger(Number(trimmed)) ? undefined : 'integer';
}

function getNonNegativeIntegerError(value: string): 'non_negative_integer' | undefined {
  if (getIntegerError(value)) return 'non_negative_integer';
  return Number(value.trim()) >= 0 ? undefined : 'non_negative_integer';
}

function getRangeError<E extends string>(value: string, max: number, error: E): E | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : 0;
  return parsed >= 1 && parsed <= max ? undefined : error;
}

export function getVisualConfigValidationErrors(
  values: VisualConfigValues,
  dirtyFields?: ReadonlySet<string>
): VisualConfigValidationErrors {
  return {
    ...validateVisualAdditions(values, dirtyFields),
    ...validateVisualServer(values),
    port: getRangeError(values.port, 65535, 'port_range'),
    errorLogsMaxFiles: getNonNegativeIntegerError(values.errorLogsMaxFiles),
    logsMaxTotalSizeMb: getNonNegativeIntegerError(values.logsMaxTotalSizeMb),
    redisUsageQueueRetentionSeconds: getRangeError(
      values.redisUsageQueueRetentionSeconds,
      3600,
      'integer_range_1_3600'
    ),
    requestRetry: getNonNegativeIntegerError(values.requestRetry),
    maxRetryCredentials: getIntegerError(values.maxRetryCredentials),
    maxRetryInterval: getIntegerError(values.maxRetryInterval),
    authAutoRefreshWorkers: getIntegerError(values.authAutoRefreshWorkers),
    'streaming.keepaliveSeconds': getIntegerError(values.streaming.keepaliveSeconds),
    'streaming.bootstrapRetries': getIntegerError(values.streaming.bootstrapRetries),
    'streaming.nonstreamKeepaliveInterval': getIntegerError(
      values.streaming.nonstreamKeepaliveInterval
    ),
  };
}

export function getPayloadParamValidationError(
  param: PayloadParamEntry
): PayloadParamValidationErrorCode | undefined {
  const trimmedValue = param.value.trim();

  switch (param.valueType) {
    case 'number': {
      if (!trimmedValue) return 'payload_invalid_number';
      const parsed = Number(trimmedValue);
      return Number.isFinite(parsed) ? undefined : 'payload_invalid_number';
    }
    case 'boolean': {
      const normalized = trimmedValue.toLowerCase();
      return normalized === 'true' || normalized === 'false'
        ? undefined
        : 'payload_invalid_boolean';
    }
    case 'json': {
      if (!trimmedValue) return 'payload_invalid_json';
      try {
        JSON.parse(param.value);
        return undefined;
      } catch {
        return 'payload_invalid_json';
      }
    }
    default:
      return undefined;
  }
}

function hasPayloadParamValidationErrors(rules: PayloadRule[]): boolean {
  return rules.some(
    (rule) =>
      rule.params.some((param) => Boolean(getPayloadParamValidationError(param))) ||
      rule.models.some(
        (model) =>
          (model.match ?? []).some((param) => Boolean(getPayloadParamValidationError(param))) ||
          (model.notMatch ?? []).some((param) => Boolean(getPayloadParamValidationError(param)))
      )
  );
}

/** Structural equality where an absent list equals an empty one. */
function isEqual(left: unknown, right: unknown, ignoreIds = false): boolean {
  if (left === right) return true;
  if (Array.isArray(left ?? right) && Array.isArray(right ?? left)) {
    const [a, b] = [left ?? [], right ?? []] as unknown[][];
    return a.length === b.length && a.every((item, index) => isEqual(item, b[index], ignoreIds));
  }
  const [a, b] = [asRecord(left), asRecord(right)];
  return (
    a !== null &&
    b !== null &&
    Object.keys({ ...a, ...b }).every(
      (key) => (ignoreIds && key === 'id') || isEqual(a[key], b[key], ignoreIds)
    )
  );
}

function parsePayloadParamValue(raw: unknown): { valueType: PayloadParamValueType; value: string } {
  if (typeof raw === 'number') {
    return { valueType: 'number', value: String(raw) };
  }

  if (typeof raw === 'boolean') {
    return { valueType: 'boolean', value: String(raw) };
  }

  if (raw === null || typeof raw === 'object') {
    try {
      const json = JSON.stringify(raw, null, 2);
      return { valueType: 'json', value: json ?? 'null' };
    } catch {
      return { valueType: 'json', value: String(raw) };
    }
  }

  return { valueType: 'string', value: String(raw ?? '') };
}

function parseRawPayloadParamValue(raw: unknown): string {
  if (typeof raw === 'string') return raw;

  try {
    const json = JSON.stringify(raw, null, 2);
    return json ?? '';
  } catch {
    return String(raw ?? '');
  }
}

function parsePayloadProtocol(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  return raw.trim() ? raw : undefined;
}

export function parseRoutingStrategy(raw: unknown): RoutingStrategy {
  const normalized = String(raw ?? '')
    .trim()
    .toLowerCase();
  if (['weighted-round-robin', 'weightedroundrobin', 'wrr'].includes(normalized)) {
    return 'weighted-round-robin';
  }
  if (['fill-first', 'fillfirst', 'ff'].includes(normalized)) return 'fill-first';
  if (['expiring-first', 'expiringfirst'].includes(normalized)) return 'expiring-first';
  return 'round-robin';
}

export function parseDisableImageGenerationMode(raw: unknown): DisableImageGenerationMode {
  if (raw === true) return 'true';
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase();
    if (normalized === 'true') return 'true';
    if (normalized === 'chat') return 'chat';
    if (normalized === 'passthrough') return 'passthrough';
  }
  return 'false';
}

function parsePayloadHeaders(raw: unknown, idPrefix: string): PayloadHeaderEntry[] {
  const record = asRecord(raw);
  if (!record) return [];

  return Object.entries(record).map(([name, value], index) => ({
    id: `${idPrefix}-header-${index}`,
    name,
    value: String(value ?? ''),
  }));
}

function parsePayloadConditions(raw: unknown, idPrefix: string): PayloadParamEntry[] {
  if (!Array.isArray(raw)) return [];

  const entries: PayloadParamEntry[] = [];
  raw.forEach((item, itemIndex) => {
    const record = asRecord(item);
    if (!record) {
      if (typeof item === 'string') {
        entries.push({
          id: `${idPrefix}-condition-${itemIndex}-0`,
          path: item,
          valueType: 'string',
          value: '',
        });
      }
      return;
    }

    Object.entries(record).forEach(([path, value], valueIndex) => {
      const parsedValue = parsePayloadParamValue(value);
      entries.push({
        id: `${idPrefix}-condition-${itemIndex}-${valueIndex}`,
        path,
        valueType: parsedValue.valueType,
        value: parsedValue.value,
      });
    });
  });

  return entries;
}

function parseStringList(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.map((item) => String(item ?? '').trim()).filter(Boolean) : [];
}

const PLUGIN_STORE_AUTH_TYPES: PluginStoreAuthType[] = [
  'none',
  'bearer',
  'basic',
  'header',
  'github-token',
];
const PLUGIN_STORE_AUTH_APPLY_TO: PluginStoreAuthApplyTo[] = ['registry', 'metadata', 'artifact'];

function parsePluginStoreAuthType(raw: unknown): PluginStoreAuthType {
  const value = String(raw ?? '')
    .trim()
    .toLowerCase();
  return PLUGIN_STORE_AUTH_TYPES.includes(value as PluginStoreAuthType)
    ? (value as PluginStoreAuthType)
    : 'none';
}

function parsePluginStoreAuthApplyTo(raw: unknown): PluginStoreAuthApplyTo[] {
  return parseStringList(raw)
    .map((item) => item.toLowerCase())
    .filter((item): item is PluginStoreAuthApplyTo =>
      PLUGIN_STORE_AUTH_APPLY_TO.includes(item as PluginStoreAuthApplyTo)
    );
}

const PLUGIN_STORE_AUTH_TEXT_KEYS = {
  tokenEnv: 'token-env',
  usernameEnv: 'username-env',
  passwordEnv: 'password-env',
  headerName: 'header-name',
  headerValueEnv: 'header-value-env',
} as const;
const PLUGIN_STORE_AUTH_TEXT = Object.entries(PLUGIN_STORE_AUTH_TEXT_KEYS) as Array<
  [keyof typeof PLUGIN_STORE_AUTH_TEXT_KEYS, string]
>;

function parsePluginStoreAuthRules(raw: unknown): PluginStoreAuthRule[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item, index) => {
    const record = asRecord(item);
    if (!record) return [];
    const rule = {
      id: `plugin-store-auth-${index}`,
      match: text.read(record.match),
      applyTo: parsePluginStoreAuthApplyTo(record['apply-to'] ?? record.apply_to),
      type: parsePluginStoreAuthType(record.type),
      ...Object.fromEntries(
        PLUGIN_STORE_AUTH_TEXT.map(([key, yamlKey]) => [key, text.read(record[yamlKey])])
      ),
      allowInsecure: Boolean(record['allow-insecure'] ?? record.allow_insecure),
    } as PluginStoreAuthRule;
    const filled =
      rule.match.trim() ||
      rule.type !== 'none' ||
      rule.applyTo.length > 0 ||
      PLUGIN_STORE_AUTH_TEXT.some(([key]) => rule[key].trim()) ||
      rule.allowInsecure;
    return filled ? [rule] : [];
  });
}

function parsePayloadModelEntries(raw: unknown, idPrefix: string): PayloadRule['models'] {
  if (!Array.isArray(raw)) return [];

  return raw.map((model, modelIndex) => {
    const modelRecord = asRecord(model);
    const nameRaw =
      typeof model === 'string' ? model : (modelRecord?.name ?? modelRecord?.id ?? '');
    const name = typeof nameRaw === 'string' ? nameRaw : String(nameRaw ?? '');
    const modelId = `${idPrefix}-${modelIndex}`;

    return {
      id: modelId,
      name,
      protocol: parsePayloadProtocol(modelRecord?.protocol),
      fromProtocol: parsePayloadProtocol(modelRecord?.['from-protocol']),
      headers: parsePayloadHeaders(modelRecord?.headers, modelId),
      match: parsePayloadConditions(modelRecord?.match, `${modelId}-match`),
      notMatch: parsePayloadConditions(modelRecord?.['not-match'], `${modelId}-not-match`),
      exist: parseStringList(modelRecord?.exist),
      notExist: parseStringList(modelRecord?.['not-exist']),
    };
  });
}

function parseRules<P>(
  rules: unknown,
  kind: '' | 'raw-' | 'filter-',
  parseParams: (raw: unknown, index: number) => P[]
): Array<{ id: string; models: PayloadRule['models']; params: P[] }> {
  if (!Array.isArray(rules)) return [];
  return rules.map((rule, index) => {
    const record = asRecord(rule) ?? {};
    return {
      id: `payload-${kind}rule-${index}`,
      models: parsePayloadModelEntries(record.models, `${kind}model-${index}`),
      params: parseParams(record.params, index),
    };
  });
}

const parsePayloadRules = (rules: unknown): PayloadRule[] =>
  parseRules(rules, '', (raw, index) =>
    Object.entries(asRecord(raw) ?? {}).map(([path, value], paramIndex) => ({
      id: `param-${index}-${paramIndex}`,
      path,
      ...parsePayloadParamValue(value),
    }))
  );

const parseRawPayloadRules = (rules: unknown): PayloadRule[] =>
  parseRules(rules, 'raw-', (raw, index) =>
    Object.entries(asRecord(raw) ?? {}).map(([path, value], paramIndex) => ({
      id: `raw-param-${index}-${paramIndex}`,
      path,
      valueType: 'json' as const,
      value: parseRawPayloadParamValue(value),
    }))
  );

const parsePayloadFilterRules = (rules: unknown): PayloadFilterRule[] =>
  parseRules(rules, 'filter-', (raw) => (Array.isArray(raw) ? raw.map(String) : []));

function serializePayloadParamEntryValue(param: PayloadParamEntry): unknown {
  if (param.valueType === 'number') {
    const num = Number(param.value);
    return Number.isFinite(num) ? num : param.value;
  }
  if (param.valueType === 'boolean') {
    return param.value === 'true';
  }
  if (param.valueType === 'json') {
    try {
      return JSON.parse(param.value);
    } catch {
      return param.value;
    }
  }
  return param.value;
}

function serializePluginStoreAuthForYaml(rules: PluginStoreAuthRule[]) {
  return rules.flatMap((rule) => {
    const match = rule.match.trim();
    if (!match) return [];
    const item: Record<string, unknown> = { match, type: rule.type };
    const applyTo = parseStringList(rule.applyTo);
    if (applyTo.length > 0) item['apply-to'] = applyTo;
    for (const [key, yamlKey] of PLUGIN_STORE_AUTH_TEXT) {
      if (rule[key].trim()) item[yamlKey] = rule[key].trim();
    }
    if (rule.allowInsecure) item['allow-insecure'] = true;
    return [item];
  });
}

function mapPair(map: YAMLMap, key: string): Pair | undefined {
  return map.items.find((pair) => String(isScalar(pair.key) ? pair.key.value : pair.key) === key);
}

const asNode = (value: unknown): Node | undefined =>
  value && typeof value === 'object' ? (value as Node) : undefined;

function preserveNodeComments(previous: Node | null | undefined, next: Node): Node {
  if (!previous) return next;
  next.comment = previous.comment;
  next.commentBefore = previous.commentBefore;
  next.spaceBefore = previous.spaceBefore;
  return next;
}

function updatePairValue(doc: YamlDocument, pair: Pair, value: unknown): void {
  if (isScalar(pair.value) && (value === null || typeof value !== 'object')) {
    pair.value.value = value;
    return;
  }
  pair.value = preserveNodeComments(asNode(pair.value), doc.createNode(value));
}

function setMapValue(doc: YamlDocument, map: YAMLMap, key: string, value: unknown): void {
  const pair = mapPair(map, key);
  if (pair) {
    updatePairValue(doc, pair, value);
  } else {
    map.items.push(doc.createPair(key, value));
  }
}

function deleteMapValue(map: YAMLMap, key: string): void {
  const pair = mapPair(map, key);
  if (pair) map.items.splice(map.items.indexOf(pair), 1);
}

function ensureCollection(doc: YamlDocument, map: YAMLMap, key: string, empty: object): Node {
  const next = doc.createNode(empty);
  const pair = mapPair(map, key);
  if (!pair) map.items.push(doc.createPair(key, next));
  else pair.value = preserveNodeComments(asNode(pair.value), next);
  return next;
}

function ensureMapValue(doc: YamlDocument, map: YAMLMap, key: string): YAMLMap {
  const existing = mapPair(map, key)?.value;
  return isMap(existing) ? existing : (ensureCollection(doc, map, key, {}) as YAMLMap);
}

function ensureSeqValue(doc: YamlDocument, map: YAMLMap, key: string): YAMLSeq {
  const existing = mapPair(map, key)?.value;
  return isSeq(existing) ? existing : (ensureCollection(doc, map, key, []) as YAMLSeq);
}

function replaceSequenceItems(seq: YAMLSeq, items: Node[]): void {
  const originalItems = [...seq.items] as Node[];
  const comments = new Map<Node, string | null | undefined>();
  originalItems.forEach((item, index) => {
    comments.set(item, index === 0 ? seq.commentBefore : item.commentBefore);
  });

  items.forEach((item) => {
    item.commentBefore = comments.get(item);
  });
  seq.items = items;
  seq.commentBefore = items.length > 0 ? items[0].commentBefore : undefined;
  if (items[0]) items[0].commentBefore = undefined;
}

function syncStringSequence(
  doc: YamlDocument,
  map: YAMLMap,
  key: string,
  baseline: string[] | undefined,
  desired: string[] | undefined
): void {
  const values = parseStringList(desired);
  if (values.length === 0) {
    deleteMapValue(map, key);
    return;
  }

  const seq = ensureSeqValue(doc, map, key);
  const available = (baseline ?? []).map((value, index) => ({ value: value.trim(), index }));
  const used = new Set<number>();
  const items = values.map((value) => {
    const match = available.find((item) => item.value === value && !used.has(item.index));
    const existing = match ? seq.items[match.index] : undefined;
    if (match) used.add(match.index);
    if (isScalar(existing)) {
      existing.value = value;
      return existing;
    }
    return doc.createNode(value);
  });
  replaceSequenceItems(seq, items);
}

function replaceMapItems(map: YAMLMap, items: Pair[]): void {
  const originalItems = [...map.items];
  const comments = new Map<Pair, string | null | undefined>();
  originalItems.forEach((pair, index) => {
    comments.set(pair, index === 0 ? map.commentBefore : asNode(pair.key)?.commentBefore);
  });

  items.forEach((pair) => {
    const key = asNode(pair.key);
    if (key) key.commentBefore = comments.get(pair);
  });
  map.items = items;
  const firstKeyNode = asNode(items[0]?.key);
  map.commentBefore = firstKeyNode?.commentBefore;
  if (firstKeyNode) firstKeyNode.commentBefore = undefined;
}

function syncEntryMap<T extends { id: string }>(
  doc: YamlDocument,
  map: YAMLMap,
  baseline: T[],
  desired: T[],
  getKey: (entry: T) => string,
  getValue: (entry: T) => unknown
): void {
  const pairsById = new Map<string, Pair>();
  baseline.forEach((entry) => {
    const pair = mapPair(map, getKey(entry));
    if (pair) pairsById.set(entry.id, pair);
  });

  const managedKeys = new Set(baseline.map((entry) => getKey(entry)));
  const entries = desired.filter((entry) => getKey(entry).trim());
  const desiredKeys = new Set(entries.map((entry) => getKey(entry).trim()));
  const items = entries.map((entry) => {
    const key = getKey(entry).trim();
    const pair = pairsById.get(entry.id) ?? doc.createPair(key, getValue(entry));
    if (isScalar(pair.key)) pair.key.value = key;
    else pair.key = doc.createNode(key);
    updatePairValue(doc, pair, getValue(entry));
    return pair;
  });
  const unmanagedItems = map.items.filter((pair) => {
    const key = String(isScalar(pair.key) ? pair.key.value : pair.key);
    return !managedKeys.has(key) && !desiredKeys.has(key);
  });
  replaceMapItems(map, [...items, ...unmanagedItems]);
}

function syncConditionSequence(
  doc: YamlDocument,
  modelMap: YAMLMap,
  key: string,
  baseline: PayloadParamEntry[] | undefined,
  desired: PayloadParamEntry[] | undefined
): void {
  // Unedited conditions retain their original grouping and nested value comments.
  if (JSON.stringify(baseline ?? []) === JSON.stringify(desired ?? [])) return;

  const entries = (desired ?? []).filter((entry) => entry.path.trim());
  if (entries.length === 0) {
    deleteMapValue(modelMap, key);
    return;
  }
  const seq = ensureSeqValue(doc, modelMap, key);
  const flattened: YAMLMap[] = [];
  seq.items.forEach((node, itemIndex) => {
    if (isMap(node)) {
      // Match parsePayloadConditions' Object.entries order, including numeric keys.
      // Every map field is a condition, not an unknown extension field. The backend
      // ANDs all fields across all maps, so singleton maps preserve its semantics.
      Object.keys(node.toJSON()).forEach((path) => {
        const pair = mapPair(node, path);
        if (!pair) return;
        const item = doc.createNode({}) as YAMLMap;
        item.flow = node.flow;
        item.items = [pair];
        if (pair === node.items[0]) {
          item.commentBefore = itemIndex === 0 ? seq.commentBefore : node.commentBefore;
          item.spaceBefore = node.spaceBefore;
        }
        if (pair === node.items[node.items.length - 1]) item.comment = node.comment;
        flattened.push(item);
      });
    } else if (isScalar(node) && typeof node.value === 'string') {
      // Keep the parser's compatibility with scalar entries without shifting IDs.
      const item = doc.createNode({ [node.value]: '' }) as YAMLMap;
      preserveNodeComments(node, item);
      if (itemIndex === 0) item.commentBefore = seq.commentBefore;
      flattened.push(item);
    }
  });
  const nodesById = new Map((baseline ?? []).map((entry, index) => [entry.id, flattened[index]]));
  const priorById = new Map((baseline ?? []).map((entry) => [entry.id, entry]));
  const items = entries.map((entry) => {
    const item = nodesById.get(entry.id) ?? (doc.createNode({}) as YAMLMap);
    const prior = priorById.get(entry.id);
    const pair = item.items[0];
    if (pair) {
      if (isScalar(pair.key)) pair.key.value = entry.path.trim();
      else pair.key = doc.createNode(entry.path.trim());
      if (prior?.value !== entry.value || prior?.valueType !== entry.valueType) {
        updatePairValue(doc, pair, serializePayloadParamEntryValue(entry));
      }
    } else {
      item.items.push(doc.createPair(entry.path.trim(), serializePayloadParamEntryValue(entry)));
    }
    return item;
  });
  // These are new singleton wrappers; replaceSequenceItems would discard their
  // comments because they are not members of the original sequence.
  seq.items = items;
  seq.commentBefore = items[0]?.commentBefore;
  if (items[0]) items[0].commentBefore = undefined;
}

function syncPayloadModels(
  doc: YamlDocument,
  ruleMap: YAMLMap,
  baseline: PayloadRule['models'],
  desired: PayloadRule['models']
): void {
  const models = desired.filter((model) => model.name.trim());
  const seq = ensureSeqValue(doc, ruleMap, 'models');
  const nodesById = new Map(baseline.map((model, index) => [model.id, seq.items[index]]));
  const items = models.map((model) => {
    const existing = nodesById.get(model.id);
    const modelMap = isMap(existing) ? existing : (doc.createNode({}) as YAMLMap);
    const prior = baseline.find((candidate) => candidate.id === model.id);
    setMapValue(doc, modelMap, 'name', model.name.trim());
    if (model.protocol) setMapValue(doc, modelMap, 'protocol', model.protocol);
    else deleteMapValue(modelMap, 'protocol');
    if (model.fromProtocol) setMapValue(doc, modelMap, 'from-protocol', model.fromProtocol);
    else deleteMapValue(modelMap, 'from-protocol');

    const headers = model.headers?.filter((header) => header.name.trim()) ?? [];
    if (headers.length) {
      const headersMap = ensureMapValue(doc, modelMap, 'headers');
      syncEntryMap(
        doc,
        headersMap,
        prior?.headers ?? [],
        headers,
        (header) => header.name,
        (header) => header.value
      );
    } else deleteMapValue(modelMap, 'headers');

    syncConditionSequence(doc, modelMap, 'match', prior?.match, model.match);
    syncConditionSequence(doc, modelMap, 'not-match', prior?.notMatch, model.notMatch);
    syncStringSequence(doc, modelMap, 'exist', prior?.exist, model.exist);
    syncStringSequence(doc, modelMap, 'not-exist', prior?.notExist, model.notExist);
    return modelMap;
  });
  replaceSequenceItems(seq, items);
}

function syncPayloadRules<R extends PayloadRule | PayloadFilterRule>(
  doc: YamlDocument,
  section: string,
  baseline: R[],
  desired: R[],
  syncParams: (ruleMap: YAMLMap, prior: R | undefined, rule: R) => void
): void {
  const payload = doc.getIn(['requests', 'payload'], true);
  if (!isMap(payload)) throw new Error('Expected payload map');
  const rules = desired.filter((rule) => rule.models.some((model) => model.name.trim()));
  if (rules.length === 0) {
    deleteMapValue(payload, section);
    return;
  }

  const seq = ensureSeqValue(doc, payload, section);
  const nodesById = new Map(baseline.map((rule, index) => [rule.id, seq.items[index]]));
  const items = rules.map((rule) => {
    const existing = nodesById.get(rule.id);
    const ruleMap = isMap(existing) ? existing : (doc.createNode({}) as YAMLMap);
    const prior = baseline.find((candidate) => candidate.id === rule.id);
    syncPayloadModels(doc, ruleMap, prior?.models ?? [], rule.models);
    syncParams(ruleMap, prior, rule);
    return ruleMap;
  });
  replaceSequenceItems(seq, items);
}

function syncPayloadSection(
  doc: YamlDocument,
  { field, section }: (typeof PAYLOAD_FIELDS)[number],
  baseline: VisualConfigValues,
  desired: VisualConfigValues
): void {
  if (field === 'payloadFilterRules') {
    syncPayloadRules(doc, section, baseline[field], desired[field], (ruleMap, prior, rule) =>
      syncStringSequence(doc, ruleMap, 'params', prior?.params, rule.params)
    );
    return;
  }
  const raw = section.endsWith('-raw');
  syncPayloadRules(doc, section, baseline[field], desired[field], (ruleMap, prior, rule) =>
    syncEntryMap(
      doc,
      ensureMapValue(doc, ruleMap, 'params'),
      prior?.params ?? [],
      rule.params,
      (param) => param.path,
      (param) => (raw ? param.value : serializePayloadParamEntryValue(param))
    )
  );
}

/** IDs are editor identity, not YAML data. Reserve exact matches before matching edited
 * entries, so a deletion/reorder cannot steal another entry's AST node. New entries
 * use a separate namespace rather than their parsed positional IDs.
 */
function withoutEditorIds(value: unknown): string {
  return JSON.stringify(value, (key, item: unknown) => (key === 'id' ? undefined : item));
}

function alignRebasedEntries<T extends { id: string }>(
  baseline: T[],
  draft: T[],
  identity: (entry: T) => string,
  alignChildren: (entry: T, prior: T | undefined) => T = (entry) => entry
): T[] {
  const available = new Set(baseline.map((_, index) => index));
  const matches = new Map<number, number>();
  for (const key of [withoutEditorIds, identity]) {
    draft.forEach((entry, index) => {
      if (matches.has(index)) return;
      const signature = key(entry);
      const match = [...available].find((candidate) => key(baseline[candidate]) === signature);
      if (match !== undefined) {
        matches.set(index, match);
        available.delete(match);
      }
    });
  }
  return draft.map((entry, index) => {
    const match = matches.get(index);
    const prior = match === undefined ? undefined : baseline[match];
    return alignChildren({ ...entry, id: prior?.id ?? `rebase-new-${entry.id}` }, prior);
  });
}

function alignRebasedModels(
  draft: PayloadRule['models'],
  baseline: PayloadRule['models']
): PayloadRule['models'] {
  const alignParams = (entries: PayloadParamEntry[], prior: PayloadParamEntry[]) =>
    alignRebasedEntries(prior, entries, (entry) => entry.path);
  return alignRebasedEntries(
    baseline,
    draft,
    (model) => JSON.stringify([model.name, model.protocol, model.fromProtocol]),
    (model, prior) => ({
      ...model,
      headers: alignRebasedEntries(
        prior?.headers ?? [],
        model.headers ?? [],
        (entry) => entry.name
      ),
      match: alignParams(model.match ?? [], prior?.match ?? []),
      notMatch: alignParams(model.notMatch ?? [], prior?.notMatch ?? []),
    })
  );
}

function alignRebasedValues(
  baseline: VisualConfigValues,
  draft: VisualConfigValues
): VisualConfigValues {
  const ruleIdentity = (rule: PayloadRule | PayloadFilterRule) =>
    JSON.stringify(rule.models.map((model) => [model.name, model.protocol, model.fromProtocol]));
  const alignRules = (prior: PayloadRule[], rules: PayloadRule[]) =>
    alignRebasedEntries(prior, rules, ruleIdentity, (rule, original) => ({
      ...rule,
      models: alignRebasedModels(rule.models, original?.models ?? []),
      params: alignRebasedEntries(original?.params ?? [], rule.params, (param) => param.path),
    }));
  return {
    ...draft,
    [ICE_KEY]: alignRebasedEntries(baseline[ICE_KEY], draft[ICE_KEY], (row) => row.urlsText),
    ...Object.fromEntries(
      PAYLOAD_FIELDS.flatMap(({ field }) =>
        field === 'payloadFilterRules' ? [] : [[field, alignRules(baseline[field], draft[field])]]
      )
    ),
    payloadFilterRules: alignRebasedEntries(
      baseline.payloadFilterRules,
      draft.payloadFilterRules,
      ruleIdentity,
      (rule, original) => ({
        ...rule,
        models: alignRebasedModels(rule.models, original?.models ?? []),
      })
    ),
    pluginStoreAuth: alignRebasedEntries(
      baseline.pluginStoreAuth,
      draft.pluginStoreAuth,
      (rule) => rule.match
    ),
  };
}

type FieldKey = keyof VisualConfigValues | `streaming.${keyof StreamingConfig}`;
type FieldValue<K> = K extends keyof VisualConfigValues ? VisualConfigValues[K] : string;

interface Codec<T> {
  read: (raw: unknown) => T;
  write: (doc: YamlDocument, path: YamlPath, value: T, baseline: T) => void;
}

const bool = (fallback = false): Codec<boolean> => ({
  read: (raw) => Boolean(raw ?? fallback),
  write: setInDoc,
});
const text: Codec<string> = {
  read: (raw) => (typeof raw === 'string' ? raw : ''),
  write: setStringInDoc,
};
const int: Codec<string> = { read: (raw) => String(raw ?? ''), write: setIntFromStringInDoc };
const list: Codec<string[]> = { read: parseStringList, write: setStringListInDoc };

type Fields = { [K in FieldKey]?: [path: string, codec: Codec<FieldValue<K>>] };

/**
 * Where each field lives in the YAML and how it is read and written. New keys are written in this
 * order. `map` is created before its fields are written and removed again if it ends up empty.
 */
const SECTIONS: Array<{ map?: string; fields: Fields }> = [
  { fields: { host: ['server.host', text], port: ['server.port', int] } },
  {
    map: 'server.tls',
    fields: {
      tlsEnable: ['server.tls.enable', bool()],
      tlsCert: ['server.tls.cert', text],
      tlsKey: ['server.tls.key', text],
    },
  },
  {
    map: 'management',
    fields: {
      rmAllowRemote: ['management.allow-remote', bool()],
      rmSecretKey: ['management.secret-key', text],
      rmDisableControlPanel: ['management.disable-control-panel', bool()],
      rmDisableAutoUpdatePanel: ['management.disable-auto-update-panel', bool()],
      rmPanelRepo: ['management.panel-github-repository', text],
    },
  },
  {
    fields: {
      authDir: ['oauth.auth-dir', text],
      apiKeysText: [
        'access.api-keys',
        {
          read: (raw) =>
            parseStringList(
              Array.isArray(raw) ? raw.filter((key) => typeof key === 'string') : []
            ).join('\n'),
          write: (doc, path, value) =>
            setListOrDeleteInDoc(doc, path, parseStringList(value.split('\n'))),
        },
      ],
    },
  },
  {
    map: 'plugins',
    fields: {
      pluginsEnabled: ['plugins.enabled', bool()],
      pluginStoreSources: ['plugins.store-sources', list],
      pluginStoreAuth: [
        'plugins.store-auth',
        {
          read: parsePluginStoreAuthRules,
          write: (doc, path, value) =>
            setListOrDeleteInDoc(doc, path, serializePluginStoreAuthForYaml(value)),
        },
      ],
    },
  },
  {
    fields: {
      debug: ['observability.logs.debug', bool()],
      commercialMode: ['server.commercial-mode', bool()],
      loggingToFile: ['observability.logs.logging-to-file', bool()],
      logsMaxTotalSizeMb: ['observability.logs.logs-max-total-size-mb', int],
      errorLogsMaxFiles: ['observability.logs.error-logs-max-files', int],
      usageStatisticsEnabled: ['observability.usage.usage-statistics-enabled', bool()],
      redisUsageQueueRetentionSeconds: [
        'observability.usage.redis-usage-queue-retention-seconds',
        int,
      ],
      proxyUrl: ['requests.proxy-url', text],
      forceModelPrefix: ['routing.force-model-prefix', bool()],
      passthroughHeaders: ['requests.passthrough-headers', bool()],
      requestRetry: ['routing.retry.request-retry', int],
      maxRetryCredentials: ['routing.retry.max-retry-credentials', int],
      maxRetryInterval: ['routing.retry.max-retry-interval', int],
      disableCooling: ['routing.cooldown.disable-cooling', bool()],
      disableImageGeneration: [
        'multimedia.disable-image-generation',
        {
          read: parseDisableImageGenerationMode,
          write: (doc, path, value) => {
            if (value === 'false' && !doc.hasIn(path)) return;
            doc.setIn(path, value === 'true' || (value === 'false' ? false : value));
          },
        },
      ],
      gptImage2BaseModel: ['multimedia.gpt-image-2-base-model', text],
      authAutoRefreshWorkers: ['oauth.auth-auto-refresh-workers', int],
      wsAuth: ['oauth.providers.aistudio.ws-auth', bool(true)],
    },
  },
  {
    map: 'oauth.providers.antigravity',
    fields: { antigravitySensitiveWords: ['oauth.providers.antigravity.sensitive-words', list] },
  },
  {
    map: 'oauth.providers.devin',
    fields: {
      devinSensitiveWords: [
        'oauth.providers.devin.sensitive-words',
        {
          read: parseStringList,
          write: (doc, path, value, baseline) => {
            const devin = doc.getIn(path.slice(0, -1), true);
            if (isMap(devin)) syncStringSequence(doc, devin, 'sensitive-words', baseline, value);
          },
        },
      ],
    },
  },
  {
    fields: {
      antigravitySignatureCacheEnabled: [
        'oauth.providers.antigravity.signature-cache-enabled',
        {
          read: bool(true).read,
          write: (doc, path, value) => {
            if (doc.hasIn(path) || !value) doc.setIn(path, value);
          },
        },
      ],
      antigravitySignatureBypassStrict: [
        'oauth.providers.antigravity.signature-bypass-strict',
        bool(),
      ],
    },
  },
  {
    map: 'oauth.providers.claude.header-defaults',
    fields: {
      claudeHeaderUserAgent: ['oauth.providers.claude.header-defaults.user-agent', text],
      claudeHeaderPackageVersion: ['oauth.providers.claude.header-defaults.package-version', text],
      claudeHeaderRuntimeVersion: ['oauth.providers.claude.header-defaults.runtime-version', text],
      claudeHeaderOs: ['oauth.providers.claude.header-defaults.os', text],
      claudeHeaderArch: ['oauth.providers.claude.header-defaults.arch', text],
      claudeHeaderTimeout: ['oauth.providers.claude.header-defaults.timeout', text],
      claudeHeaderStabilizeDeviceProfile: [
        'oauth.providers.claude.header-defaults.stabilize-device-profile',
        bool(),
      ],
    },
  },
  {
    map: 'oauth.providers.codex.header-defaults',
    fields: {
      codexHeaderUserAgent: ['oauth.providers.codex.header-defaults.user-agent', text],
      codexHeaderBetaFeatures: ['oauth.providers.codex.header-defaults.beta-features', text],
    },
  },
  {
    map: 'quota-exceeded',
    fields: {
      quotaSwitchProject: ['quota-exceeded.switch-project', bool()],
      quotaSwitchPreviewModel: ['quota-exceeded.switch-preview-model', bool()],
      quotaAntigravityCredits: ['oauth.providers.antigravity.antigravity-credits', bool()],
    },
  },
  {
    map: 'routing',
    fields: {
      routingStrategy: ['routing.strategy', { read: parseRoutingStrategy, write: setInDoc }],
      routingSessionAffinity: ['routing.session-affinity', bool()],
      routingSessionAffinityTTL: ['routing.session-affinity-ttl', text],
    },
  },
  {
    map: 'requests.streaming',
    fields: {
      'streaming.keepaliveSeconds': ['requests.streaming.keepalive-seconds', int],
      'streaming.bootstrapRetries': ['requests.streaming.bootstrap-retries', int],
    },
  },
  {
    fields: {
      'streaming.nonstreamKeepaliveInterval': ['requests.nonstream-keepalive-interval', int],
    },
  },
];

const fieldEntries = (fields: Fields) =>
  Object.entries(fields).map(([key, [path, codec]]) => ({
    key: key as FieldKey,
    path: path.split('.'),
    codec: codec as Codec<unknown>,
  }));

function fieldValue(values: VisualConfigValues, key: FieldKey): unknown {
  const [outer, leaf] = key.split('.') as [keyof VisualConfigValues, (keyof StreamingConfig)?];
  return leaf ? values.streaming[leaf] : values[outer];
}

function writeSections(
  doc: YamlDocument,
  values: VisualConfigValues,
  baseline: VisualConfigValues,
  dirtyFields: ReadonlySet<string>
): void {
  for (const { map, fields } of SECTIONS) {
    const dirty = fieldEntries(fields).filter(({ key }) => dirtyFields.has(key));
    if (dirty.length === 0) continue;
    if (map) ensureMapInDoc(doc, map.split('.'));
    for (const { key, path, codec } of dirty) {
      codec.write(doc, path, fieldValue(values, key), fieldValue(baseline, key));
    }
    if (map) deleteIfMapEmpty(doc, map.split('.'));
  }
}

type VisualConfigState = {
  baselineYaml: string;
  visualValues: VisualConfigValues;
  baselineValues: VisualConfigValues;
  dirtyFields: Set<string>;
  visualParseError: string | null;
  rebasedPayload: { yaml: string; serverYaml: string; values: VisualConfigValues } | null;
};

type VisualConfigAction =
  | {
      type: 'load_success';
      yaml: string;
      values: VisualConfigValues;
    }
  | {
      type: 'rebase_success';
      baseline: VisualConfigValues;
      draft: VisualConfigValues;
      draftYaml: string;
      serverYaml: string;
    }
  | {
      type: 'load_error';
      error: string;
    }
  | {
      type: 'set_values';
      values: Partial<VisualConfigValues>;
    };

function createInitialVisualConfigState(): VisualConfigState {
  const initialValues = structuredClone(DEFAULT_VISUAL_VALUES);
  return {
    baselineYaml: '{}',
    visualValues: initialValues,
    baselineValues: structuredClone(initialValues),
    dirtyFields: new Set(),
    visualParseError: null,
    rebasedPayload: null,
  };
}

function mergeVisualConfigValues(
  currentValues: VisualConfigValues,
  patch: Partial<VisualConfigValues>
): VisualConfigValues {
  const nextValues: VisualConfigValues = { ...currentValues, ...patch } as VisualConfigValues;
  if (patch.streaming) {
    nextValues.streaming = { ...currentValues.streaming, ...patch.streaming };
  }
  return nextValues;
}

/** Drops from or adds to the dirty set each patched field; streaming is tracked by its leaves. */
function getNextDirtyFields(
  currentDirtyFields: Set<string>,
  patch: Partial<VisualConfigValues>,
  nextValues: VisualConfigValues,
  baselineValues: VisualConfigValues
): Set<string> {
  const nextDirtyFields = new Set(currentDirtyFields);
  const { streaming, ...rest } = patch;
  const keys = [
    ...Object.keys(rest),
    ...Object.keys(streaming ?? {}).map((key) => `streaming.${key}`),
  ] as FieldKey[];
  for (const key of keys) {
    const ignoreIds = key === ICE_KEY || key === 'pluginStoreAuth';
    if (isEqual(fieldValue(nextValues, key), fieldValue(baselineValues, key), ignoreIds)) {
      nextDirtyFields.delete(key);
    } else {
      nextDirtyFields.add(key);
    }
  }
  return nextDirtyFields;
}

function visualConfigReducer(
  state: VisualConfigState,
  action: VisualConfigAction
): VisualConfigState {
  switch (action.type) {
    case 'load_success':
      return {
        baselineYaml: action.yaml,
        visualValues: action.values,
        baselineValues: structuredClone(action.values),
        rebasedPayload: null,
        dirtyFields: new Set(),
        visualParseError: null,
      };
    case 'rebase_success': {
      const values = alignRebasedValues(action.baseline, action.draft);
      return {
        baselineYaml: action.serverYaml,
        visualValues: values,
        baselineValues: action.baseline,
        rebasedPayload: {
          yaml: action.draftYaml,
          serverYaml: action.serverYaml,
          values: structuredClone(values),
        },
        dirtyFields: getNextDirtyFields(new Set(), values, values, action.baseline),
        visualParseError: null,
      };
    }
    case 'load_error':
      return {
        ...state,
        visualParseError: action.error,
      };
    case 'set_values': {
      const nextValues = mergeVisualConfigValues(state.visualValues, action.values);
      const nextDirtyFields = getNextDirtyFields(
        state.dirtyFields,
        action.values,
        nextValues,
        state.baselineValues
      );

      return {
        ...state,
        visualValues: nextValues,
        dirtyFields: nextDirtyFields,
      };
    }
    default:
      return state;
  }
}

function parseVisualValuesFromYaml(yamlContent: string): VisualConfigValues {
  const document = parseDocument(yamlContent);
  if (document.errors.length > 0) {
    throw new Error(document.errors[0]?.message ?? 'Invalid YAML');
  }

  const parsed: unknown = parseYaml(yamlContent);
  const rawAt = (path: string[]) =>
    path.reduce<unknown>((node, key) => asRecord(node)?.[key], parsed);
  const payload = asRecord(rawAt(['requests', 'payload']));
  const values = {
    ...readVisualAdditions(document),
    ...readVisualServer(document),
    payloadDefaultRules: parsePayloadRules(payload?.default),
    payloadDefaultRawRules: parseRawPayloadRules(payload?.['default-raw']),
    payloadOverrideRules: parsePayloadRules(payload?.override),
    payloadOverrideRawRules: parseRawPayloadRules(payload?.['override-raw']),
    payloadFilterRules: parsePayloadFilterRules(payload?.filter),
    streaming: {},
  } as VisualConfigValues;
  for (const { key, path, codec } of SECTIONS.flatMap(({ fields }) => fieldEntries(fields))) {
    const value = codec.read(rawAt(path));
    if (key.startsWith('streaming.')) {
      Object.assign(values.streaming, { [key.slice('streaming.'.length)]: value });
    } else {
      Object.assign(values, { [key]: value });
    }
  }
  return values;
}

export function useVisualConfig() {
  const [state, dispatch] = useReducer(
    visualConfigReducer,
    undefined,
    createInitialVisualConfigState
  );
  const {
    visualValues,
    baselineValues,
    baselineYaml,
    visualParseError,
    dirtyFields,
    rebasedPayload,
  } = state;
  const visualDirty = dirtyFields.size > 0;
  const visualValidationErrors = useMemo(
    () => getVisualConfigValidationErrors(visualValues, dirtyFields),
    [visualValues, dirtyFields]
  );
  const visualHasPayloadValidationErrors = useMemo(
    () =>
      PAYLOAD_FIELDS.some(
        ({ field }) =>
          field !== 'payloadFilterRules' && hasPayloadParamValidationErrors(visualValues[field])
      ),
    [visualValues]
  );

  const loadVisualValuesFromYaml = useCallback((yamlContent: string) => {
    try {
      const newValues = parseVisualValuesFromYaml(yamlContent);
      dispatch({ type: 'load_success', values: newValues, yaml: yamlContent });
      return { ok: true as const };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Invalid YAML';
      dispatch({ type: 'load_error', error: message });
      return { ok: false as const, error: message };
    }
  }, []);

  // Both documents are parsed before dispatch so a malformed draft cannot advance the baseline.
  const rebaseVisualValuesFromYaml = useCallback((serverYaml: string, draftYaml: string) => {
    try {
      const baseline = parseVisualValuesFromYaml(serverYaml);
      const draft = parseVisualValuesFromYaml(draftYaml);
      dispatch({ type: 'rebase_success', baseline, draft, draftYaml, serverYaml });
      return { ok: true as const };
    } catch (error: unknown) {
      // A failed readback is not a parse failure of the user's retained draft. Keep
      // the whole editor state intact; the document hook blocks editing until recovery.
      const message = error instanceof Error ? error.message : 'Invalid YAML';
      return { ok: false as const, error: message };
    }
  }, []);

  const applyVisualChangesToYaml = useCallback(
    (currentYaml: string, target: 'server' | 'draft' = 'server'): string => {
      try {
        const doc = parseDocument(currentYaml);
        if (doc.errors.length > 0) return currentYaml;
        if (!isMap(doc.contents)) {
          doc.contents = doc.createNode({}) as unknown as typeof doc.contents;
        }
        // YAML has no stable rule IDs. For rebased payload edits, retain the already
        // merged draft's AST as well as its ID snapshot. Inferring lineage solely
        // from server/draft contents is ambiguous (e.g. delete + rename + append),
        // and could otherwise attach unknown fields to the wrong rule/model.
        const payloadBaseline = rebasedPayload?.values ?? baselineValues;
        if (rebasedPayload && hasPayloadDirtyFields(dirtyFields)) {
          const draftDoc = parseDocument(rebasedPayload.yaml);
          PAYLOAD_FIELDS.forEach(({ field, section }) => {
            if (!dirtyFields.has(field)) return;
            const path = ['requests', 'payload', section];
            const node = draftDoc.getIn(path, true);
            if (node) {
              ensureMapInDoc(doc, ['requests']);
              ensureMapInDoc(doc, ['requests', 'payload']);
              doc.setIn(path, node);
            } else if (doc.hasIn(path)) {
              deletePathInDoc(doc, path);
            }
          });
        }
        const values = visualValues;
        writeVisualAdditions(doc, values, dirtyFields);
        writeVisualServer(
          doc,
          values,
          dirtyFields,
          rebasedPayload?.yaml ?? baselineYaml,
          rebasedPayload?.serverYaml ?? baselineYaml,
          target === 'server'
        );
        if (dirtyFields.has(ICE_KEY)) {
          writeICEServers(
            doc,
            rebasedPayload?.yaml ?? baselineYaml,
            rebasedPayload?.serverYaml ?? baselineYaml,
            payloadBaseline[ICE_KEY],
            values[ICE_KEY],
            target === 'server'
          );
        }

        // The backend accepts null routing as defaults, but YAML setIn cannot traverse it.
        // Normalize only this legal null section, and only when routing is being edited.
        const routingNode = doc.getIn(['routing'], true);
        if (
          isScalar(routingNode) &&
          routingNode.value === null &&
          [
            'forceModelPrefix',
            'requestRetry',
            'maxRetryCredentials',
            'maxRetryInterval',
            'disableCooling',
            'routingStrategy',
            'routingSessionAffinity',
            'routingSessionAffinityTTL',
          ].some((field) => dirtyFields.has(field as keyof VisualConfigValues))
        ) {
          ensureMapInDoc(doc, ['routing']);
        }

        writeSections(doc, values, baselineValues, dirtyFields);
        if (hasPayloadDirtyFields(dirtyFields)) {
          ensureMapInDoc(doc, ['requests', 'payload']);
          for (const entry of PAYLOAD_FIELDS) {
            if (dirtyFields.has(entry.field)) {
              syncPayloadSection(doc, entry, payloadBaseline, values);
            }
          }
          deleteIfMapEmpty(doc, ['requests', 'payload']);
        }

        const draftYaml = doc.toString({ indent: 2, lineWidth: 120, minContentWidth: 0 });
        if (target === 'server' && rebasedPayload && hasPayloadDirtyFields(dirtyFields)) {
          // The retained AST preserves local lineage, but must never silently replace a
          // list another client changed after recovery (including unknown model fields).
          const paths = PAYLOAD_FIELDS.flatMap(({ field, section }) =>
            dirtyFields.has(field) ? [['requests', 'payload', section]] : []
          );
          assertConfigListsUnchanged(rebasedPayload.serverYaml, draftYaml, currentYaml, paths);
        }
        return draftYaml;
      } catch (error) {
        if (error instanceof ConfigDraftConflictError) throw error;
        return currentYaml;
      }
    },
    [baselineValues, baselineYaml, dirtyFields, visualValues, rebasedPayload]
  );

  const setVisualValues = useCallback((newValues: Partial<VisualConfigValues>) => {
    dispatch({ type: 'set_values', values: newValues });
  }, []);

  return {
    visualValues,
    visualDirty,
    /** 脏字段的叶值键集合（streaming 为点号叶），供 tab 脏点 / 头部计数消费。 */
    visualDirtyFields: dirtyFields as ReadonlySet<string>,
    visualParseError,
    visualValidationErrors,
    visualHasPayloadValidationErrors,
    loadVisualValuesFromYaml,
    rebaseVisualValuesFromYaml,
    applyVisualChangesToYaml,
    setVisualValues,
  };
}

const payloadOption = <V extends string>(value: V, name: string, defaultLabel: string) => ({
  value,
  labelKey: `config_management.visual.payload_rules.${name}`,
  defaultLabel,
});

export const VISUAL_CONFIG_PROTOCOL_OPTIONS = [
  payloadOption('', 'provider_default', 'Default'),
  payloadOption('openai', 'provider_openai', 'OpenAI'),
  payloadOption('openai-response', 'provider_openai_response', 'OpenAI Response'),
  payloadOption('gemini', 'provider_gemini', 'Gemini'),
  payloadOption('claude', 'provider_claude', 'Claude'),
  payloadOption('codex', 'provider_codex', 'Codex'),
  payloadOption('antigravity', 'provider_antigravity', 'Antigravity'),
];

export const VISUAL_CONFIG_PAYLOAD_VALUE_TYPE_OPTIONS = [
  payloadOption('string', 'value_type_string', 'String'),
  payloadOption('number', 'value_type_number', 'Number'),
  payloadOption('boolean', 'value_type_boolean', 'Boolean'),
  payloadOption('json', 'value_type_json', 'JSON'),
];
