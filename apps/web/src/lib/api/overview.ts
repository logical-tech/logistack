import { queryOptions, useQuery } from "@tanstack/react-query";
import { api } from ".";

export const overviewQuery = queryOptions({
	queryKey: ["overview"],
	queryFn: () => api.overview.get(),
	// Org events on /ws refresh it (`useOrgEventRefresh`); a renewed certificate sends none.
	refetchInterval: 60_000,
});

export const useOverview = () => useQuery(overviewQuery);
