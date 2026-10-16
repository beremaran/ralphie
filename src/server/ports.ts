/** Static browser assets, isolated from routing and authentication. */
export type BrowserAssets = {
    readonly read: (path: string) => Promise<Response | undefined>;
};

export type ServerOptions = {
    readonly host: string;
    readonly port: number;
    readonly token: string;
    readonly api?: (request: Request) => Promise<Response | undefined>;
};

/** A bound local server. Its public URL never contains the launch token. */
export type RunningServer = {
    readonly url: string;
    readonly port: number;
    readonly stop: () => Promise<void>;
};