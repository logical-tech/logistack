import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouterState } from "@tanstack/react-router";
import { type ReactNode, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { useOpenTask } from "./open-task";

/**
 * The task body brings the rich text editor, so it stays out of the app shell's first load. A query
 * and not `lazy`, which throws through the whole app when the file does not arrive and never retries.
 */
const bodyQuery = {
	queryKey: ["task-sheet-body"],
	queryFn: () => import("./task-sheet"),
	staleTime: Number.POSITIVE_INFINITY,
	gcTime: Number.POSITIVE_INFINITY,
};

/** Mounted once in the app layout; shows the sheet while `?task=` is in the URL. */
export function TaskSheetHost() {
	const taskId = useRouterState({
		select: (s) => (s.location.search as { task?: string }).task,
	});
	const openTask = useOpenTask();
	// Keep the last task on screen while the sheet animates out.
	const [shown, setShown] = useState(taskId);
	useEffect(() => {
		if (taskId) setShown(taskId);
	}, [taskId]);
	// Fetched once the page has settled, so opening a task never waits for it.
	const queryClient = useQueryClient();
	useEffect(() => {
		const t = setTimeout(() => void queryClient.prefetchQuery(bodyQuery), 2000);
		return () => clearTimeout(t);
	}, [queryClient]);
	return (
		<Sheet open={!!taskId} onOpenChange={(o) => !o && openTask(null)}>
			<SheetContent
				side="right"
				showCloseButton={false}
				className="w-full gap-0 p-0 outline-none data-[side=right]:w-full data-[side=right]:sm:max-w-[720px] motion-reduce:animate-none"
				aria-describedby={undefined}
			>
				{shown && (
					<SheetBody
						key={shown}
						taskId={shown}
						onClose={() => openTask(null)}
					/>
				)}
			</SheetContent>
		</Sheet>
	);
}

function SheetBody(props: { taskId: string; onClose: () => void }) {
	const body = useQuery(bodyQuery);
	if (body.data) return <body.data.TaskSheetBody {...props} />;
	if (!body.isError)
		return (
			<TaskSkeleton>
				<SheetTitle className="sr-only">Loading task</SheetTitle>
			</TaskSkeleton>
		);
	return (
		<div className="grid gap-4 p-6">
			<div role="alert" className="grid gap-1.5">
				<SheetTitle>Couldn't open this task</SheetTitle>
				<p className="text-sm text-muted-foreground">
					Part of the dashboard didn't load. Check your connection, or reload
					the page if LogiStack was just updated.
				</p>
			</div>
			<div className="flex flex-wrap gap-2">
				<Button onClick={() => window.location.reload()}>Reload page</Button>
				<Button variant="outline" onClick={() => void body.refetch()}>
					Try again
				</Button>
				<Button variant="ghost" onClick={props.onClose}>
					Close
				</Button>
			</div>
		</div>
	);
}

/** `children` is the title screen readers announce while the task loads. */
export function TaskSkeleton({ children }: { children: ReactNode }) {
	return (
		<div className="grid gap-4 p-6">
			{children}
			<Skeleton className="h-5 w-48" />
			<Skeleton className="h-8 w-3/4" />
			<Skeleton className="h-48" />
			<Skeleton className="h-32" />
		</div>
	);
}
