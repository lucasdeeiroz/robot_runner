import React from 'react';
import { LucideIcon } from 'lucide-react';
import { IconBox } from '../atoms/IconBox';
import { Heading, Text } from '../atoms/Typography';

interface PageHeaderProps {
    title: string;
    description?: string;
    icon?: LucideIcon;
    iconSize?: 'md' | 'lg' | 'xl';
    rightElement?: React.ReactNode;
}

export const PageHeader = ({ title, description, icon, iconSize = 'lg', rightElement }: PageHeaderProps) => {
    return (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1 sm:pt-2">
            <div className="flex items-center gap-3 sm:gap-4 min-w-0">
                {icon && (
                    <IconBox icon={icon} size={iconSize} variant="primary" className="shrink-0" />
                )}
                <div className="min-w-0">
                    <Heading level={2} className="text-on-surface/80 truncate">{title}</Heading>
                    {description && (
                        <Text variant="muted" size="sm" className="line-clamp-2 sm:line-clamp-none">
                            {description}
                        </Text>
                    )}
                </div>
            </div>
            {rightElement && (
                <div className="flex items-center gap-3 w-full sm:w-auto shrink-0">
                    {rightElement}
                </div>
            )}
        </div>
    );
};
