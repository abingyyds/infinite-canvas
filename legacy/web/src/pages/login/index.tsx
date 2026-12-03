import { LockOutlined, UserOutlined } from "@ant-design/icons";
import { App, Button, Form, Input, Segmented, Space } from "antd";
import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";

import { fetchCurrentUser, fetchTurnstileConfig, type TurnstileConfig } from "@/services/api/auth";
import { useSettingsStore } from "@/stores/use-settings-store";
import { useUserStore } from "@/stores/use-user-store";

type TurnstileApi = {
    render: (
        container: HTMLElement,
        options: {
            sitekey: string;
            theme?: "light" | "dark" | "auto";
            callback?: (token: string) => void;
            "expired-callback"?: () => void;
            "error-callback"?: () => void;
        },
    ) => string;
    reset: (widgetId?: string) => void;
    remove: (widgetId?: string) => void;
};

declare global {
    interface Window {
        turnstile?: TurnstileApi;
    }
}

const TURNSTILE_SCRIPT_ID = "cf-turnstile-api-script";

function loadTurnstileScript(): Promise<TurnstileApi | null> {
    if (typeof window === "undefined") return Promise.resolve(null);
    if (window.turnstile) return Promise.resolve(window.turnstile);
    return new Promise((resolve) => {
        const existing = document.getElementById(TURNSTILE_SCRIPT_ID) as HTMLScriptElement | null;
        if (existing) {
            existing.addEventListener("load", () => resolve(window.turnstile ?? null), { once: true });
            existing.addEventListener("error", () => resolve(null), { once: true });
            return;
        }
        const script = document.createElement("script");
        script.id = TURNSTILE_SCRIPT_ID;
        script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
        script.async = true;
        script.defer = true;
        script.onload = () => resolve(window.turnstile ?? null);
        script.onerror = () => resolve(null);
        document.head.appendChild(script);
    });
}

type LoginFormValues = {
    username: string;
    password: string;
    confirmPassword?: string;
    twoFactorCode?: string;
};

// 仅放行站内相对路径，拦截开放重定向。浏览器会忽略 URL 中的 Tab/换行/回车，并把
// //host 或 /\host 解析为协议相对的跨站地址，因此先剥离控制字符，再拒绝 // 与 /\ 前缀。
function safeRedirect(value: string | null): string {
    const cleaned = (value ?? "").replace(/[\t\n\r]/g, "");
    if (!cleaned.startsWith("/") || cleaned.startsWith("//") || cleaned.startsWith("/\\")) {
        return "/";
    }
    return cleaned;
}

function safeSiteHost(value: string | null): string {
    const cleaned = (value ?? "").trim().replace(/[\t\n\r]/g, "");
    if (!cleaned || cleaned.includes("@")) return "";
    try {
        const parsed = new URL(cleaned.includes("://") ? cleaned : `https://${cleaned}`);
        return parsed.host.toLowerCase();
    } catch {
        return "";
    }
}

function referrerHost() {
    if (typeof document === "undefined" || !document.referrer) return "";
    try {
        return new URL(document.referrer).host.toLowerCase();
    } catch {
        return "";
    }
}

