import { useMemo, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNow } from '@/hooks/useNow';
import type { ResetDisplay } from '@/utils/quota';
import type { QuotaProviderType } from '../providers/types';
import { collectQuotaRowInstants, pickUrgentRowId } from '../resetSchedule';
import type { QuotaClassMap } from '../types';
import { QuotaMeter } from './QuotaMeter';
import { QuotaResetLabel } from './QuotaResetLabel';

/** The clock a quota body renders against, and the row it should emphasize. */
export function useQuotaClock(provider: QuotaProviderType, quota: unknown) {
  const { t, i18n } = useTranslation();
  const now = useNow();
  const urgentRowId = useMemo(
    () => pickUrgentRowId(collectQuotaRowInstants(provider, quota), now),
    [provider, quota, now]
  );
  return { t, now, locale: i18n.resolvedLanguage, urgentRowId };
}

export const clampPercent = (value: number): number => Math.max(0, Math.min(100, value));

export const remainingPercent = (used: number | null): number | null =>
  used === null ? null : 100 - clampPercent(used);

interface QuotaRowProps {
  classes: QuotaClassMap;
  label: ReactNode;
  value: ReactNode;
  amount?: ReactNode;
  reset?: ResetDisplay | null;
  noReset?: ReactNode;
  soon?: boolean;
  percent: number | null;
  index: number;
  /** Announce the bar as a labelled meter instead of explaining the emphasis in a tooltip. */
  meterLabel?: string;
  showMeter?: boolean;
}

export function QuotaRow({
  classes,
  label,
  value,
  amount,
  reset,
  noReset,
  soon = false,
  percent,
  index,
  meterLabel,
  showMeter = true,
}: QuotaRowProps) {
  const { t } = useTranslation();
  const meter = <QuotaMeter percent={percent} classes={classes} index={index} />;
  return (
    <div
      className={classes.quotaRow}
      title={soon && meterLabel === undefined ? t('quota_management.soonest_row_hint') : undefined}
    >
      <div className={classes.quotaRowHeader}>
        <span className={classes.quotaModel}>{label}</span>
        <div className={classes.quotaMeta}>
          <span className={classes.quotaPercent}>{value}</span>
          {amount !== undefined && <span className={classes.quotaAmount}>{amount}</span>}
          {reset ? (
            <QuotaResetLabel display={reset} classes={classes} soon={soon} />
          ) : (
            noReset && <span className={classes.quotaReset}>{noReset}</span>
          )}
        </div>
      </div>
      {!showMeter ? null : meterLabel === undefined ? (
        meter
      ) : percent === null ? (
        <div>{meter}</div>
      ) : (
        <div
          role="meter"
          aria-label={meterLabel}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
        >
          {meter}
        </div>
      )}
    </div>
  );
}

/** One `label value` pair in the plan strip above the rows. */
export function QuotaFact({
  classes,
  label,
  value,
  valueClass = classes.codexPlanValue,
  children,
}: {
  classes: QuotaClassMap;
  label: ReactNode;
  value?: ReactNode;
  valueClass?: string;
  children?: ReactNode;
}) {
  return (
    <span className={classes.codexPlanItem}>
      <span className={classes.codexPlanLabel}>{label}</span>
      {value !== undefined && <span className={valueClass}>{value}</span>}
      {children}
    </span>
  );
}
