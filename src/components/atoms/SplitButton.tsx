import { useState, useRef, useEffect } from "react";
import { ChevronDown } from "lucide-react";
import clsx from "clsx";
import { Button, ButtonProps } from "@/components/atoms/Button";

export interface SplitButtonOption {
    label: string;
    description?: string;
    onClick: () => void;
    disabled?: boolean;
}

export interface SplitButtonProps extends Omit<ButtonProps, "children"> {
    label: string;
    options: SplitButtonOption[];
    dropdownDisabled?: boolean;
    dropdownTooltip?: string;
}

export function SplitButton({
    label,
    options,
    dropdownDisabled = false,
    dropdownTooltip,
    variant = "primary",
    size = "sm",
    disabled = false,
    className,
    ...buttonProps
}: SplitButtonProps) {
    const [isOpen, setIsOpen] = useState(false);
    const containerRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        const handleClickOutside = (event: MouseEvent) => {
            if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
                setIsOpen(false);
            }
        };
        document.addEventListener("mousedown", handleClickOutside);
        return () => document.removeEventListener("mousedown", handleClickOutside);
    }, []);

    return (
        <div ref={containerRef} className="relative inline-flex items-stretch">
            <Button
                variant={variant}
                size={size}
                disabled={disabled}
                className={clsx("rounded-r-none border-r border-black/15", className)}
                {...buttonProps}
            >
                {label}
            </Button>
            <Button
                type="button"
                variant={variant}
                size={size}
                disabled={disabled || dropdownDisabled}
                onClick={() => setIsOpen((prev) => !prev)}
                className="rounded-l-none px-2"
                aria-expanded={isOpen}
                aria-haspopup="menu"
                title={dropdownTooltip}
            >
                <ChevronDown size={14} className={clsx("transition-transform", isOpen && "rotate-180")} />
            </Button>

            {isOpen && (
                <div
                    role="menu"
                    className="absolute right-0 top-full mt-1.5 w-64 bg-surface/95 backdrop-blur-md border border-outline-variant/30 rounded-xl shadow-xl py-1.5 z-50"
                >
                    {options.map((opt, idx) => (
                        <button
                            key={idx}
                            type="button"
                            role="menuitem"
                            disabled={opt.disabled}
                            onClick={() => {
                                setIsOpen(false);
                                opt.onClick();
                            }}
                            className={clsx(
                                "w-full text-left px-3 py-2 transition-colors flex flex-col gap-0.5",
                                opt.disabled
                                    ? "opacity-40 cursor-not-allowed"
                                    : "hover:bg-primary/10 text-on-surface cursor-pointer"
                            )}
                        >
                            <span className="text-xs font-semibold">{opt.label}</span>
                            {opt.description && (
                                <span className="text-[10px] text-on-surface-variant/70">{opt.description}</span>
                            )}
                        </button>
                    ))}
                </div>
            )}
        </div>
    );
}