export default function LoginPage() {
    const { message } = App.useApp();
    const navigate = useNavigate();
    const [searchParams] = useSearchParams();
    const login = useUserStore((state) => state.login);
    const register = useUserStore((state) => state.register);
    const setSession = useUserStore((state) => state.setSession);
    const isLoading = useUserStore((state) => state.isLoading);
    const settings = useSettingsStore((state) => state.settings);
    const linuxDoEnabled = settings?.auth?.linuxDo?.enabled === true;
    const allowRegister = settings?.auth?.allowRegister !== false;
    const [mode, setMode] = useState<"login" | "register">("login");
    const [turnstileConfig, setTurnstileConfig] = useState<TurnstileConfig>({ enabled: false, siteKey: "" });
    const [turnstileToken, setTurnstileToken] = useState("");
    const turnstileContainerRef = useRef<HTMLDivElement | null>(null);
    const turnstileWidgetIdRef = useRef<string | null>(null);
    const redirect = safeRedirect(searchParams.get("redirect"));
    const siteHost = safeSiteHost(searchParams.get("siteHost") || searchParams.get("site_host")) || referrerHost();

    useEffect(() => {
        let cancelled = false;
        void fetchTurnstileConfig()
            .then((cfg) => {
                if (!cancelled && cfg?.enabled && cfg?.siteKey) {
                    setTurnstileConfig({ enabled: true, siteKey: cfg.siteKey });
                }
            })
            .catch(() => {});
        return () => {
            cancelled = true;
        };
    }, []);

    const resetTurnstile = useCallback(() => {
        setTurnstileToken("");
        if (turnstileWidgetIdRef.current && window.turnstile) {
            try {
                window.turnstile.reset(turnstileWidgetIdRef.current);
            } catch {}
        }
    }, []);

    useEffect(() => {
        if (mode !== "login" || !turnstileConfig.enabled || !turnstileConfig.siteKey) {
            return;
        }
        let disposed = false;
        void loadTurnstileScript().then((api) => {
            if (disposed || !api || !turnstileContainerRef.current) return;
            if (turnstileWidgetIdRef.current) {
                try {
                    api.remove(turnstileWidgetIdRef.current);
                } catch {}
                turnstileWidgetIdRef.current = null;
            }
            turnstileWidgetIdRef.current = api.render(turnstileContainerRef.current, {
                sitekey: turnstileConfig.siteKey,
                theme: "auto",
                callback: (token) => setTurnstileToken(token),
                "expired-callback": () => setTurnstileToken(""),
                "error-callback": () => setTurnstileToken(""),
            });
        });
        return () => {
            disposed = true;
            if (turnstileWidgetIdRef.current && window.turnstile) {
                try {
                    window.turnstile.remove(turnstileWidgetIdRef.current);
                } catch {}
                turnstileWidgetIdRef.current = null;
            }
            setTurnstileToken("");
        };
    }, [mode, turnstileConfig.enabled, turnstileConfig.siteKey]);

    useEffect(() => {
        const token = searchParams.get("token");
        const error = searchParams.get("error");
        if (error) message.error(error);
        if (!token) return;
        void fetchCurrentUser(token).then((user) => {
            setSession(token, user);
            message.success("登录成功");
            navigate(redirect, { replace: true });
        });
    }, [message, navigate, redirect, searchParams, setSession]);

    useEffect(() => {
        if (!allowRegister && mode === "register") setMode("login");
    }, [allowRegister, mode]);

    const submit = async (values: LoginFormValues) => {
        try {
            if (mode === "register" && !allowRegister) {
                message.error("当前未开放注册");
                return;
            }
            if (mode === "register" && values.password !== values.confirmPassword) {
                message.error("两次输入的密码不一致");
                return;
            }
            if (mode === "login" && turnstileConfig.enabled && !turnstileToken) {
                message.error("请先完成人机验证");
                return;
            }
            const action = mode === "register" ? register : login;
            await action({
                username: values.username,
                password: values.password,
                twoFactorCode: values.twoFactorCode,
                siteHost,
                turnstileToken: mode === "login" ? turnstileToken : undefined,
            });
            message.success(mode === "register" ? "注册成功" : "登录成功");
            navigate(redirect, { replace: true });
        } catch (error) {
            if (mode === "login" && turnstileConfig.enabled) {
                resetTurnstile();
            }
            message.error(error instanceof Error ? error.message : "登录失败");
        }
    };

    return (
        <main className="flex h-full min-h-screen items-center justify-center overflow-y-auto bg-background bg-[radial-gradient(#e5e7eb_1px,transparent_1px)] px-6 py-10 [background-size:16px_16px] dark:bg-[radial-gradient(rgba(245,245,244,.16)_1px,transparent_1px)]">
            <section className="w-full max-w-[420px]">
                <div className="mb-7 text-center">
                    <span
                        className="mx-auto mb-4 block size-12 bg-stone-950 dark:bg-stone-100"
                        style={{
                            mask: "url(/logo.svg) center / contain no-repeat",
                            WebkitMask: "url(/logo.svg) center / contain no-repeat",
                        }}
                        aria-label="无限画布"
                    />
                    <h1 className="text-3xl font-semibold tracking-normal text-stone-950 dark:text-stone-100">账号登录</h1>
                    <p className="mt-3 text-base leading-7 text-stone-500 dark:text-stone-400">支持账号密码和 Linux.do 登录。</p>
                </div>

                <Form<LoginFormValues> layout="vertical" size="large" requiredMark={false} onFinish={submit}>
                    <Form.Item>
                        <Segmented
                            block
                            value={mode}
                            onChange={(value) => setMode(value as "login" | "register")}
                            options={
                                allowRegister
                                    ? [
                                          { label: "登录", value: "login" },
                                          { label: "注册", value: "register" },
                                      ]
                                    : [{ label: "登录", value: "login" }]
                            }
                        />
                    </Form.Item>
                    <Form.Item name="username" label={<span className="font-medium text-stone-800 dark:text-stone-200">用户名</span>} rules={[{ required: true, message: "请输入用户名" }]}>
                        <Input prefix={<UserOutlined />} autoComplete="username" />
                    </Form.Item>
                    <Form.Item name="password" label={<span className="font-medium text-stone-800 dark:text-stone-200">密码</span>} rules={[{ required: true, message: "请输入密码" }]}>
                        <Input.Password prefix={<LockOutlined />} autoComplete="current-password" />
                    </Form.Item>
                    {mode === "login" ? (
                        <Form.Item name="twoFactorCode" label={<span className="font-medium text-stone-800 dark:text-stone-200">双重验证码（如已启用）</span>}>
                            <Input prefix={<LockOutlined />} inputMode="numeric" autoComplete="one-time-code" placeholder="未启用可留空" />
                        </Form.Item>
                    ) : null}
                    {mode === "register" ? (
                        <Form.Item name="confirmPassword" label={<span className="font-medium text-stone-800 dark:text-stone-200">确认密码</span>} rules={[{ required: true, message: "请再次输入密码" }]}>
                            <Input.Password prefix={<LockOutlined />} autoComplete="new-password" />
                        </Form.Item>
                    ) : null}
                    {mode === "login" && turnstileConfig.enabled ? (
                        <div className="mb-4 flex min-h-[65px] justify-center">
                            <div ref={turnstileContainerRef} />
                        </div>
                    ) : null}
                    <Space orientation="vertical" size={12} style={{ width: "100%" }}>
                        <Button block type="primary" htmlType="submit" loading={isLoading}>
                            {mode === "register" ? "注册" : "登录"}
                        </Button>
                        {linuxDoEnabled ? (
                            <Button block href={`/api/auth/linux-do/authorize?redirect=${encodeURIComponent(redirect)}`} icon={<img src="/icons/linuxdo.svg" alt="" width={18} height={18} />}>
                                使用 Linux.do 登录
                            </Button>
                        ) : null}
                    </Space>
                </Form>
            </section>
        </main>
    );
}
