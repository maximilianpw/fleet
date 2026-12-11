/**
 * 额度查询页：提供商 tabs + 统一卡网格。
 *
 * 保留的行为契约（重设计不改）：
 * - 自动加载开启时，本页可见凭证首次出现即查询一次，不轮询；关闭时仅 Devin 自动查询；
 * - cacheGeneration 会话隔离 + request-id 去重（见 useQuotaBatchLoader）；
 * - 文件列表变化后按 provider 剪枝额度缓存（已删文件不残留）；
 * - useHeaderRefresh 单槽位：本页唯一注册者，全局刷新 = 重取文件列表。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { authFilesApi } from '@/services/api';
import { Button } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';
import { IconSearch, IconX } from '@/components/ui/icons';
import { Select } from '@/components/ui/Select';
import { Skeleton } from '@/components/ui/Skeleton';
import { useHeaderRefresh } from '@/hooks/useHeaderRefresh';
import { useLocalStorage } from '@/hooks/useLocalStorage';
import { useNow } from '@/hooks/useNow';
import { useRevealGroup } from '@/hooks/motion';
import { useAuthStore, useQuotaStore, useThemeStore } from '@/stores';
import type { AuthFileItem, ResolvedTheme } from '@/types';
import { getQuotaCacheKey, getQuotaDisplayName } from '@/utils/quota/identity';
import { getTypeLabel } from '@/features/authFiles/constants';
import { ProviderTabs } from '@/features/authFiles/components/ProviderTabs';
import { DEFAULT_CREDENTIAL_WEIGHT, readCredentialWeight } from '@/utils/credentialWeight';
import { QuotaHeader } from './components/QuotaHeader';
import { QuotaCard } from './components/QuotaCard';
import { QuotaTimeline } from './components/QuotaTimeline';
import { QuotaLedger } from './components/QuotaLedger';
import { QuotaSummary } from './components/QuotaSummary';
import { QuotaPools } from './components/QuotaPools';
import {
  CARD_ENTRANCE_BUDGET_MS,
  QUOTA_AUTO_LOAD_STORAGE_KEY,
  QUOTA_PAGE_SIZE,
  QUOTA_SORT_MODES,
  QUOTA_TAB_ORDER,
  QUOTA_VIEW_MODES,
  type QuotaSortMode,
  type QuotaTabId,
  type QuotaViewMode,
} from './constants';
import { buildLedgerCredential, buildLedgerRollup, type LedgerCredential } from './ledgerModel';
import {
  buildTabCounts,
  canRefreshQuotaAfterList,
  classifyQuotaFiles,
  filterEntriesByTab,
  filterEntriesBySearch,
  needsAttention,
  paginate,
  sortQuotaEntries,
  type QuotaFileEntry,
} from './logic';
import { nextRecoveryMs } from './resetSchedule';
import { QUOTA_ADAPTERS, getQuotaSetter, type QuotaCardState } from './providers';
import type { QuotaProviderType } from './providers/types';
import { useQuotaActions } from './hooks/useQuotaActions';
import { useQuotaAutoLoad } from './hooks/useQuotaAutoLoad';
import { useQuotaBatchLoader } from './hooks/useQuotaBatchLoader';
import { readQuotaUiState, writeQuotaUiState } from './uiState';
import styles from './QuotaPage.module.scss';

const SKELETON_CARD_COUNT = 6;
/** Devin keeps its upstream contract of loading on sight even with auto-load off. */
const ALWAYS_AUTO_LOAD: ReadonlySet<QuotaProviderType> = new Set(['devin']);
const ALL_PROVIDERS: ReadonlySet<QuotaProviderType> = new Set(QUOTA_TAB_ORDER);
const SKELETON_ROW_COUNT = 4;

