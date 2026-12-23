import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useUnsavedChangesGuard } from '@/hooks/useUnsavedChangesGuard';
import { authFilesApi } from '@/services/api';
import { useAuthStore, useNotificationStore } from '@/stores';
import type { AuthFileItem, OAuthModelAliasEntry } from '@/types';
import { getErrorMessage } from '@/utils/helpers';
import { buildOAuthProviderOptions, normalizeProviderKey } from '../constants';
import { isOAuthEditorDirty } from '../oauthEditorState';

interface OAuthEntries {
  oauth_excluded: string;
  oauth_model_alias: OAuthModelAliasEntry;
}
export type OAuthEditorKind = keyof OAuthEntries;
type AuthFileModelItem = { id: string; display_name?: string; type?: string; owned_by?: string };

const API: {
  [K in OAuthEditorKind]: {
    save: (provider: string, entries: OAuthEntries[K][]) => Promise<unknown>;
    remove: (provider: string) => Promise<unknown>;
  };
} = {
  oauth_excluded: {
    save: (provider, entries) => authFilesApi.saveOauthExcludedModels(provider, entries),
    remove: (provider) => authFilesApi.deleteOauthExcludedEntry(provider),
  },
  oauth_model_alias: {
    save: (provider, entries) => authFilesApi.saveOauthModelAlias(provider, entries),
    remove: (provider) => authFilesApi.deleteOauthModelAlias(provider),
  },
};

const getStatus = (err: unknown): unknown =>
  typeof err === 'object' && err !== null && 'status' in err ? err.status : undefined;

/**
 * Everything the two per-provider OAuth editors share: the provider in the URL, loading, the model
 * catalog, unsaved changes and saving. `toDraft` and `getSignature` must be stable functions.
 */
