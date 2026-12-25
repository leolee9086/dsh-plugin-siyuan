import type { KernelManager } from "./manager.js";
export declare function personaProvider(manager: Pick<KernelManager, "invoke">, config: unknown): {
    id: string;
    formats: {
        read: ("markdown" | "text" | "DSH-SELF-v1")[];
        write: ("markdown" | "text" | "DSH-SELF-v1")[];
    };
    list: () => {
        id: string;
        name: string;
        selfId: string | undefined;
        format: "markdown" | "text" | "DSH-SELF-v1";
        presets: string[];
        writable: boolean;
    }[];
    read: (id: string, signal?: AbortSignal) => Promise<{
        content: unknown;
        revision: string;
    }>;
    write(id: string, input: {
        content: unknown;
        revision: string;
        format: string;
    }, signal?: AbortSignal): Promise<{
        content: unknown;
        revision: string;
    }>;
    subscribe(notify: () => void): () => void;
};
export interface PersonaRegistry {
    registerPersonaProvider(provider: ReturnType<typeof personaProvider>): () => void;
}
