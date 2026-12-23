/**
 * xAI 额度渲染体：套餐 chip 行（SuperGrok Heavy / 付费档=金卡）、
 * 周/月账单水位条、按量付费余额。
 */

import type { XaiBillingSummary, XaiQuotaState } from '@/types';
import { buildResetDisplay, formatQuotaResetTime, parseIsoToMs } from '@/utils/quota';
import {
  clampPercent,
  QuotaFact,
  QuotaRow,
  remainingPercent,
  useQuotaClock,
} from '../../components/QuotaRow';
import { XAI_WEEKLY_ROW_ID } from '../../resetSchedule';
import type { QuotaBodyProps } from '../../types';

const formatUsdFromCents = (cents: number | null): string => {
  if (cents === null) return '--';
  return new Intl.NumberFormat(undefined, {
    style: 'currency',
    currency: 'USD',
  }).format(cents / 100);
};

const formatAmount = (limitCents: number | null, usedCents: number | null): string => {
  const remaining = formatUsdFromCents(
    limitCents !== null && usedCents !== null ? Math.max(0, limitCents - usedCents) : null
  );
  return limitCents === null ? remaining : `${remaining} / ${formatUsdFromCents(limitCents)}`;
};

const formatXaiPercent = (value: number | null): string => {
  if (value === null) return '--';
  return `${Math.round(value)}%`;
};

const XAI_SUPERGROK_LIMIT_CENTS = 15_000;
const XAI_SUPERGROK_HEAVY_LIMIT_CENTS = 150_000;

const planValueClass = (
  tier: XaiBillingSummary['planTier'],
  classes: QuotaBodyProps<XaiQuotaState>['classes']
) => {
  if (tier === 'elite') return classes.elitePlanValue;
  if (tier === 'premium') return classes.premiumPlanValue;
  return classes.codexPlanValue;
};

const resolveXaiPlan = (
  monthlyLimitCents: number | null
): { labelKey: string; premium: boolean } | null => {
  if (monthlyLimitCents === XAI_SUPERGROK_LIMIT_CENTS) {
    return { labelKey: 'plan_supergrok', premium: false };
  }
  if (monthlyLimitCents === XAI_SUPERGROK_HEAVY_LIMIT_CENTS) {
    return { labelKey: 'plan_supergrok_heavy', premium: true };
  }
  return null;
};

