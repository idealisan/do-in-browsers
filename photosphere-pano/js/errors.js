/**
 * A readable message for anything thrown by WebKit. DOMException, rejected
 * promises with `null`, plain objects and constructor-only errors all arrive
 * here (`tx.onerror` hands back a null `tx.error`).
 */
export function errorMessage(error) {
    if (error instanceof Error)
        return error.message || error.name;
    if (error && typeof error === 'object') {
        const record = error;
        const name = record.name !== undefined ? String(record.name) : '';
        const message = record.message !== undefined ? String(record.message) : '';
        if (name || message)
            return name && message ? `${name}: ${message}` : (message || name);
        const code = record.code !== undefined ? String(record.code) : '';
        if (code)
            return `错误码 ${code}`;
        const type = error.constructor?.name;
        if (type && type !== 'Object')
            return type;
        try {
            const json = JSON.stringify(error);
            if (json && json !== '{}')
                return json.slice(0, 200);
        }
        catch {
            // fall through
        }
    }
    return String(error ?? '未知错误');
}