export function useOAuthEditor<K extends OAuthEditorKind, D extends OAuthEntries[K]>({
  kind,
  toDraft,
  getSignature,
  prepare,
}: {
  kind: K;
  toDraft: (entries: OAuthEntries[K][]) => D[];
  getSignature: (entries: OAuthEntries[K][]) => string;
  /** The entries to save, or null after telling the user what is wrong. */
  prepare: (draft: D[]) => OAuthEntries[K][] | null;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const { showConfirmation, showNotification } = useNotificationStore();
  const disableControls = useAuthStore((state) => state.connectionStatus) !== 'connected';

  const [searchParams, setSearchParams] = useSearchParams();
  const providerFromParams = searchParams.get('provider') ?? '';
  const [initialProviderKey] = useState(() => normalizeProviderKey(providerFromParams));
  const [provider, setProvider] = useState(providerFromParams);
  const [files, setFiles] = useState<AuthFileItem[]>([]);
  const [excluded, setExcluded] = useState<Record<string, string[]>>({});
  const [modelAlias, setModelAlias] = useState<Record<string, OAuthModelAliasEntry[]>>({});
  const [initialLoading, setInitialLoading] = useState(true);
  const [initialLoadError, setInitialLoadError] = useState<string | null>(null);
  const [baselineReady, setBaselineReady] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const loadRequestRef = useRef(0);

  const [draft, setDraft] = useState<D[]>(() => toDraft([]));
  const [modelsList, setModelsList] = useState<AuthFileModelItem[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsUnsupported, setModelsUnsupported] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setProvider(providerFromParams);
  }, [providerFromParams]);

  const providerOptions = useMemo(() => {
    const seen = files
      .flatMap((file) => [file.type, file.provider])
      .filter((value): value is string => typeof value === 'string');
    return buildOAuthProviderOptions(
      new Set([...Object.keys(excluded), ...Object.keys(modelAlias), ...seen])
    );
  }, [excluded, files, modelAlias]);

  const saved = (kind === 'oauth_excluded' ? excluded : modelAlias) as Record<
    string,
    OAuthEntries[K][]
  >;
  const providerKey = normalizeProviderKey(provider);
  const isEditing =
    Boolean(providerKey) && Object.prototype.hasOwnProperty.call(saved, providerKey);
  const baselineSignature = useMemo(
    () => getSignature(saved[providerKey] ?? []),
    [getSignature, providerKey, saved]
  );
  const draftSignature = useMemo(() => getSignature(draft), [draft, getSignature]);
  const contentDirty = baselineSignature !== draftSignature;

  const unsavedChangesDialog = useMemo(
    () => ({
      title: t('common.unsaved_changes_title'),
      message: t('common.unsaved_changes_message'),
      confirmText: t('common.leave'),
      cancelText: t('common.stay'),
    }),
    [t]
  );
  const { allowNextNavigation, allowNavigationTo } = useUnsavedChangesGuard({
    shouldBlock: isOAuthEditorDirty(
      initialProviderKey,
      provider,
      baselineSignature,
      draftSignature
    ),
    dialog: unsavedChangesDialog,
  });

  const handleBack = useCallback(() => {
    const state = location.state as { fromAuthFiles?: boolean } | null;
    if (state?.fromAuthFiles) navigate(-1);
    else navigate('/auth-files', { replace: true });
  }, [location.state, navigate]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') handleBack();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleBack]);

  const loadInitialData = useCallback(async () => {
    const requestId = ++loadRequestRef.current;
    setInitialLoading(true);
    setInitialLoadError(null);
    setBaselineReady(false);
    setUnsupported(false);

    try {
      const [filesResult, excludedResult, aliasResult] = await Promise.allSettled([
        authFilesApi.list(),
        authFilesApi.getOauthExcludedModels(),
        authFilesApi.getOauthModelAlias(),
      ]);
      if (requestId !== loadRequestRef.current) return;

      if (filesResult.status === 'fulfilled') setFiles(filesResult.value?.files ?? []);
      if (excludedResult.status === 'fulfilled') setExcluded(excludedResult.value ?? {});
      if (aliasResult.status === 'fulfilled') setModelAlias(aliasResult.value ?? {});

      const edited = kind === 'oauth_excluded' ? excludedResult : aliasResult;
      if (edited.status === 'fulfilled') setBaselineReady(true);
      else if (getStatus(edited.reason) === 404) setUnsupported(true);
      else setInitialLoadError(getErrorMessage(edited.reason));
    } catch (err: unknown) {
      if (requestId === loadRequestRef.current) setInitialLoadError(getErrorMessage(err));
    } finally {
      if (requestId === loadRequestRef.current) setInitialLoading(false);
    }
  }, [kind]);

  useEffect(() => {
    void loadInitialData();
    return () => {
      loadRequestRef.current += 1;
    };
  }, [loadInitialData]);

  useEffect(() => {
    setDraft(toDraft(saved[providerKey] ?? []));
  }, [providerKey, saved, toDraft]);

  useEffect(() => {
    setModelsUnsupported(false);
    if (!providerKey || unsupported) {
      setModelsList([]);
      setModelsLoading(false);
      return;
    }

    let cancelled = false;
    if (kind === 'oauth_excluded') setModelsList([]);
    setModelsLoading(true);
    authFilesApi
      .getModelDefinitions(providerKey)
      .then((models) => {
        if (!cancelled) setModelsList(models);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const status = getStatus(err);
        if (status === 400 || status === 404) {
          setModelsList([]);
          setModelsUnsupported(true);
          return;
        }
        const errorMessage = err instanceof Error ? err.message : '';
        showNotification(`${t('notification.load_failed')}: ${errorMessage}`, 'error');
      })
      .finally(() => {
        if (!cancelled) setModelsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [kind, providerKey, showNotification, t, unsupported]);

  const applyProviderChange = (value: string) => {
    setProvider(value);
    const next = new URLSearchParams(searchParams);
    if (value.trim()) next.set('provider', value.trim());
    else next.delete('provider');
    const search = next.toString();
    allowNavigationTo(`${location.pathname}${search ? `?${search}` : ''}${location.hash}`);
    setSearchParams(next, { replace: true });
  };

  const updateProvider = (value: string) => {
    if (!contentDirty || normalizeProviderKey(value) === providerKey) {
      applyProviderChange(value);
      return;
    }
    showConfirmation({
      ...unsavedChangesDialog,
      variant: 'danger',
      onConfirm: () => applyProviderChange(value),
    });
  };

  const handleSave = async () => {
    if (!providerKey) {
      showNotification(t(`${kind}.provider_required`), 'error');
      return;
    }
    const entries = prepare(draft);
    if (!entries) return;

    setSaving(true);
    try {
      if (entries.length) await API[kind].save(providerKey, entries);
      else if (isEditing) await API[kind].remove(providerKey);
      showNotification(t(`${kind}.save_success`), 'success');
      allowNextNavigation();
      handleBack();
    } catch (err: unknown) {
      const errorMessage = err instanceof Error ? err.message : '';
      showNotification(`${t(`${kind}.save_failed`)}: ${errorMessage}`, 'error');
    } finally {
      setSaving(false);
    }
  };

  return {
    kind,
    draft,
    setDraft,
    provider,
    providerKey,
    providerOptions,
    updateProvider,
    modelsList,
    modelsLoading,
    modelsUnsupported,
    initialLoading,
    initialLoadError,
    loadInitialData,
    unsupported,
    saving,
    editingDisabled: disableControls || saving,
    canSave:
      !disableControls && !saving && baselineReady && !unsupported && initialLoadError === null,
    title: isEditing
      ? t(`${kind}.edit_title`, { provider: provider.trim() || providerKey })
      : t(`${kind}.add_title`),
    handleBack,
    handleSave,
  };
}
