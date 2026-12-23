import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/Button';
import { IconInfo, IconNetwork, IconPlus } from '@/components/ui/icons';
import { OAuthAliasMappingRow } from '@/features/authFiles/components/OAuthAliasMappingRow';
import { OAuthEditorScreen } from '@/features/authFiles/components/OAuthEditorScreen';
import { useOAuthEditor } from '@/features/authFiles/hooks/useOAuthEditor';
import { getModelAliasDraftSignature } from '@/features/authFiles/oauthEditorState';
import { useNotificationStore } from '@/stores';
import type { OAuthModelAliasEntry } from '@/types';
import { generateId } from '@/utils/helpers';
import styles from '@/features/authFiles/components/OAuthEditor.module.scss';

type MappingDraft = OAuthModelAliasEntry & { id: string };

const emptyMapping = (): MappingDraft => ({ id: generateId(), name: '', alias: '', fork: true });

const toDraft = (entries: OAuthModelAliasEntry[]): MappingDraft[] =>
  Array.isArray(entries) && entries.length > 0
    ? entries.map((entry) => ({
        id: generateId(),
        name: entry.name ?? '',
        alias: entry.alias ?? '',
        fork: Boolean(entry.fork),
        forceMapping: entry.forceMapping,
      }))
    : [emptyMapping()];

export function AuthFilesOAuthModelAliasEditPage() {
  const { t } = useTranslation();
  const { showNotification } = useNotificationStore();

  const prepare = (draft: MappingDraft[]): OAuthModelAliasEntry[] | null => {
    const entries = draft
      .map(({ name, alias, fork, forceMapping }) => ({
        name: String(name ?? '').trim(),
        alias: String(alias ?? '').trim(),
        ...(fork && { fork: true }),
        ...(typeof forceMapping === 'boolean' && { forceMapping }),
      }))
      .filter(({ name, alias }) => name && alias);
    if (new Set(entries.map(({ alias }) => alias.toLowerCase())).size < entries.length) {
      showNotification(t('oauth_model_alias.duplicate_alias'), 'error');
      return null;
    }
    return entries;
  };

  const editor = useOAuthEditor<'oauth_model_alias', MappingDraft>({
    kind: 'oauth_model_alias',
    toDraft,
    getSignature: getModelAliasDraftSignature,
    prepare,
  });
  const { draft: mappings, setDraft: setMappings, modelsList } = editor;

  const catalogHint = !editor.provider.trim()
    ? t('oauth_model_alias.provider_hint')
    : editor.modelsLoading
      ? t('oauth_model_alias.model_source_loading')
      : editor.modelsUnsupported
        ? t('oauth_model_alias.model_source_unsupported')
        : t('oauth_model_alias.model_source_loaded', { count: modelsList.length });

  return (
    <OAuthEditorScreen
      editor={editor}
      icon={<IconNetwork size={22} aria-hidden="true" />}
      heading={<h2 className={styles.sectionTitle}>{t('oauth_model_alias.alias_label')}</h2>}
      hint={t('oauth_model_alias.mapping_hint')}
      headerAction={
        <Button
          variant="secondary"
          size="sm"
          onClick={() => setMappings((prev) => [...prev, emptyMapping()])}
          disabled={editor.editingDisabled}
        >
          <IconPlus size={14} aria-hidden="true" />
          {t('oauth_model_alias.add_alias')}
        </Button>
      }
    >
      <div className={styles.catalogHint}>
        <IconInfo size={15} aria-hidden="true" />
        <p className={styles.description}>{catalogHint}</p>
      </div>

      <div className={styles.mappingsBody}>
        {mappings.map((entry, index) => (
          <OAuthAliasMappingRow
            key={entry.id}
            entry={entry}
            index={index}
            options={modelsList.map((model) => ({
              value: model.id,
              label:
                model.display_name && model.display_name !== model.id
                  ? model.display_name
                  : undefined,
            }))}
            disabled={editor.editingDisabled}
            canRemove={mappings.length > 1}
            onChange={(field, value) =>
              setMappings((prev) =>
                prev.map((item, at) => (at === index ? { ...item, [field]: value } : item))
              )
            }
            onRemove={() =>
              setMappings((prev) => {
                const next = prev.filter((_, at) => at !== index);
                return next.length ? next : [emptyMapping()];
              })
            }
          />
        ))}
      </div>
    </OAuthEditorScreen>
  );
}
