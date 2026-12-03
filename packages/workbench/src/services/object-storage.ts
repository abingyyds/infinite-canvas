import { network } from "@workbench/services/network/runtime";
import { isPublicMediaUrl, uploadPublicMedia } from "@infinite-canvas/model-runtime/object-storage";
import { useWorkspaceConfigStore, workspaceConfigWrites } from "@workbench/stores/use-workspace-config-store";

export { isPublicMediaUrl };
let hostedUpload: ((source: string | Blob, signal?: AbortSignal) => Promise<string> | undefined) | undefined;

export function setBrowserReferenceUpload(upload: NonNullable<typeof hostedUpload>) {
    hostedUpload = upload;
}

export async function toPublicMediaUrl(source: string | Blob, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (typeof source === "string" && isPublicMediaUrl(source)) return source;
    const hosted = hostedUpload?.(source, signal);
    if (hosted) return hosted;
    await workspaceConfigWrites.flush();
    return uploadPublicMedia(source, useWorkspaceConfigStore.getState().objectStorage, async (source) => {
        if (source instanceof Blob) return source;
        const response = await fetch(network.url(source), { signal });
        if (!response.ok) throw new Error("SCRIPT_REFERENCE_READ_FAILED");
        return response.blob();
    }, network.url, signal);
}
