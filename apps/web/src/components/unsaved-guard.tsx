import { type ShouldBlockFn, useBlocker } from "@tanstack/react-router";
import { ConfirmDialog } from "@/components/confirm-dialog";

/** The search params that switch a page to another editor; any other opens over the draft. */
const editorOf = (search: object) => {
	const { env, tab, scaling } = search as Record<string, string | undefined>;
	return `${env} ${tab} ${scaling}`;
};

/** Signing out was already a choice, so it never asks. */
export const leavesEditor: ShouldBlockFn = ({ current, next }) =>
	next.pathname !== "/sign-in" &&
	(current.pathname !== next.pathname ||
		editorOf(current.search) !== editorOf(next.search));

/** Asks before another page, or closing the tab, drops the edits made on this one. */
export function UnsavedGuard({ dirty }: { dirty: boolean }) {
	const blocker = useBlocker({
		shouldBlockFn: leavesEditor,
		disabled: !dirty,
		withResolver: true,
	});
	return (
		<ConfirmDialog
			open={blocker.status === "blocked"}
			onOpenChange={(open) => !open && blocker.reset?.()}
			title="Leave without saving?"
			description="The changes you made on this page are not saved. Leaving discards them."
			confirmLabel="Discard changes"
			pending={false}
			onConfirm={() => blocker.proceed?.()}
		/>
	);
}
