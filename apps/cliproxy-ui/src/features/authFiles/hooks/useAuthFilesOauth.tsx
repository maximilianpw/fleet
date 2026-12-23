import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { authFilesApi } from '@/services/api';
import { useNotificationStore } from '@/stores';
import { isRecord } from '@/utils/helpers';
import type { AuthFileItem, OAuthModelAliasEntry } from '@/types';
import type { AuthFileModelItem, OAuthConfigLoadError } from '@/features/authFiles/constants';
import { normalizeProviderKey } from '@/features/authFiles/constants';
type ViewMode = 'diagram' | 'list';

export type UseAuthFilesOauthResult = {
  excluded: Record<string, string[]>;
  excludedError: OAuthConfigLoadError;
  modelAlias: Record<string, OAuthModelAliasEntry[]>;
  modelAliasError: OAuthConfigLoadError;
  allProviderModels: Record<string, AuthFileModelItem[]>;
  providerList: string[];
  loadExcluded: () => Promise<void>;
  loadModelAlias: () => Promise<void>;
  deleteExcluded: (provider: string) => void;
  deleteModelAlias: (provider: string) => void;
  handleMappingUpdate: (provider: string, sourceModel: string, newAlias: string) => Promise<void>;
  handleDeleteLink: (provider: string, sourceModel: string, alias: string) => void;
  handleToggleFork: (
    provider: string,
    sourceModel: string,
    alias: string,
    fork: boolean
  ) => Promise<void>;
  handleRenameAlias: (oldAlias: string, newAlias: string) => Promise<void>;
  handleDeleteAlias: (aliasName: string) => void;
};

export type UseAuthFilesOauthOptions = {
  viewMode: ViewMode;
  files: AuthFileItem[];
};

const textKey = (value: string | undefined) => (value ?? '').trim().toLowerCase();
const errorText = (error: unknown) => (error instanceof Error ? error.message : '');

/** Prefers the fallback's own error, or the one that made the fallback necessary. */
const rethrowOr = (original: unknown) => (error: unknown) => {
  throw error instanceof Error ? error : original;
};

/** One OAuth config section. `readyRef` is true only while `data` is what the server last sent. */
function useOAuthSection<T>(
  request: () => Promise<Record<string, T>>,
  upgradeKey: string
): {
  data: Record<string, T>;
  error: OAuthConfigLoadError;
  readyRef: RefObject<boolean>;
  load: () => Promise<void>;
} {
  const { t } = useTranslation();
  const showNotification = useNotificationStore((state) => state.showNotification);
  const [data, setData] = useState<Record<string, T>>({});
  const [error, setError] = useState<OAuthConfigLoadError>('loading');
  const readyRef = useRef(false);
  const warnedRef = useRef(false);
  const requestRef = useRef(0);

  useEffect(
    () => () => {
      readyRef.current = false;
      requestRef.current += 1;
    },
    []
  );

  const load = useCallback(async () => {
    const requestId = ++requestRef.current;
    readyRef.current = false;
    setError('loading');
    try {
      const next = await request();
      if (requestId !== requestRef.current) return;
      warnedRef.current = false;
      readyRef.current = true;
      setData(next || {});
      setError(null);
    } catch (err: unknown) {
      if (requestId !== requestRef.current) return;
      if (!isRecord(err) || err.status !== 404) {
        setError('load');
        return;
      }
      setData({});
      setError('unsupported');
      if (!warnedRef.current) {
        warnedRef.current = true;
        showNotification(t(upgradeKey), 'warning');
      }
    }
  }, [request, showNotification, t, upgradeKey]);

  return { data, error, readyRef, load };
}

