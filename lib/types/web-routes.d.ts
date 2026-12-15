import type { IncomingMessage, ServerResponse } from 'node:http';
/** Public WebServer route surface used by the plugin. */
export interface WebRouteHost {
    register(route: {
        kind: 'exact' | 'prefix';
        path: string;
        handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
    }): () => void;
}
/**
 * Raw-route admission boundary.
 *
 * 0.2 exposes `requestRejection(req)`. 0.3 replaces it with
 * `admit(request)`, which applies the same source policy and credential
 * verification and returns a Peer or a rejection status. Keep both shapes
 * structural so the route module compiles against either host generation.
 */
export type BrowserRequestGate = {
    requestRejection?: (req: IncomingMessage) => 401 | 403 | 503 | undefined;
    admit?: (request: {
        readonly headers: IncomingMessage['headers'];
        readonly socket?: {
            readonly destroyed: boolean;
        };
        readonly method?: string;
        readonly url?: string;
    }) => {
        readonly rejection?: 401 | 403 | 503;
    };
};
export declare class RequestBodyError extends Error {
    readonly status: 400 | 413;
    constructor(message: string, status: 400 | 413);
}
/** Bound memory while draining oversized requests so the route can return 413. */
export declare function readJsonRequest(req: IncomingMessage, maxBytes?: number): Promise<Record<string, unknown>>;
/** Raw WebServer routes do not inherit Connection's authentication fence. */
export declare function authenticatedWebRoutes(server: WebRouteHost, connection: () => BrowserRequestGate | undefined): WebRouteHost;
