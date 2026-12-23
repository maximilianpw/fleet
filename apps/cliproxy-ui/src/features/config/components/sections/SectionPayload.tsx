import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { Collapsible } from '@/components/ui/Collapsible';
import type { PayloadFilterRule, PayloadRule } from '@/types/visualConfig';
import { CONFIG_TAB_ICONS, SECTION_INDEX_LABELS } from '../../constants';
import type { ConfigSectionProps } from '../../types';
import { SectionCard } from '../SectionCard';
import { FieldAnchor, FieldStack } from '../fields/FieldPrimitives';
import { PayloadFilterRulesEditor, PayloadRulesEditor } from '../blocks/PayloadRulesEditor';

const Icon = CONFIG_TAB_ICONS.payload;

export type SectionPayloadProps = ConfigSectionProps & {
  /** 有载荷校验错误时折叠组带 key 重挂载并强制展开，把错误带到眼前。 */
  hasPayloadValidationErrors: boolean;
};

function PayloadGroup({
  field,
  text,
  protocolFirst,
  rawJsonValues,
  values,
  disabled,
  defaultOpen,
  onChange,
}: Pick<ConfigSectionProps, 'values' | 'disabled' | 'onChange'> & {
  field:
    | 'payloadDefaultRules'
    | 'payloadDefaultRawRules'
    | 'payloadOverrideRules'
    | 'payloadOverrideRawRules'
    | 'payloadFilterRules';
  text: string;
  protocolFirst?: boolean;
  rawJsonValues?: boolean;
  defaultOpen: boolean;
}) {
  const { t } = useTranslation();
  const handleChange = useCallback(
    (rules: PayloadRule[] | PayloadFilterRule[]) => onChange({ [field]: rules }),
    [field, onChange]
  );

  return (
    <Collapsible
      label={t(`config_management.visual.sections.payload.${text}`)}
      hint={t(`config_management.visual.sections.payload.${text}_desc`)}
      defaultOpen={defaultOpen}
    >
      {field === 'payloadFilterRules' ? (
        <PayloadFilterRulesEditor
          value={values[field]}
          disabled={disabled}
          onChange={handleChange}
        />
      ) : (
        <PayloadRulesEditor
          value={values[field]}
          disabled={disabled}
          protocolFirst={protocolFirst}
          rawJsonValues={rawJsonValues}
          onChange={handleChange}
        />
      )}
    </Collapsible>
  );
}

export function SectionPayload({
  animateIn,
  hasPayloadValidationErrors,
  ...props
}: SectionPayloadProps) {
  const { t } = useTranslation();
  const group = { ...props, defaultOpen: hasPayloadValidationErrors };
  const groupKey = hasPayloadValidationErrors ? 'payload-errors' : 'payload-ok';

  return (
    <SectionCard
      indexLabel={SECTION_INDEX_LABELS.payload}
      icon={<Icon size={16} />}
      title={t('config_management.visual.sections.payload.title')}
      description={t('config_management.visual.sections.payload.description')}
      animateIn={animateIn}
    >
      <FieldStack>
        <FieldAnchor fieldId="payloadDefaultRules">
          <PayloadGroup
            key={groupKey}
            field="payloadDefaultRules"
            text="default_rules"
            {...group}
          />
        </FieldAnchor>
        <FieldAnchor fieldId="payloadDefaultRawRules">
          <PayloadGroup
            key={groupKey}
            field="payloadDefaultRawRules"
            text="default_raw_rules"
            {...group}
            rawJsonValues
          />
        </FieldAnchor>
        <FieldAnchor fieldId="payloadOverrideRules">
          <PayloadGroup
            key={groupKey}
            field="payloadOverrideRules"
            text="override_rules"
            {...group}
            protocolFirst
          />
        </FieldAnchor>
        <FieldAnchor fieldId="payloadOverrideRawRules">
          <PayloadGroup
            key={groupKey}
            field="payloadOverrideRawRules"
            text="override_raw_rules"
            {...group}
            protocolFirst
            rawJsonValues
          />
        </FieldAnchor>
        <FieldAnchor fieldId="payloadFilterRules">
          <PayloadGroup key={groupKey} field="payloadFilterRules" text="filter_rules" {...group} />
        </FieldAnchor>
      </FieldStack>
    </SectionCard>
  );
}
