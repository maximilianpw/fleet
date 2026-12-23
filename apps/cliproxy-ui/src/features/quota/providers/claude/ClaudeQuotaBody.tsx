import type { ClaudeQuotaState } from '@/types';
import { buildResetDisplay } from '@/utils/quota';
import { QuotaRow, remainingPercent, useQuotaClock } from '../../components/QuotaRow';
import type { QuotaBodyProps } from '../../types';

export function ClaudeQuotaBody({ quota, classes }: QuotaBodyProps<ClaudeQuotaState>) {
  const { t, now, locale, urgentRowId } = useQuotaClock('claude', quota);
  const { windows = [], extraUsage, planType } = quota;

  return (
    <>
      {planType && (
        <div className={classes.codexPlan}>
          <span className={classes.codexPlanLabel}>{t('claude_quota.plan_label')}</span>
          <span className={classes.codexPlanValue}>{t(`claude_quota.${planType}`)}</span>
        </div>
      )}
      {extraUsage?.is_enabled && (
        <div className={classes.codexPlan}>
          <span className={classes.codexPlanLabel}>{t('claude_quota.extra_usage_label')}</span>
          <span className={classes.codexPlanValue}>
            {`$${(extraUsage.used_credits / 100).toFixed(2)} / $${(extraUsage.monthly_limit / 100).toFixed(2)}`}
          </span>
        </div>
      )}
      {windows.length === 0 && (
        <div className={classes.quotaMessage}>{t('claude_quota.empty_windows')}</div>
      )}
      {windows.map((window, index) => {
        const remaining = remainingPercent(window.usedPercent);
        return (
          <QuotaRow
            key={window.id}
            classes={classes}
            label={window.labelKey ? t(window.labelKey) : window.label}
            value={remaining === null ? '--' : `${Math.round(remaining)}%`}
            reset={buildResetDisplay(window.resetLabel, window.resetAtMs, now, locale)}
            soon={window.id === urgentRowId}
            percent={remaining}
            index={index}
          />
        );
      })}
    </>
  );
}
