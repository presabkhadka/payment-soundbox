export interface ServerSentEvent {
    id?: string;
    event: string;
    data: string;
}

/**
 * Incremental Server-Sent Events parser. Feed it text chunks as they arrive; it calls `onEvent` for each
 * complete event. Comments (`: ping`) and `retry:` lines are ignored.
 */
export function createSseParser(onEvent: (event: ServerSentEvent) => void) {
    let buffer = '';
    return (chunk: string) => {
        buffer += chunk.replace(/\r\n?/g, '\n');
        let boundary: number;
        while ((boundary = buffer.indexOf('\n\n')) >= 0) {
            const block = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            let id: string | undefined;
            let event = 'message';
            const data: string[] = [];
            for (const line of block.split('\n')) {
                if (!line || line.startsWith(':')) continue;
                const colon = line.indexOf(':');
                const field = colon === -1 ? line : line.slice(0, colon);
                const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
                if (field === 'id') id = value;
                else if (field === 'event') event = value;
                else if (field === 'data') data.push(value);
            }
            if (data.length) onEvent({ id, event, data: data.join('\n') });
        }
    };
}
