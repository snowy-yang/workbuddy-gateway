export interface RuntimeInfo {
    version: string;
    productVersion: string;
    runtimeDir: string;
    exe: string;
    turingModule: string;
    zipUrl: string;
    setupAt: number;
}
export interface EndpointInfo {
    pid: number;
    port: number;
    token: string;
    endpoint: string;
    productVersion: string;
}
export declare const ROOT: string;
export declare const RUNTIME_ROOT: string;
export declare const DOWNLOAD_DIR: string;
export declare const STATE_DIR: string;
export declare const ENDPOINT_FILE: string;
export declare const CURRENT_FILE: string;
export declare const HOST_JS: string;
export declare function fetchLatestMeta(): Promise<{
    version: string;
    url: string;
}>;
export declare function extractZipWith7z(zipPath: string, destDir: string): Promise<string>;
export declare function setupRuntime(force?: boolean): Promise<RuntimeInfo>;
export declare function callService(info: EndpointInfo, method: string, apiPath: string, timeoutMs?: number): Promise<any>;
export declare function startService(forceNew?: boolean): Promise<EndpointInfo>;
export declare function stopService(): Promise<void>;
export declare function getToken(forceFresh?: boolean): Promise<{
    signature: string;
    meta: any;
}>;
export declare function status(): Promise<void>;
