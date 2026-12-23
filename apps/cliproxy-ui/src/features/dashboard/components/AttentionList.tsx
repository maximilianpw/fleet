import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/Button';
import { apiClient } from '@/services/api';
import { useNotificationStore } from '@/stores';
import type { AuthFileItem, ResolvedTheme } from '@/types';
import {
  getAuthFileStatusMessage,
  isRuntimeOnlyAuthFile,
  supportsAuthFileManualRefresh,
} from '@/features/authFiles/constants';
import type { UseAuthFilesDataResult } from '@/features/authFiles/hooks/useAuthFilesData';
import { getAuthFileRefreshKey } from '@/features/authFiles/manualRefresh';
import { loginProviderFor } from '@/features/authFiles/oauthProvider';
import { QuotaProviderIcon } from '@/features/quota/components/QuotaProviderIcon';
import { isQuotaProvider } from '../utils';
import styles from '../dashboard.module.scss';

export type AccountActions = Pick<
  UseAuthFilesDataResult,
  | 'handleManualRefresh'
  | 'handleCooldownReset'
  | 'handleStatusToggle'
  | 'manualRefreshing'
  | 'cooldownResetting'
  | 'statusUpdating'
>;

export function AttentionList({
  files,
  actions,
  disabled,
  resolvedTheme,
}: {
  files: AuthFileItem[];
  actions: AccountActions;
  disabled: boolean;
  resolvedTheme: ResolvedTheme;
}) {
  const { t } = useTranslation();
  const showConfirmation = useNotificationStore((state) => state.showConfirmation);

  const confirmDisable = (file: AuthFileItem, name: string) => {
    const revision = apiClient.getConnectionRevision();
    showConfirmation({
      title: t('dashboard.disable_title'),
      message: t('dashboard.disable_confirm', { name }),
      confirmText: t('dashboard.disable_account'),
      variant: 'danger',
      onConfirm: async () => {
        if (revision === apiClient.getConnectionRevision()) {
          await actions.handleStatusToggle(file, false);
        }
      },
    });
  };

  return (
    <ul className={styles.attention}>
      {files.map((file) => {
        const key = getAuthFileRefreshKey(file);
        const name = file.email || file.name;
        const provider = String(file.type ?? '');
        const authIndex = String(file.authIndex ?? '').trim();
        const runtimeOnly = isRuntimeOnlyAuthFile(file);
        const login = loginProviderFor(file);
        const refreshing = actions.manualRefreshing[key] === true;
        const resetting = actions.cooldownResetting[authIndex] === true;
        const updating = actions.statusUpdating[key] === true;
        const busy = disabled || refreshing || resetting || updating;

        return (
          <li key={key}>
            <span className={styles.providerName}>
              {isQuotaProvider(provider) && (
                <QuotaProviderIcon provider={provider} resolvedTheme={resolvedTheme} />
              )}
              {name}
            </span>
            <span className={styles.attentionMessage}>
              {getAuthFileStatusMessage(file) || t('dashboard.health_unavailable')}
            </span>
            <div className={styles.attentionActions} role="group" aria-label={name}>
              {login && (
                <Link className="btn btn-secondary btn-sm" to={`/oauth?provider=${login}`}>
                  {t('dashboard.sign_in_again')}
                </Link>
              )}
              {!runtimeOnly && supportsAuthFileManualRefresh(file.type ?? file.provider) && (
                <Button
                  variant="secondary"
                  size="sm"
                  loading={refreshing}
                  disabled={busy}
                  title={t('auth_files.manual_refresh_button')}
                  onClick={() => void actions.handleManualRefresh(file)}
                >
                  {t('common.refresh')}
                </Button>
              )}
              {authIndex && Boolean(file.cooldownSnapshot?.records?.length) && (
                <Button
                  variant="secondary"
                  size="sm"
                  loading={resetting}
                  disabled={busy}
                  title={t('auth_files.cooldown_reset_hint')}
                  onClick={() => actions.handleCooldownReset(file)}
                >
                  {t('auth_files.cooldown_reset_button')}
                </Button>
              )}
              {!runtimeOnly && (
                <Button
                  variant="ghost"
                  size="sm"
                  loading={updating}
                  disabled={busy}
                  onClick={() => confirmDisable(file, name)}
                >
                  {t('dashboard.disable_account')}
                </Button>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
