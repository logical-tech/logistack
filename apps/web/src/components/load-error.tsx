import { useQueryErrorResetBoundary } from "@tanstack/react-query";
import {
	type ErrorComponentProps,
	Link,
	useRouter,
} from "@tanstack/react-router";
import { CircleAlert } from "lucide-react";
import { useEffect } from "react";
import { EmptyState } from "@/components/empty-state";
import { Page } from "@/components/page-header";
import { Button } from "@/components/ui/button";

/** A page whose data could not load, or that broke: what the server said, and two ways on. */
export function LoadError({ error }: ErrorComponentProps) {
	const router = useRouter();
	const queries = useQueryErrorResetBoundary();
	useEffect(() => queries.reset(), [queries]);
	return (
		<Page className="max-w-xl pt-24">
			<div role="alert">
				<EmptyState
					icon={CircleAlert}
					title="This page couldn't load"
					description={
						<>
							<span className="block wrap-anywhere">
								{error instanceof Error ? error.message : String(error)}
							</span>
							Try again. If it keeps failing, check that the LogiStack server is
							running.
						</>
					}
				>
					<Button onClick={() => router.invalidate()}>Try again</Button>
					<Button variant="outline" asChild>
						<Link to="/">Go to Home</Link>
					</Button>
				</EmptyState>
			</div>
		</Page>
	);
}
