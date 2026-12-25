import { ReactNode } from 'react';
import { Sidebar, MobileTopBar, MobileBottomNav } from '../organisms/Sidebar';
import { PresentationPanel } from '../organisms/presentation/PresentationPanel';
import { AiAgentPanel } from '../organisms/AiAgentPanel';
import { useSettings } from "@/lib/settings";
import { useRemoteConfig } from '@/lib/RemoteConfigProvider';
import { AnimatePresence, motion } from 'framer-motion';
import { useCompanion } from '@/hooks/useCompanion';
import { IncomingSnippetModal } from '../molecules/IncomingSnippetModal';

interface LayoutProps {
    children: ReactNode;
    activePage: string;
    onNavigate: (page: string) => void;
}

export function Layout({ children, activePage, onNavigate }: LayoutProps) {
    const { settings } = useSettings();
    const { incomingSnippet, clearIncomingSnippet } = useCompanion(null);
    const remoteConfig = useRemoteConfig() as {
        isFeatureEnabled?: (feature: string) => boolean;
    };
    const isAskRaiEnabled = remoteConfig.isFeatureEnabled?.('is_ask_rai_enabled') ?? false;

    return (
        <div
            className="flex flex-col md:flex-row h-[100dvh] w-full overflow-hidden transition-colors duration-300 pb-0 md:pb-4 relative"
            style={{ backgroundColor: 'var(--bg-app-variant)', color: 'var(--text-app-variant)' }}
        >
            <AnimatePresence>
                {settings.presentationEnabled && (
                    <motion.div
                        initial={{ width: 0, opacity: 0 }}
                        animate={{ width: "auto", opacity: 1 }}
                        exit={{ width: 0, opacity: 0 }}
                        transition={{ duration: 0.35, ease: "easeInOut" }}
                        className="fixed inset-0 z-50 md:static md:inset-auto md:z-auto overflow-hidden h-full flex-shrink-0 w-full md:w-[19rem]"
                    >
                        <PresentationPanel />
                    </motion.div>
                )}
                {settings.aiChatEnabled && isAskRaiEnabled && (
                    <motion.div
                        initial={{ width: 0, opacity: 0 }}
                        animate={{ width: "auto", opacity: 1 }}
                        exit={{ width: 0, opacity: 0 }}
                        transition={{ duration: 0.35, ease: "easeInOut" }}
                        className="fixed inset-0 z-50 md:static md:inset-auto md:z-auto overflow-hidden h-full flex-shrink-0 w-full md:w-[24rem]"
                    >
                        <AiAgentPanel onNavigate={onNavigate} />
                    </motion.div>
                )}
            </AnimatePresence>
            <MobileTopBar onNavigate={onNavigate} />
            <Sidebar activePage={activePage} onNavigate={onNavigate} />
            <main
                className="flex-1 min-w-0 min-h-0 h-full overflow-y-auto overflow-x-hidden transition-colors duration-300 px-3 pt-3 pb-4 md:px-6 md:pt-6 md:pb-0 custom-scrollbar"
                style={{ backgroundColor: 'var(--bg-app)' }}
            >
                {children}
            </main>
            <MobileBottomNav activePage={activePage} onNavigate={onNavigate} />
            <IncomingSnippetModal
                snippetData={incomingSnippet}
                onClose={clearIncomingSnippet}
            />
        </div>
    );
}
