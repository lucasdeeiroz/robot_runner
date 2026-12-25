import React from 'react';
import { Tabs, TabItem } from '../molecules/Tabs';
import { twMerge } from 'tailwind-merge';

interface TabBarProps {
    tabs: TabItem[];
    activeId: string;
    onChange: (id: string) => void;
    menus?: React.ReactNode;
    actions?: React.ReactNode;
    className?: string;
    orientation?: 'horizontal' | 'vertical';
    variant?: 'underline' | 'pills' | 'cards';
    layoutId?: string;
}

export const TabBar = ({ tabs, activeId, onChange, menus, actions, className, orientation = 'horizontal', variant = 'underline', layoutId }: TabBarProps) => {
    return (
        <div className={twMerge(
            'z-10 flex',
            // Default styling matches the "pills" container look
            'bg-surface-variant/30 border border-outline-variant/30 rounded-2xl p-1',
            orientation === 'horizontal'
                ? 'flex-col sm:flex-row sm:items-center justify-between gap-2 sm:pl-2'
                : 'flex-col h-full gap-4 justify-between pt-2',
            className
        )}>
            <Tabs
                tabs={tabs}
                activeId={activeId}
                orientation={orientation}
                onChange={onChange}
                variant={variant}
                transparent={true} // Tabs is transparent because TabBar handles the container
                className={twMerge(
                    variant === 'underline' && orientation === 'horizontal' ? "border-b-0" : "",
                    orientation === 'horizontal' ? "w-full sm:w-auto sm:flex-1 min-w-0 overflow-x-auto no-scrollbar" : ""
                )}
                layoutId={layoutId} // Pass implementation
            />

            {(menus || actions) && (
                <div className={twMerge(
                    "flex gap-2 sm:gap-3",
                    orientation === 'horizontal'
                        ? "flex-wrap items-center justify-between sm:justify-end px-1 sm:px-2 shrink-0 w-full sm:w-auto border-t sm:border-t-0 border-outline-variant/20 pt-1.5 sm:pt-0"
                        : "flex-col w-full"
                )}>
                    {menus && (
                        <div className={twMerge(
                            "flex flex-wrap",
                            orientation === 'horizontal' ? "items-center gap-1.5" : "flex-col w-full gap-2",
                        )}>
                            {menus}
                        </div>
                    )}
                    {actions && (
                        <div className={twMerge(
                            "flex flex-wrap",
                            orientation === 'horizontal' ? "items-center gap-2 sm:pr-2 ml-auto sm:ml-0" : "flex-col w-full gap-2 pb-1",
                        )}>
                            {actions}
                        </div>
                    )}
                </div>
            )}
        </div>
    );
};