export function useAuthFilesOauth(options: UseAuthFilesOauthOptions): UseAuthFilesOauthResult {
  const { viewMode, files } = options;
  const { t } = useTranslation();
  const { showNotification, showConfirmation } = useNotificationStore();

  const excludedSection = useOAuthSection(
    authFilesApi.getOauthExcludedModels,
    'oauth_excluded.upgrade_required'
  );
  const aliasSection = useOAuthSection(
    authFilesApi.getOauthModelAlias,
    'oauth_model_alias.upgrade_required'
  );
  const loadExcluded = excludedSection.load;
  const loadModelAlias = aliasSection.load;
  const modelAlias = aliasSection.data;
  const [allProviderModels, setAllProviderModels] = useState<Record<string, AuthFileModelItem[]>>(
    {}
  );

  const providerList = useMemo(
    () => [
      ...new Set(
        [...Object.keys(modelAlias), ...files.flatMap((file) => [file.type, file.provider])]
          .map((value) => (typeof value === 'string' ? textKey(value) : ''))
          .filter(Boolean)
      ),
    ],
    [files, modelAlias]
  );

  useEffect(() => {
    if (viewMode !== 'diagram') return;

    let cancelled = false;
    void Promise.all(
      providerList.map(async (provider) => {
        const models = await authFilesApi.getModelDefinitions(provider).catch(() => []);
        return [provider, models] as [string, AuthFileModelItem[]];
      })
    ).then((results) => {
      if (cancelled) return;
      setAllProviderModels(Object.fromEntries(results.filter(([, models]) => models.length > 0)));
    });

    return () => {
      cancelled = true;
    };
  }, [providerList, viewMode]);

  const ifReady = (section: { readyRef: RefObject<boolean> }) => {
    if (!section.readyRef.current) showNotification(t('notification.refresh_failed'), 'error');
    return section.readyRef.current;
  };

  const confirmDanger = (title: string, message: ReactNode, onConfirm: () => Promise<void>) =>
    showConfirmation({
      title,
      message,
      variant: 'danger',
      confirmText: t('common.confirm'),
      onConfirm,
    });

  const changeAliases = async (change: () => Promise<unknown>, outcome: 'save' | 'delete') => {
    try {
      await change();
      await loadModelAlias();
      showNotification(t(`oauth_model_alias.${outcome}_success`), 'success');
    } catch (err: unknown) {
      showNotification(`${t(`oauth_model_alias.${outcome}_failed`)}: ${errorText(err)}`, 'error');
    }
  };

  /** Every provider is attempted; the first failure is the one reported. */
  const changeEachProvider = async (
    changes: Array<() => Promise<unknown>>,
    outcome: 'save' | 'delete'
  ) => {
    const results = await Promise.allSettled(changes.map((change) => change()));
    await loadModelAlias();
    const failure = results.find((result) => result.status === 'rejected');
    if (!failure) {
      showNotification(t(`oauth_model_alias.${outcome}_success`), 'success');
      return;
    }
    const { reason } = failure as PromiseRejectedResult;
    const message = reason instanceof Error ? reason.message : String(reason ?? '');
    const failed = t(`oauth_model_alias.${outcome}_failed`);
    showNotification(message ? `${failed}: ${message}` : failed, 'error');
  };

  const saveOrDelete = (provider: string, mappings: OAuthModelAliasEntry[]) =>
    mappings.length === 0
      ? authFilesApi.deleteOauthModelAlias(provider)
      : authFilesApi.saveOauthModelAlias(provider, mappings);

  const mappingsOf = (providerKey: string): OAuthModelAliasEntry[] =>
    Object.entries(modelAlias).find(([key]) => normalizeProviderKey(key) === providerKey)?.[1] ??
    [];

  const providersUsing = (alias: string) =>
    Object.entries(modelAlias).filter(([, mappings]) =>
      mappings.some((mapping) => textKey(mapping.alias) === textKey(alias))
    );

  const isLink = (mapping: OAuthModelAliasEntry, sourceModel: string, alias: string) =>
    textKey(mapping.name) === textKey(sourceModel) && textKey(mapping.alias) === textKey(alias);

  const deleteExcluded = (provider: string) =>
    confirmDanger(
      t('oauth_excluded.delete_title', { defaultValue: 'Delete Exclusion' }),
      t('oauth_excluded.delete_confirm', { provider: provider.trim() || provider }),
      async () => {
        if (!ifReady(excludedSection)) return;
        const providerKey = normalizeProviderKey(provider);
        if (!providerKey) {
          showNotification(t('oauth_excluded.provider_required'), 'error');
          return;
        }
        try {
          try {
            await authFilesApi.deleteOauthExcludedEntry(providerKey);
          } catch (err: unknown) {
            const current = await authFilesApi.getOauthExcludedModels().catch(rethrowOr(err));
            await authFilesApi
              .replaceOauthExcludedModels(
                Object.fromEntries(
                  Object.entries(current).filter(
                    ([key]) => normalizeProviderKey(key) !== providerKey
                  )
                )
              )
              .catch(rethrowOr(err));
          }
          await loadExcluded();
          showNotification(t('oauth_excluded.delete_success'), 'success');
        } catch (err: unknown) {
          showNotification(`${t('oauth_excluded.delete_failed')}: ${errorText(err)}`, 'error');
        }
      }
    );

  const deleteModelAlias = (provider: string) =>
    confirmDanger(
      t('oauth_model_alias.delete_title', { defaultValue: 'Delete Mappings' }),
      t('oauth_model_alias.delete_confirm', { provider }),
      async () => {
        if (!ifReady(aliasSection)) return;
        await changeAliases(() => authFilesApi.deleteOauthModelAlias(provider), 'delete');
      }
    );

  const handleMappingUpdate = async (provider: string, sourceModel: string, newAlias: string) => {
    if (!ifReady(aliasSection)) return;
    const providerKey = normalizeProviderKey(provider);
    if (!providerKey || !sourceModel || !newAlias) return;
    const mappings = mappingsOf(providerKey);
    if (mappings.some((mapping) => isLink(mapping, sourceModel, newAlias))) return;
    const added = { name: sourceModel.trim(), alias: newAlias.trim(), fork: true };
    await changeAliases(
      () => authFilesApi.saveOauthModelAlias(providerKey, [...mappings, added]),
      'save'
    );
  };

  const handleDeleteLink = (provider: string, sourceModel: string, alias: string) => {
    if (!provider || !sourceModel.trim() || !alias.trim()) return;
    confirmDanger(
      t('oauth_model_alias.delete_link_title', { defaultValue: 'Unlink mapping' }),
      <Trans
        i18nKey="oauth_model_alias.delete_link_confirm"
        values={{ provider, sourceModel: sourceModel.trim(), alias: alias.trim() }}
        components={{ code: <code /> }}
      />,
      async () => {
        if (!ifReady(aliasSection)) return;
        const providerKey = normalizeProviderKey(provider);
        const mappings = mappingsOf(providerKey);
        const next = mappings.filter((mapping) => !isLink(mapping, sourceModel, alias));
        if (next.length === mappings.length) return;
        await changeAliases(() => saveOrDelete(providerKey, next), 'save');
      }
    );
  };

  const handleToggleFork = async (
    provider: string,
    sourceModel: string,
    alias: string,
    fork: boolean
  ) => {
    if (!ifReady(aliasSection)) return;
    const providerKey = normalizeProviderKey(provider);
    if (!providerKey) return;
    const mappings = mappingsOf(providerKey);
    if (!mappings.some((mapping) => isLink(mapping, sourceModel, alias))) return;
    const next = mappings.map((mapping) =>
      isLink(mapping, sourceModel, alias) ? { ...mapping, fork: fork || undefined } : mapping
    );
    await changeAliases(() => authFilesApi.saveOauthModelAlias(providerKey, next), 'save');
  };

  const handleRenameAlias = async (oldAlias: string, newAlias: string) => {
    if (!ifReady(aliasSection)) return;
    const from = oldAlias.trim();
    const alias = newAlias.trim();
    if (!from || !alias || from === alias) return;
    const affected = providersUsing(from);
    if (affected.length === 0) return;
    await changeEachProvider(
      affected.map(([provider, mappings]) => () => {
        const next = mappings.map((mapping) =>
          textKey(mapping.alias) === textKey(from) ? { ...mapping, alias } : mapping
        );
        return authFilesApi.saveOauthModelAlias(provider, next);
      }),
      'save'
    );
  };

  const handleDeleteAlias = (aliasName: string) => {
    const alias = aliasName.trim();
    const affected = alias ? providersUsing(alias) : [];
    if (affected.length === 0) return;
    confirmDanger(
      t('oauth_model_alias.delete_alias_title', { defaultValue: 'Delete Alias' }),
      <Trans
        i18nKey="oauth_model_alias.delete_alias_confirm"
        values={{ alias }}
        components={{ code: <code /> }}
      />,
      async () => {
        if (!ifReady(aliasSection)) return;
        await changeEachProvider(
          affected.map(
            ([provider, mappings]) =>
              () =>
                saveOrDelete(
                  provider,
                  mappings.filter((mapping) => textKey(mapping.alias) !== textKey(alias))
                )
          ),
          'delete'
        );
      }
    );
  };

  return {
    excluded: excludedSection.data,
    excludedError: excludedSection.error,
    modelAlias,
    modelAliasError: aliasSection.error,
    allProviderModels,
    providerList,
    loadExcluded,
    loadModelAlias,
    deleteExcluded,
    deleteModelAlias,
    handleMappingUpdate,
    handleDeleteLink,
    handleToggleFork,
    handleRenameAlias,
    handleDeleteAlias,
  };
}
