import { X } from "lucide-react";
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import clsx from "clsx";
import { AnimatePresence, motion } from "framer-motion";
import { Button } from "@/components/atoms/Button";

interface ModalProps {
    isOpen: boolean;
    onClose: () => void;
    title: string;
    children: React.ReactNode;
    className?: string;
    zIndex?: number;
}

export function Modal({ isOpen, onClose, title, children, className, zIndex }: ModalProps) {
    const { t } = useTranslation();
    const overlayRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') onClose();
        };

        if (isOpen) {
            document.addEventListener('keydown', handleKeyDown);
            document.body.style.overflow = 'hidden';
        }

        return () => {
            document.removeEventListener('keydown', handleKeyDown);
            document.body.style.overflow = 'unset';
        };
    }, [isOpen, onClose]);

    return createPortal(
        <AnimatePresence>
            {isOpen && (
                <motion.div
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    style={{ zIndex: zIndex ?? 150000 }}
                    className="fixed inset-0 flex items-center justify-center p-2 sm:p-4"
                >
                    {/* Backdrop */}
                    <motion.div
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0 }}
                        onClick={onClose}
                        className="fixed inset-0 bg-black/50 backdrop-blur-sm"
                    />

                    <motion.div
                        ref={overlayRef}
                        role="dialog"
                        aria-modal="true"
                        aria-label={title}
                        initial={{ opacity: 0, scale: 0.95, y: 10 }}
                        animate={{ opacity: 1, scale: 1, y: 0 }}
                        exit={{ opacity: 0, scale: 0.95, y: 10 }}
                        transition={{ type: "spring", stiffness: 350, damping: 25, mass: 1 }}
                        className={clsx(
                            "relative bg-surface rounded-2xl shadow-2xl w-full max-w-2xl max-h-[92dvh] flex flex-col border border-outline-variant/30 overflow-hidden",
                            className
                        )}
                        onClick={(e) => e.stopPropagation()}
                    >
                        <div className="flex items-center justify-between gap-2 p-3.5 sm:p-4 border-b border-outline-variant/30 shrink-0">
                            <h2 className="text-base sm:text-lg font-semibold text-on-surface/80 truncate min-w-0">{title}</h2>
                            <Button
                                variant="ghost" size="icon"
                                onClick={onClose}
                                aria-label={t('common.close', 'Close')}
                                className="w-9 h-9 text-on-surface/80 hover:text-on-surface-variant/80 rounded-full shrink-0"
                            >
                                <X size={20} />
                            </Button>
                        </div>
                        <div className="flex-1 overflow-y-auto p-3.5 sm:p-4 pb-[max(1rem,env(safe-area-inset-bottom))] min-h-0 custom-scrollbar">
                            {children}
                        </div>
                    </motion.div>
                </motion.div>
            )}
        </AnimatePresence>,
        document.body
    );
}
