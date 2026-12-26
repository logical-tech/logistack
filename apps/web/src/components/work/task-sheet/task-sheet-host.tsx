import { useRouterState } from "@tanstack/react-router";
import { lazy, type ReactNode, Suspense, useEffect, useState } from "react";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { useOpenTask } from "./open-task";

/** The task body brings the rich text editor, so it stays out of the app shell's first load. */
const loadBody = () => import("./task-sheet");
const TaskSheetBody = lazy(async () => ({
	default: (await loadBody()).TaskSheetBody,
}));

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
	useEffect(() => {
		const t = setTimeout(() => void loadBody().catch(() => {}), 2000);
		return () => clearTimeout(t);
	}, []);
	return (
		<Sheet open={!!taskId} onOpenChange={(o) => !o && openTask(null)}>
			<SheetContent
				side="right"
				showCloseButton={false}
				className="w-full gap-0 p-0 outline-none data-[side=right]:w-full data-[side=right]:sm:max-w-[720px] motion-reduce:animate-none"
				aria-describedby={undefined}
			>
				{shown && (
					<Suspense
						fallback={
							<TaskSkeleton>
								<SheetTitle className="sr-only">Loading task</SheetTitle>
							</TaskSkeleton>
						}
					>
						<TaskSheetBody
							key={shown}
							taskId={shown}
							onClose={() => openTask(null)}
						/>
					</Suspense>
				)}
			</SheetContent>
		</Sheet>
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
