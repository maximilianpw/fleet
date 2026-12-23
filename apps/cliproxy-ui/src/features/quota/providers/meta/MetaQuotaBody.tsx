import type { MetaQuotaState } from '@/types';
import { buildResetDisplay } from '@/utils/quota';
import { QuotaFact, QuotaRow, useQuotaClock } from '../../components/QuotaRow';
import type { QuotaBodyProps } from '../../types';

export function MetaQuotaBody({ quota, classes }: QuotaBodyProps<MetaQuotaState>) {
  const { t, now, locale, urgentRowId } = useQuotaClock('meta', quota);
  const data = quota.data;
  if (!data) return <div className={classes.quotaMessage}>{t('meta_quota.empty_data')}</div>;

  return (
    <>
      {(data.planName || data.isSubscriptionActive !== undefined) && (
        <div className={classes.codexPlan}>
          {data.planName && (
            <QuotaFact classes={classes} label={t('meta_quota.plan')} value={data.planName} />
          )}
          {data.isSubscriptionActive !== undefined && (
            <span className={classes.codexPlanValue}>
              {t(data.isSubscriptionActive ? 'meta_quota.active' : 'meta_quota.inactive')}
            </span>
          )}
        </div>
      )}
      {data.windows.every((window) => window.usedPercent === null) && (
        <div className={classes.quotaMessage}>{t('meta_quota.empty_data')}</div>
      )}
      {data.windows.map(({ id, usedPercent, resetAt, durationMinutes }, index) => {
        const remaining = usedPercent === null ? null : 100 - usedPercent;
        const label =
          id === 'window' && durationMinutes
            ? t('meta_quota.window_duration', { minutes: durationMinutes })
            : t(`meta_quota.${id}`);
        return (
          <QuotaRow
            key={id}
            classes={classes}
            label={label}
            meterLabel={label}
            value={
              remaining === null
                ? t('meta_quota.unknown')
                : t('meta_quota.remaining', { percent: Number(remaining.toFixed(1)) })
            }
            reset={buildResetDisplay(
              null,
              resetAt === undefined ? null : resetAt * 1000,
              now,
              locale
            )}
            soon={id === urgentRowId}
            percent={remaining}
            index={index}
          />
        );
      })}
    </>
  );
}
