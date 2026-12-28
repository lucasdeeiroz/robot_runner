/** Quotes a value for the device shell. */
export function shellEscape(arg: string): string {
    if (/^[a-zA-Z0-9._/:=@+-]+$/.test(arg)) return arg;
    return `'${arg.replace(/'/g, "'\\''")}'`;
}
