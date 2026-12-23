import { memo, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/Button';
import { Select } from '@/components/ui/Select';
import type {
  PayloadFilterRule,
  PayloadModelEntry,
  PayloadParamEntry,
  PayloadParamValueType,
  PayloadRule,
} from '@/types/visualConfig';
import { makeClientId } from '@/types/visualConfig';
import {
  getPayloadParamValidationError,
  VISUAL_CONFIG_PAYLOAD_VALUE_TYPE_OPTIONS,
} from '@/hooks/useVisualConfig';
import { FieldShell } from '../fields/FieldPrimitives';
import { ExpandableInput } from './ExpandableInput';
import { StringListEditor } from './StringListEditor';
import { buildProtocolOptions, getValidationMessage } from './shared';
import styles from './Blocks.module.scss';

type Option = { value: string; label: string };

const FROM_PROTOCOLS = ['', 'openai', 'responses', 'gemini', 'claude'];
const VALUE_TYPES = ['string', 'number', 'boolean', 'json'];

const usePayloadText = () => {
  const { t } = useTranslation();
  return (key: string) => t(`config_management.visual.payload_rules.${key}`);
};

const patchAt = <T,>(list: T[], index: number, patch: Partial<T>) =>
  list.map((item, i) => (i === index ? { ...item, ...patch } : item));
const removeAt = <T,>(list: T[], index: number) => list.filter((_, i) => i !== index);

const hasAdvancedSettings = (model: PayloadModelEntry) =>
  Boolean(
    model.fromProtocol ||
    [model.headers, model.match, model.notMatch, model.exist, model.notExist].some(
      (list) => list?.length
    )
  );

function DeleteButton({
  row = true,
  disabled,
  onClick,
}: {
  row?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Button
      variant="ghost"
      size="sm"
      className={row ? styles.payloadRowActionButton : undefined}
      onClick={onClick}
      disabled={disabled}
    >
      {t('config_management.visual.common.delete')}
    </Button>
  );
}

function AddButton({
  text,
  disabled,
  onClick,
}: {
  text: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <div className={styles.actionRow}>
      <Button variant="secondary" size="sm" onClick={onClick} disabled={disabled}>
        {text}
      </Button>
    </div>
  );
}

function Block({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className={styles.blockStack}>
      <div className={styles.blockLabel}>{label}</div>
      {children}
    </div>
  );
}

/** One path and its typed value: a rule parameter, or a condition on a model. */
function ParamRow({
  param,
  rawJson = false,
  pathLabel,
  valueLabel,
  disabled,
  onChange,
  onRemove,
}: {
  param: PayloadParamEntry;
  rawJson?: boolean;
  pathLabel: string;
  valueLabel: string;
  disabled?: boolean;
  onChange: (patch: Partial<PayloadParamEntry>) => void;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
  const text = usePayloadText();
  const valueType = rawJson ? 'json' : param.valueType;
  const error = getValidationMessage(t, getPayloadParamValidationError({ ...param, valueType }));
  const placeholder = text(
    rawJson ? 'value_raw_json' : `value_${VALUE_TYPES.includes(valueType) ? valueType : 'default'}`
  );
  const lowered = param.value.toLowerCase();

  return (
    <div className={styles.payloadRuleParamGroup}>
      <div
        className={[styles.payloadRuleParamRow, rawJson && styles.payloadRuleRawParamRow]
          .filter(Boolean)
          .join(' ')}
      >
        <ExpandableInput
          placeholder={pathLabel}
          ariaLabel={pathLabel}
          value={param.path}
          onChange={(path) => onChange({ path })}
          disabled={disabled}
        />
        {rawJson ? null : (
          <Select
            value={param.valueType}
            options={VISUAL_CONFIG_PAYLOAD_VALUE_TYPE_OPTIONS.map((option) => ({
              value: option.value,
              label: t(option.labelKey, { defaultValue: option.defaultLabel }),
            }))}
            disabled={disabled}
            ariaLabel={text('param_type')}
            onChange={(next) =>
              onChange({
                valueType: next as PayloadParamValueType,
                value:
                  next === 'boolean'
                    ? 'true'
                    : next === 'json' && param.value.trim() === ''
                      ? '{}'
                      : param.value,
              })
            }
          />
        )}
        {valueType === 'boolean' ? (
          <Select
            value={lowered === 'true' || lowered === 'false' ? lowered : ''}
            options={['true', 'false'].map((value) => ({ value, label: text(`boolean_${value}`) }))}
            placeholder={placeholder}
            disabled={disabled}
            ariaLabel={valueLabel}
            onChange={(value) => onChange({ value })}
          />
        ) : valueType === 'json' ? (
          <textarea
            className={`input ${styles.payloadJsonInput}`}
            placeholder={placeholder}
            aria-label={valueLabel}
            value={param.value}
            onChange={(e) =>
              onChange({ value: e.target.value, ...(rawJson && { valueType: 'json' }) })
            }
            disabled={disabled}
          />
        ) : (
          <ExpandableInput
            placeholder={placeholder}
            ariaLabel={valueLabel}
            value={param.value}
            onChange={(value) => onChange({ value })}
            disabled={disabled}
          />
        )}
        <DeleteButton onClick={onRemove} disabled={disabled} />
      </div>
      {error ? <div className={`error-box ${styles.payloadParamError}`}>{error}</div> : null}
    </div>
  );
}

interface ModelProps {
  model: PayloadModelEntry;
  disabled?: boolean;
  onChange: (patch: Partial<PayloadModelEntry>) => void;
}

function ModelFields({
  model,
  protocolOptions,
  protocolFirst,
  disabled,
  onChange,
}: ModelProps & { protocolOptions: Option[]; protocolFirst?: boolean }) {
  const text = usePayloadText();
  const name = (
    <ExpandableInput
      key="name"
      placeholder={text('model_name')}
      ariaLabel={text('model_name')}
      value={model.name}
      onChange={(next) => onChange({ name: next })}
      disabled={disabled}
    />
  );
  const protocol = (
    <Select
      key="protocol"
      value={model.protocol ?? ''}
      options={protocolOptions}
      disabled={disabled}
      ariaLabel={text('provider_type')}
      onChange={(next) =>
        onChange({ protocol: (next || undefined) as PayloadModelEntry['protocol'] })
      }
    />
  );
  return protocolFirst ? [protocol, name] : [name, protocol];
}

function ModelAdvanced({ model, disabled, onChange }: ModelProps) {
  const text = usePayloadText();
  const headers = model.headers ?? [];

  return (
    <div className={styles.payloadModelAdvanced}>
      <div className={styles.payloadAdvancedGrid}>
        <FieldShell label={text('from_protocol')}>
          <Select
            value={model.fromProtocol ?? ''}
            options={FROM_PROTOCOLS.map((value) => ({
              value,
              label: text(`provider_${value || 'default'}`),
            }))}
            disabled={disabled}
            ariaLabel={text('from_protocol')}
            onChange={(next) =>
              onChange({ fromProtocol: (next || undefined) as PayloadModelEntry['fromProtocol'] })
            }
          />
        </FieldShell>
      </div>

      <Block label={text('headers')}>
        {headers.map((header, index) => (
          <div key={header.id} className={styles.payloadHeaderRow}>
            {(['name', 'value'] as const).map((field) => (
              <ExpandableInput
                key={field}
                placeholder={text(`header_${field}`)}
                ariaLabel={text(`header_${field}`)}
                value={header[field]}
                onChange={(next) =>
                  onChange({ headers: patchAt(headers, index, { [field]: next }) })
                }
                disabled={disabled}
              />
            ))}
            <DeleteButton
              onClick={() => onChange({ headers: removeAt(headers, index) })}
              disabled={disabled}
            />
          </div>
        ))}
        <AddButton
          text={text('add_header')}
          onClick={() =>
            onChange({ headers: [...headers, { id: makeClientId(), name: '', value: '' }] })
          }
          disabled={disabled}
        />
      </Block>

      {(['match', 'notMatch'] as const).map((key) => {
        const conditions = model[key] ?? [];
        return (
          <Block key={key} label={text(key)}>
            {conditions.map((condition, index) => (
              <ParamRow
                key={condition.id}
                param={condition}
                pathLabel={text('condition_path')}
                valueLabel={text('condition_value')}
                disabled={disabled}
                onChange={(patch) => onChange({ [key]: patchAt(conditions, index, patch) })}
                onRemove={() => onChange({ [key]: removeAt(conditions, index) })}
              />
            ))}
            <AddButton
              text={text('add_condition')}
              onClick={() =>
                onChange({
                  [key]: [
                    ...conditions,
                    { id: makeClientId(), path: '', valueType: 'string', value: '' },
                  ],
                })
              }
              disabled={disabled}
            />
          </Block>
        );
      })}

      <div className={styles.payloadAdvancedGrid}>
        {(['exist', 'notExist'] as const).map((key) => (
          <Block key={key} label={text(key)}>
            <StringListEditor
              value={model[key] ?? []}
              disabled={disabled}
              placeholder={text('condition_path')}
              inputAriaLabel={text('condition_path')}
              onChange={(paths) => onChange({ [key]: paths })}
            />
          </Block>
        ))}
      </div>
    </div>
  );
}

function ModelGroup({
  onRemove,
  ...props
}: ModelProps & { protocolOptions: Option[]; protocolFirst?: boolean; onRemove: () => void }) {
  const { model, disabled, onChange, protocolFirst } = props;
  const text = usePayloadText();
  const [override, setOverride] = useState<boolean>();
  const expanded = override ?? hasAdvancedSettings(model);

  return (
    <div className={styles.payloadModelGroup}>
      <div
        className={[
          styles.payloadRuleModelRow,
          protocolFirst && styles.payloadRuleModelRowProtocolFirst,
        ]
          .filter(Boolean)
          .join(' ')}
      >
        <ModelFields {...props} />
        <Button
          variant="secondary"
          size="sm"
          className={styles.payloadRowActionButton}
          onClick={() => setOverride(!expanded)}
          disabled={disabled}
        >
          {text(expanded ? 'hide_advanced' : 'advanced')}
        </Button>
        <DeleteButton onClick={onRemove} disabled={disabled} />
      </div>
      {expanded ? <ModelAdvanced model={model} disabled={disabled} onChange={onChange} /> : null}
    </div>
  );
}

interface EditorProps<Rule> {
  value: Rule[];
  disabled?: boolean;
  onChange: (next: Rule[]) => void;
}

function RuleList<
  Param,
  Rule extends { id: string; models: PayloadModelEntry[]; params: Param[] },
>({
  value: rules,
  disabled,
  onChange,
  renderModel,
  paramsLabel,
  renderParams,
}: EditorProps<Rule> & {
  renderModel: (
    props: ModelProps & { protocolOptions: Option[]; onRemove: () => void }
  ) => ReactNode;
  paramsLabel: string;
  renderParams: (params: Param[], onChange: (params: Param[]) => void) => ReactNode;
}) {
  const { t } = useTranslation();
  const text = usePayloadText();
  const protocolOptions = useMemo(() => buildProtocolOptions(t, rules), [rules, t]);

  return (
    <div className={styles.blockStack}>
      {rules.map((rule, ruleIndex) => {
        const update = (patch: Partial<Pick<Rule, 'models' | 'params'>>) =>
          onChange(patchAt(rules, ruleIndex, patch as Partial<Rule>));
        return (
          <div key={rule.id} className={styles.ruleCard}>
            <div className={styles.ruleCardHeader}>
              <div className={styles.ruleCardTitle}>
                {text('rule')} {ruleIndex + 1}
              </div>
              <DeleteButton
                row={false}
                onClick={() => onChange(removeAt(rules, ruleIndex))}
                disabled={disabled}
              />
            </div>

            <Block label={text('models')}>
              {rule.models.map((model, index) =>
                renderModel({
                  model,
                  protocolOptions,
                  disabled,
                  onChange: (patch) => update({ models: patchAt(rule.models, index, patch) }),
                  onRemove: () => update({ models: removeAt(rule.models, index) }),
                })
              )}
              <AddButton
                text={text('add_model')}
                onClick={() =>
                  update({
                    models: [...rule.models, { id: makeClientId(), name: '', protocol: undefined }],
                  })
                }
                disabled={disabled}
              />
            </Block>

            <Block label={text(paramsLabel)}>
              {renderParams(rule.params, (params) => update({ params }))}
            </Block>
          </div>
        );
      })}

      {rules.length === 0 && <div className={styles.emptyState}>{text('no_rules')}</div>}

      <AddButton
        text={text('add_rule')}
        onClick={() =>
          onChange([...rules, { id: makeClientId(), models: [], params: [] } as never])
        }
        disabled={disabled}
      />
    </div>
  );
}

export const PayloadRulesEditor = memo(function PayloadRulesEditor({
  protocolFirst = false,
  rawJsonValues = false,
  ...props
}: EditorProps<PayloadRule> & { protocolFirst?: boolean; rawJsonValues?: boolean }) {
  const text = usePayloadText();
  const { disabled } = props;

  return (
    <RuleList
      {...props}
      renderModel={(modelProps) => (
        <ModelGroup key={modelProps.model.id} {...modelProps} protocolFirst={protocolFirst} />
      )}
      paramsLabel="params"
      renderParams={(params: PayloadParamEntry[], onChange) => (
        <>
          {params.map((param, index) => (
            <ParamRow
              key={param.id}
              param={param}
              rawJson={rawJsonValues}
              pathLabel={text('json_path')}
              valueLabel={text('param_value')}
              disabled={disabled}
              onChange={(patch) => onChange(patchAt(params, index, patch))}
              onRemove={() => onChange(removeAt(params, index))}
            />
          ))}
          <AddButton
            text={text('add_param')}
            onClick={() =>
              onChange([
                ...params,
                {
                  id: makeClientId(),
                  path: '',
                  valueType: rawJsonValues ? 'json' : 'string',
                  value: '',
                },
              ])
            }
            disabled={disabled}
          />
        </>
      )}
    />
  );
});

export const PayloadFilterRulesEditor = memo(function PayloadFilterRulesEditor(
  props: EditorProps<PayloadFilterRule>
) {
  const text = usePayloadText();
  const { disabled } = props;

  return (
    <RuleList
      {...props}
      renderModel={({ onRemove, ...modelProps }) => (
        <div key={modelProps.model.id} className={styles.payloadFilterModelRow}>
          <ModelFields {...modelProps} />
          <DeleteButton onClick={onRemove} disabled={disabled} />
        </div>
      )}
      paramsLabel="remove_params"
      renderParams={(params: string[], onChange) => (
        <StringListEditor
          value={params}
          disabled={disabled}
          placeholder={text('json_path_filter')}
          inputAriaLabel={text('json_path_filter')}
          onChange={onChange}
        />
      )}
    />
  );
});
