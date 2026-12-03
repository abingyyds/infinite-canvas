import { assetLibraryKey, assetLibrarySchema, assetSchema } from "@infinite-canvas/shared/sync-records";
import { canvasDocumentSchema, type CanvasDocument } from "@infinite-canvas/shared/canvas/schema/canvas";
import { serializeCanvasDocument, serializeStorageData } from "@infinite-canvas/shared/storage-data";
import { modelConnectionFingerprint, type ModelChannel } from "@infinite-canvas/shared/channels";
import { defaultCallScriptId, guessCapability } from "@infinite-canvas/workbench/lib/model-utils";
import { storage } from "@infinite-canvas/workbench/services/storage/runtime";
import { decodeGroupModel, encodeGroupModel, findModelGroup, updateChannels, useConfigStore } from "@infinite-canvas/workbench/stores/use-config-store";
import { openDatabase, readIDBRequest } from "@infinite-canvas/workbench/utils/indexed-db";
import { getHostedAccount, goData, hostedGroupId } from "./api";

export const legacyTaskPrefix = "hosted:legacy-task:";
const migrationKey = "hosted:legacy-imported";
const imageRepairKey = "hosted:legacy-image-repair";
const ownerKey = "infinite-canvas:last-synced-user";
const legacyTaskNotice = "这次生成已提交。请在旧版任务中查询结果。";
const databaseName = "infinite-canvas";
type OldValue = Record<string, unknown>;
type LegacyTaskProvider = "openai" | "gemini" | "seedance" | "plugin";

export type LegacyTask = {
    key: string;
    id: string;
    kind: "image" | "video";
    provider: LegacyTaskProvider;
    path?: string;
    model: string;
    requestModel: string;
    fingerprint?: string;
    projectId?: string;
    nodeId?: string;
    slotId?: string;
    title: string;
    status: "pending" | "completed" | "failed";
    resultUrl?: string;
    resultKey?: string;
    resultMime?: string;
    message?: string;
};

const object = (value: unknown): OldValue => value && typeof value === "object" && !Array.isArray(value) ? value as OldValue : {};
const array = (value: unknown): OldValue[] => Array.isArray(value) ? value.map(object) : [];
const str = (value: unknown) => typeof value === "string" ? value : "";

function parse(value: unknown): OldValue {
    if (typeof value !== "string") return object(value);
    try { return object(JSON.parse(value)); } catch { return {}; }
}

function legacyGroup(id: string) {
    return id === "gateway" ? hostedGroupId : `legacy-channel-${encodeURIComponent(id)}`;
}

function legacyModel(value: unknown) {
    const name = str(value);
    const decoded = decodeGroupModel(name);
    return decoded ? encodeGroupModel(legacyGroup(decoded.groupId), decoded.model) : name;
}

