import path from "node:path";
import { defineConfig } from "vite";

/**
 * Builds the console page as a self-contained ES module
 * (`build/page/page.js`) whose default export mounts the page into the
 * web UI's content area. No framework: xterm.js drives the DOM itself;
 * its stylesheet is inlined by the module.
 *
 * In dev mode this config is not used: the web UI's Vite server serves
 * `src/page.ts` from source.
 */
export default defineConfig({
    build: {
        outDir: "build/page",
        emptyOutDir: true,
        lib: {
            entry: path.resolve(import.meta.dirname, "src/page.ts"),
            formats: ["es"],
            fileName: () => "page.js",
        },
        rollupOptions: {
            output: {
                chunkFileNames: "assets/[name]-[hash].js",
                assetFileNames: "assets/[name]-[hash][extname]",
            },
        },
    },
});