export function QuotaPage() {
  const { t } = useTranslation();
  const connectionStatus = useAuthStore((state) => state.connectionStatus);
  const resolvedTheme: ResolvedTheme = useThemeStore((state) => state.resolvedTheme);

  const [poolsRefresh, setPoolsRefresh] = useState(0);
  const [files, setFiles] = useState<AuthFileItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [storedTab, setTab] = useState<QuotaTabId>(() => readQuotaUiState()?.tab ?? 'all');
  const [sortMode, setSortMode] = useState<QuotaSortMode>(
    () => readQuotaUiState()?.sortMode ?? 'default'
  );
  const [viewMode, setViewMode] = useState<QuotaViewMode>(
    () => readQuotaUiState()?.viewMode ?? 'ledger'
  );
  const [autoLoad, setAutoLoad] = useLocalStorage<boolean>(QUOTA_AUTO_LOAD_STORAGE_KEY, true);
  // Narrow to failed or nearly exhausted credentials. Not persisted: it is a
  // triage gesture, not a way of looking at the page.
  const [attentionOnly, setAttentionOnly] = useState(false);
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [accountsOpen, setAccountsOpen] = useState(false);
  const [showEmails, setShowEmails] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  // 页头 + tabs 的入场级联（标题 → meta → 动作 → tabs，级差 70ms）
  const revealRef = useRevealGroup<HTMLDivElement>();

  const disableControls = connectionStatus !== 'connected';

  /* ---------- 文件列表 ---------- */

  const sessionGeneration = useQuotaStore((state) => state.cacheGeneration);
  const [filesGeneration, setFilesGeneration] = useState<number | null>(null);
  const listRequestRef = useRef(0);
  const loadFiles = useCallback(async () => {
    const requestId = ++listRequestRef.current;
    if (connectionStatus !== 'connected') {
      setFiles([]);
      setFilesGeneration(null);
      setLoading(false);
      return;
    }
    const isCurrent = () =>
      requestId === listRequestRef.current &&
      sessionGeneration === useQuotaStore.getState().cacheGeneration;
    setLoading(true);
    setError('');
    try {
      const data = await authFilesApi.list();
      if (!isCurrent()) return;
      setFiles(data?.files || []);
      setFilesGeneration(sessionGeneration);
    } catch (err: unknown) {
      if (!isCurrent()) return;
      const message = err instanceof Error ? err.message : t('notification.refresh_failed');
      setError(message);
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [connectionStatus, sessionGeneration, t]);

  useHeaderRefresh(loadFiles);

  useEffect(() => {
    void loadFiles();
    return () => {
      listRequestRef.current += 1;
    };
  }, [loadFiles]);

  /* ---------- 额度缓存 ----------
   * 排在归类/排序之前：「最快恢复优先」要读它算排序键。 */

  const antigravityQuota = useQuotaStore((state) => state.antigravityQuota);
  const claudeQuota = useQuotaStore((state) => state.claudeQuota);
  const codexQuota = useQuotaStore((state) => state.codexQuota);
  const devinQuota = useQuotaStore((state) => state.devinQuota);
  const kimiQuota = useQuotaStore((state) => state.kimiQuota);
  const metaQuota = useQuotaStore((state) => state.metaQuota);
  const xaiQuota = useQuotaStore((state) => state.xaiQuota);

  const quotaByType = useMemo<Record<QuotaProviderType, Record<string, QuotaCardState>>>(
    () =>
      ({
        antigravity: antigravityQuota,
        claude: claudeQuota,
        codex: codexQuota,
        devin: devinQuota,
        kimi: kimiQuota,
        meta: metaQuota,
        xai: xaiQuota,
      }) as unknown as Record<QuotaProviderType, Record<string, QuotaCardState>>,
    [antigravityQuota, claudeQuota, codexQuota, devinQuota, kimiQuota, metaQuota, xaiQuota]
  );

  const getQuota = useCallback(
    (entry: QuotaFileEntry): QuotaCardState | undefined =>
      quotaByType[entry.type][getQuotaCacheKey(entry.file)],
    [quotaByType]
  );

  /* ---------- 归类 / 过滤 / 排序 / 分页 ---------- */

  // 只在「最快恢复优先」下订阅分钟时钟。默认序下不门控的话，pageItems 每分钟
  // 换一次身份，会反复空转下面那个「刷新全部」的 loading 下降沿 effect。
  const tick = useNow(sortMode !== 'default');
  const sortNow = sortMode === 'default' ? 0 : tick;

  const entries = useMemo(() => classifyQuotaFiles(files), [files]);
  const tabCounts = useMemo(() => buildTabCounts(entries), [entries]);
  const tabIds = useMemo(
    () => ['all', ...QUOTA_TAB_ORDER.filter((type) => (tabCounts[type] ?? 0) > 0)],
    [tabCounts]
  );
  const tab: QuotaTabId = tabIds.includes(storedTab) ? storedTab : 'all';

  /* ---------- ledger + summary ---------- */

  const ledgerNow = useNow();
  const ledgerByKey = useMemo(() => {
    const map = new Map<string, LedgerCredential>();
    entries.forEach((entry) => {
      map.set(
        `${entry.type}:${getQuotaCacheKey(entry.file)}`,
        buildLedgerCredential(entry.type, getQuota(entry), t)
      );
    });
    return map;
  }, [entries, getQuota, t]);
  const ledgerFor = useCallback(
    (entry: QuotaFileEntry): LedgerCredential =>
      ledgerByKey.get(`${entry.type}:${getQuotaCacheKey(entry.file)}`) ?? {
        plan: null,
        limits: [],
      },
    [ledgerByKey]
  );

  const isAttention = useCallback(
    (entry: QuotaFileEntry) => needsAttention(getQuota(entry)?.status, ledgerFor(entry).limits),
    [getQuota, ledgerFor]
  );

  const filteredEntries = useMemo(() => {
    const scoped = filterEntriesBySearch(filterEntriesByTab(entries, tab), search);
    return attentionOnly ? scoped.filter(isAttention) : scoped;
  }, [entries, tab, search, attentionOnly, isAttention]);
  const handleSearchChange = useCallback((value: string) => {
    setSearch(value);
    setPage(1);
  }, []);

  const resolveNextRecovery = useCallback(
    (entry: QuotaFileEntry) => nextRecoveryMs(entry.type, getQuota(entry), sortNow),
    [getQuota, sortNow]
  );
  // 排序在分页之前：否则「最快恢复」只在当前页内成立。
  const sortedEntries = useMemo(
    () => sortQuotaEntries(filteredEntries, sortMode, resolveNextRecovery),
    [filteredEntries, sortMode, resolveNextRecovery]
  );

  const { pageItems, currentPage, totalPages } = useMemo(
    () => paginate(sortedEntries, page, QUOTA_PAGE_SIZE),
    [sortedEntries, page]
  );

  const handleTabChange = useCallback((next: string) => {
    setTab(next as QuotaTabId);
    setPage(1);
    writeQuotaUiState({ tab: next as QuotaTabId });
  }, []);

  const handleSortModeChange = useCallback((next: string) => {
    setSortMode(next as QuotaSortMode);
    setPage(1);
    writeQuotaUiState({ sortMode: next as QuotaSortMode });
  }, []);

  const handleViewModeChange = useCallback((next: string) => {
    setViewMode(next as QuotaViewMode);
    writeQuotaUiState({ viewMode: next as QuotaViewMode });
  }, []);

  const handleToggleAutoLoad = useCallback(() => {
    setAutoLoad((value) => !value);
  }, [setAutoLoad]);

  const handleToggleAttention = useCallback(() => {
    setAttentionOnly((value) => !value);
    setAccountsOpen(true);
    setPage(1);
  }, []);

  const displayNameFor = useCallback(
    (entry: QuotaFileEntry) =>
      showEmails
        ? getQuotaDisplayName(entry.file)
        : `${getTypeLabel(t, entry.type)} ${entries.filter((item) => item.type === entry.type).indexOf(entry) + 1}`,
    [showEmails, entries, t]
  );

  const viewOptions = useMemo(
    () =>
      QUOTA_VIEW_MODES.map((mode) => ({ value: mode, label: t(`quota_management.view_${mode}`) })),
    [t]
  );

  // Summaries follow the tab and search, but not pagination: a total that
  // changed when you turned the page would be a total of nothing in particular.
  const rollups = useMemo(
    () =>
      QUOTA_TAB_ORDER.flatMap((type) => {
        const group = filteredEntries.filter((entry) => entry.type === type);
        if (group.length === 0) return [];
        const loaded = group.filter((entry) => getQuota(entry)?.status === 'success').length;
        const credentials = group.map((entry) => ({
          ...ledgerFor(entry),
          weight: Math.max(0, readCredentialWeight(entry.file.weight) ?? DEFAULT_CREDENTIAL_WEIGHT),
        }));
        return [buildLedgerRollup(type, credentials, loaded, ledgerNow)];
      }),
    [filteredEntries, getQuota, ledgerFor, ledgerNow]
  );

  const sortOptions = useMemo(
    () =>
      QUOTA_SORT_MODES.map((mode) => ({ value: mode, label: t(`quota_management.sort_${mode}`) })),
    [t]
  );

  const { loadedCount, attentionCount } = useMemo(() => {
    let loaded = 0;
    let attention = 0;
    entries.forEach((entry) => {
      if (getQuota(entry)?.status === 'success') loaded += 1;
      if (isAttention(entry)) attention += 1;
    });
    return { loadedCount: loaded, attentionCount: attention };
  }, [entries, getQuota, isAttention]);

  // 剪枝：文件列表落定后，各 provider 缓存只保留仍存在的凭证
  useEffect(() => {
    if (loading || error || filesGeneration !== sessionGeneration) return;
    const survivorsByType = new Map<QuotaProviderType, Set<string>>(
      QUOTA_TAB_ORDER.map((type) => [type, new Set<string>()])
    );
    entries.forEach((entry) => survivorsByType.get(entry.type)?.add(getQuotaCacheKey(entry.file)));

    QUOTA_TAB_ORDER.forEach((type) => {
      const survivors = survivorsByType.get(type) ?? new Set<string>();
      const setQuota = getQuotaSetter(QUOTA_ADAPTERS[type]);
      setQuota((prev) => {
        const staleKeys = Object.keys(prev).filter((name) => !survivors.has(name));
        if (staleKeys.length === 0) return prev;
        const next = { ...prev };
        staleKeys.forEach((name) => delete next[name]);
        return next;
      });
    });
  }, [entries, error, filesGeneration, loading, sessionGeneration]);

  /* ---------- 加载与操作 ---------- */

  const { batchLoading, loadQuota } = useQuotaBatchLoader();
  const { resettingQuotaName, refreshQuota, resetQuota } = useQuotaActions(disableControls);

  const pendingRefreshRef = useRef<number | null>(null);
  const prevLoadingRef = useRef(loading);
  const [refreshingAll, setRefreshingAll] = useState(false);

  // Refresh the complete pool in bounded batches, independent of the account page.
  const handleRefreshAll = useCallback(() => {
    if (disableControls) return;
    setPoolsRefresh((value) => value + 1);
    setRefreshingAll(true);
    pendingRefreshRef.current = sessionGeneration;
    void loadFiles();
  }, [disableControls, loadFiles, sessionGeneration]);

  useEffect(() => {
    const wasLoading = prevLoadingRef.current;
    prevLoadingRef.current = loading;

    const requestedSession = pendingRefreshRef.current;
    if (requestedSession === null) return;
    if (requestedSession !== sessionGeneration) {
      pendingRefreshRef.current = null;
      setRefreshingAll(false);
      return;
    }
    if (loading || !wasLoading) return;

    pendingRefreshRef.current = null;
    if (
      canRefreshQuotaAfterList(
        requestedSession,
        sessionGeneration,
        filesGeneration,
        Boolean(error),
        disableControls
      )
    ) {
      const targets = entries.filter((entry) => !entry.file.disabled);
      void (async () => {
        try {
          for (let start = 0; start < targets.length; start += QUOTA_PAGE_SIZE) {
            if (useQuotaStore.getState().cacheGeneration !== requestedSession) break;
            await loadQuota(targets.slice(start, start + QUOTA_PAGE_SIZE));
          }
        } finally {
          setRefreshingAll(false);
        }
      })();
    } else {
      setRefreshingAll(false);
    }
  }, [disableControls, error, filesGeneration, loading, loadQuota, entries, sessionGeneration]);

  useQuotaAutoLoad(
    pageItems,
    disableControls ||
      loading ||
      batchLoading ||
      refreshingAll ||
      Boolean(error) ||
      filesGeneration !== sessionGeneration,
    loadQuota,
    autoLoad ? ALL_PROVIDERS : ALWAYS_AUTO_LOAD
  );

  const canUseActions = !disableControls && !loading && filesGeneration === sessionGeneration;

  /* ---------- 首屏卡片一次性级联入场 ----------
   * 首批数据渲染后立即翻转 cardsAnimated；已挂载的卡片在挂载时捕获过自己的
   * 延迟（QuotaCard 内 useState 初始化），后续切 tab/翻页/刷新新挂载的卡片
   * 拿到 null —— 不重播。 */

  const [cardsAnimated, setCardsAnimated] = useState(false);
  const enableCardEntrance = !cardsAnimated && !loading && pageItems.length > 0;
  useEffect(() => {
    if (enableCardEntrance) {
      setCardsAnimated(true);
    }
  }, [enableCardEntrance]);
  const cardEntranceDelay = (index: number): number | null => {
    if (!enableCardEntrance) return null;
    if (pageItems.length <= 1) return 0;
    return Math.round((index / (pageItems.length - 1)) * CARD_ENTRANCE_BUDGET_MS);
  };

  /* ---------- 渲染 ---------- */

  const isEmpty = !loading && filteredEntries.length === 0;

  return (
    <div className={styles.page} ref={revealRef}>
      <QuotaHeader
        totalCount={entries.length}
        loadedCount={loadedCount}
        attentionCount={attentionCount}
        attentionActive={attentionOnly}
        onToggleAttention={handleToggleAttention}
        showEmails={showEmails}
        onToggleEmails={() => setShowEmails((value) => !value)}
        refreshing={loading || batchLoading || refreshingAll}
        disableControls={disableControls}
        onRefreshAll={handleRefreshAll}
      />

      <section className={styles.workbench}>
        {/* 提供商导航与搜索工具栏分层，避免不同控件争夺视觉焦点。 */}
        <div className={styles.tabsRow} data-reveal>
          <div className={styles.providerTabs}>
            <ProviderTabs
              types={tabIds}
              counts={tabCounts}
              active={tab}
              resolvedTheme={resolvedTheme}
              onChange={handleTabChange}
            />
          </div>
          <select
            className={styles.providerSelect}
            aria-label={t('quota_management.provider_filter')}
            value={tab}
            onChange={(event) => handleTabChange(event.target.value)}
          >
            {tabIds.map((type) => (
              <option key={type} value={type}>
                {type === 'all' ? t('auth_files.filter_all') : getTypeLabel(t, type)} (
                {tabCounts[type] ?? 0})
              </option>
            ))}
          </select>
          <div className={styles.view} hidden={!accountsOpen}>
            <Select
              value={viewMode}
              options={viewOptions}
              onChange={handleViewModeChange}
              ariaLabel={t('quota_management.view_label')}
              size="sm"
            />
          </div>
        </div>

        {error && (
          <div className={styles.errorBanner} role="alert">
            {error}
          </div>
        )}
        {filteredEntries.length > 0 && (
          <QuotaPools
            entries={filteredEntries}
            quotaFor={getQuota}
            refreshKey={poolsRefresh}
            displayNameFor={displayNameFor}
            now={ledgerNow}
            resolvedTheme={resolvedTheme}
            accountsOpen={accountsOpen}
            onToggleAccounts={() => {
              setAccountsOpen((value) => !value);
              handleSearchChange('');
              setAttentionOnly(false);
            }}
          />
        )}
        <div
          id="quota-accounts"
          className={styles.accountDetails}
          hidden={!accountsOpen && !loading && !isEmpty}
        >
          <div className={styles.toolbar}>
            <div className={styles.search}>
              <IconSearch size={16} className={styles.searchIcon} aria-hidden="true" />
              <input
                ref={searchInputRef}
                className={styles.searchInput}
                type="search"
                value={search}
                onChange={(event) => handleSearchChange(event.target.value)}
                placeholder={t('quota_management.search_placeholder')}
                aria-label={t('quota_management.search_label')}
              />
              {search && (
                <button
                  type="button"
                  className={styles.clearSearch}
                  aria-label={t('quota_management.search_clear')}
                  title={t('quota_management.search_clear')}
                  onClick={() => {
                    handleSearchChange('');
                    searchInputRef.current?.focus();
                  }}
                >
                  <IconX size={14} aria-hidden="true" />
                </button>
              )}
            </div>
            <button
              className={styles.autoLoad}
              onClick={handleToggleAutoLoad}
              aria-pressed={autoLoad}
              title={t('quota_management.auto_load_hint')}
            >
              {autoLoad ? t('quota_management.auto_load_on') : t('quota_management.auto_load_off')}
            </button>
            <div className={styles.sort}>
              <Select
                value={sortMode}
                options={sortOptions}
                onChange={handleSortModeChange}
                ariaLabel={t('quota_management.sort_label')}
                size="sm"
              />
            </div>
          </div>

          {!loading && !error && (
            <QuotaSummary rollups={rollups} resolvedTheme={resolvedTheme} now={ledgerNow} />
          )}

          {loading && viewMode === 'ledger' ? (
            <div className={styles.skeletonRows} aria-hidden="true">
              {Array.from({ length: SKELETON_ROW_COUNT }, (_, index) => (
                <Skeleton key={index} height={64} rounded={10} />
              ))}
            </div>
          ) : loading ? (
            <div className={styles.grid} aria-hidden="true">
              {Array.from({ length: SKELETON_CARD_COUNT }, (_, index) => (
                <Skeleton key={index} height={168} rounded={14} />
              ))}
            </div>
          ) : isEmpty ? (
            <EmptyState
              title={
                attentionOnly
                  ? t('quota_management.attention_empty_title')
                  : search.trim()
                    ? t('quota_management.search_empty_title')
                    : tab === 'all'
                      ? t('quota_management.empty_title')
                      : t(`${QUOTA_ADAPTERS[tab].i18nPrefix}.empty_title`)
              }
              description={
                attentionOnly
                  ? t('quota_management.attention_empty_desc')
                  : search.trim()
                    ? t('quota_management.search_empty_desc')
                    : tab === 'all'
                      ? t('quota_management.empty_desc')
                      : t(`${QUOTA_ADAPTERS[tab].i18nPrefix}.empty_desc`)
              }
              action={
                attentionOnly ? (
                  <Button variant="secondary" size="sm" onClick={handleToggleAttention}>
                    {t('quota_management.search_clear')}
                  </Button>
                ) : search.trim() ? (
                  <Button variant="secondary" size="sm" onClick={() => handleSearchChange('')}>
                    {t('quota_management.search_clear')}
                  </Button>
                ) : tab === 'all' ? undefined : (
                  <Button variant="secondary" size="sm" onClick={() => handleTabChange('all')}>
                    {t('auth_files.filter_all')}
                  </Button>
                )
              }
            />
          ) : viewMode === 'ledger' ? (
            <QuotaLedger
              entries={pageItems}
              displayNameFor={displayNameFor}
              quotaFor={getQuota}
              ledgerFor={ledgerFor}
              grouped={sortMode === 'default'}
              resolvedTheme={resolvedTheme}
              now={ledgerNow}
              canUseActions={canUseActions}
              resettingQuotaName={resettingQuotaName}
              onRefresh={(entry) => void refreshQuota(entry.file, QUOTA_ADAPTERS[entry.type])}
              onReset={(entry) => resetQuota(entry.file, QUOTA_ADAPTERS[entry.type])}
            />
          ) : (
            <div className={styles.grid}>
              {pageItems.map((entry, index) => (
                <QuotaCard
                  key={`${entry.type}:${getQuotaCacheKey(entry.file)}`}
                  entry={entry}
                  quota={getQuota(entry)}
                  resolvedTheme={resolvedTheme}
                  displayName={displayNameFor(entry)}
                  canRefresh={canUseActions && !entry.file.disabled}
                  resetting={resettingQuotaName === getQuotaCacheKey(entry.file)}
                  entranceDelayMs={cardEntranceDelay(index)}
                  onRefresh={() => void refreshQuota(entry.file, QUOTA_ADAPTERS[entry.type])}
                  onReset={() => resetQuota(entry.file, QUOTA_ADAPTERS[entry.type])}
                />
              ))}
            </div>
          )}

          {!loading && filteredEntries.length > QUOTA_PAGE_SIZE && (
            <div className={styles.pagination}>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setPage(Math.max(1, currentPage - 1))}
                disabled={currentPage <= 1}
              >
                {t('auth_files.pagination_prev')}
              </Button>
              <div className={styles.pageInfo}>
                {t('auth_files.pagination_info', {
                  current: currentPage,
                  total: totalPages,
                  count: filteredEntries.length,
                })}
              </div>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setPage(Math.min(totalPages, currentPage + 1))}
                disabled={currentPage >= totalPages}
              >
                {t('auth_files.pagination_next')}
              </Button>
            </div>
          )}

          {/* 时间线只比较当前页凭证，避免大量凭证一次性生成无界泳道。 */}
          <QuotaTimeline
            entries={pageItems}
            quotaFor={getQuota}
            displayNameFor={displayNameFor}
            resolvedTheme={resolvedTheme}
          />
        </div>
      </section>
    </div>
  );
}