async function importChannels() {
    const config = object(parse(localStorage.getItem("infinite-canvas:ai_config_store")).state).config;
    const existing = useConfigStore.getState().config.channels;
    const known = new Set(existing.map((channel) => channel.id));
    const imported: ModelChannel[] = [];
    for (const channel of array(object(config).channels)) {
        const oldId = str(channel.id);
        const id = legacyGroup(oldId);
        const baseUrl = str(channel.baseUrl);
        if (!oldId || id === hostedGroupId || known.has(id) || !/^https?:\/\//i.test(baseUrl)) continue;
        const models = array(channel.models).filter((model) => str(model.name)).map((model) => {
            const name = str(model.name);
            const capability = ["image", "video", "text", "audio"].includes(str(model.capability)) ? model.capability as "image" | "video" | "text" | "audio" : guessCapability(name);
            const scriptId = channel.apiFormat === "gemini" && (capability === "image" || capability === "video") ? `gemini-${capability}`
                : channel.apiFormat === "ark" && capability === "video" ? "seedance-video"
                : capability === "video" && !/grok/i.test(name) ? "openai-multimodal-video" : defaultCallScriptId(name, capability);
            return { name, capability, scriptId };
        });
        imported.push({ id, baseUrl, name: str(channel.name) || "旧版渠道", groups: [{ id, name: "旧版分组", apiKey: str(channel.apiKey), models }] });
        known.add(id);
    }
    if (imported.length) await updateChannels([...existing, ...imported]);
}

function readStore(db: IDBDatabase | null, name: string, key?: string) {
    if (!db?.objectStoreNames.contains(name)) return Promise.resolve(undefined);
    const store = db.transaction(name, "readonly").objectStore(name);
    return readIDBRequest(key === undefined ? store.getAll() : store.get(key));
}

async function readLegacyState(db: IDBDatabase | null, key: string) {
    return (await readStore(db, "app_state", key)) ?? localStorage.getItem(key);
}

function latestRows(remote: OldValue[], local: OldValue[], field: string) {
    const rows = new Map<string, OldValue>();
    for (const row of [...remote, ...local]) {
        const id = str(row.id);
        if (!id) continue;
        const time = Date.parse(str(row[field])) || Number(row[field]) || 0;
        const previous = rows.get(id);
        const previousTime = Date.parse(str(previous?.[field])) || Number(previous?.[field]) || 0;
        if (!previous || time >= previousTime) rows.set(id, row);
    }
    return [...rows.values()];
}

function cleanUrl(value: unknown) {
    const source = str(value);
    return /^(https?:\/\/|data:(?:image|video|audio)\/|\/api\/media\/references\/)/i.test(source) ? source : "";
}

async function copyMedia(db: IDBDatabase | null, kind: "image" | "media", key: string, url: string) {
    const target = kind === "image" ? storage.images : storage.media;
    const storeName = kind === "image" ? "image_files" : "media_files";
    if (key && await target.getItem(key)) return { key, url };
    const original = key ? await readStore(db, storeName, key) : undefined;
    if (original instanceof Blob && original.size) {
        await target.setItem(key, original);
        return { key, url };
    }
    if (url.startsWith("data:")) {
        const blob = await (await fetch(url)).blob();
        const nextKey = key || `legacy-${kind}:${crypto.randomUUID()}`;
        await target.setItem(nextKey, blob);
        return { key: nextKey, url: "" };
    }
    return { key: url ? "" : key, url };
}

function legacyTaskKey({ projectId, nodeId, slotId, kind, id }: Pick<LegacyTask, "projectId" | "nodeId" | "slotId" | "kind" | "id">) {
    return legacyTaskPrefix + [projectId || "workbench", nodeId || "", slotId || "", kind, id].map(encodeURIComponent).join(":");
}

async function saveTask(input: Omit<LegacyTask, "key" | "status" | "fingerprint">) {
    const key = legacyTaskKey(input);
    if (!await storage.state.getItem(key)) {
        const selection = decodeGroupModel(input.model);
        const connection = selection && findModelGroup(useConfigStore.getState().config.channels, selection.groupId);
        const fingerprint = connection?.group.apiKey && selection?.groupId !== hostedGroupId
            ? await modelConnectionFingerprint(key, connection.channel, connection.group) : undefined;
        await storage.state.setItem(key, { ...input, key, status: "pending", fingerprint } satisfies LegacyTask);
    }
    return key;
}

function oldTaskProvider(value: unknown): LegacyTaskProvider {
    return value === "gemini" || value === "seedance" || value === "plugin" ? value : "openai";
}

function hasImageTask(image: OldValue, id: string) {
    return Boolean(id || cleanUrl(object(image.pendingImageDownload).url));
}

async function hasSavedImage(status: unknown, url: string, key: string) {
    return status === "success" && Boolean(url || key && await storage.images.getItem<Blob>(key));
}

async function repairImportedImages(project: CanvasDocument, row: OldValue) {
    const repaired = new Set<string>();
    const previous = new Map(array(row.nodes).map((node) => [str(node.id), object(node.metadata)]));
    const nodes = await Promise.all(project.nodes.map(async (node) => {
        const old = previous.get(node.id);
        const meta = node.metadata;
        if (!old || !meta) return node;
        const keys = new Set<string>();
        const check = async (original: OldValue, content: string, storageKey: string, slotId?: string) => {
            const id = str(slotId ? original.taskId : original.imageTaskId);
            if (!hasImageTask(original, id) || !await hasSavedImage(original.status, cleanUrl(content), storageKey)) return;
            keys.add(legacyTaskKey({ id: id || `download-${slotId || node.id}`, kind: "image", projectId: project.id, nodeId: node.id, slotId }));
        };
        await check(old, str(meta.content), str(meta.storageKey));
        for (const before of array(old.images)) {
            const slot = meta.images?.find((item) => item.id === before.id);
            if (slot) await check(before, slot.content, str(slot.storageKey), slot.id);
        }
        for (const key of keys) repaired.add(key);
        const remaining = meta.legacyTaskKeys?.filter((key) => !keys.has(key));
        if (remaining?.length === meta.legacyTaskKeys?.length) return node;
        return { ...node, metadata: { ...meta, legacyTaskKeys: remaining?.length ? remaining : undefined,
            errorDetails: !remaining?.length && meta.errorDetails === legacyTaskNotice ? undefined : meta.errorDetails } };
    }));
    if (nodes.some((node, index) => node !== project.nodes[index])) {
        await storage.projects.setItem(project.id, serializeCanvasDocument({ ...project, nodes }));
    }
    for (const key of repaired) {
        const task = await storage.state.getItem<LegacyTask>(key);
        if (task?.status === "pending") await storage.state.setItem(key, { ...task, status: "completed", message: "原图片已保存在画布" });
    }
}

async function restoreCanvasRows(rows: OldValue[], db: IDBDatabase | null, repairOnly = false) {
    for (const row of rows) {
        const id = str(row.id);
        if (!id) continue;
        const existing = await storage.projects.getItem<CanvasDocument>(id);
        if (existing) {
            await repairImportedImages(existing, row);
            continue;
        }
        if (repairOnly) continue;
        const title = str(row.title) || "旧版画布";
        const source = { ...row, id, title, schemaVersion: 1 as const };
        const normalizedNodes = await Promise.all(array(row.nodes).map(async (node) => {
            const old = object(node.metadata);
            const nodeId = str(node.id);
            const model = legacyModel(old.model);
            const requestModel = str(old.videoTaskModel) || decodeGroupModel(model)?.model || model;
            const keys: string[] = [];
            const taskBase = { projectId: id, nodeId, title: `${title} · ${str(node.title) || nodeId}`, model, requestModel };
            const pendingImage = (value: unknown) => cleanUrl(object(value).url);
            const mediaKind = node.type === "audio" || node.type === "video" ? "media" : "image";
            const hasMedia = node.type === "image" || node.type === "video" || node.type === "audio" || Boolean(old.storageKey);
            const media = hasMedia ? await copyMedia(db, mediaKind, str(old.storageKey), cleanUrl(old.content)) : null;
            const currentImageUrl = pendingImage(old.pendingImageDownload);
            if (hasImageTask(old, str(old.imageTaskId)) && !await hasSavedImage(old.status, media?.url || cleanUrl(old.content), media?.key || "")) {
                const taskId = str(old.imageTaskId) || `download-${nodeId}`;
                keys.push(await saveTask({ ...taskBase, kind: "image", id: taskId, provider: "openai", resultUrl: currentImageUrl || undefined }));
            }
            if (node.type === "video" && str(old.videoTaskId) && (!str(old.content) && !str(old.storageKey) || old.videoTaskReplacing === true)) {
                keys.push(await saveTask({ ...taskBase, kind: "video", id: str(old.videoTaskId), provider: oldTaskProvider(old.videoTaskProvider), path: str(old.videoTaskPath) || undefined }));
            }
            const images = Array.isArray(old.images) ? await Promise.all(array(old.images).map(async (image) => {
                const url = pendingImage(image.pendingImageDownload);
                const media = await copyMedia(db, "image", str(image.storageKey), cleanUrl(image.content));
                if (hasImageTask(image, str(image.taskId)) && !await hasSavedImage(image.status, media.url, media.key)) {
                    keys.push(await saveTask({ ...taskBase, kind: "image", id: str(image.taskId) || `download-${str(image.id)}`, provider: "openai", slotId: str(image.id), resultUrl: url || undefined }));
                }
                return { ...image, content: media.url, storageKey: media.key || undefined,
                    status: image.status === "loading" ? "error" : image.status };
            })) : undefined;
            const references = Array.isArray(old.references) ? (await Promise.all(old.references.map(async (ref) => {
                const value = str(ref);
                if (!value || value.startsWith("blob:")) return undefined;
                const kind = /^(audio:|data:audio\/)/.test(value) ? "audio" : /^(video:|data:video\/)/.test(value) ? "video" : "image";
                const url = cleanUrl(value);
                const media = await copyMedia(db, kind === "image" ? "image" : "media", url ? "" : value, url);
                return media.key ? { kind, storageKey: media.key } : media.url ? { kind, url: media.url } : undefined;
            }))).filter((reference) => reference !== undefined) : undefined;
            const metadata = { ...old, ...(model && { model }), ...(images && { images }), references,
                ...(media && { content: media.url, storageKey: media.key || undefined }),
                ...(keys.length ? { legacyTaskKeys: keys, status: media?.url || media?.key ? "success" : "error", errorDetails: legacyTaskNotice } :
                    old.status === "loading" ? { status: "error", errorDetails: "旧版生成未取得任务号" } : {}),
            };
            for (const key of ["imageTaskId", "pendingImageDownload", "videoTaskId", "videoTaskProvider", "videoTaskModel", "videoTaskPath", "videoTaskReplacing"]) {
                delete (metadata as OldValue)[key];
            }
            return { ...node, metadata };
        }));
        const parsed = canvasDocumentSchema.safeParse({ ...source, nodes: normalizedNodes });
        if (!parsed.success) throw new Error(`旧画布「${title}」的数据格式需要确认`);
        const viewport = object(row.viewport);
        if ([viewport.x, viewport.y, viewport.k].every((part) => typeof part === "number" && Number.isFinite(part)) && Number(viewport.k) > 0) {
            await storage.preferences.setItem(id, { viewport, backgroundMode: row.backgroundMode || "lines", showImageInfo: row.showImageInfo === true });
        }
        await storage.projects.setItem(id, serializeCanvasDocument(parsed.data));
    }
}

async function restoreAssetRows(rows: OldValue[], db: IDBDatabase | null) {
    const current = await storage.state.getItem(assetLibraryKey);
    const previous = assetLibrarySchema.safeParse(parse(current));
    if (!previous.success && current !== null) throw new Error("无法读取 1.0 素材清单");
    const existing = new Set(previous.success ? previous.data.state.assets.map((value) => value.id) : []);
    const put = [];
    for (const asset of rows) {
        if (existing.has(str(asset.id))) continue;
        const data = object(asset.data);
        const urlKey = asset.kind === "image" ? "dataUrl" : "url";
        const media = asset.kind !== "text" ? await copyMedia(db, asset.kind === "image" ? "image" : "media", str(data.storageKey), cleanUrl(data[urlKey])) : null;
        const tags = Array.isArray(asset.tags) ? asset.tags.filter((tag) => typeof tag === "string") : [];
        const parsed = assetSchema.safeParse(serializeStorageData({
            ...asset, coverUrl: cleanUrl(asset.coverUrl),
            ...(tags.length && { metadata: { ...object(asset.metadata), legacyTags: tags } }),
            data: media ? { ...data, [urlKey]: media.url || undefined, storageKey: media.key || undefined } : data,
        }));
        if (parsed.success) put.push(parsed.data);
    }
    if (put.length) await storage.editAssetLibrary?.({ put, remove: [] });
}

async function restoreGenerationTasks(rows: OldValue[]) {
    for (const row of rows) {
        const task = object(row.task);
        const id = str(task.id);
        if (row.status !== "pending" || !id) continue;
        const model = legacyModel(task.model || row.model);
        await saveTask({
            id, kind: "video", provider: oldTaskProvider(task.provider), path: str(task.path) || undefined,
            model, requestModel: str(task.requestModel) || decodeGroupModel(model)?.model || model,
            slotId: str(row.id), title: str(row.title) || "旧版视频工作台",
        });
    }
}

export async function restoreHostedLegacyData() {
    const { user } = getHostedAccount();
    const legacyOwner = localStorage.getItem(ownerKey);
    const canReadLocal = !legacyOwner || legacyOwner === user?.id;
    const restore = async () => {
        const imported = await storage.state.getItem(migrationKey);
        const repaired = await storage.state.getItem(imageRepairKey);
        if (imported && repaired) return;
        if (!imported && canReadLocal) await importChannels();
        const old = canReadLocal ? await openDatabase(databaseName) : null;
        try {
            const snapshot = async (domain: string) => user ? (await goData<{ data?: OldValue }>(`/api/user-data/${domain}`)).data : undefined;
            const restoreCanvas = async () => {
                const [remote, local] = await Promise.all([
                    snapshot("canvas"),
                    canReadLocal ? readLegacyState(old, "infinite-canvas:canvas_store") : null,
                ]);
                const state = object(parse(local).state);
                const deleted = new Set(array(state.deletedProjects).map((row) => row.id));
                await restoreCanvasRows(latestRows(array(remote?.projects), array(state.projects), "updatedAt").filter((row) => !deleted.has(row.id)), old, Boolean(imported));
            };
            const restoreAssets = async () => {
                const [remote, local] = await Promise.all([
                    snapshot("assets"),
                    canReadLocal ? readLegacyState(old, "infinite-canvas:asset_store") : null,
                ]);
                await restoreAssetRows(latestRows(array(remote?.assets), array(object(parse(local).state).assets), "updatedAt"), old);
            };
            const restoreVideos = async () => {
                const [remote, local] = await Promise.all([snapshot("video-workbench"), readStore(old, "video_generation_logs")]);
                await restoreGenerationTasks(latestRows(array(remote?.logs), array(local), "createdAt"));
            };
            const results = await Promise.allSettled(imported ? [restoreCanvas()] : [restoreCanvas(), restoreAssets(), restoreVideos()]);
            const failure = results.find((result) => result.status === "rejected");
            if (failure) throw failure.reason;
            if (!imported) await storage.state.setItem(migrationKey, true);
            await storage.state.setItem(imageRepairKey, true);
        } finally { old?.close(); }
    };
    if (navigator.locks) await navigator.locks.request(`infinite-canvas-legacy-import:${user?.id || "guest"}`, restore);
    else await restore();
}
