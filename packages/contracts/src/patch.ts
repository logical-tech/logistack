import { z } from "zod";

/** `.partial()` for a PATCH body: zod fills defaults in even there, which would reset unsent fields. */
export const partialOf = <T extends z.ZodRawShape>(schema: z.ZodObject<T>) =>
	z
		.object(
			Object.fromEntries(
				Object.entries(schema.shape).map(([k, f]) => [
					k,
					f instanceof z.ZodDefault ? f.unwrap() : f,
				]),
			) as unknown as T,
		)
		.partial();
