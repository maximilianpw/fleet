import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { SecondaryScreenShell } from '@/components/common/SecondaryScreenShell';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { useEdgeSwipeBack } from '@/hooks/useEdgeSwipeBack';
import type { OAuthEditorKind, useOAuthEditor } from '../hooks/useOAuthEditor';
import { OAuthEditorProviderCard } from './OAuthEditorProviderCard';
import styles from './OAuthEditor.module.scss';

interface OAuthEditorScreenProps {
  editor: Omit<ReturnType<typeof useOAuthEditor<OAuthEditorKind, never>>, 'draft' | 'setDraft'>;
  icon: ReactNode;
  heading: ReactNode;
  hint: string;
  headerAction: ReactNode;
  children: ReactNode;
}

export function OAuthEditorScreen({
  editor,
  icon,
  heading,
  hint,
  headerAction,
  children,
}: OAuthEditorScreenProps) {
  const { t } = useTranslation();
  const { kind, initialLoadError } = editor;
  const swipeRef = useEdgeSwipeBack({ onBack: editor.handleBack });

  return (
    <SecondaryScreenShell
      ref={swipeRef}
      title={editor.title}
      onBack={editor.handleBack}
      backLabel={t('common.back')}
      backAriaLabel={t('common.back')}
      contentClassName={styles.pageContent}
      topBarClassName={styles.topBar}
      rightAction={
        <Button
          size="sm"
          onClick={editor.handleSave}
          loading={editor.saving}
          disabled={!editor.canSave}
        >
          {t(`${kind}.save`)}
        </Button>
      }
      isLoading={editor.initialLoading}
      loadingLabel={t('common.loading')}
    >
      {editor.unsupported ? (
        <Card>
          <EmptyState
            title={t(`${kind}.upgrade_required_title`)}
            description={t(`${kind}.upgrade_required_desc`)}
          />
        </Card>
      ) : initialLoadError !== null ? (
        <Card>
          <EmptyState
            title={t('notification.refresh_failed')}
            description={initialLoadError || t('notification.refresh_failed')}
            action={
              <Button variant="secondary" size="sm" onClick={() => void editor.loadInitialData()}>
                {t('common.refresh')}
              </Button>
            }
          />
        </Card>
      ) : (
        <>
          <div className={styles.intro}>
            <span className={styles.introIcon}>{icon}</span>
            <div>
              <h1 className={styles.introTitle}>{t(`${kind}.title`)}</h1>
              <p className={styles.description}>{t(`${kind}.editor_description`)}</p>
            </div>
          </div>

          <OAuthEditorProviderCard
            provider={editor.provider}
            options={editor.providerOptions}
            onChange={editor.updateProvider}
            disabled={editor.editingDisabled}
            translationPrefix={kind}
          />

          <Card className={styles.settingsCard}>
            <div className={styles.editorHeader}>
              <div className={styles.sectionHeading}>
                <span className={styles.stepNumber} aria-hidden="true">
                  02
                </span>
                <div className={styles.headingCopy}>
                  {heading}
                  <p className={styles.description}>{hint}</p>
                </div>
              </div>
              {headerAction}
            </div>
            {children}
          </Card>
        </>
      )}
    </SecondaryScreenShell>
  );
}
