/** @mastra/core ships posthog feature telemetry, on by default. Opt out before it loads. */
process.env.MASTRA_TELEMETRY_DISABLED ??= "1";
