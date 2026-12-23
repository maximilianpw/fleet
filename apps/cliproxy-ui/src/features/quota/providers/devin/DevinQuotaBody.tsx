import type { DevinQuotaState } from '@/types';
import { buildResetDisplay } from '@/utils/quota';
import { QuotaResetLabel } from '../../components/QuotaResetLabel';
import { QuotaFact, QuotaRow, useQuotaClock } from '../../components/QuotaRow';
import type { QuotaBodyProps } from '../../types';

export function DevinQuotaBody({ quota, classes }: QuotaBodyProps<DevinQuotaState>) {
  const { t, now, locale, urgentRowId } = useQuotaClock('devin', quota);
  const planEnd = buildResetDisplay(null, quota.planEndMs, now, locale);

  return (
    <>
      {(quota.plan || planEnd) && (
        <div className={classes.codexPlan}>
          {quota.plan && (
            <QuotaFact classes={classes} label={t('devin_quota.plan_label')} value={quota.plan} />
          )}
          {planEnd && (
            <QuotaFact classes={classes} label={t('devin_quota.plan_end')}>
              <QuotaResetLabel display={planEnd} classes={classes} />
            </QuotaFact>
          )}
        </div>
      )}
      {quota.windows.map(({ id, remainingPercent, resetAtMs }, index) => (
        <QuotaRow
          key={id}
          classes={classes}
          label={t(`devin_quota.${id}`)}
          meterLabel={t(`devin_quota.${id}`)}
          value={remainingPercent === null ? t('devin_quota.unavailable') : `${remainingPercent}%`}
          reset={buildResetDisplay(null, resetAtMs, now, locale)}
          noReset={t('devin_quota.reset_unknown')}
          soon={id === urgentRowId}
          percent={remainingPercent}
          index={index}
        />
      ))}
    </>
  );
}
