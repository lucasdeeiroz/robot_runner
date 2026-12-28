import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Cloud, CloudOff, RefreshCw } from 'lucide-react';
import clsx from 'clsx';
import { Button } from '@/components/atoms/Button';
import { Switch } from '@/components/atoms/Switch';
import { ConfirmationModal } from '@/components/organisms/ConfirmationModal';
import { useCloudSync, type CloudSyncStatus } from '@/lib/cloudSync/CloudSyncProvider';

const STATUS_FALLBACK: Record<CloudSyncStatus, string> = {
    signed_out: 'Sign in with Google to sync profiles and settings between Desktop and Web.',
    disabled: 'Sync is off on this device.',
    syncing: 'Syncing...',
    synced: 'Profiles and settings are up to date.',
    error: 'Could not sync. Your changes are saved on this device.',
    account_changed: 'This device has profiles from another account. Choose how to continue.',
};

export function CloudSyncPanel() {
    const { t, i18n } = useTranslation();
    const { status, enabled, lastSyncedAt, oversizedProfile, setEnabled, retry, resolveAccountChange } = useCloudSync();
    const [confirmReplace, setConfirmReplace] = useState(false);

    const needsAttention = status === 'error' || status === 'account_changed';
    const Icon = needsAttention ? AlertTriangle
        : status === 'syncing' ? RefreshCw
            : status === 'synced' ? Cloud
                : CloudOff;

    return (
        <div className="flex flex-wrap items-center gap-3 rounded-2xl border border-outline-variant/30 bg-surface-variant/10 p-3 sm:p-4">
            <Icon
                size={18}
                className={clsx(
                    'shrink-0',
                    needsAttention ? 'text-warning' : 'text-primary',
                    status === 'syncing' && 'animate-spin',
                )}
            />
            <div className="min-w-0 flex-1 basis-48">
                <p className="text-sm font-medium text-on-surface">{t('settings.cloud_sync.title', 'Account sync')}</p>
                <p className="text-xs text-on-surface-variant" role="status">
                    {status === 'error' && oversizedProfile
                        ? t('settings.cloud_sync.oversized', 'The profile "{{name}}" is too large to sync. Use smaller logos or shorter lists; the other profiles keep syncing.', { name: oversizedProfile })
                        : t(`settings.cloud_sync.status.${status}`, STATUS_FALLBACK[status])}
                    {status === 'synced' && lastSyncedAt && ` (${lastSyncedAt.toLocaleTimeString(i18n.language)})`}
                </p>
                <p className="mt-1 text-xs text-on-surface-variant/80">
                    {t('settings.cloud_sync.local_only', 'API keys, tokens and folder paths stay only on this device. Tool arguments and saved commands are synced: do not put passwords in them.')}
                </p>
            </div>

            {status === 'error' && (
                <Button variant="secondary" size="sm" onClick={retry}>
                    {t('settings.cloud_sync.retry', 'Try again')}
                </Button>
            )}
            {status === 'account_changed' && (
                <div className="flex flex-wrap gap-2">
                    <Button variant="secondary" size="sm" onClick={() => resolveAccountChange('merge')}>
                        {t('settings.cloud_sync.merge', 'Add them to this account')}
                    </Button>
                    <Button variant="primary" size="sm" onClick={() => setConfirmReplace(true)}>
                        {t('settings.cloud_sync.replace', "Use this account's data")}
                    </Button>
                </div>
            )}
            {status !== 'signed_out' && (
                <Switch
                    checked={enabled}
                    onCheckedChange={setEnabled}
                    aria-label={t('settings.cloud_sync.title', 'Account sync')}
                />
            )}

            <ConfirmationModal
                isOpen={confirmReplace}
                onClose={() => setConfirmReplace(false)}
                onConfirm={() => {
                    setConfirmReplace(false);
                    resolveAccountChange('replace');
                }}
                title={t('settings.cloud_sync.replace_title', 'Replace the data on this device?')}
                description={t('settings.cloud_sync.replace_description', 'Local profiles, including API keys and folder paths, will be removed from this device and replaced with the data of the signed-in account. This cannot be undone.')}
                variant="danger"
            />
        </div>
    );
}
