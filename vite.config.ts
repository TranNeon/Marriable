import path from "node:path";
import netlify from "@netlify/vite-plugin-tanstack-start";
import tailwindcss from "@tailwindcss/vite";
import { devtools } from "@tanstack/devtools-vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import tsconfigPaths from "vite-tsconfig-paths";

const useNetlify = process.env.DEPLOY_TARGET !== "node";

const config = defineConfig({
	plugins: [
		devtools(),
		...(useNetlify ? [netlify()] : []),
		tsconfigPaths({ projects: ["./tsconfig.json"] }),
		tailwindcss(),
		tanstackStart(),
		viteReact(),
	],
	resolve: {
		alias: {
			"#": path.resolve(__dirname, "./src"),
		},
	},
	optimizeDeps: {
		exclude: ["dockerode", "cpu-features", "ssh2"],
	},
});

export default config;
