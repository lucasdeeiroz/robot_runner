import { useEffect } from "react";
import { Trash2, AlertTriangle, X } from "lucide-react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { useTranslation } from "react-i18next";
import { AnimatePresence, motion } from "framer-motion";
import { ExpressiveLoading } from "@/components/atoms/ExpressiveLoading";
import { Button } from "@/components/atoms/Button";

interface ConfirmationModalProps {
    isOpen: boolean;
    onClose: () => void;
    onConfirm: () => void;
    title: string;
    description: string;
    confirmText?: string;
    cancelText?: string;
    variant?: 'danger' | 'warning';
    isLoading?: boolean;
}

export function ConfirmationModal({
    isOpen,
    onClose,
    onConfirm,
    title,
    description,
    confirmText,
    cancelText,
    variant = 'danger',
    isLoading = false
}: ConfirmationModalProps) {
    const { t } = useTranslation();

    useEffect(() => {
        if (!isOpen) return;
        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape' && !isLoading) {
                onClose();
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [isOpen, isLoading, onClose]);

    return createPortal(
        <AnimatePresence>
            {isOpen && (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
                    <motion.div
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0 }}
                        onClick={onClose}
                        className="fixed inset-0 bg-black/50 backdrop-blur-sm"
                    />
                    <motion.div
                        role="dialog"
                        aria-modal="true"
                        aria-label={title}
                        initial={{ opacity: 0, scale: 0.95 }}
                        animate={{ opacity: 1, scale: 1 }}
                        exit={{ opacity: 0, scale: 0.95 }}
                        transition={{ type: "spring", stiffness: 350, damping: 25, mass: 1 }}
                        className="bg-surface border border-outline-variant/30 rounded-2xl shadow-xl w-full max-w-md p-6 relative z-10"
                    >
                        <Button
                            variant="ghost" 
                            size="icon"
                            onClick={onClose}
                            aria-label={t('common.close', 'Close')}
                            className="absolute top-4 right-4 w-8 h-8 text-on-surface/80 hover:text-on-surface-variant/80"
                            disabled={isLoading}
                        >
                            <X size={20} />
                        </Button>

                        <div className="flex flex-col items-center text-center">
                            <div className={clsx(
                                "w-12 h-12 rounded-2xl flex items-center justify-center mb-4",
                                variant === 'danger' ? "bg-error-container/50 text-on-surface/80" : "bg-warning-container/50 text-on-surface/80"
                            )}>
                                {variant === 'danger' ? <Trash2 size={24} /> : <AlertTriangle size={24} />}
                            </div>

                            <h3 className="text-lg font-semibold text-on-surface/80 mb-2">
                                {title}
                            </h3>

                            <p className="text-sm text-on-surface-variant/80 mb-6">
                                {description}
                            </p>

                            <div className="flex items-center gap-3 w-full">
                                <Button
                                    variant="ghost"
                                    onClick={onClose}
                                    disabled={isLoading}
                                    className="flex-1 rounded-2xl"
                                >
                                    {cancelText || t('common.cancel')}
                                </Button>
                                <Button
                                    onClick={onConfirm}
                                    disabled={isLoading}
                                    className={clsx(
                                        "flex-1 px-4 py-2 rounded-2xl transition-all font-medium text-sm disabled:opacity-50 flex items-center justify-center gap-2 hover:brightness-110",
                                        variant === 'danger'
                                            ? "bg-error text-on-error"
                                            : "bg-warning text-on-warning"
                                    )}
                                >
                                    {isLoading && <ExpressiveLoading size="xsm" variant="circular" className="text-current" />}
                                    {confirmText || t('common.confirm')}
                                </Button>
                            </div>
                        </div>
                    </motion.div>
                </div>
            )}
        </AnimatePresence>,
        document.body
    );
}
