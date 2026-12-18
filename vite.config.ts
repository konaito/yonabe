import { defineConfig } from "vite";
import { voidPlugin } from "void";
import { t3ClientPlugin } from "./scripts/t3-client.ts";

export default defineConfig({ plugins: [t3ClientPlugin(), voidPlugin()] });
