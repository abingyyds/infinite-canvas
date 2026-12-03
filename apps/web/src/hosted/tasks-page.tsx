import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { listLegacyTasks, recoverLegacyTask } from "./legacy-tasks";
import type { LegacyTask } from "./legacy-data";

const states = { pending: "待查询", completed: "已取回", failed: "生成失败" } as const;

export function LegacyTasksPage() {
    const [tasks, setTasks] = useState<LegacyTask[] | null>(null);
    const [querying, setQuerying] = useState<string>();
    const [error, setError] = useState("");
    const inFlight = useRef<AbortController | null>(null);
    useEffect(() => {
        let active = true;
        void listLegacyTasks().then((items) => { if (active) setTasks(items); }).catch(() => { if (active) setError("读取旧版任务失败"); });
        return () => {
            active = false;
            inFlight.current?.abort();
        };
    }, []);

    async function query(task: LegacyTask) {
        const controller = new AbortController();
        if (inFlight.current) return;
        inFlight.current = controller;
        setQuerying(task.key);
        try {
            const result = await recoverLegacyTask(task.key, controller.signal);
            if (result && !controller.signal.aborted) setTasks((items) => items?.map((item) => item.key === result.key ? result : item) || []);
        } catch (failure) {
            if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "查询失败，原任务已保留");
        } finally {
            inFlight.current = null;
            if (!controller.signal.aborted) setQuerying(undefined);
        }
    }

    return <main className="h-full overflow-auto p-5 sm:p-8">
        <div className="mx-auto max-w-4xl space-y-5">
            <h1 className="text-xl font-semibold">旧版任务</h1>
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            {tasks?.length === 0 && <p className="text-sm text-muted-foreground">当前工作区没有发现已提交的旧版任务。</p>}
            <ul className="divide-y rounded-lg border">
                {tasks?.map((task) => <li key={task.key} className="flex flex-wrap items-center justify-between gap-3 p-4">
                    <div className="min-w-0 space-y-1">
                        <p className="font-medium">{task.title}</p>
                        <p className="break-all text-xs text-muted-foreground">{task.kind === "image" ? "图片" : "视频"} · {task.requestModel || "原模型未知"} · {task.id}</p>
                        <p className="text-sm" aria-live="polite">{task.message || states[task.status]}</p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                        {task.projectId && <Link className="text-sm underline" to={`/canvas/${encodeURIComponent(task.projectId)}`}>原画布</Link>}
                        {task.status === "pending" && <Button variant="outline" size="sm" disabled={!!querying} onClick={() => void query(task)}>
                            {querying === task.key ? "查询中…" : task.resultUrl || task.resultKey ? "重新取回结果" : "查询原任务"}
                        </Button>}
                    </div>
                </li>)}
            </ul>
        </div>
    </main>;
}
