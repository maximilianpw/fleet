import type { KimiQuotaState } from '@/types';
import { buildResetDisplay, formatKimiResetHint } from '@/utils/quota';
import { clampPercent, QuotaRow, useQuotaClock } from '../../components/QuotaRow';
import type { QuotaBodyProps } from '../../types';

export function KimiQuotaBody({ quota, classes }: QuotaBodyProps<KimiQuotaState>) {
  const { t, now, locale, urgentRowId } = useQuotaClock('kimi', quota);
  const rows = quota.rows ?? [];

  if (rows.length === 0) {
    return <div className={classes.quotaMessage}>{t('kimi_quota.empty_data')}</div>;
  }
  return rows.map(({ limit, used, ...row }, index) => {
    const exhausted = used > 0 ? 0 : null;
    const remaining =
      limit > 0 ? clampPercent(Math.round(((limit - used) / limit) * 100)) : exhausted;
    return (
      <QuotaRow
        key={row.id}
        classes={classes}
        label={
          row.labelKey
            ? t(row.labelKey, (row.labelParams ?? {}) as Record<string, string | number>)
            : (row.label ?? '')
        }
        value={remaining === null ? '--' : `${remaining}%`}
        reset={buildResetDisplay(
          row.resetAtMs == null ? formatKimiResetHint(t, row.resetHint) : null,
          row.resetAtMs,
          now,
          locale
        )}
        soon={row.id === urgentRowId}
        percent={remaining}
        index={index}
      />
    );
  });
}
