import React from 'react';
import { LucideIcon } from 'lucide-react';
import { twMerge } from 'tailwind-merge';
import { IconBox } from '@/components/atoms/IconBox';
import { Heading } from '@/components/atoms/Typography';

export interface SectionProps {
    title: string;
    description?: string;
    warning?: React.ReactNode;
    icon?: LucideIcon;
    status?: React.ReactNode;
    menus?: React.ReactNode;
    actions?: React.ReactNode;
    children?: React.ReactNode;
    variant?: 'card' | 'transparent';
    className?: string;
    contentClassName?: string;
}

export const Section = ({
    title,
    description,
    warning,
    icon,
    status,
    menus,
    actions,
    children,
    variant = 'card',
    className,
    contentClassName
}: SectionProps) => {

    const containerStyles = {
        card: 'bg-surface border border-outline-variant/30 rounded-2xl p-4 sm:p-6 shadow-sm',
        transparent: 'bg-transparent',
    };

    const hasHeaderRight = status || menus || actions;

    return (
        <section className={twMerge(containerStyles[variant], className)}>
            <div className={twMerge("flex flex-wrap items-center justify-between gap-3 sm:gap-4", children && "mb-4 sm:mb-6")}>
                {/* Header Left: Icon + Title + Description */}
                <div className="flex items-center gap-3 min-w-0">
                    {icon && <IconBox icon={icon} variant="primary" className="shrink-0" />}
                    <div className="min-w-0">
                        <Heading level={4} className={!icon ? "ml-1" : ""}>{title}</Heading>
                        {description && (
                            <p className="text-sm text-on-surface/80 font-normal mt-0.5">{description}</p>
                        )}
                        {warning && (
                            <p className="text-sm text-error/80 font-medium mt-1">{warning}</p>
                        )}
                    </div>
                </div>

                {/* Header Right: Status | Menus | Buttons */}
                {hasHeaderRight && (
                    <div className="flex flex-wrap items-center gap-2 sm:gap-3 max-w-full">
                        {status && (
                            <>
                                <div className="flex flex-wrap items-center gap-2">{status}</div>
                                {(menus || actions) && <div className="hidden sm:block h-4 w-px bg-outline-variant mx-1" />}
                            </>
                        )}

                        {menus && (
                            <>
                                <div className="flex flex-wrap items-center gap-2 max-w-full">{menus}</div>
                                {actions && <div className="hidden sm:block h-4 w-px bg-outline-variant mx-1" />}
                            </>
                        )}

                        {actions && (
                            <div className="flex flex-wrap items-center gap-2">{actions}</div>
                        )}
                    </div>
                )}
            </div>

            {/* Content */}
            {children && (
                <div className={contentClassName}>
                    {children}
                </div>
            )}
        </section>
    );
};
