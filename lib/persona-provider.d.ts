import type { KernelManager } from "./manager.js";
declare const formats: readonly ["markdown", "text", "DSH-SELF-v1"];
interface Body {
    content: string | Record<string, unknown>;
    revision: string;
}
export interface PersonaEntry {
    id: string;
    name: string;
    format: typeof formats[number];
    writable: boolean;
    selfId?: string;
    docId: string;
    blockId?: string;
    body?: Body;
    error?: string;
}
interface Reader {
    (path: string, payload: Record<string, unknown>): Promise<unknown>;
}
export declare function readTaggedPersonas(call: Reader, kernelId: string, redact: (s: string) => string, only?: string): Promise<PersonaEntry[]>;
export declare function personaProvider(manager: Pick<KernelManager, "invoke" | "skillKernel" | "personaDocuments" | "watchKernels">): {
    id: string;
    formats: {
        read: readonly ["markdown", "text", "DSH-SELF-v1"];
        write: readonly ["markdown", "text", "DSH-SELF-v1"];
    };
    list(signal: AbortSignal): Promise<{
        id: string;
        name: string;
        format: "markdown" | "text" | "DSH-SELF-v1";
        selfId: string | undefined;
        writable: boolean;
    }[]>;
    read(id: string, signal: AbortSignal): Promise<Body>;
    write(id: string, input: Body & {
        format: (typeof formats)[number];
    }, signal: AbortSignal): Promise<Body>;
    subscribe(notify: () => void): () => Promise<void>;
};
export interface PersonaRegistry {
    registerPersonaProvider(provider: ReturnType<typeof personaProvider>): () => void;
}
export {};
