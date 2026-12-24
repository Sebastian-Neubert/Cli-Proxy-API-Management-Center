/**
 * Quota & cost page: the Claude/Codex subscription pool (pooled chart with one lane per
 * account on the same time axis), the card workbench for every other quota-capable
 * credential, and the API cost estimate.
 *
 * Behaviour contracts kept from the separate pages:
 * - providers load on click; Devin queries once when first visible and never polls;
 * - Codex/Claude show the proxy's passive quota snapshots; while the tab is visible the
 *   credential list is re-read every 30s (no upstream calls);
 * - cacheGeneration session isolation + request-id dedupe (see useQuotaBatchLoader);
 * - the quota cache is pruned per provider once the file list settles;
 * - useHeaderRefresh is a single slot: this page is its only registrant, and the global
 *   refresh reloads credentials, routing preference, quota history and cost.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { authFilesApi } from '@/services/api';
import { apiClient } from '@/services/api/client';
import { Button } from '@/components/ui/Button';
import { CardLayoutSwitch } from '@/components/ui/CardLayoutSwitch';
import { EmptyState } from '@/components/ui/EmptyState';
import { IconSearch, IconX } from '@/components/ui/icons';
import { Select } from '@/components/ui/Select';
import { Skeleton } from '@/components/ui/Skeleton';
import { StackedColumns } from '@/components/ui/StackedColumns';
import { readCardLayout, writeCardLayout, type CardLayout } from '@/components/ui/cardLayout';
import { useHeaderRefresh } from '@/hooks/useHeaderRefresh';
import { useInterval } from '@/hooks/useInterval';
import { useNow } from '@/hooks/useNow';
import { useRevealGroup } from '@/hooks/motion';
import { useAuthStore, useNotificationStore, useQuotaStore, useThemeStore } from '@/stores';
import type { AuthFileItem, ResolvedTheme } from '@/types';
import { getQuotaCacheKey } from '@/utils/quota/identity';
import {
  getAuthFileIcon,
  getThemeSurfaceIconBackground,
  getTypeLabel,
  isThemeSurfaceIconProvider,
} from '@/features/authFiles/constants';
import { ProviderTabs } from '@/features/authFiles/components/ProviderTabs';
import { ApiCostSection } from '@/features/apiCost/components/ApiCostSection';
import { useApiCost } from '@/features/apiCost/useApiCost';
import { QuotaHeader } from './components/QuotaHeader';
import { QuotaCard } from './components/QuotaCard';
import { QuotaTimeline } from './components/QuotaTimeline';
import {
  CARD_ENTRANCE_BUDGET_MS,
  QUOTA_CARD_LAYOUT_KEY,
  QUOTA_COMPACT_COLUMNS,
  QUOTA_PAGE_SIZE,
  QUOTA_STACKED_COLUMNS,
  QUOTA_SORT_MODES,
  QUOTA_TAB_ORDER,
  type QuotaSortMode,
  type QuotaTabId,
} from './constants';
import {
  buildTabCounts,
  canRefreshQuotaAfterList,
  classifyQuotaFiles,
  filterEntriesByTab,
  filterEntriesBySearch,
  paginate,
  sortQuotaEntries,
  type QuotaFileEntry,
} from './logic';
import { nextRecoveryMs } from './resetSchedule';
import { QUOTA_ADAPTERS, getQuotaSetter, type QuotaCardState } from './providers';
import {
  codexCreditOverageKey,
  countCodexCreditOverageKeys,
} from './providers/codex/creditOverage';
import type { QuotaProviderType } from './providers/types';
import { useDevinQuotaAutoLoad } from './providers/devin/useDevinQuotaAutoLoad';
import { useQuotaActions } from './hooks/useQuotaActions';
import { useQuotaBatchLoader } from './hooks/useQuotaBatchLoader';
import { passiveCodexResets, withPassiveQuota } from './passiveQuota';
import { readQuotaUiState, writeQuotaUiState } from './uiState';
import { PoolOverview } from './pool/components/PoolOverview';
import {
  POOL_PROVIDERS,
  buildPoolAccounts,
  poolAccountKey,
  type PoolAccount,
  type PoolProvider,
} from './pool/logic';
import { usePoolData } from './pool/usePoolData';
import { usePoolResetGrants } from './pool/usePoolResetGrants';
import { bankedResetsOf } from './pool/bankedResets';
import poolStyles from './pool/QuotaPoolPage.module.scss';
import headerStyles from './components/QuotaHeader.module.scss';
import styles from './QuotaPage.module.scss';

const SKELETON_CARD_COUNT = 6;
/** Re-reads `GET /credentials` for passive quota snapshots; never calls upstream. */
const PASSIVE_QUOTA_POLL_MS = 30_000;