export function XaiQuotaBody({ quota, classes }: QuotaBodyProps<XaiQuotaState>) {
  // Only the weekly limit is a quota window; the monthly figure is a billing
  // cycle, so it is never the row that "recovers first".
  const { t, now, locale, urgentRowId } = useQuotaClock('xai', quota);
  const billing = quota.billing;

  if (!billing) {
    return <div className={classes.quotaMessage}>{t('xai_quota.empty_data')}</div>;
  }

  if (billing.mode === 'paid-health') {
    return (
      <>
        <div className={classes.codexPlan}>
          <span className={classes.codexPlanLabel}>{t('xai_quota.plan_label')}</span>
          <span
            className={
              billing.planLabel
                ? planValueClass(billing.planTier, classes)
                : classes.premiumPlanValue
            }
          >
            {billing.planLabel ?? t('xai_quota.plan_paid')}
          </span>
        </div>
        <div className={classes.quotaMessage}>{t('xai_quota.paid_health')}</div>
      </>
    );
  }

  const remaining = remainingPercent(billing.usedPercent);
  // The monthly row is a billing cycle, so it carries no resetAtMs (that field
  // is derived from periodEnd, the weekly quota window). Parse for the
  // countdown; the summary keeps the two periods deliberately distinct.
  const monthlyResetDisplay = buildResetDisplay(
    formatQuotaResetTime(billing.billingPeriodEnd),
    parseIsoToMs(billing.billingPeriodEnd),
    now,
    locale
  );
  const onDemandRemaining = remainingPercent(billing.onDemandUsedPercent);
  const plan = resolveXaiPlan(billing.monthlyLimitCents);
  const weeklyUsed =
    billing.periodType === 'weekly' && billing.usagePercent !== null
      ? clampPercent(billing.usagePercent)
      : null;
  const weeklyResetLabel = formatQuotaResetTime(billing.periodEnd);
  const weeklyResetDisplay = buildResetDisplay(
    weeklyResetLabel === '-' ? null : t('xai_quota.reset_at', { time: weeklyResetLabel }),
    billing.resetAtMs,
    now,
    locale
  );
  const hasWeeklyData =
    billing.periodType === 'weekly' &&
    (weeklyUsed !== null || Boolean(billing.periodEnd) || billing.productUsage.length > 0);
  const hasMonthlyData =
    (billing.monthlyLimitCents !== null ||
      billing.usedCents !== null ||
      Boolean(billing.billingPeriodEnd)) &&
    !(hasWeeklyData && billing.monthlyLimitCents === 0 && billing.usedCents === 0);

  const subscriptionLabel = billing.planLabel ?? (plan ? t(`xai_quota.${plan.labelKey}`) : null);
  const subscriptionClass = billing.planLabel
    ? planValueClass(billing.planTier, classes)
    : plan?.premium
      ? classes.premiumPlanValue
      : classes.codexPlanValue;
  const headerReset = buildResetDisplay(
    null,
    hasWeeklyData ? billing.resetAtMs : parseIsoToMs(billing.billingPeriodEnd),
    now,
    locale
  );

  return (
    <>
      {(subscriptionLabel || headerReset) && (
        <div className={classes.codexPlan}>
          {subscriptionLabel && (
            <QuotaFact
              classes={classes}
              label={t('xai_quota.plan_label')}
              value={subscriptionLabel}
              valueClass={subscriptionClass}
            />
          )}
          {headerReset && (
            <QuotaFact
              classes={classes}
              label={t('xai_quota.resets_label')}
              value={headerReset.absolute}
            >
              {headerReset.relative && (
                <span className={classes.quotaResetRelative}>{headerReset.relative}</span>
              )}
            </QuotaFact>
          )}
        </div>
      )}
      {typeof billing.prepaidBalanceCents === 'number' && billing.prepaidBalanceCents > 0 && (
        <div className={classes.codexPlan}>
          <span className={classes.codexPlanLabel}>{t('xai_quota.prepaid')}</span>
          <span className={classes.quotaAmount}>
            {formatUsdFromCents(billing.prepaidBalanceCents)}
          </span>
        </div>
      )}
      {hasWeeklyData && (
        <QuotaRow
          classes={classes}
          label={t('xai_quota.weekly_limit')}
          value={
            weeklyUsed === null
              ? t('xai_quota.usage_unavailable')
              : t('xai_quota.used_percent', { percent: formatXaiPercent(weeklyUsed) })
          }
          reset={weeklyResetDisplay}
          soon={urgentRowId === XAI_WEEKLY_ROW_ID}
          percent={remainingPercent(weeklyUsed)}
          showMeter={weeklyUsed !== null}
          index={0}
        />
      )}
      {billing.productUsage.map(({ product, usagePercent }, index) => (
        <QuotaRow
          key={`product-${product}`}
          classes={classes}
          label={t('xai_quota.product_usage', { product })}
          value={t('xai_quota.used_percent', {
            percent: formatXaiPercent(usagePercent === null ? null : clampPercent(usagePercent)),
          })}
          percent={remainingPercent(usagePercent)}
          index={index + 1}
        />
      ))}
      {(billing.onDemandCapCents ?? 0) > 0 ? (
        <QuotaRow
          classes={classes}
          label={t('xai_quota.pay_as_you_go_label')}
          value={formatXaiPercent(onDemandRemaining)}
          amount={formatAmount(billing.onDemandCapCents, billing.onDemandUsedCents)}
          percent={onDemandRemaining}
          index={billing.productUsage.length + 1}
        />
      ) : (
        <div className={classes.codexPlan}>
          <span className={classes.codexPlanLabel}>{t('xai_quota.pay_as_you_go_label')}</span>
          <span className={classes.codexPlanValue}>{t('xai_quota.pay_as_you_go_disabled')}</span>
        </div>
      )}
      {hasMonthlyData && (
        <QuotaRow
          classes={classes}
          label={t('xai_quota.monthly_credits')}
          value={formatXaiPercent(remaining)}
          amount={formatAmount(billing.monthlyLimitCents, billing.includedUsedCents)}
          reset={monthlyResetDisplay}
          percent={remaining}
          index={billing.productUsage.length + 2}
        />
      )}
    </>
  );
}
