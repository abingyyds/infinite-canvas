import { CANVAS_HOSTED } from "@/constant/runtime-config";

const tokenKey = "infinite-canvas-auth-token-v1";
export const hostedGroupId = "canvas-hosted-gateway";

export type HostedUser = {
    id: string;
    displayName: string;
    username: string;
    gatewayUsername?: string;
    role: "user" | "admin" | "guest";
    credits: number;
};
export type HostedSettings = {
    auth: { allowRegister: boolean | null; linuxDo: { enabled: boolean } };
    modelChannel: {
        availableModels: string[];
        modelCategories?: Record<string, string>;
        defaultImageModel: string;
        defaultVideoModel: string;
        defaultTextModel: string;
        allowCustomChannel: boolean | null;
        modelCosts: { model: string; credits: number }[];
    };
};
export type HostedLogin = { username: string; password: string; turnstileToken?: string; twoFactorCode?: string };
type HostedAccount = { user: HostedUser | null; expired: boolean };
type ResponseEnvelope<T> = { code: number; data: T; msg?: string };

export class HostedSessionUnavailable extends Error {
    constructor() { super("暂时无法验证登录状态。请检查网络后重试，原账号的画布和素材仍保存在浏览器中。"); }
}

let account: HostedAccount = { user: null, expired: false };
let token = "";
let callbackToken: string | null = null;
let observingSession = false;
const listeners = new Set<() => void>();

export const getHostedAccount = () => account;
export function subscribeHostedAccount(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}

function setAccount(next: HostedAccount) {
    account = next;
    listeners.forEach((listener) => listener());
}

function rememberSession(session: string) {
    // Keep the original application's persisted session format for same-origin upgrades and rollback.
    localStorage.setItem(tokenKey, JSON.stringify({ state: { token: session }, version: 0 }));
}

export function safeHostedRedirect(input: string | null) {
    if (!input?.startsWith("/") || input.startsWith("//") || !URL.canParse(input, location.origin)) return "/";
    const url = new URL(input, location.origin);
    return url.origin === location.origin && url.pathname !== "/login" ? url.pathname + url.search + url.hash : "/";
}

export async function goRequest(path: string, init: RequestInit = {}, credential = token) {
    const url = new URL(path, location.origin);
    if (url.origin !== location.origin || !url.pathname.startsWith("/api/")) throw new Error("站点 API 地址无效");
    const headers = new Headers(init.headers);
    headers.delete("authorization");
    if (credential) headers.set("Authorization", `Bearer ${credential}`);
    const response = await fetch(url, { ...init, headers, redirect: "error", cache: "no-store", credentials: "same-origin" });
    if (response.status === 401 && credential && credential === token && account.user
        && (await response.clone().json().catch(() => null))?.msg === "未登录") {
        // Keep the current canvas mounted so an accepted task or a result still waiting on download stays available.
        setAccount({ user: account.user, expired: true });
    }
    return response;
}

export async function goData<T>(path: string, init?: RequestInit, credential?: string): Promise<T> {
    const response = await goRequest(path, init, credential);
    const body: ResponseEnvelope<T> | null = await response.json().catch(() => null);
    if (!response.ok || !body || body.code !== 0) {
        throw new Error(response.status === 401 ? "登录已失效，请重新登录" : body?.msg || "站点 API 请求失败");
    }
    return body.data;
}

export function jsonRequest(body: unknown, signal?: AbortSignal): RequestInit {
    return { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal };
}

export async function loadHostedAccount() {
    if (!CANVAS_HOSTED) return null;
    const callback = new URL(location.href);
    const returnedToken = callback.pathname === "/login" ? callback.searchParams.get("token") : null;
    if (returnedToken) {
        callbackToken = returnedToken;
        callback.searchParams.delete("token");
        history.replaceState(history.state, "", callback);
    }
    const saved = localStorage.getItem(tokenKey);
    let remembered = "";
    if (saved) {
        try {
            const session = JSON.parse(saved);
            if (typeof session?.state?.token === "string") remembered = session.state.token;
        } catch { /* An unreadable browser value is not a session. */ }
    }
    token = callbackToken || remembered;
    if (!observingSession) {
        observingSession = true;
        window.addEventListener("storage", (event) => {
            if (event.storageArea === localStorage && (event.key === tokenKey || event.key === null)) location.reload();
        });
    }
    if (!token) return null;
    const response = await goRequest("/api/auth/me").catch(() => { throw new HostedSessionUnavailable(); });
    const body: ResponseEnvelope<HostedUser> | null = await response.json().catch(() => null);
    if (response.status === 401 || (response.ok && body?.code === 0 && body.data?.role === "guest")) {
        callbackToken = null;
        localStorage.removeItem(tokenKey);
        setAccount({ user: null, expired: true });
        token = "";
        return null;
    }
    const user = body?.data;
    if (!response.ok || body?.code !== 0 || !user?.id || !["user", "admin"].includes(user.role)) throw new HostedSessionUnavailable();
    if (callbackToken) {
        rememberSession(token);
        callbackToken = null;
        history.replaceState(history.state, "", safeHostedRedirect(callback.searchParams.get("redirect")));
    }
    setAccount({ user, expired: false });
    return user;
}

export async function refreshHostedAccount() {
    const credential = token;
    if (!credential || account.expired) return;
    const user = await goData<HostedUser>("/api/auth/me").catch(() => null);
    if (credential !== token || !user) return;
    if (user.role === "guest") setAccount({ user: account.user, expired: true });
    else if (user.id === account.user?.id) setAccount({ user, expired: false });
}

export function loadHostedSettings() {
    return goData<HostedSettings>("/api/settings");
}

export async function submitHostedLogin(form: HostedLogin, redirect: string) {
    const result = await goData<{ token: string }>("/api/auth/login", jsonRequest({ ...form, siteHost: location.host }), "");
    if (!result?.token) throw new Error("登录接口没有返回站点会话");
    rememberSession(result.token);
    location.replace(redirect);
}

export function logoutHosted() {
    localStorage.removeItem(tokenKey);
    location.assign("/");
}
