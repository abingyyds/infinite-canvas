import { useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { UserRound, Wallet } from "lucide-react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { applicationActions } from "@infinite-canvas/plugin-sdk/builtin";
import { builtinPlugin } from "@infinite-canvas/workbench/lib/plugins/registry";
import { getHostedAccount, goData, loadHostedSettings, logoutHosted, safeHostedRedirect, submitHostedLogin, subscribeHostedAccount } from "./api";

type Turnstile = {
    render: (element: HTMLElement, options: { sitekey: string; callback: (value: string) => void; "expired-callback": () => void; "error-callback": (code?: string | number) => void }) => string;
    remove: (widget: string) => void;
    reset: (widget: string) => void;
};
const turnstile = () => (window as Window & { turnstile?: Turnstile }).turnstile;
let turnstileLoad: Promise<Turnstile> | undefined;

function loadTurnstile() {
    const existing = turnstile();
    if (existing) return Promise.resolve(existing);
    if (turnstileLoad) return turnstileLoad;
    turnstileLoad = new Promise<Turnstile>((resolve, reject) => {
        const script = document.createElement("script");
        script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
        script.async = true;
        script.onload = () => {
            const api = turnstile();
            if (api) resolve(api);
            else reject(new Error("验证组件无法启动"));
        };
        script.onerror = () => reject(new Error("验证组件加载失败，请刷新后重试"));
        document.head.append(script);
    });
    return turnstileLoad;
}

function HostedAccountAction() {
    const { user, expired } = useSyncExternalStore(subscribeHostedAccount, getHostedAccount);
    const { pathname, search } = useLocation();
    return (
        <div className="flex min-w-0 items-center gap-1.5">
            {user && (user.gatewayUsername ? (
                <span className="inline-flex items-center gap-1 text-xs" title={user.gatewayUsername}>
                    <UserRound size={14} aria-hidden />
                    <span className="max-w-20 truncate sm:max-w-36">{user.gatewayUsername}</span>
                </span>
            ) : (
                <span className="inline-flex shrink-0 items-center gap-1 text-xs" title="站点额度"><Wallet size={14} />{user.credits.toLocaleString("zh-CN")}</span>
            ))}
            {user?.role === "admin" && !expired && <a href="/admin" className="shrink-0 rounded-md px-2 py-1 text-sm hover:bg-accent">管理后台</a>}
            {user && !expired ? <Button size="sm" variant="ghost" onClick={logoutHosted} title={user.displayName || user.username}>退出</Button>
                : pathname !== "/login" && <Link to={`/login?redirect=${encodeURIComponent(pathname + search)}`} className="shrink-0 rounded-md px-2 py-1 text-sm hover:bg-accent">{expired ? "重新登录" : "登录"}</Link>}
        </div>
    );
}

export function registerHostedAccountAction() {
    builtinPlugin.extensions.contribute(applicationActions, {
        id: "builtin:hosted-account",
        value: { transform: ({ target, items }) => target.region === "status" ? [...items, {
            id: "builtin:hosted-account", type: "content", title: "站点账户", content: <HostedAccountAction />,
        }] : [...items] },
    });
}

export function HostedLoginPage() {
    const [search] = useSearchParams();
    const redirect = safeHostedRedirect(search.get("redirect"));
    const [settings, setSettings] = useState<{ allowRegister: boolean | null; linuxDo: { enabled: boolean } }>();
    const [challenge, setChallenge] = useState<{ enabled: boolean; siteKey: string }>();
    const [proof, setProof] = useState("");
    const [error, setError] = useState(search.get("error") || "");
    const [busy, setBusy] = useState(false);
    const [needsTwoFactor, setNeedsTwoFactor] = useState(false);
    const container = useRef<HTMLDivElement>(null);
    const widget = useRef<string | null>(null);

    useEffect(() => {
        let active = true;
        void loadHostedSettings().then((value) => { if (active) setSettings(value.auth); }).catch(() => {});
        void goData<{ enabled: boolean; siteKey: string }>("/api/auth/turnstile-config").then((config) => {
            if (active) setChallenge(config);
        }).catch(() => { if (active) setError("登录设置加载失败，请刷新后重试"); });
        return () => { active = false; };
    }, []);

    useEffect(() => {
        setProof("");
        if (!challenge?.enabled || !challenge.siteKey) return;
        let active = true;
        void loadTurnstile().then((api) => {
            if (!active || !container.current) return;
            widget.current = api.render(container.current, {
                sitekey: challenge.siteKey,
                callback: (token) => { setProof(token); setError(""); },
                "expired-callback": () => setProof(""),
                "error-callback": (code) => {
                    setProof("");
                    setError(code ? `人机验证失败（${code}），请刷新重试` : "人机验证失败，请刷新重试");
                },
            });
        }).catch((failure) => { if (active) setError(failure.message); });
        return () => {
            active = false;
            if (widget.current !== null) turnstile()?.remove(widget.current);
            widget.current = null;
        };
    }, [challenge]);

    async function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        const values = new FormData(event.currentTarget);
        setBusy(true);
        setError("");
        try {
            await submitHostedLogin({
                username: String(values.get("username") || "").trim(),
                password: String(values.get("password") || ""),
                turnstileToken: proof || undefined,
                twoFactorCode: String(values.get("otp") || "").trim() || undefined,
            }, redirect);
        } catch (failure) {
            const message = failure instanceof Error ? failure.message : "登录失败";
            if (/二次验证|双重验|双因素|两步验证|2FA/i.test(message)) setNeedsTwoFactor(true);
            setError(message);
            if (widget.current !== null) turnstile()?.reset(widget.current);
            setProof("");
        } finally { setBusy(false); }
    }

    return <main className="flex min-h-dvh items-center justify-center overflow-auto bg-background p-6 text-foreground">
        <div className="w-full max-w-sm space-y-6">
            <div className="flex flex-col items-center gap-3 text-center">
                <span className="size-10 bg-current" style={{ mask: "url(/logo.svg) center / contain no-repeat" }} />
                <div className="space-y-1">
                    <h1 className="text-2xl font-semibold tracking-tight">无限画布</h1>
                    <p className="text-sm text-muted-foreground">登录站点账号以继续使用</p>
                </div>
            </div>
            <form onSubmit={submit} className="space-y-4">
                <label className="block space-y-1.5 text-sm"><span>用户名</span><Input name="username" autoComplete="username" required /></label>
                <label className="block space-y-1.5 text-sm"><span>密码</span><Input name="password" type="password" autoComplete="current-password" required /></label>
                {needsTwoFactor && <label className="block space-y-1.5 text-sm"><span>二次验证码</span><Input name="otp" autoComplete="one-time-code" required /></label>}
                {challenge?.enabled && <div ref={container} />}
                {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
                <Button type="submit" className="w-full" disabled={busy || !challenge || (challenge.enabled && !proof)}>登录</Button>
            </form>
            {settings?.linuxDo.enabled && <div className="text-center text-sm">
                <a className="underline" href={`/api/auth/linux-do/authorize?redirect=${encodeURIComponent(redirect)}`}>使用 Linux DO 登录</a>
            </div>}
        </div>
    </main>;
}
