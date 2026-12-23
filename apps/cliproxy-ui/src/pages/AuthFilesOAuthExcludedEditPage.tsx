import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { ExcludedModelsPicker, normalizeExcludedRules } from '@/components/excludedModels';
import { IconEyeOff, IconNetwork } from '@/components/ui/icons';
import { OAuthEditorScreen } from '@/features/authFiles/components/OAuthEditorScreen';
import { useOAuthEditor } from '@/features/authFiles/hooks/useOAuthEditor';
import { getStringSetSignature } from '@/features/authFiles/oauthEditorState';
import styles from '@/features/authFiles/components/OAuthEditor.module.scss';

const getSignature = (rules: string[]) => getStringSetSignature(normalizeExcludedRules(rules));

export function AuthFilesOAuthExcludedEditPage() {
  const { t } = useTranslation();
  const editor = useOAuthEditor<'oauth_excluded', string>({
    kind: 'oauth_excluded',
    toDraft: normalizeExcludedRules,
    getSignature,
    prepare: normalizeExcludedRules,
  });
  const { draft, modelsList } = editor;
  const rules = useMemo(() => normalizeExcludedRules(draft), [draft]);
  const candidates = useMemo(
    () => modelsList.map((model) => ({ id: model.id, displayName: model.display_name })),
    [modelsList]
  );

  return (
    <OAuthEditorScreen
      editor={editor}
      icon={<IconEyeOff size={22} aria-hidden="true" />}
      heading={
        <h2 className={styles.sectionTitle} id="oauth-excluded-models-label">
          {t('oauth_excluded.models_label')}
        </h2>
      }
      hint={t('oauth_excluded.models_hint')}
      headerAction={
        editor.providerKey && (
          <span className={styles.countBadge}>
            {t('excluded_models.trigger_summary_rules', { n: rules.length })}
          </span>
        )
      }
    >
      <div className={styles.editorBody}>
        {editor.providerKey ? (
          <ExcludedModelsPicker
            value={rules}
            onChange={editor.setDraft}
            candidates={candidates}
            catalogState={
              editor.modelsLoading ? 'loading' : editor.modelsUnsupported ? 'unavailable' : 'ready'
            }
            disabled={editor.editingDisabled}
            labelledBy="oauth-excluded-models-label"
          />
        ) : (
          <div className={styles.emptyModels}>
            <IconNetwork size={24} aria-hidden="true" />
            {t('oauth_excluded.provider_required')}
          </div>
        )}
      </div>
    </OAuthEditorScreen>
  );
}
