import { defineConfig } from "@neon/config/v1";

export default defineConfig({
  auth: true,
  preview: { realtime: true },
  buckets: { uploads: { access: "private" } },
});