const isPageVisible = () =>
  typeof document === 'undefined' || document.visibilityState === 'visible';

/**
 * Existing providers display filenames; Devin's card and timeline share an
 * identity-aware display label. Keep the filename fallback stable for memoization.
 */
const displayNameFor = (name: string) => name;

const errorMessage = (error: unknown, fallback: string): string =>
  error instanceof Error && error.message ? error.message : fallback;

function SectionHead({ title, hint }: { title: string; hint?: ReactNode }) {
  return (
    <header className={styles.sectionHead}>
      <h2 className={styles.sectionTitle}>{title}</h2>
      {hint && <p className={styles.sectionHint}>{hint}</p>}
    </header>
  );
}

export function QuotaPage() {
  const { t } = useTranslation();
  const connectionStatus = useAuthStore((state) => state.connectionStatus);
  const resolvedTheme: ResolvedTheme = useThemeStore((state) => state.resolvedTheme);
  const showNotification = useNotificationStore((state) => state.showNotification);
  const nowMs = useNow();

  const [files, setFiles] = useState<AuthFileItem[]>([]);
  // When the file list was received; elapsed passive windows are judged against it.
  const [filesAtMs, setFilesAtMs] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [tab, setTab] = useState<QuotaTabId>(() => readQuotaUiState()?.tab ?? 'all');
  const [sortMode, setSortMode] = useState<QuotaSortMode>(
    () => readQuotaUiState()?.sortMode ?? 'default'
  );
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [layout, setLayout] = useState<CardLayout>(() => readCardLayout(QUOTA_CARD_LAYOUT_KEY));
  // Compact cards the user opened to full size; not persisted.
  const [expandedCards, setExpandedCards] = useState<ReadonlySet<string>>(() => new Set());
  const [showEmails, setShowEmails] = useState(false);
  const [pendingToggles, setPendingToggles] = useState<ReadonlySet<string>>(() => new Set());
  const searchInputRef = useRef<HTMLInputElement>(null);
  // Entrance cascade for header + tabs (title, meta, actions, tabs; 70ms apart).
  const revealRef = useRevealGroup<HTMLDivElement>();

  const disableControls = connectionStatus !== 'connected';
  const connected = connectionStatus === 'connected';
  const pool = usePoolData(connected);
  const cost = useApiCost(connected);

  /* ---------- credential list ---------- */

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
      setFilesAtMs(Date.now());
      setFilesGeneration(sessionGeneration);
    } catch (err: unknown) {
      if (!isCurrent()) return;
      const message = err instanceof Error ? err.message : t('notification.refresh_failed');
      setError(message);
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [connectionStatus, sessionGeneration, t]);

  const { load: loadPool, loadPreference } = pool;
  const { load: loadCost } = cost;
  const refreshEverything = useCallback(async () => {
    await Promise.all([loadFiles(), loadPool(), loadCost()]);
  }, [loadFiles, loadPool, loadCost]);
  useHeaderRefresh(refreshEverything);

  // Background re-read without skeleton or error banner. It never bumps the request id,
  // so it cannot invalidate a running loadFiles; any loadFiles started meanwhile wins.
  // Only one runs at a time, so an older response cannot land after a newer one. A call
  // during a read queues one more read, so a toggle never keeps the pre-toggle list.
  const silentRefreshPending = useRef(false);
  const silentRefreshQueued = useRef(false);
  const refreshFilesSilently = useCallback(async () => {
    if (connectionStatus !== 'connected') return;
    if (silentRefreshPending.current) {
      silentRefreshQueued.current = true;
      return;
    }
    silentRefreshPending.current = true;
    try {
      do {
        silentRefreshQueued.current = false;
        const requestId = listRequestRef.current;
        try {
          const data = await authFilesApi.list();
          if (
            requestId === listRequestRef.current &&
            sessionGeneration === useQuotaStore.getState().cacheGeneration
          ) {
            setFiles(data?.files || []);
            setFilesAtMs(Date.now());
            setFilesGeneration(sessionGeneration);
            setError('');
          }
        } catch {
          // Keep the current list; the next poll retries.
        }
      } while (silentRefreshQueued.current);
    } finally {
      silentRefreshPending.current = false;
    }
  }, [connectionStatus, sessionGeneration]);

  useEffect(() => {
    void loadFiles();
    return () => {
      listRequestRef.current += 1;
    };
  }, [loadFiles]);

  /* ---------- quota cache ----------
   * Read before classifying/sorting: "soonest recovery" derives its sort key from it. */

  const antigravityQuota = useQuotaStore((state) => state.antigravityQuota);
  const claudeQuota = useQuotaStore((state) => state.claudeQuota);
  const codexQuota = useQuotaStore((state) => state.codexQuota);
  const devinQuota = useQuotaStore((state) => state.devinQuota);
  const kimiQuota = useQuotaStore((state) => state.kimiQuota);
  const metaQuota = useQuotaStore((state) => state.metaQuota);
  const pluginQuota = useQuotaStore((state) => state.pluginQuota);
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
        plugin: pluginQuota,
        xai: xaiQuota,
      }) as unknown as Record<QuotaProviderType, Record<string, QuotaCardState>>,
    [
      antigravityQuota,
      claudeQuota,
      codexQuota,
      devinQuota,
      kimiQuota,
      metaQuota,
      pluginQuota,
      xaiQuota,
    ]
  );

  /* ---------- classify / filter / sort / paginate ---------- */

  // The sort key reads the minute clock only for "soonest recovery". Otherwise pageItems
  // would change identity every minute and keep re-running the "refresh all" effect below.
  const sortNow = sortMode === 'default' ? 0 : nowMs;

  const entries = useMemo(() => classifyQuotaFiles(files), [files]);

  // Claude/Codex accounts live in the pool section; the card workbench shows the rest.
  const poolAccounts = useMemo(
    () => buildPoolAccounts(files, pool.preference),
    [files, pool.preference]
  );
  const poolProviders = POOL_PROVIDERS.filter((provider) => poolAccounts[provider].length > 0);
  const poolEntryByKey = useMemo(() => {
    const byKey = new Map<string, QuotaFileEntry>();
    const poolKeys = new Set(
      POOL_PROVIDERS.flatMap((provider) => poolAccounts[provider].map((account) => account.key))
    );
    entries.forEach((entry) => {
      const key = poolAccountKey(entry.file);
      if (poolKeys.has(key)) byKey.set(key, entry);
    });
    return byKey;
  }, [entries, poolAccounts]);
  const workbenchEntries = useMemo(
    () => entries.filter((entry) => !poolEntryByKey.has(poolAccountKey(entry.file))),
    [entries, poolEntryByKey]
  );

  // Card states with passive snapshots applied, computed once per list or cache change
  // so unchanged cards keep their state identity.
  const quotaByCard = useMemo(() => {
    const states = new Map<string, QuotaCardState | undefined>();
    entries.forEach((entry) => {
      const key = getQuotaCacheKey(entry.file);
      states.set(
        `${entry.type}:${key}`,
        withPassiveQuota(entry.type, quotaByType[entry.type][key], entry.file, t, filesAtMs)
      );
    });
    return states;
  }, [entries, filesAtMs, quotaByType, t]);

  const getQuota = useCallback(
    (entry: QuotaFileEntry): QuotaCardState | undefined => {
      const key = getQuotaCacheKey(entry.file);
      const cardId = `${entry.type}:${key}`;
      return quotaByCard.has(cardId) ? quotaByCard.get(cardId) : quotaByType[entry.type][key];
    },
    [quotaByCard, quotaByType]
  );
  const tabCounts = useMemo(() => buildTabCounts(workbenchEntries), [workbenchEntries]);
  const tabIds = useMemo(
    () => ['all', ...QUOTA_TAB_ORDER.filter((type) => (tabCounts[type] ?? 0) > 0)],
    [tabCounts]
  );
  // A remembered tab whose credentials all moved to the pool falls back to "all".
  const activeTab: QuotaTabId = tabIds.includes(tab) ? tab : 'all';
  // Account-level settings span every page and tab, so count over all entries.
  const codexCreditOverageCounts = useMemo(
    () =>
      countCodexCreditOverageKeys(
        entries.filter((entry) => entry.type === 'codex').map((entry) => entry.file)
      ),
    [entries]
  );
  const filteredEntries = useMemo(
    () => filterEntriesBySearch(filterEntriesByTab(workbenchEntries, activeTab), search),
    [workbenchEntries, activeTab, search]
  );
  const handleSearchChange = useCallback((value: string) => {
    setSearch(value);
    setPage(1);
  }, []);

  const resolveNextRecovery = useCallback(
    (entry: QuotaFileEntry) => nextRecoveryMs(entry.type, getQuota(entry), sortNow),
    [getQuota, sortNow]
  );
  // Sort before paginating, otherwise "soonest recovery" would only hold within a page.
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

  const handleLayoutChange = useCallback((next: CardLayout) => {
    setLayout(next);
    writeCardLayout(QUOTA_CARD_LAYOUT_KEY, next);
  }, []);

  const toggleExpandedCard = useCallback((key: string) => {
    setExpandedCards((previous) => {
      const next = new Set(previous);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }, []);

  const sortOptions = useMemo(
    () =>
      QUOTA_SORT_MODES.map((mode) => ({ value: mode, label: t(`quota_management.sort_${mode}`) })),
    [t]
  );

  const { loadedCount, attentionCount } = useMemo(() => {
    let loaded = 0;
    let attention = 0;
    entries.forEach((entry) => {
      const status = getQuota(entry)?.status;
      if (status === 'success') loaded += 1;
      else if (status === 'error') attention += 1;
    });
    return { loadedCount: loaded, attentionCount: attention };
  }, [entries, getQuota]);

  // Prune: once the file list settles, each provider cache keeps only existing credentials.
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

  /* ---------- loading and actions ---------- */

  const { batchLoading, loadQuota } = useQuotaBatchLoader();
  const { resettingQuotaName, refreshQuota, resetQuota } = useQuotaActions(disableControls);

  const pendingRefreshRef = useRef<number | null>(null);
  const prevLoadingRef = useRef(loading);

  // Refresh all: reload the file list, routing, history and cost; once the list settles
  // (falling edge of loading) batch-load live quota for the pool and the current page.
  const handleRefreshAll = useCallback(() => {
    if (disableControls) return;
    pendingRefreshRef.current = sessionGeneration;
    void loadFiles();
    void loadPool();
    void loadCost();
  }, [disableControls, loadFiles, loadPool, loadCost, sessionGeneration]);
  const poolEntries = useMemo(() => Array.from(poolEntryByKey.values()), [poolEntryByKey]);

  useEffect(() => {
    const wasLoading = prevLoadingRef.current;
    prevLoadingRef.current = loading;

    const requestedSession = pendingRefreshRef.current;
    if (requestedSession === null) return;
    if (requestedSession !== sessionGeneration) {
      pendingRefreshRef.current = null;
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
      void loadQuota([...poolEntries, ...pageItems]);
    }
  }, [
    disableControls,
    error,
    filesGeneration,
    loading,
    loadQuota,
    pageItems,
    poolEntries,
    sessionGeneration,
  ]);

  useDevinQuotaAutoLoad(
    pageItems,
    disableControls ||
      loading ||
      batchLoading ||
      Boolean(error) ||
      filesGeneration !== sessionGeneration,
    loadQuota
  );

  const canUseActions = !disableControls && !loading && filesGeneration === sessionGeneration;

  /* ---------- Passive quota polling ---------- */

  const [pageVisible, setPageVisible] = useState(isPageVisible);
  useEffect(() => {
    const handleVisibility = () => setPageVisible(isPageVisible());
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, []);

  const canPoll = pageVisible && !disableControls && !loading;
  useInterval(() => void refreshFilesSilently(), canPoll ? PASSIVE_QUOTA_POLL_MS : null);

  // Catch up right away when the tab becomes visible again.
  const wasVisibleRef = useRef(pageVisible);
  useEffect(() => {
    const becameVisible = pageVisible && !wasVisibleRef.current;
    wasVisibleRef.current = pageVisible;
    if (becameVisible && canPoll) void refreshFilesSilently();
  }, [canPoll, pageVisible, refreshFilesSilently]);

  /* ---------- one-time card entrance cascade ----------
   * cardsAnimated flips right after the first data render. Mounted cards captured their
   * delay at mount (useState in QuotaCard); cards mounted later by tab switches, paging
   * or refreshes get null and do not replay it. */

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

  /* ---------- pool actions ---------- */

  const handleToggle = useCallback(
    async (account: PoolAccount, enabled: boolean) => {
      const { file, key } = account;
      if (pendingToggles.has(key)) return;
      const revision = apiClient.getConnectionRevision();
      setPendingToggles((previous) => new Set(previous).add(key));
      try {
        await authFilesApi.setStatus(
          file.name,
          !enabled,
          String(file.authIndex ?? '').trim() || undefined
        );
        if (revision !== apiClient.getConnectionRevision()) return;
        showNotification(
          enabled
            ? t('auth_files.status_enabled_success', { name: file.name })
            : t('auth_files.status_disabled_success', { name: file.name }),
          'success'
        );
      } catch (err: unknown) {
        if (revision !== apiClient.getConnectionRevision()) return;
        showNotification(
          t('quota_pool.toggle_failed', {
            name: file.name,
            message: errorMessage(err, t('common.unknown_error')),
          }),
          'error'
        );
      } finally {
        setPendingToggles((previous) => {
          const next = new Set(previous);
          next.delete(key);
          return next;
        });
      }
      if (revision === apiClient.getConnectionRevision()) {
        await Promise.all([refreshFilesSilently(), loadPreference()]);
      }
    },
    [loadPreference, pendingToggles, refreshFilesSilently, showNotification, t]
  );

  const renderProviderIcon = (provider: PoolProvider) => {
    const iconSrc = getAuthFileIcon(provider, resolvedTheme);
    return (
      <span
        className={poolStyles.providerIcon}
        style={
          isThemeSurfaceIconProvider(provider)
            ? { background: getThemeSurfaceIconBackground(resolvedTheme) }
            : undefined
        }
      >
        {iconSrc ? <img src={iconSrc} alt="" /> : getTypeLabel(t, provider).slice(0, 1)}
      </span>
    );
  };

  /* ---------- render ---------- */

  const cardKey = (entry: QuotaFileEntry) => `${entry.type}:${getQuotaCacheKey(entry.file)}`;
  const renderCard = (entry: QuotaFileEntry, index: number | null) => {
    const key = cardKey(entry);
    const glance = index !== null && layout === 'compact' ? !expandedCards.has(key) : undefined;
    return (
      <QuotaCard
        key={key}
        entry={entry}
        quota={getQuota(entry)}
        fetchedQuota={quotaByType[entry.type][getQuotaCacheKey(entry.file)] ?? null}
        resolvedTheme={resolvedTheme}
        canRefresh={canUseActions && !entry.file.disabled}
        resetting={resettingQuotaName === getQuotaCacheKey(entry.file)}
        entranceDelayMs={index === null ? null : cardEntranceDelay(index)}
        creditOverageSharedCount={
          entry.type === 'codex'
            ? codexCreditOverageCounts.get(codexCreditOverageKey(entry.file) ?? '')
            : undefined
        }
        glance={glance}
        onToggleGlance={() => toggleExpandedCard(key)}
        onRefresh={() => void refreshQuota(entry.file, QUOTA_ADAPTERS[entry.type])}
        onReset={() => resetQuota(entry.file, QUOTA_ADAPTERS[entry.type])}
      />
    );
  };

  const resetGrantsFor = usePoolResetGrants(poolAccounts.claude, claudeQuota);
  const bankedResetsFor = (account: PoolAccount) => {
    if (account.provider === 'claude') {
      return bankedResetsOf('claude', undefined, resetGrantsFor(account));
    }
    const fetched = codexQuota[getQuotaCacheKey(account.file)];
    const passive = passiveCodexResets(fetched, account.file);
    return bankedResetsOf('codex', passive ? { status: 'success', ...passive } : fetched, null);
  };

  const renderPoolDetails = (account: PoolAccount) => {
    const entry = poolEntryByKey.get(account.key);
    return entry ? renderCard(entry, null) : null;
  };

  const isEmpty = !loading && filteredEntries.length === 0;
  const poolVisible = poolProviders.length > 0;
  // With the pool on screen, an empty workbench (no other credentials) is simply hidden.
  const workbenchVisible = !poolVisible || workbenchEntries.length > 0;
  const { preference } = pool;
  const rebindMode = preference?.sessionAffinityRebindOn || 'any';
  const headerMeta: ReactNode[] = preference
    ? [
        <span
          key="strategy"
          className={preference.strategyActive ? headerStyles.metaLoaded : headerStyles.metaMuted}
        >
          {t('quota_pool.meta_strategy', { strategy: preference.strategy })}
        </span>,
        <span key="affinity" className={headerStyles.metaMuted}>
          {preference.sessionAffinity
            ? t('quota_pool.meta_affinity_on', {
                mode: t(`quota_pool.rebind_${rebindMode}`, { defaultValue: rebindMode }),
              })
            : t('quota_pool.meta_affinity_off')}
        </span>,
      ]
    : [];

  return (
    <div className={styles.page} ref={revealRef}>
      <QuotaHeader
        totalCount={entries.length}
        loadedCount={loadedCount}
        attentionCount={attentionCount}
        refreshing={loading || batchLoading}
        disableControls={disableControls}
        onRefreshAll={handleRefreshAll}
        extraMeta={headerMeta}
        showEmails={showEmails}
        onToggleEmails={() => setShowEmails((value) => !value)}
      />

      {error && (
        <div className={styles.errorBanner} role="alert">
          {error}
        </div>
      )}

      {poolVisible && (
        <section className={styles.section} aria-label={t('quota_management.section_pool')}>
          <SectionHead
            title={t('quota_management.section_pool')}
            hint={t('quota_management.section_pool_hint')}
          />
          {preference && !preference.strategyActive && (
            <p className={styles.note}>
              {t('quota_pool.strategy_inactive_note', { strategy: preference.strategy })}
            </p>
          )}
          {pool.preferenceMissing && (
            <p className={styles.note}>{t('quota_pool.routing_unavailable')}</p>
          )}
          {pool.preferenceError && (
            <div className={styles.errorBanner} role="alert">
              {t('quota_pool.routing_error', { message: pool.preferenceError })}
            </div>
          )}
          <PoolOverview
            providers={poolProviders}
            accountsByProvider={poolAccounts}
            history={pool.history}
            historyStatus={pool.historyStatus}
            historyError={pool.historyError}
            nowMs={nowMs}
            resolvedTheme={resolvedTheme}
            labelFor={(provider) => getTypeLabel(t, provider)}
            iconFor={renderProviderIcon}
            onNeedHistorySince={pool.needHistorySince}
            showEmails={showEmails}
            pending={pendingToggles}
            disableControls={disableControls}
            onToggle={(account, enabled) => void handleToggle(account, enabled)}
            renderDetails={renderPoolDetails}
            bankedResetsFor={bankedResetsFor}
          />
        </section>
      )}

      {workbenchVisible && (
        <section className={styles.workbench}>
          {poolVisible && (
            <SectionHead
              title={t('quota_management.section_credentials')}
              hint={t('quota_management.section_credentials_hint')}
            />
          )}
          {/* Provider tabs sit apart from the search toolbar so the controls don't compete. */}
          <div className={styles.tabsRow} data-reveal>
            <ProviderTabs
              types={tabIds}
              counts={tabCounts}
              active={activeTab}
              resolvedTheme={resolvedTheme}
              onChange={handleTabChange}
            />
          </div>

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
            <div className={styles.viewControls}>
              <div className={styles.sort}>
                <Select
                  value={sortMode}
                  options={sortOptions}
                  onChange={handleSortModeChange}
                  ariaLabel={t('quota_management.sort_label')}
                  size="sm"
                />
              </div>
              <CardLayoutSwitch value={layout} onChange={handleLayoutChange} />
            </div>
          </div>

          {loading ? (
            <div className={styles.grid} aria-hidden="true">
              {Array.from({ length: SKELETON_CARD_COUNT }, (_, index) => (
                <Skeleton key={index} height={168} rounded={14} />
              ))}
            </div>
          ) : isEmpty ? (
            <EmptyState
              title={
                search.trim()
                  ? t('quota_management.search_empty_title')
                  : activeTab === 'all'
                    ? t('quota_management.empty_title')
                    : t(`${QUOTA_ADAPTERS[activeTab].i18nPrefix}.empty_title`)
              }
              description={
                search.trim()
                  ? t('quota_management.search_empty_desc')
                  : activeTab === 'all'
                    ? t('quota_management.empty_desc')
                    : t(`${QUOTA_ADAPTERS[activeTab].i18nPrefix}.empty_desc`)
              }
              action={
                search.trim() ? (
                  <Button variant="secondary" size="sm" onClick={() => handleSearchChange('')}>
                    {t('quota_management.search_clear')}
                  </Button>
                ) : activeTab === 'all' ? undefined : (
                  <Button variant="secondary" size="sm" onClick={() => handleTabChange('all')}>
                    {t('auth_files.filter_all')}
                  </Button>
                )
              }
            />
          ) : (
            // One container for every layout, so switching layouts never remounts the cards.
            <StackedColumns
              stacked={layout !== 'even'}
              className={layout === 'even' ? styles.grid : undefined}
              {...(layout === 'compact' ? QUOTA_COMPACT_COLUMNS : QUOTA_STACKED_COLUMNS)}
              items={pageItems.map((entry, index) => ({
                key: cardKey(entry),
                node: renderCard(entry, index),
                settled: getQuota(entry)?.status !== 'loading',
              }))}
            />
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

          {/* The timeline compares only the current page, so many credentials never yield
            unbounded lanes. */}
          <QuotaTimeline
            entries={pageItems}
            quotaFor={getQuota}
            displayNameFor={displayNameFor}
            resolvedTheme={resolvedTheme}
          />
        </section>
      )}

      <section className={styles.section} aria-label={t('quota_management.section_cost')}>
        <SectionHead
          title={t('quota_management.section_cost')}
          hint={t('quota_management.section_cost_hint')}
        />
        <ApiCostSection
          report={cost.report}
          status={cost.status}
          loading={cost.loading}
          error={cost.error}
          rangeDays={cost.rangeDays}
          onRangeChange={cost.changeRange}
          nowMs={nowMs}
          resolvedTheme={resolvedTheme}
          showEmails={showEmails}
        />
      </section>

      <details className={styles.about}>
        <summary className={styles.aboutSummary}>{t('quota_management.about_title')}</summary>
        <p>{t('quota_pool.in_memory_note')}</p>
        <p>{t('quota_pool.usage_hint')}</p>
        <p>{t('api_cost.note')}</p>
      </details>
    </div>
  );
}
