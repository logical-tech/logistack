import { fileURLToPath, URL } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The API server the dev proxy forwards to; the e2e script points it at its own server.
const api = process.env.LOGISTACK_API ?? "http://localhost:3000";

export default defineConfig({
	plugins: [
		tanstackRouter({ target: "react", autoCodeSplitting: true }),
		react(),
		tailwindcss(),
	],
	resolve: {
		alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
	},
	build: {
		rolldownOptions: {
			output: {
				// One file each for the code every page loads, not hundreds of small ones. Only what the
				// entry imports statically: pulling dependencies in would drag lazy routes along.
				// Not for a mock build: the API modules await the fixtures, which import them back.
				codeSplitting: process.env.VITE_API_MOCK === "1" || {
					includeDependenciesRecursively: false,
					groups: [
						{
							name: "vendor",
							tags: ["$initial"],
							test: /node_modules/,
							priority: 1,
						},
						{ name: "app", tags: ["$initial"] },
					],
				},
			},
		},
	},
	server: {
		port: 5173,
		proxy: {
			"/api": api,
			// Plugin pages, served by the server's proxy (never the dashboard's /plugin/ routes).
			"^/plugins/": api,
			"/ws": { target: api.replace(/^http/, "ws"), ws: true },
		},
	},
});
