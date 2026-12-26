import { z } from "zod";

/** Apart from `ViewHost`: routes validate the URL at startup, and must not load the view for it. */
export const viewSearch = z.object({
	/** Ad-hoc filter as compact JSON (`null` = cleared); absent = the view's saved filter. */
	filter: z.string().optional().catch(undefined),
	q: z.string().optional().catch(undefined),
	list: z.string().optional().catch(undefined),
});
export type ViewSearch = z.infer<typeof viewSearch>;
